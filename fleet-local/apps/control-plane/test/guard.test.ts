import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  createSessionLedger,
  enforceRpcMessage,
  mintGuardToken,
  pinSessionInitBody,
  PROJECT_TOOLS,
  SPOOL_KINDS,
  spoolSessionId,
  startGuard,
  verifyGuardToken,
} from '../../../deploy/claude-mem/guard.mjs';
import { config } from '../src/config.ts';
import { memoryProjectKey, mintGuardToken as mintBffToken } from '../src/memory/claudeMem.ts';

// The server half of the claude-mem isolation story. deploy/claude-mem/guard.mjs is the
// sidecar that turns claude-mem's caller-supplied `project` argument into a
// server-decided one, and these tests run the REAL deployed artifact (imported from the
// path the ConfigMap mounts) rather than a reimplementation, so a change to the guard is
// caught here instead of in a cluster.
//
// What is load-bearing: a caller cannot name a project. Everything else — truncation,
// timeouts — is tuning.

const SECRET = 'unit-test-guard-secret-0123456789-abcdefghij';
const PINNED = 'fleet:orgA:projA';
const OTHER = 'fleet:orgB:projB';

const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });

test('a token minted for one project verifies to that project and nothing else', () => {
  const token = mintGuardToken({ sub: 'tenant:orgA', project: PINNED }, SECRET);
  const checked = verifyGuardToken(token, SECRET);
  assert.equal(checked.ok, true);
  assert.equal(checked.project, PINNED);
  assert.equal(checked.sub, 'tenant:orgA');
});

// The BFF mints with jose, the guard verifies with node:crypto. Two implementations of a
// token format is exactly where an algorithm or claim-name drift hides, so the pair is
// tested against each other rather than against a fixture.
test('the control plane mints what the guard accepts', async () => {
  const fromBff = await mintBffToken({ sub: 'fleet-bff', project: memoryProjectKey('org1', 'proj2'), ttlSeconds: 900 });
  const checked = verifyGuardToken(fromBff, config.claudeMemGuardSecret);
  assert.equal(checked.ok, true, `guard rejected the BFF token: ${checked.reason}`);
  assert.equal(checked.project, 'fleet:org1:proj2');
});

const rejects: [string, (token: string) => { ok: boolean; reason?: string }][] = [
  ['a foreign signing key', (t) => verifyGuardToken(t, 'another-guard-secret-0123456789-abcdefghijklmnop')],
  ['the wrong audience', (t) => verifyGuardToken(t, SECRET, { audience: 'something-else' })],
  ['the wrong issuer', (t) => verifyGuardToken(t, SECRET, { issuer: 'someone-else' })],
];
for (const [label, verify] of rejects) {
  test(`${label} is refused`, () => {
    const checked = verify(mintGuardToken({ sub: 'x', project: PINNED }, SECRET));
    assert.equal(checked.ok, false);
    assert.ok(checked.reason);
  });
}

test('alg:none, a tampered signature and an expired token are refused', () => {
  const alg = (value: string) => Buffer.from(JSON.stringify({ alg: value, typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ iss: 'fleet-local-claude-mem', aud: 'claude-mem-mcp', project: PINNED })).toString('base64url');
  assert.equal(verifyGuardToken(`${alg('none')}.${body}.AAAA`, SECRET).reason, 'bad_alg');
  // RS256-by-key-confusion: the HS256 secret presented as an RSA public key must not
  // verify, and the guard must not consult any key type it was not configured with.
  assert.equal(verifyGuardToken(`${alg('RS256')}.${body}.${SECRET}`, SECRET).reason, 'bad_alg');

  const [h, b, s] = mintGuardToken({ sub: 'x', project: PINNED }, SECRET).split('.');
  assert.notEqual(s.length, 0);
  assert.equal(verifyGuardToken(`${h}.${b}.${'A'.repeat(s.length)}`, SECRET).reason, 'bad_signature');

  const expired = mintGuardToken({ sub: 'x', project: PINNED, exp: Math.floor(Date.now() / 1000) - 3600 }, SECRET);
  assert.equal(verifyGuardToken(expired, SECRET).reason, 'expired');
});

