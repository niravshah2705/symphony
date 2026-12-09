'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  HttpError, fetchJson, isUnreachable, isMissing, describeError,
} = require('./http');

const HOST = 'http://litellm.fleet-system.svc.cluster.local:4000';

function stubFetch(t, handler) {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    seen.push({ url: String(url), opts });
    return handler(url, opts);
  };
  t.after(() => { globalThis.fetch = original; });
  return seen;
}

function reply(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
  };
}

test('a JSON body is parsed and an empty 2xx answers an object, not a throw', async (t) => {
  stubFetch(t, async (url) => (String(url).endsWith('/team/list') ? reply(200, { teams: [] }) : reply(204, '')));
  assert.deepEqual(await fetchJson(`${HOST}/team/list`), { teams: [] });
  assert.deepEqual(await fetchJson(`${HOST}/no-content`), {});
});

// The deliberate departure from the control plane's client (fleet-local/apps/control-plane/src/
// clients/http.ts): this string is repeated on every decision line, so it carries the endpoint
// path only — never the in-cluster Service address a pod has no reason to publish.
test('an error names the endpoint path, never the host', async (t) => {
  stubFetch(t, async () => reply(503, 'upstream exploded'));
  const err = await fetchJson(`${HOST}/key/list?team_id=t1`).catch((e) => e);
  assert.ok(err instanceof HttpError);
  assert.equal(err.message, '/key/list -> 503');
  assert.equal(err.message.includes('fleet-system'), false);
  assert.equal(err.message.includes('team_id'), false);
  assert.equal(err.status, 503);
  assert.equal(err.path, '/key/list');
  assert.equal(err.body, 'upstream exploded');
});

test('the response body on the error is bounded', async (t) => {
  stubFetch(t, async () => reply(400, 'x'.repeat(5000)));
  const err = await fetchJson(`${HOST}/team/block`).catch((e) => e);
  assert.equal(err.body.length, 400);
});

test('a body implies POST, its absence implies GET, and an explicit method wins', async (t) => {
  const seen = stubFetch(t, async () => reply(200, {}));
  await fetchJson(`${HOST}/team/block`, { body: { team_id: 't1' } });
  await fetchJson(`${HOST}/team/list`);
  await fetchJson(`${HOST}/team/list`, { method: 'DELETE' });
  assert.equal(seen[0].opts.method, 'POST');
  assert.equal(JSON.parse(seen[0].opts.body).team_id, 't1');
  assert.equal(seen[0].opts.headers['content-type'], 'application/json');
  assert.equal(seen[1].opts.method, 'GET');
  assert.equal(seen[1].opts.body, undefined);
  assert.equal(seen[1].opts.headers['content-type'], undefined);
  assert.equal(seen[2].opts.method, 'DELETE');
});

test('caller headers survive, including the bearer the two clients add', async (t) => {
  const seen = stubFetch(t, async () => reply(200, {}));
  await fetchJson(`${HOST}/team/list`, { headers: { authorization: 'Bearer sk-x' } });
  assert.equal(seen[0].opts.headers.authorization, 'Bearer sk-x');
});

// A dead credential must never read as an absent thing: 401/403 are the operator's problem, not the
// fleet's answer about which teams exist.
test('unreachable covers auth, rate limit, and 5xx — the states where silence is wrong', () => {
  for (const status of [401, 403, 429, 500, 502, 503, 504]) {
    assert.equal(isUnreachable(new HttpError(status, '/p', 'no')), true, String(status));
  }
  for (const status of [400, 404, 409]) {
    assert.equal(isUnreachable(new HttpError(status, '/p', 'no')), false, String(status));
  }
});

test('transport failures are unreachable, including the timeout abort', () => {
  const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4000'), { code: 'ECONNREFUSED' });
  assert.equal(isUnreachable(abort), true);
  assert.equal(isUnreachable(refused), true);
  assert.equal(isUnreachable(new Error('something else')), false);
});

test('a timeout really aborts the request instead of hanging the pass', async (t) => {
  stubFetch(t, (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  const started = Date.now();
  const err = await fetchJson(`${HOST}/team/list`, { timeoutMs: 40 }).catch((e) => e);
  assert.equal(isUnreachable(err), true);
  assert.ok(Date.now() - started < 2000);
});

// The opposite direction of the same rule: 404 and a "does not exist" body are an answer, so an
// unreachable upstream must be classified first or a 503 naming a missing team would read as gone.
test('missing answers the question; unreachable refused to', () => {
  assert.equal(isMissing(new HttpError(404, '/team/info', 'no such team')), true);
  assert.equal(isMissing(new HttpError(400, '/key/block', 'invalid key')), true);
  assert.equal(isMissing(new HttpError(503, '/team/info', 'team not found in cache')), false);
  assert.equal(isMissing(new HttpError(500, '/team/info', 'boom')), false);
  assert.equal(isMissing(new Error('network down')), false);
});

test('describeError keeps the three-word vocabulary the log lines depend on', () => {
  assert.deepEqual(describeError(new HttpError(503, '/v1/wallets', 'x')), { reason: 'unreachable', status: 503, path: '/v1/wallets' });
  assert.deepEqual(describeError(new HttpError(400, '/team/block', 'x')), { reason: 'rejected', status: 400, path: '/team/block' });
  assert.deepEqual(describeError(new Error('weird')), { reason: 'failed', name: 'Error' });
});
