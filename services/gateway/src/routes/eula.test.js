'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const express = require('express');

const eulaRoutes = require('./eula');

/**
 * The router with the auth middleware standing in for `createAuthenticationMiddleware`
 * — the gates inside ./eula.js read `req.auth`, so that is the whole contract. Only
 * the refusals that happen BEFORE any store write are exercised here: a recorded
 * decision is `services/gateway/src/eula.test.js`'s ground, and this app would
 * otherwise persist into the developer's data/store.json.
 */
function buildApp(identity) {
  const state = { identity };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = state.identity;
    next();
  });
  app.use('/api/eula', eulaRoutes);
  return { app, state };
}

async function start(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function postJson(base, path, body) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

test('a decision that is not accepted or rejected is refused', async () => {
  const { app } = buildApp({ authenticated: true, mode: 'firebase', user: { sub: 'firebase|one' } });
  const { server, url } = await start(app);
  try {
    const missing = await postJson(url, '/api/eula', {});
    assert.equal(missing.status, 400);
    const unrelated = await postJson(url, '/api/eula', { decision: 'maybe', version: '9.9.9' });
    assert.equal(unrelated.status, 400);
    assert.match(unrelated.body.error, /decision must be/);
  } finally {
    server.close();
  }
});

test('an identity with no stable user id is refused instead of sharing an empty record key', async () => {
  // The key is derived from the verified token, never the body. A token that named
  // nobody would otherwise write users[""] — an acceptance any keyless caller inherits.
  const { app } = buildApp({ authenticated: true, mode: 'firebase', user: {}, eulaUnaccepted: true });
  const { server, url } = await start(app);
  try {
    const response = await postJson(url, '/api/eula', { decision: 'accepted' });
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'EULA_IDENTITY_UNAVAILABLE');
  } finally {
    server.close();
  }
});

test('GET answers a keyless caller as not accepted', async () => {
  const { app } = buildApp({ authenticated: true, mode: 'firebase', user: {} });
  const { server, url } = await start(app);
  try {
    const response = await fetch(`${url}/api/eula`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.accepted, false);
    assert.equal(body.status, null);
  } finally {
    server.close();
  }
});
