import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { config } from '../src/config.ts';
import type { FleetRole } from '../src/roles.ts';
import { internalRoutes } from '../src/routes/internal.ts';
import { A2A_RELAY_BODY_LIMIT, A2A_RELAY_PATH, a2aFetch } from '../src/kagent/relay.ts';
import { agentCard, getTask, listTasks, rpcEnvelope, sendMessage, streamMessage, subscribeTask } from '../src/kagent/a2a.ts';
import { userMessage } from '../src/kagent/a2a.ts';

// The A2A relay: the two halves of one contract, tested against each other.
//
// src/kagent/relay.ts is the caller (the hosted edge, which cannot reach kagent's :8083 and must
// not authenticate to it either); the /internal/cluster/a2a route in src/routes/internal.ts is the
// listener (the provisioner pod, which the NetworkPolicy already admits). Each half alone can look
// correct while the pair is broken, so the interesting cases run a real relay app in front of a
// real stand-in controller and assert what the CONTROLLER saw — the headers that survived, the
// bytes that arrived, the stream that stayed open.
//
// What is load-bearing here, in order of how much it would cost to lose:
//   - the relay is a path translator, not a proxy: the host is this process's own
//     KAGENT_CONTROLLER_URL and only /agents/<ns>/<name> is the caller's;
//   - the provisioner's credential never reaches kagent, and kagent sees the agent's JWT, so the
//     split does not change who the controller thinks it is talking to;
//   - an SSE turn streams instead of buffering, and a browser that leaves stops the agent.

const cfg = config as {
  role: FleetRole;
  provisionerUrl: string;
  provisionerToken: string;
  kagentControllerUrl: string;
};
const RELAY_TOKEN = 'relay-side-token-not-a-real-secret-0123456789-ab';
const AGENT_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.agent-jwt';
// Port 9 (discard) refuses instantly: a dial that was supposed to go through the relay and did
// not fails here with a connection error instead of quietly succeeding against a live controller.
const UNREACHABLE = 'http://127.0.0.1:9';

function withConfig(t: { after: (fn: () => void) => void }, next: Partial<typeof cfg>): void {
  const prev = { role: cfg.role, provisionerUrl: cfg.provisionerUrl, provisionerToken: cfg.provisionerToken, kagentControllerUrl: cfg.kagentControllerUrl };
  Object.assign(cfg, next);
  t.after(() => Object.assign(cfg, prev));
}

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
  closed: boolean;
}

/** A stand-in for kagent :8083. `respond` owns the reply, so a test can stream or refuse. */
async function fakeController(
  t: { after: (fn: () => void) => void },
  respond: (req: IncomingMessage, res: ServerResponse, seen: Seen) => void,
): Promise<{ seen: Seen[]; url: string }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += String(chunk); });
    req.on('end', () => {
      const entry: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw, closed: false };
      seen.push(entry);
      // 'close' on the request is how a test learns the relay hung up mid-stream: kagent would
      // otherwise keep producing into a socket nobody is reading.
      req.on('close', () => { entry.closed = true; });
      respond(req, res, entry);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const jsonReply = (payload: unknown) => (_req: IncomingMessage, res: ServerResponse): void => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
};

