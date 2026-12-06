'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listen } = require('./test-http');
const {
  createKeysRouter,
  getOpenrouterStatus,
  rotateOpenrouter,
  OPENROUTER_STATUS_PATH,
  OPENROUTER_ROTATE_PATH,
} = require('./keys');

const SECRET = 'sk-or-v1-super-secret-material-abcdef';
const MASKED = {
  provider: 'openrouter',
  configured: true,
  source: 'common',
  versionName: 'projects/p/secrets/archagentix--common--openrouter-key/versions/7',
  createdAt: '2026-12-01T10:00:00Z',
  last4: 'cdef',
};

test('status read maps a non-200 upstream to a 502', async () => {
  const deps = { settingsUrl: 'https://settings.example', s2s: async () => ({ status: 404, data: null }) };
  await assert.rejects(getOpenrouterStatus(deps), (err) => err.status === 502 && err.code === 'upstream_error');
});

test('rotate validates the pasted value locally and forwards CAS + masked result only', async () => {
  const calls = [];
  const deps = {
    settingsUrl: 'https://settings.example',
    s2s: async (base, path, opts = {}) => {
      calls.push({ base, path, method: opts.method || 'GET', body: opts.body });
      return { status: 200, data: MASKED };
    },
  };
  await assert.rejects(rotateOpenrouter(deps, { value: 'short' }), (e) => e.status === 400);
  await assert.rejects(rotateOpenrouter(deps, { value: `sk-or-v1-ok\nSECOND LINE` }), (e) => e.status === 400);

  const out = await rotateOpenrouter(deps, { value: `  ${SECRET}  `, expectedVersionName: 'versions/6' });
  assert.deepEqual(out, MASKED);
  assert.equal(JSON.stringify(out).includes(SECRET), false, 'the secret material never echoes back');
  assert.deepEqual(calls[0].body, { value: SECRET, expectedVersionName: 'versions/6' });
  assert.equal(calls[0].path, OPENROUTER_ROTATE_PATH);
  assert.equal(calls[0].method, 'PUT');
});

test('rotate surfaces the settings 409 verbatim as rotation_conflict', async () => {
  const deps = {
    settingsUrl: 'https://settings.example',
    s2s: async () => ({ status: 409, data: { error: 'stale' } }),
  };
  await assert.rejects(
    rotateOpenrouter(deps, { value: 'sk-or-v1-longenough', expectedVersionName: 'versions/5' }),
    (err) => err.status === 409 && err.code === 'rotation_conflict',
  );
});

test('keys router: GET composes masked status + deferred litellm; POST rotates', async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.admin = { email: 'admin@x.io' }; next(); });
  app.use('/api/admin/keys', createKeysRouter({
    settingsUrl: 'https://settings.example',
    s2s: async (_base, path, opts = {}) => {
      if (path === OPENROUTER_STATUS_PATH && !opts.method) return { status: 200, data: MASKED };
      if (path === OPENROUTER_ROTATE_PATH && opts.method === 'PUT') return { status: 200, data: MASKED };
      return { status: 500, data: null };
    },
  }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message, code: err.code }));

  const server = await listen(app);
  try {
    const list = await (await fetch(`${server.url}/api/admin/keys`)).json();
    assert.deepEqual(list.openrouter, MASKED);
    assert.equal(list.openrouterError, null);
    assert.equal(list.litellm.rotation, 'deferred');

    const rot = await fetch(`${server.url}/api/admin/keys/openrouter/rotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: SECRET, expectedVersionName: 'versions/7' }),
    });
    const rotBody = await rot.json();
    assert.equal(rot.status, 200);
    assert.ok(!JSON.stringify(rotBody).includes(SECRET));
    assert.equal(rotBody.last4, 'cdef');
  } finally {
    await server.close();
  }
});

test('keys router GET degrades a failing status read instead of failing the panel', async () => {
  const app = express();
  app.use('/api/admin/keys', createKeysRouter({
    settingsUrl: 'https://settings.example',
    s2s: async () => ({ status: 503, data: null }),
  }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message, code: err.code }));
  const server = await listen(app);
  try {
    const res = await fetch(`${server.url}/api/admin/keys`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.openrouter, null);
    assert.ok(body.openrouterError.code);
    assert.equal(body.litellm.rotation, 'deferred');
  } finally {
    await server.close();
  }
});
