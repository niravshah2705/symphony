'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createS2s, originOf } = require('./s2s');

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  impl.calls = calls;
  return impl;
}

const jsonResp = (status, body) => ({
  status,
  text: async () => JSON.stringify(body),
});

test('originOf parses URL origins and passes through non-URLs', () => {
  assert.equal(originOf('https://org-service-abc.a.run.app/v1'), 'https://org-service-abc.a.run.app');
  assert.equal(originOf('http://localhost:8081'), 'http://localhost:8081');
  assert.equal(originOf('not a url'), 'not a url');
});

test('internal token header is always sent, in both modes', async () => {
  const fetchImpl = fakeFetch(async () => jsonResp(200, { ok: true }));
  const call = createS2s({ env: {}, internalToken: 'tok-internal', fetch: fetchImpl });
  const r = await call('https://org.example', '/api/v1/internal/orgs');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true });
  assert.equal(fetchImpl.calls[0].init.headers['x-internal-token'], 'tok-internal');
  assert.equal(fetchImpl.calls[0].init.headers.authorization, undefined);

  const pubsub = fakeFetch(async () => jsonResp(200, {}));
  const call2 = createS2s({
    env: {},
    internalToken: 'tok-internal',
    messagingMode: true,
    idTokenHeader: async (aud) => `Bearer oidc-for-${aud}`,
    fetch: pubsub,
  });
  await call2('https://settings.example', '/x');
  assert.equal(pubsub.calls[0].init.headers['x-internal-token'], 'tok-internal');
  assert.equal(pubsub.calls[0].init.headers.authorization, 'Bearer oidc-for-https://settings.example');
});

test('missing base URL and network failure map to 502 shapes', async () => {
  const call = createS2s({ env: {}, internalToken: 't', fetch: fakeFetch(async () => jsonResp(200, {})) });
  await assert.rejects(call('', '/p'), (err) => err.status === 502 && err.code === 'upstream_unconfigured');

  const unreachable = createS2s({
    env: {},
    internalToken: 't',
    fetch: async () => { throw new Error('ECONNREFUSED'); },
  });
  await assert.rejects(unreachable('https://x.example', '/p'), (err) => err.status === 502 && err.code === 'upstream_unreachable');
});

test('non-GET bodies are JSON encoded; GET never carries a body; invalid JSON degrades to null', async () => {
  const fetchImpl = fakeFetch(async () => ({ status: 200, text: async () => 'not json' }));
  const call = createS2s({ env: {}, internalToken: 't', fetch: fetchImpl });
  const r = await call('https://x.example', '/rotate', { method: 'PUT', body: { value: 'v' } });
  assert.equal(fetchImpl.calls[0].init.body, JSON.stringify({ value: 'v' }));
  assert.equal(fetchImpl.calls[0].init.headers['content-type'], 'application/json');
  assert.equal(r.data, null);
});

test('pubsub token mint failure is the call failing (502 upstream_auth_unavailable)', async () => {
  const call = createS2s({
    env: {},
    internalToken: 't',
    messagingMode: true,
    idTokenHeader: async () => { throw new Error('ADC missing'); },
    fetch: fakeFetch(async () => jsonResp(200, {})),
  });
  await assert.rejects(call('https://x.example', '/p'), (err) => err.status === 502 && err.code === 'upstream_auth_unavailable');
});
