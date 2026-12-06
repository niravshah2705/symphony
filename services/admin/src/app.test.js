'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminApp, publicFirebaseConfig } = require('./app');
const { listen } = require('./test-http');

function buildApp(overrides = {}) {
  return createAdminApp({
    env: {
      FIREBASE_PROJECT_ID: 'demo-project',
      FIREBASE_API_KEY: 'demo-web-key',
      ADMIN_UI_ORIGIN: 'https://admin.archagentix.com',
      ADMIN_ALLOWED_EMAILS: 'admin@x.io',
    },
    allowedEmails: ['admin@x.io'],
    verifyIdToken: async (token) => {
      if (token !== 'good-token') throw new Error('invalid');
      return { uid: 'u1', email: 'admin@x.io', email_verified: true };
    },
    s2s: async (_base, path) => {
      if (path.includes('/internal/orgs')) {
        return {
          status: 200,
          data: { data: [{ id: 'o1', name: 'One', is_default: true }], meta: { total: 1 } },
        };
      }
      return { status: 200, data: {} };
    },
    urls: { orgUrl: 'https://org.example', settingsUrl: 'https://settings.example', billingUrl: 'https://billing.example' },
    listOrganizations: async () => [{ id: 'o1', name: 'One', isDefault: true, substrateAtespace: '' }],
    getRecharge: async ({ orgId }) => ({ orgId, balanceCredits: 0 }),
    getAuth: () => ({
      async listUsers() { return { users: [], pageToken: undefined }; },
      async updateUser() {},
    }),
    countActors: async (orgs) => ({
      generatedAt: new Date(0).toISOString(),
      totals: { running: 0, orgsKnown: orgs.length, orgsUnknown: 0 },
      orgs: orgs.map((o) => ({ orgId: o.id, running: null, state: 'unknown', reason: 'no_atespace_binding' })),
    }),
    ...overrides,
  });
}

test('publicFirebaseConfig answers the non-secret web bootstrap or null', () => {
  assert.deepEqual(
    publicFirebaseConfig({ FIREBASE_PROJECT_ID: 'p', FIREBASE_API_KEY: 'k' }),
    { apiKey: 'k', authDomain: 'p.firebaseapp.com', projectId: 'p' },
  );
  assert.equal(publicFirebaseConfig({ FIREBASE_PROJECT_ID: 'p' }), null);
});

test('app boots: healthz and config are public, everything under /api/admin is gated', async () => {
  const server = await listen(buildApp());
  try {
    const health = await fetch(`${server.url}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).service, 'admin');

    const cfg = await fetch(`${server.url}/api/admin/config`);
    assert.equal(cfg.status, 200);
    assert.equal(cfg.headers.get('cache-control'), 'no-store');
    const body = await cfg.json();
    assert.equal(body.mode, 'firebase');
    assert.equal(body.firebase.projectId, 'demo-project');
    assert.equal(body.allowlistConfigured, true);
    // No upstream credentials in the bootstrap.
    assert.ok(!JSON.stringify(body).includes('INTERNAL'));

    const denied = await fetch(`${server.url}/api/admin/organizations`);
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).code, 'authentication_required');

    const badToken = await fetch(`${server.url}/api/admin/organizations`, {
      headers: { authorization: 'Bearer wrong' },
    });
    assert.equal(badToken.status, 401);
  } finally {
    await server.close();
  }
});

test('authenticated wiring: the four panels route through the injected deps', async () => {
  const server = await listen(buildApp());
  const auth = { authorization: 'Bearer good-token' };
  try {
    const orgs = await (await fetch(`${server.url}/api/admin/organizations`, { headers: auth })).json();
    assert.deepEqual(orgs.counts, { total: 1, default: 1, normal: 0 });

    const recharge = await (await fetch(`${server.url}/api/admin/organizations/o1/recharge`, { headers: auth })).json();
    assert.deepEqual(recharge, { orgId: 'o1', balanceCredits: 0 });

    const users = await (await fetch(`${server.url}/api/admin/users`, { headers: auth })).json();
    assert.deepEqual(users, { users: [], nextPageToken: null });

    const actors = await (await fetch(`${server.url}/api/admin/actors`, { headers: auth })).json();
    assert.equal(actors.orgs[0].orgId, 'o1');

    const missing = await fetch(`${server.url}/api/admin/nope`, { headers: auth });
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});

test('unconfigured firebase and empty allowlist are visible, not silent', async () => {
  const server = await listen(createAdminApp({
    env: { ADMIN_UI_ORIGIN: '', ADMIN_ALLOWED_EMAILS: '' },
    s2s: async () => ({ status: 200, data: {} }),
    urls: {},
  }));
  try {
    const cfg = await (await fetch(`${server.url}/api/admin/config`)).json();
    assert.equal(cfg.mode, 'unconfigured');
    assert.equal(cfg.firebase, null);
    assert.equal(cfg.allowlistConfigured, false);

    const denied = await fetch(`${server.url}/api/admin/users`, { headers: { authorization: 'Bearer anything' } });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, 'admin_allowlist_unconfigured');
  } finally {
    await server.close();
  }
});

test('CORS: the admin UI origin is reflected on API answers', async () => {
  const server = await listen(buildApp());
  try {
    const res = await fetch(`${server.url}/api/admin/config`, {
      headers: { origin: 'https://admin.archagentix.com' },
    });
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://admin.archagentix.com');
  } finally {
    await server.close();
  }
});