// A token that verifies but names no project authorizes nothing: without this, an
// operator-minted "service" token would silently inherit the server's own checkout.
test('a token without a project claim authorizes nothing', () => {
  assert.equal(verifyGuardToken(mintGuardToken({ sub: 'x' }, SECRET), SECRET).reason, 'no_project_claim');
  assert.equal(verifyGuardToken('', SECRET).reason, 'missing_token');
  assert.equal(verifyGuardToken('not.a.jwt.at.all', SECRET).reason, 'malformed_token');
});

test('a project argument is rewritten to the caller token, never honoured as given', () => {
  const verdict = enforceRpcMessage(call('save_memory', { text: 'note', project: OTHER }), { project: PINNED, sub: 't' });
  assert.equal(verdict.decision, 'rewrite');
  assert.equal(verdict.body.params.arguments.project, PINNED);
});

// The other opt-out routes: claude-mem accepts projectId (server runtime), projects (a
// context chain) and a cwd, all of which resolve to a scope the caller picked.
test('every alternative scope selector is stripped', () => {
  const verdict = enforceRpcMessage(
    call('search', { query: 'q', projectId: '99', projects: [OTHER, 'third'], cwd: '/home/elsewhere', project: OTHER }),
    { project: PINNED, sub: 't' },
  );
  const args = verdict.body.params.arguments;
  assert.equal(verdict.decision, 'rewrite');
  assert.equal(args.project, PINNED);
  for (const key of ['projectId', 'projects', 'cwd']) assert.equal(key in args, false, `${key} survived`);
});

// An omitted project is the dangerous default: the server falls back to its own checkout
// directory, which belongs to no tenant. The guard writes the claim in rather than
// leaving it absent.
test('an omitted project is filled in from the token', () => {
  const verdict = enforceRpcMessage(call('session_start_context', {}), { project: PINNED, sub: 't' });
  assert.equal(verdict.decision, 'rewrite');
  assert.equal(verdict.body.params.arguments.project, PINNED);
});

test('a call already in its own project passes through untouched', () => {
  const message = call('timeline', { anchor: 12, project: PINNED });
  const verdict = enforceRpcMessage(message, { project: PINNED, sub: 't' });
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.body, message);
});

test('an unauthenticated tools/call is refused, but discovery is not', () => {
  const refused = enforceRpcMessage(call('search', { query: 'anything' }), undefined);
  assert.equal(refused.decision, 'reject');
  assert.equal(refused.reason, 'unauthenticated');
  assert.equal(refused.body.error.code, 401);

  for (const method of ['initialize', 'notifications/initialized', 'ping', 'tools/list']) {
    assert.equal(enforceRpcMessage({ jsonrpc: '2.0', id: 1, method }, undefined).decision, 'allow', method);
  }
  // Anything else — resources/list, prompts/list, logging — needs an identity too.
  assert.equal(enforceRpcMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, undefined).decision, 'reject');
});

// The rest of claude-mem's surface (corpus builders, team brain, work state, review
// stack) derives its scope from the server's cwd rather than an argument, so pinning
// args.project would do nothing: refusing is the only correct answer.
test('tools whose scope is not an argument are refused', () => {
  for (const name of ['team_search', 'work_state_read', 'build_corpus', 'get_review_stack', 'observation_add', '']) {
    assert.equal(PROJECT_TOOLS.has(name), false, `${name} is unexpectedly allowlisted`);
    const verdict = enforceRpcMessage(call(name, { project: PINNED }), { project: PINNED, sub: 't' });
    assert.equal(verdict.decision, 'reject', name);
    assert.equal(verdict.reason, 'tool_not_allowed', name);
  }
  // The allowlisted family is exactly what the guard can pin, and nothing else.
  assert.equal(enforceRpcMessage(call('search', { query: 'q', project: PINNED }), { project: PINNED, sub: 't' }).decision, 'allow');
});