/** The provisioner half, listening for real — the relay writes a raw socket, so inject cannot drive it. */
async function relayApp(t: { after: (fn: () => void) => void }): Promise<{ url: string }> {
  const app = Fastify({ logger: false });
  await app.register(internalRoutes);
  await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(() => app.close());
  return { url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` };
}

/** The whole pair: an edge-shaped config, a relay app, and a controller that records what arrived. */
async function stack(t: { after: (fn: () => void) => void }, respond: (req: IncomingMessage, res: ServerResponse, seen: Seen) => void) {
  const controller = await fakeController(t, respond);
  const relay = await relayApp(t);
  // One config object serves both halves, and that is what makes this a round trip rather than a
  // mock: the route reads provisionerToken and kagentControllerUrl per request, the caller reads
  // role and provisionerUrl. role=edge only affects the caller.
  withConfig(t, { role: 'edge', provisionerUrl: relay.url, provisionerToken: RELAY_TOKEN, kagentControllerUrl: controller.url });
  return controller;
}

const headers = { Authorization: `Bearer ${AGENT_TOKEN}`, 'A2A-Version': '1.0', 'Content-Type': 'application/json' };

// ---------------------------------------------------------------------------
// The caller half
// ---------------------------------------------------------------------------

test('a process that holds cluster access still dials the controller itself', async (t) => {
  for (const role of ['all', 'cluster'] as const) {
    const controller = await fakeController(t, jsonReply({ jsonrpc: '2.0', result: { ok: true } }));
    withConfig(t, { role, provisionerUrl: '', provisionerToken: '', kagentControllerUrl: controller.url });
    const res = await a2aFetch(`${controller.url}/agents/org-a/coder`, { method: 'POST', headers, body: '{"jsonrpc":"2.0"}' });
    assert.equal(res.status, 200, role);
    assert.equal(controller.seen[0]?.url, '/agents/org-a/coder', role);
    assert.equal(controller.seen[0]?.headers.authorization, `Bearer ${AGENT_TOKEN}`, `${role}: the agent token goes straight through`);
  }
  // kind is unchanged by this commit, and that is the property: the split must not be what broke
  // the local stack the first time someone runs scripts/20-up.sh after it.
});

test('every A2A entry point is relayed, and none of them dials the controller', async (t) => {
  const envelopes: { method?: string; path?: string; headers?: Record<string, string>; body?: string }[] = [];
  const auths: (string | undefined)[] = [];
  // Here the recording stand-in sits at provisionerUrl rather than at the controller: what this
  // test pins is that all seven dials exist and carry the envelope shape the route parses. The
  // pair against the real route is the round trip further down.
  const relay = await fakeController(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', result: { task: { id: 't1', contextId: 'ctx-1' }, tasks: [], name: 'coder' } }));
  });
  withConfig(t, { role: 'edge', provisionerUrl: relay.url, provisionerToken: RELAY_TOKEN, kagentControllerUrl: UNREACHABLE });
  await sendMessage('org-a', 'coder', headers, userMessage([{ text: 'hi' }], 'ctx-1'));
  await getTask('org-a', 'coder', headers, 't1');
  await listTasks('org-a', 'coder', headers, 'ctx-1');
  await agentCard('org-a', 'coder', headers);
  await rpcEnvelope('org-a', 'coder', headers, 'CancelTask', { id: 't1' });
  await (await streamMessage('org-a', 'coder', headers, userMessage([{ text: 'hi' }], 'ctx-1'))).text();
  await (await subscribeTask('org-a', 'coder', headers, 't1')).text();
  // One request per entry point reached the relay, and none reached kagent's address: a site that
  // still called global fetch() would show up as a connection refusal against UNREACHABLE.
  assert.equal(relay.seen.length, 7, 'each of the seven dials must cross the relay exactly once');
  for (const s of relay.seen) {
    const env = JSON.parse(s.body) as typeof envelopes[number];
    envelopes.push(env);
    auths.push(s.headers.authorization);
    assert.match(s.url, /^\/internal\/cluster\/a2a$/, 'the relay route, spelled once');
  }
  assert.deepEqual(envelopes.map((e) => `${e.method} ${e.path}`), [
    'POST /agents/org-a/coder',
    'POST /agents/org-a/coder',
    'POST /agents/org-a/coder',
    'GET /agents/org-a/coder/.well-known/agent-card.json',
    'POST /agents/org-a/coder',
    'POST /agents/org-a/coder',
    'POST /agents/org-a/coder',
  ]);
  assert.deepEqual([...new Set(auths)], [`Bearer ${RELAY_TOKEN}`], 'the edge authenticates to the relay with the provisioner token');
  assert.deepEqual([...new Set(envelopes.map((e) => e.headers?.authorization))], [`Bearer ${AGENT_TOKEN}`],
    'the agent JWT travels inside the envelope, never in the relay request itself');
  // Two different tokens in one request is the whole point of the split; if they were ever
  // collapsed, kagent's trusted-proxy parser would be reading the platform credential as an
  // identity, and every turn would bill as the same forged user.
});

test('the caller refuses a query string rather than dropping it', async (t) => {
  withConfig(t, { role: 'edge', provisionerUrl: 'http://127.0.0.1:1', provisionerToken: RELAY_TOKEN, kagentControllerUrl: UNREACHABLE });
  await assert.rejects(() => a2aFetch(`${UNREACHABLE}/agents/org-a/coder?pageSize=50`, { method: 'POST' }), /forwards no query string/);
  // A silent strip would read as "the controller ignored my parameter"; this reads as the missing
  // feature it is, at the place the parameter was dropped.
});

// ---------------------------------------------------------------------------
// The listener half
// ---------------------------------------------------------------------------

test('the relay refuses before it dials anything', async (t) => {
  const controller = await fakeController(t, jsonReply({}));
  withConfig(t, { role: 'cluster', provisionerToken: RELAY_TOKEN, kagentControllerUrl: controller.url });
  const app = Fastify({ logger: false });
  await app.register(internalRoutes);
  t.after(() => app.close());
  const cases: [string, Record<string, string> | undefined, unknown, number, RegExp][] = [
    ['no bearer', undefined, { method: 'POST', path: '/agents/org-a/coder' }, 401, /delegation_unauthorized/],
    ['wrong bearer', { authorization: `Bearer ${AGENT_TOKEN}` }, { method: 'POST', path: '/agents/org-a/coder' }, 401, /delegation_unauthorized/],
    ['constructor as the token', { authorization: 'Bearer constructor' }, { method: 'POST', path: '/agents/org-a/coder' }, 401, /delegation_unauthorized/],
  ];
  for (const [label, bearer, payload, status, reason] of cases) {
    const res = await app.inject({ method: 'POST', url: A2A_RELAY_PATH, headers: bearer, payload: payload as object });
    assert.equal(res.statusCode, status, label);
    assert.match(String(res.json().error), reason, label);
  }
  assert.equal(controller.seen.length, 0, 'an unauthorized relay dials nothing at the controller');
  // A GET on the relay route is a caller that misread the contract; the Fastify default would be
  // a 404 that says the route does not exist.
  const wrongVerb = await app.inject({ method: 'GET', url: A2A_RELAY_PATH, headers: { authorization: `Bearer ${RELAY_TOKEN}` } });
  assert.equal(wrongVerb.statusCode, 405);
  assert.match(String(wrongVerb.json().error), /POST/);
});

test('the caller supplies a path, never an origin', async (t) => {
  const controller = await fakeController(t, jsonReply({ jsonrpc: '2.0', result: {} }));
  withConfig(t, { role: 'cluster', provisionerToken: RELAY_TOKEN, kagentControllerUrl: controller.url });
  const app = Fastify({ logger: false });
  await app.register(internalRoutes);
  t.after(() => app.close());
  const dial = (payload: unknown) => app.inject({
    method: 'POST',
    url: A2A_RELAY_PATH,
    headers: { authorization: `Bearer ${RELAY_TOKEN}` },
    payload: payload as object,
  });

  const accepted = [
    '/agents/org-a/coder',
    '/agents/fleet-system/kagent-tenant',
    '/agents/org-a/coder/.well-known/agent-card.json',
    `/agents/org-a/${'a'.repeat(63)}`,
  ];
  for (const path of accepted) {
    const res = await dial({ method: 'POST', path });
    assert.equal(res.statusCode, 200, `${path} should be a turn`);
  }
  assert.equal(controller.seen.length, accepted.length, 'every accepted path reached the controller');
  assert.deepEqual([...new Set(controller.seen.map((s) => s.url))], accepted, 'the path crosses verbatim, with no re-encoding');

  const rejectedPaths = [
    '/',
    '/agents',
    '/agents/org-a',
    '/agents/org-a/coder/extra',
    '/agents/org-a/coder/',
    '/agents/org-a/coder?x=1',
    '/agents/org-a/coder/.well-known/agent-card.json/../secrets',
    '/agents/org-a/coder/.well-known/other.json',
    '/agents/Org-A/coder',
    '/agents/org_a/coder',
    '/agents/org-a/coder%2F..%2F..%2Fsecrets',
    `/agents/org-a/${'a'.repeat(64)}`,
    // The three that actually matter: a protocol-relative and an absolute origin would turn this
    // route into a proxy for whatever the node can route to, which is exactly what the ILB sweep
    // declined to make reachable with a token.
    '//169.254.169.254/',
    'http://169.254.169.254/agents/a/b',
    'http://localhost:10255/agents/a/b',
  ];
  const before = controller.seen.length;
  for (const path of rejectedPaths) {
    const res = await dial({ method: 'POST', path });
    assert.equal(res.statusCode, 400, `${path} must not dial the controller`);
    assert.match(String(res.json().error), /path must be \/agents/, `${path}: the reason names the rule`);
  }
  assert.equal(controller.seen.length, before, 'not one rejected path was dialed');

  // The origin is the provisioner's own config. Nothing in the envelope can move it, so the metadata
  // server above is unreachable through this route even with a valid token.
  assert.equal(controller.seen[0].headers.host, new URL(controller.url).host, 'the dial is addressed to KAGENT_CONTROLLER_URL');

  for (const [label, payload] of [
    ['PUT', { method: 'PUT', path: '/agents/org-a/coder' }],
    ['no method', { path: '/agents/org-a/coder' }],
    ['GET with a body', { method: 'GET', path: '/agents/org-a/coder', body: '{}' }],
    ['non-string body', { method: 'POST', path: '/agents/org-a/coder', body: { jsonrpc: '2.0' } }],
    ['non-string header value', { method: 'POST', path: '/agents/org-a/coder', headers: { accept: 42 } }],
    ['header array', { method: 'POST', path: '/agents/org-a/coder', headers: ['accept'] }],
  ] as [string, unknown][]) {
    const res = await dial(payload);
    assert.equal(res.statusCode, 400, label);
    assert.ok(typeof res.json().error === 'string', label);
  }
});

test('only the headers a kagent turn needs survive the hop', async (t) => {
  const controller = await fakeController(t, jsonReply({ jsonrpc: '2.0', result: {} }));
  withConfig(t, { role: 'cluster', provisionerToken: RELAY_TOKEN, kagentControllerUrl: controller.url });
  const app = Fastify({ logger: false });
  await app.register(internalRoutes);
  t.after(() => app.close());
  const res = await app.inject({
    method: 'POST',
    url: A2A_RELAY_PATH,
    headers: { authorization: `Bearer ${RELAY_TOKEN}` },
    payload: {
      method: 'POST',
      path: '/agents/org-a/coder',
      body: '{"jsonrpc":"2.0","method":"SendMessage"}',
      headers: {
        'a2a-version': '1.0',
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization: `Bearer ${AGENT_TOKEN}`,
        traceparent: '00-4bf92f3577b34da6a3ce929284e1e5-00f067aa0ba902b7-01',
        baggage: 'fleet_org_id=org-a,fleet_project_id=p-1',
        'x-fleet-org-id': 'org-a',
        'x-fleet-session-id': 'ctx-1',
        // Unlisted: dropped, not refused — the browser's own hop adds these and they are not the
        // edge smuggling a header.
        cookie: 'fleet_session=session-bytes',
        'user-agent': 'Mozilla/5.0',
        'x-forwarded-for': '203.0.113.9',
        // Forbidden to forward at all: each one corrupts the hop the relay is about to make.
        host: 'evil.example',
        'content-length': '0',
        connection: 'close',
      },
    },
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.json()));
  const seen = controller.seen[0].headers;
  assert.equal(seen.authorization, `Bearer ${AGENT_TOKEN}`);
  assert.equal(seen['a2a-version'], '1.0');
  assert.equal(seen.accept, 'text/event-stream');
  assert.equal(seen.baggage, 'fleet_org_id=org-a,fleet_project_id=p-1');
  assert.equal(seen['x-fleet-org-id'], 'org-a');
  assert.equal(seen['x-fleet-session-id'], 'ctx-1');
  for (const name of ['cookie', 'x-forwarded-for']) {
    assert.equal(seen[name], undefined, `${name} is not the controller's to see`);
  }
  // user-agent is the one dropped header that still shows up: undici stamps its own default on a
  // request built here, so the assertion is that the CALLER's value did not cross, not that the
  // name is absent.
  assert.notEqual(seen['user-agent'], 'Mozilla/5.0', 'the browser\'s agent string stops at the relay');
  // host and content-length are ones undici would recompute; a caller-supplied value for either is
  // request smuggling against kagent, so "absent" is the assertion that matters, not "overwritten".
  assert.equal(seen.host, new URL(controller.url).host, 'the Host is the controller the relay dialed, not the one it was told');
  assert.equal(Number(seen['content-length']), String('{"jsonrpc":"2.0","method":"SendMessage"}').length, 'content-length describes the body that crossed');

  // A CR or LF in an allowed header is the splitting primitive the allowlist exists to keep out.
  const smuggled = await app.inject({
    method: 'POST',
    url: A2A_RELAY_PATH,
    headers: { authorization: `Bearer ${RELAY_TOKEN}` },
    payload: { method: 'POST', path: '/agents/org-a/coder', headers: { 'x-fleet-org-id': 'org-a\r\nX-Injected: 1' } },
  });
  assert.equal(smuggled.statusCode, 400);
  assert.match(String(smuggled.json().error), /CR or LF/);
  assert.equal(controller.seen.length, 1, 'the split attempt never reached the controller');
});

