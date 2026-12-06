'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const a2a = require('./kagent-a2a.js');

/**
 * Records everything a call sent — headers included. The CRD client's stub
 * omits `headers`, which is exactly why it cannot prove the identity contract;
 * this one must.
 */
function stubTransport(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: { ...init.headers }, body: JSON.parse(init.body) });
    const out = handler ? handler(calls.length, calls[calls.length - 1]) : { status: 200, result: { task: { id: 't-1', contextId: 'ctx-server' } } };
    if (out instanceof Error) throw out;
    return {
      status: out.status || 200,
      async text() {
        return typeof out.raw === 'string' ? out.raw : JSON.stringify(out.body ?? { jsonrpc: '2.0', result: out.result });
      },
      body: null,
    };
  };
  return { fetchImpl, calls };
}

function client(handler, over = {}) {
  const transport = stubTransport(handler);
  const logs = [];
  const cfg = { a2aUrl: 'http://kagent-controller:8083', a2aMode: 'service-account', tokenFile: '/x/token', a2aTimeoutMs: 180000, ...over.cfg };
  const instance = a2a.createA2aClient({
    config: cfg,
    fetchImpl: transport.fetchImpl,
    log: { info: (line) => logs.push(line) },
    deps: { readToken: () => 'sa-token', idTokenHeader: async () => 'Bearer oidc-token' },
    ...over.opts,
  });
  return { ...transport, logs, cfg, client: instance };
}

// ------------------------------------------------------------ protocol shape

test('the wire shape is the one the controller answers to', () => {
  const { client: c, calls } = client();
  return c.calls.send({ namespace: 'fleet-agents', name: 'wf-1-plan', scope: { organizationId: 'org_a' }, text: 'go' }).then(() => {
    const call = calls[0];
    assert.equal(call.url, 'http://kagent-controller:8083/agents/fleet-agents/wf-1-plan');
    assert.equal(call.method, 'POST');
    assert.equal(call.body.method, 'SendMessage', 'PascalCase proto names; tasks/send answers METHOD_NOT_FOUND');
    assert.equal(call.body.jsonrpc, '2.0');
    assert.equal(call.headers['A2A-Version'], '1.0', 'the version header is mandatory');
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.body.params.message.role, 'ROLE_USER');
    // The A2A Part is flattened: a {file:{…}} object is refused upstream outright.
    assert.deepEqual(call.body.params.message.parts, [{ text: 'go' }]);
  });
});

test('rpc ids are a counter, so two in-flight calls stay distinguishable', async () => {
  const { client: c, calls } = client();
  await c.calls.getTask({ namespace: 'ns', name: 'ag', scope: {}, taskId: 'a' });
  await c.calls.getTask({ namespace: 'ns', name: 'ag', scope: {}, taskId: 'b' });
  assert.notEqual(calls[0].body.id, calls[1].body.id);
  assert.ok(Number.isFinite(calls[0].body.id));
});

test('names and namespaces cannot escape the path they are put in', () => {
  assert.equal(a2a.agentUrl('http://h:8083', 'Fleet_Agents', '../evil'), 'http://h:8083/agents/fleetagents/evil');
  assert.equal(a2a.agentUrl('http://h:8083/', 'ns', 'a?x=1'), 'http://h:8083/agents/ns/ax1');
  assert.equal(a2a.agentUrl('', 'ns', 'a'), null);
  assert.equal(a2a.agentUrl('http://h', 'ns', ''), null);
});

// ------------------------------------------------------- the error-in-200 rule

test('an HTTP 200 carrying an error member is a failure, and a clean 200 is not', async () => {
  // Positive control first: a stub that treats every case as failure would pass
  // the negative half by being blind.
  const good = client(() => ({ status: 200, result: { task: { id: 't9', contextId: 'c9', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ artifactId: 'a', parts: [{ text: 'done here' }] }] } } }));
  const ok = await good.client.calls.getTask({ namespace: 'ns', name: 'ag', scope: {}, taskId: 't9' });
  assert.equal(ok.ok, true);
  assert.equal(ok.verdict, 'ok');
  assert.equal(ok.text, 'done here');

  const bad = client(() => ({ status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'task not found' } } }));
  const fail = await bad.client.calls.getTask({ namespace: 'ns', name: 'ag', scope: {}, taskId: 'nope' });
  assert.equal(fail.status, 200, 'the transport genuinely succeeded');
  assert.equal(fail.ok, false, 'the status code is never the verdict');
  assert.equal(fail.verdict, 'rpc_error');
  assert.equal(fail.rpcCode, -32001);
  assert.match(fail.reason, /task not found/);
});