test('a JSON-RPC batch is refused rather than half-enforced', () => {
  for (const body of [[call('search', { query: 'q' })], 'not-an-object', null]) {
    const verdict = enforceRpcMessage(body as unknown, { project: PINNED, sub: 't' });
    assert.equal(verdict.decision, 'reject');
  }
});

// ---- capture: the two hook paths the runtime image posts (decision A2) ----

const entry = (kind: string, payload: Record<string, unknown>) => ({ protocolVersion: 1, entry: { kind, payload, enqueuedAtEpochMs: Date.now() } });

test('session init is pinned to the caller token and its scope arguments are dropped', () => {
  const { body, sessionId } = pinSessionInitBody(
    { contentSessionId: 'sess-1', project: OTHER, cwd: '/home/elsewhere', projectKeySource: 'git-remote', prompt: 'hello' },
    { project: PINNED, sub: 't' },
  );
  assert.equal(sessionId, 'sess-1');
  assert.equal(body.project, PINNED);
  assert.equal('cwd' in body, false);
  assert.equal('projectKeySource' in body, false);
  assert.equal(body.prompt, 'hello', 'the turn content is not the guard\'s to edit');
  // A caller cannot open a session it cannot later name: an id-less init attributes nothing.
  assert.ok(pinSessionInitBody({ prompt: 'hi' }, { project: PINNED, sub: 't' }).error);
});

test('a spool envelope is accepted for every kind and refused without a session', () => {
  const id = { project: PINNED, sub: 't' };
  for (const kind of SPOOL_KINDS) {
    const payload = { contentSessionId: 'sess-1', platformSource: 'qoder' };
    // The one kind that carries its own scope must name the caller's project.
    if (kind === 'deliverables') Object.assign(payload, { project: PINNED });
    assert.equal(spoolSessionId(entry(kind, payload), id).sessionId, 'sess-1', kind);
  }
  assert.ok(spoolSessionId(entry('observation', { platformSource: 'qoder' }), id).error);
  assert.ok(spoolSessionId(entry('team_brain_write', { contentSessionId: 'sess-1' }), id).error);
  assert.ok(spoolSessionId({ protocolVersion: 99, entry: {} }, id).error);
  assert.ok(spoolSessionId(entry('deliverables', { contentSessionId: 'sess-1', platformSource: 'qoder', project: OTHER }), id).error,
    'deliverables resolve the project string from the payload, so a foreign one is refused rather than forwarded');
});

test('the session ledger round-trips a project and forgets an old one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-ledger-'));
  let clock = 1_700_000_000_000;
  const ledger = createSessionLedger(dir, { ttlDays: 1, now: () => clock });
  assert.equal(ledger.lookup('never-opened'), '');
  ledger.remember('../../etc/passwd', PINNED);
  assert.equal(ledger.lookup('../../etc/passwd'), PINNED, 'an id that is not a path is still keyed safely');
  ledger.remember('sess-1', PINNED);
  assert.equal(ledger.lookup('sess-1'), PINNED);
  clock += 2 * 86400_000;
  assert.equal(ledger.prune(), 2);
  assert.equal(ledger.lookup('sess-1'), '');
  rmSync(dir, { recursive: true, force: true });
});