test('the relay carries the payload the browser route already permits', async (t) => {
  const controller = await fakeController(t, jsonReply({ jsonrpc: '2.0', result: { task: { id: 't1', contextId: 'ctx-1' } } }));
  withConfig(t, { role: 'cluster', provisionerToken: RELAY_TOKEN, kagentControllerUrl: controller.url });
  const app = Fastify({ logger: false });
  await app.register(internalRoutes);
  t.after(() => app.close());
  assert.equal(A2A_RELAY_BODY_LIMIT, 16 * 1024 * 1024, 'the relay matches routes/agui.ts, the route that produces these bodies');
  // Five megabytes: over the app-wide 4 MB JSON limit, under the 16 MB one. An inline image part is
  // base64, so a route that kept the default would refuse the attachment at the second hop with an
  // error naming a limit nobody configured.
  const attachment = 'A'.repeat(5 * 1024 * 1024);
  const res = await app.inject({
    method: 'POST',
    url: A2A_RELAY_PATH,
    headers: { authorization: `Bearer ${RELAY_TOKEN}` },
    payload: { method: 'POST', path: '/agents/org-a/coder', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ parts: [{ raw: attachment, mediaType: 'image/png' }] }) },
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.json()));
  assert.equal(controller.seen[0].body.length, JSON.stringify({ parts: [{ raw: attachment, mediaType: 'image/png' }] }).length, 'the turn body arrives whole');
});