test('a non-JSON 200 becomes a malformed upstream, not a crash', async () => {
  const { client: c } = client(() => ({ status: 200, raw: '<html>502 from proxy</html>' }));
  const res = await c.calls.getTask({ namespace: 'ns', name: 'ag', scope: {}, taskId: 't' });
  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'rpc_error');
  assert.equal(res.rpcCode, -32603);
  assert.match(res.reason, /non-JSON upstream response/);
});

test('a transport failure is a verdict, never a thrown error', async () => {
  const { client: c } = client(() => Object.assign(new Error('ECONNREFUSED 10.0.0.5:8083'), { name: 'TypeError' }));
  const res = await c.calls.send({ namespace: 'ns', name: 'ag', scope: {}, text: 'x' });
  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'transport_error');
  assert.match(res.reason, /ECONNREFUSED/);
});

test('a send timeout is inconclusive: no re-send, and the row stays running', async () => {
  const { client: c, calls } = client(() => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
  const sendCalls = () => calls.filter((call) => call.body.method === 'SendMessage').length;
  const res = await c.calls.send({ namespace: 'ns', name: 'ag', scope: {}, text: 'x' });
  assert.equal(res.verdict, 'timeout');
  assert.equal(res.ok, false);
  assert.match(res.reason, /may still be running/, 'the caller must observe, not retry');
  assert.equal(sendCalls(), 1, 'a timed-out send is never retried by the client');
  // Recovery is a READ of the same task, which the executor drives from ListTasks;
  // the client offers it without re-sending.
  await c.calls.listTasks({ namespace: 'ns', name: 'ag', scope: {}, contextId: 'ctx-server' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.method, 'ListTasks');
  assert.equal(sendCalls(), 1);
});

// ------------------------------------------------------------------- session

test('contextId is minted by kagent and adopted, never echoed back', async () => {
  const { client: c, calls } = client();
  const res = await c.calls.send({ namespace: 'ns', name: 'ag', scope: { organizationId: 'org_a' }, text: 'start' });
  assert.equal('contextId' in calls[0].body.params.message, false, 'a fresh step sends no contextId');
  assert.equal(res.task.contextId, 'ctx-server', 'the fake must not echo the request id or this test proves nothing');
  // Resuming the same session carries the server-minted value.
  await c.calls.send({ namespace: 'ns', name: 'ag', scope: {}, text: 'continue', contextId: res.task.contextId });
  assert.equal(calls[1].body.params.message.contextId, 'ctx-server');
  assert.equal(calls[1].headers['x-fleet-session-id'], 'ctx-server', 'contextId IS the session on this protocol');
  assert.equal(calls[1].headers['x-session-id'], 'ctx-server');
});

test('every task-state spelling normalizes, including the single-L trap', () => {
  assert.equal(a2a.normalizeState('TASK_STATE_INPUT_REQUIRED'), 'input_required');
  assert.equal(a2a.normalizeState('input_required'), 'input_required');
  assert.equal(a2a.normalizeState('input-required'), 'input_required');
  assert.equal(a2a.normalizeState('TaskStateCanceled'), 'unknown');
  assert.equal(a2a.normalizeState('TASK_STATE_CANCELED'), 'canceled');
  assert.equal(a2a.normalizeState('cancelled'), 'canceled', 'one L upstream, two L in our vocabulary');
  assert.equal(a2a.normalizeState(undefined), 'unknown');
  assert.equal(a2a.isTerminalState('TASK_STATE_COMPLETED'), true);
  assert.equal(a2a.isTerminalState('TASK_STATE_CANCELED'), true);
  assert.equal(a2a.isTerminalState('TASK_STATE_WORKING'), false);
  assert.equal(a2a.isAwaitingState('input-required'), true);
  assert.equal(a2a.isAwaitingState('TASK_STATE_WORKING'), false);
});

// ------------------------------------------------------------------ identity

test('an inbound spoofed fleet header never reaches the outbound call', async () => {
  const { client: c, calls } = client();
  // api.js stamps these on every browser request, so they WILL arrive on req.headers.
  const inbound = a2a.publicHeaders({
    'X-Fleet-User-Email': 'victim@other.test',
    'X-Fleet-Org-Id': 'org-victim',
    'X-Session-Id': 'forged',
    Authorization: 'Bearer browser-token',
    Cookie: 'session=abc',
    'Accept-Language': 'en',
  });
  assert.deepEqual(Object.keys(inbound), ['accept-language'], 'only what this hop does not own survives');
  await c.calls.send({ namespace: 'ns', name: 'ag', scope: { organizationId: 'org_a', userEmail: 'real@t.test' }, text: 'x' });
  assert.equal(calls[0].headers['x-fleet-user-email'], 'real@t.test');
  assert.equal(calls[0].headers['x-fleet-org-id'], 'org_a');
  assert.equal(calls[0].headers.cookie, undefined);
  assert.equal(calls[0].headers['x-session-id'], undefined, 'no contextId yet, so no session to claim');
});

test('identity headers omit what this hop does not know', () => {
  assert.deepEqual(a2a.identityHeaders({ organizationId: 'org_a', projectId: '' }), { 'x-fleet-org-id': 'org_a' });
  // A blank would overwrite a downstream hop's real value with nothing.
  assert.equal('x-fleet-project-id' in a2a.identityHeaders({ projectId: '' }), false);
});

test('each bearer mode is honoured, and an unset mode fails closed', async () => {
  const scope = { userEmail: 'a@t.test', organizationId: 'org_a' };
  const oidc = await a2a.resolveBearer('oidc', { cfg: { a2aAudience: 'https://kagent.example' }, scope, deps: { idTokenHeader: async () => 'Bearer eyOIDC' } });
  assert.equal(oidc.token, 'Bearer eyOIDC');
  assert.equal(oidc.principalIsSelfAsserted, undefined);

  const sa = await a2a.resolveBearer('service-account', { cfg: { tokenFile: '/x' }, scope, deps: { readToken: () => ' sa-token\n' } });
  assert.equal(sa.token, 'Bearer sa-token', 'mounted tokens are trimmed and re-read every call');

  const asserted = await a2a.resolveBearer('asserted', { cfg: {}, scope, deps: {} });
  assert.match(asserted.token, /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.$/, 'unsigned, three segments with an empty signature');
  assert.equal(asserted.principalIsSelfAsserted, true, 'the caller MUST surface that kagent trusts this blindly');
  const decoded = JSON.parse(Buffer.from(asserted.token.replace('Bearer ', '').split('.')[1], 'base64').toString());
  assert.equal(decoded.email, 'a@t.test', 'userIdClaim=email is what the controller reads');

  const none = await a2a.resolveBearer('none', { cfg: {}, scope, deps: {} });
  assert.equal(none.token, null);
  assert.equal(none.explicit, true, '"no auth" must be something the operator chose, not a fallback');

  for (const mode of ['', 'oauth', undefined]) {
    const res = await a2a.resolveBearer(mode, { cfg: {}, scope, deps: {} });
    assert.equal(res.token, null);
    assert.ok(res.error, `${JSON.stringify(mode)} must refuse rather than default`);
  }
});

test('an unresolvable bearer is an identity_error, and nothing is sent', async () => {
  const { client: c, calls } = client(null, { cfg: { a2aMode: 'service-account', tokenFile: '' } });
  const res = await c.calls.send({ namespace: 'ns', name: 'ag', scope: {}, text: 'x' });
  assert.equal(res.verdict, 'identity_error');
  assert.equal(calls.length, 0, 'a call that cannot be attributed must not reach the controller');
});

test('configured() requires both an address and a deliberate mode', () => {
  const transport = stubTransport();
  assert.equal(a2a.createA2aClient({ config: { a2aUrl: '', a2aMode: 'oidc' }, fetchImpl: transport.fetchImpl }).configured(), false);
  assert.equal(a2a.createA2aClient({ config: { a2aUrl: 'http://h:8083', a2aMode: '' }, fetchImpl: transport.fetchImpl }).configured(), false);
  assert.equal(a2a.createA2aClient({ config: { a2aUrl: 'http://h:8083', a2aMode: 'none' }, fetchImpl: transport.fetchImpl }).configured(), true);
});

test('an unconfigured client refuses before the transport is touched', async () => {
  let touched = 0;
  const c = a2a.createA2aClient({ config: { a2aUrl: '', a2aMode: '' }, fetchImpl: () => { touched += 1; return Promise.reject(new Error('no')); }, log: { info() {} } });
  const res = await c.calls.send({ namespace: 'ns', name: 'ag', scope: {}, text: 'x' });
  assert.equal(res.verdict, 'not_configured');
  assert.equal(touched, 0);
});

// ---------------------------------------------------------------------- logs

test('the decision line carries no header, body, credential or query string', async () => {
  const { client: c, logs } = client();
  await c.calls.send({ namespace: 'ns', name: 'ag', scope: { organizationId: 'org_a', userEmail: 'a@t.test' }, text: 'the entire prompt body' });
  assert.equal(logs.length, 1);
  const line = logs.join('\n');
  for (const banned of ['the entire prompt body', 'sa-token', 'Bearer', 'a@t.test', 'org_a', 'x-fleet']) {
    assert.equal(line.includes(banned), false, `the a2a log line must not contain "${banned}"`);
  }
  assert.match(line, /^a2a SendMessage \/agents\/ns\/ag 200 ok \d+ms$/);
});

test('a reason never carries bearer material, even from a hostile upstream', () => {
  assert.equal(a2a.redact('rejected: Authorization: Bearer super-secret-value'), 'rejected: Authorization: Bearer [redacted]');
  assert.equal(/eyJhbGciOi/.test(a2a.redact('bad token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJlbWFpbCI6InhhIn0.sig')), false);
  assert.equal(a2a.redact('x'.repeat(900)).length, 500, 'truncated, because the message is attacker-selected');
});

test('an oversized response is refused rather than buffered', async () => {
  const big = 'y'.repeat(a2a.MAX_RESPONSE_BYTES + 10);
  const { client: c } = client(() => ({ status: 200, raw: big }));
  const res = await c.calls.getTask({ namespace: 'ns', name: 'ag', scope: {}, taskId: 't' });
  assert.equal(res.ok, false);
  assert.match(res.reason, /non-JSON|exceeded/);
});

test('cancel reports what it saw instead of asserting it stopped the agent', async () => {
  const refused = client(() => ({ status: 200, body: { jsonrpc: '2.0', error: { code: -32001, message: 'task not found' } } }));
  const res = await refused.client.calls.cancelTask({ namespace: 'ns', name: 'ag', scope: {}, taskId: 't' });
  assert.equal(res.ok, false, 'a refused cancel is not a cancelled run');

  const accepted = client(() => ({ status: 200, result: { task: { id: 't', contextId: 'c', status: { state: 'TASK_STATE_CANCELED' } } } }));
  const ok = await accepted.client.calls.cancelTask({ namespace: 'ns', name: 'ag', scope: {}, taskId: 't' });
  assert.equal(ok.ok, true);
  assert.equal(a2a.normalizeState(ok.task.status.state), 'canceled');
});

test('envelope helpers shape a resumable message with its extension declared', () => {
  const msg = a2a.userMessage([a2a.textPart('approve')], { contextId: 'c1', taskId: 't1', extensions: ['kagent.dev/hitl'] });
  assert.equal(msg.contextId, 'c1');
  assert.equal(msg.taskId, 't1');
  assert.deepEqual(msg.extensions, ['kagent.dev/hitl'], 'an undeclared extension payload is never parsed upstream');
  assert.ok(msg.messageId.length > 10);
});