// The guard is the only thing standing between a harness and the worker, so these run
// the HTTP surface with a stub worker that records the exact bytes it received.
const captureFixture = async (t: TestContext, opts: { ingestToken?: string; stateDir?: string } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-guard-capture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen: { path: string; auth: string; raw: string }[] = [];
  const worker = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += String(chunk); });
    req.on('end', () => {
      seen.push({ path: req.url ?? '', auth: String(req.headers.authorization ?? ''), raw });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'accepted', receipt: 'r-1' }));
    });
  });
  const base = 43000 + (process.pid % 5000);
  await new Promise<void>((resolve) => worker.listen(base, '127.0.0.1', resolve));
  t.after(() => worker.close());
  const server = startGuard({
    port: base + 1,
    upstream: 'http://127.0.0.1:1/mcp',
    worker: `http://127.0.0.1:${base}`,
    workerIngestToken: opts.ingestToken ?? 'worker-side-ingest-token',
    stateDir: opts.stateDir ?? join(dir, 'ledger'),
    ledgerTtlDays: 30,
    issuer: 'fleet-local-claude-mem',
    audience: 'claude-mem-mcp',
    maxBody: 1048576,
    ingestMaxBody: 6291456,
    secret: SECRET,
    allowUnsigned: false,
  });
  t.after(() => server?.close());
  const url = `http://127.0.0.1:${base + 1}`;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await fetch(`${url}/healthz`).then((r) => r.ok).catch(() => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const post = async (path: string, body: string, token?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${url}${path}`, { method: 'POST', headers, body });
    return { status: res.status, json: await res.json().catch(() => null), seen: seen[seen.length - 1] };
  };
  return { post, seen, dir };
};

const tokenFor = (project: string) => mintGuardToken({ sub: `tenant:${project}`, project }, SECRET);

test('capture requires a caller identity on both paths', async (t) => {
  const { post } = await captureFixture(t);
  for (const path of ['/api/sessions/init', '/api/spool/ingest']) {
    const anon = await post(path, JSON.stringify({ contentSessionId: 'sess-1' }));
    assert.equal(anon.status, 401, path);
    const bad = await post(path, JSON.stringify({ contentSessionId: 'sess-1' }), 'not.a.jwt');
    assert.equal(bad.status, 401, path);
  }
  // Everything else on the worker stays invisible, admin routes included.
  for (const path of ['/api/admin/shutdown', '/api/backup/run', '/api/memory/save', '/api/context/inject', '/api/settings', '/']) {
    const res = await post(path, '{}', tokenFor(PINNED));
    assert.equal(res.status, 404, path);
  }
});

test('session init reaches the worker pinned, and ingest reaches it byte-verbatim', async (t) => {
  const { post, seen } = await captureFixture(t);
  const token = tokenFor(PINNED);
  const init = await post('/api/sessions/init', JSON.stringify({ contentSessionId: 'sess-9', project: OTHER, cwd: '/tmp/x', projectKeySource: 'path', prompt: 'p' }), token);
  assert.equal(init.status, 202);
  assert.deepEqual(JSON.parse(seen[0].raw).project, PINNED);
  assert.equal(JSON.parse(seen[0].raw).cwd, undefined);
  assert.equal(seen[0].auth, '', 'the worker token is never handed to the caller side');

  const raw = JSON.stringify(entry('observation', { contentSessionId: 'sess-9', platformSource: 'qoder', toolName: 'bash', toolResponse: 'x' }));
  // Same JSON, different bytes: a guard that re-serialized this would change the
  // digest the client computed for its own copy.
  const odd = `{  ${raw.slice(1)}`;
  const ingest = await post('/api/spool/ingest', odd, token);
  assert.equal(ingest.status, 202);
  assert.equal(seen[1].raw, odd, 'the body must arrive byte-identical or the client\'s receipt check fails');
  assert.equal(seen[1].auth, 'Bearer worker-side-ingest-token');
});

test('an ingest is refused for a session the caller never opened', async (t) => {
  const { post, seen } = await captureFixture(t);
  const a = tokenFor(PINNED);
  const b = tokenFor(OTHER);
  await post('/api/sessions/init', JSON.stringify({ contentSessionId: 'sess-A', prompt: 'p' }), a);

  const stranger = await post('/api/spool/ingest', JSON.stringify(entry('session_end', { contentSessionId: 'sess-A', platformSource: 'qoder' })), b);
  assert.equal(stranger.status, 403, 'org B cannot write into a session org A opened');
  assert.match(String(stranger.json?.error), /another project/);

  const unknown = await post('/api/spool/ingest', JSON.stringify(entry('session_end', { contentSessionId: 'sess-never-opened', platformSource: 'qoder' })), a);
  assert.equal(unknown.status, 403);
  assert.match(String(unknown.json?.error), /no session this caller opened/);

  // The same tenant, but a session it opened under its own pin.
  const own = await post('/api/spool/ingest', JSON.stringify(entry('summarize', { contentSessionId: 'sess-A', platformSource: 'qoder', lastAssistantMessage: 'm' })), a);
  assert.equal(own.status, 202);
  assert.equal(seen.filter((s) => s.path === '/api/spool/ingest').length, 1, 'a refused ingest never reaches the worker');
});

// A ledger the guard cannot write means every later ingest would be unattributable, so
// init fails closed instead of degrading into a plain pass-through.
test('an unwritable ledger refuses init rather than accepting untagged memory', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-guard-ro-'));
  const stateDir = join(dir, 'ledger');
  writeFileSync(stateDir, 'not a directory');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { post } = await captureFixture(t, { stateDir });
  const res = await post('/api/sessions/init', JSON.stringify({ contentSessionId: 'sess-1', prompt: 'p' }), tokenFor(PINNED));
  assert.equal(res.status, 503);
  assert.match(String(res.json?.error), /ledger/);
});

test('ingest is disabled, not unauthenticated, when the worker token is absent', async (t) => {
  const { post } = await captureFixture(t, { ingestToken: '' });
  const token = tokenFor(PINNED);
  await post('/api/sessions/init', JSON.stringify({ contentSessionId: 'sess-1', prompt: 'p' }), token);
  const res = await post('/api/spool/ingest', JSON.stringify(entry('observation', { contentSessionId: 'sess-1', platformSource: 'qoder', toolName: 'bash' })), token);
  assert.equal(res.status, 503);
});

// A guard that cannot verify is an open door wearing a lock, so it exits instead of
// listening — and the pod goes to CrashLoopBackOff rather than serving unscoped memory.
test('the guard refuses to start without a verification key', () => {
  const prev = process.exitCode;
  const base = { port: 0, upstream: 'http://127.0.0.1:1/mcp', issuer: 'fleet-local-claude-mem', audience: 'claude-mem-mcp', maxBody: 1024, allowUnsigned: false };
  assert.equal(startGuard({ ...base, secret: '' }), undefined);
  assert.equal(process.exitCode, 1);
  assert.equal(startGuard({ ...base, secret: 'too-short-to-use' }), undefined, 'a short key is as unusable as none');
  process.exitCode = prev;
});
// The pod runs `node /guard/guard.mjs`, and a ConfigMap mount is a symlink farm: the file
// at that path resolves to /guard/..2026_<ts>/guard.mjs, so comparing import.meta.url
// against argv[1] does not match and the module loads as a library — the container exits 0
// and never listens. Spawn the deployed layout to keep that from coming back.
test('run through a ConfigMap-style symlink mount, the guard listens', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '..2026_01_01'));
  copyFileSync(fileURLToPath(new URL('../../../deploy/claude-mem/guard.mjs', import.meta.url)), join(dir, '..2026_01_01', 'guard.mjs'));
  symlinkSync(join('..2026_01_01', 'guard.mjs'), join(dir, 'guard.mjs'));

  const port = 41000 + (process.pid % 9000);
  const child = spawn(process.execPath, [join(dir, 'guard.mjs')], {
    stdio: 'ignore',
    env: { ...process.env, GUARD_PORT: String(port), GUARD_UPSTREAM: 'http://127.0.0.1:1/mcp', CLAUDE_MEM_GUARD_SECRET: SECRET },
  });
  t.after(() => child.kill());

  let listening = false;
  for (let attempt = 0; attempt < 40 && !listening; attempt += 1) {
    listening = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok).catch(() => false);
    if (!listening) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(listening, `guard did not bind :${port} when invoked through a symlinked path`);
});