// ---------------------------------------------------------------------------
// The pair, over a real socket
// ---------------------------------------------------------------------------

test('a streamed turn reaches the edge frame by frame, with the controller status and type intact', async (t) => {
  const controller = await stack(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: {"jsonrpc":"2.0","result":{"status":{"state":"TASK_STATE_WORKING"}}}\n\n');
    // Held open deliberately: a relay that buffered the whole reply would show 0 frames here,
    // and a2a/facade.ts — which classifies a turn from frames as they land — would be billing a
    // live run only after it finished.
    setTimeout(() => res.end('data: {"jsonrpc":"2.0","result":{"status":{"state":"TASK_STATE_COMPLETED"}}}\n\n'), 400);
  });
  assert.equal(controller.seen.length, 0, 'nothing is dialed before the caller asks');
  const started = Date.now();
  const res = await a2aFetch(`${controller.url}/agents/org-a/coder`, {
    method: 'POST',
    headers: { ...headers, Accept: 'text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'SendStreamingMessage' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream', 'the SSE content type survives, or the browser gets a blob it cannot parse');
  const reader = res.body?.getReader();
  assert.ok(reader, 'the relay hands back a stream, not a settled body');
  const first = await reader.read();
  const elapsed = Date.now() - started;
  assert.match(Buffer.from(first.value ?? []).toString('utf8'), /TASK_STATE_WORKING/);
  assert.ok(elapsed < 300, `the first frame arrived after ${elapsed}ms: the relay is buffering`);
  const second = await reader.read();
  assert.match(Buffer.from(second.value ?? []).toString('utf8'), /TASK_STATE_COMPLETED/);
  assert.equal(controller.seen[0].headers.accept, 'text/event-stream');
  assert.equal(controller.seen[0].headers.authorization, `Bearer ${AGENT_TOKEN}`, 'kagent sees the agent, exactly as it did before the split');
});

test('a caller that stops reading stops the dial at the controller', async (t) => {
  let closed = false;
  const controller = await stack(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"jsonrpc":"2.0","result":{"status":{"state":"TASK_STATE_WORKING"}}}\n\n');
    req.on('close', () => { closed = true; });
    // Never ends on its own: this is the agent that went quiet while the browser walked away.
    t.after(() => res.destroy());
  });
  const abort = new AbortController();
  const res = await a2aFetch(`${controller.url}/agents/org-a/coder`, {
    method: 'POST',
    headers: { ...headers, Accept: 'text/event-stream' },
    body: '{}',
    signal: abort.signal,
  });
  const reader = res.body?.getReader();
  assert.ok(reader);
  await reader.read();
  abort.abort();
  for (let attempt = 0; attempt < 60 && !closed; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(closed, 'aborting the edge request must tear down the provisioner-to-controller stream too');
  // Without this, every abandoned browser tab leaves a provisioner instance and an agent turn
  // running, and the actor keeps burning compute into a socket nobody is reading.
});

test('the controller is dialed once per relay call and a refused dial is a named 502', async (t) => {
  const dead = await relayApp(t);
  withConfig(t, { role: 'cluster', provisionerToken: RELAY_TOKEN, kagentControllerUrl: UNREACHABLE });
  const app = Fastify({ logger: false });
  await app.register(internalRoutes);
  t.after(() => app.close());
  const res = await app.inject({
    method: 'POST',
    url: A2A_RELAY_PATH,
    headers: { authorization: `Bearer ${RELAY_TOKEN}` },
    payload: { method: 'POST', path: '/agents/org-a/coder', headers },
  });
  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.json(), { error: 'a2a_upstream_unreachable' }, 'the reason names the rule, never the address');
  assert.ok(!JSON.stringify(res.json()).includes('127.0.0.1'), 'the in-cluster host stays out of the caller\'s log');
  void dead;
});

test('a controller error is forwarded, not rewritten', async (t) => {
  // kagent answers an application failure as 200 with an error member, and a bad agent JWT as
  // 401. Both are the caller's verdict to read, so the relay must pass status and body through —
  // this is the exec route's 200-with-failure contract inverted, because A2A callers branch on the
  // HTTP status instead of sniffing a message.
  const controller = await stack(t, (_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'unauthenticated' } }));
  });
  const res = await a2aFetch(`${controller.url}/agents/org-a/coder`, { method: 'POST', headers, body: '{}' });
  assert.equal(res.status, 401, 'a forwarded 401 keeps its status, unlike the relay\'s own delegation_unauthorized');
  assert.deepEqual(await res.json(), { jsonrpc: '2.0', error: { code: -32001, message: 'unauthenticated' } });

  const rpc = await rpcEnvelope('org-a', 'coder', headers, 'GetTask', { id: 'nope' });
  assert.equal(rpc.status, 401, 'rpcEnvelope reports the forwarded status, not a relay error');
  assert.equal((rpc.body as { error?: { code?: number } }).error?.code, -32001);
});
