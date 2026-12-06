'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listen } = require('./test-http');
const {
  toAdminUser,
  listUsersPage,
  setUserDisabled,
  createUsersRouter,
} = require('./users');

function fakeAuth(users, calls) {
  return {
    async listUsers({ maxResults, pageToken }) {
      calls.list.push({ maxResults, pageToken });
      const start = pageToken ? Number(pageToken) : 0;
      return {
        users: users.slice(start, start + maxResults),
        pageToken: start + maxResults < users.length ? String(start + maxResults) : undefined,
      };
    },
    async updateUser(uid, props) {
      calls.update.push({ uid, ...props });
    },
  };
}

test('toAdminUser projects only the safe fields', () => {
  const u = toAdminUser({
    uid: 'u1',
    email: 'a@b.io',
    emailVerified: true,
    displayName: 'A B',
    disabled: false,
    providerData: [{ providerId: 'google.com' }, {}],
    userMetadata: { creationTime: '2026-01-01T00:00:00Z', lastSignInTime: '2026-02-01T00:00:00Z' },
    passwordHash: 'SHOULD-NEVER-LEAK',
    customClaims: { secret: true },
  });
  assert.deepEqual(Object.keys(u).sort(), [
    'createdAt', 'disabled', 'displayName', 'email', 'emailVerified', 'lastSignIn', 'photoURL', 'providers', 'uid',
  ]);
  assert.deepEqual(u.providers, ['google.com']);
  const text = JSON.stringify(u);
  assert.ok(!text.includes('SHOULD-NEVER-LEAK'));
  assert.ok(!text.includes('customClaims'));
});

test('listUsersPage follows the pageToken contract', async () => {
  // 201 users against the fixed PAGE_SIZE of 200: exactly one overflow page.
  const users = Array.from({ length: 201 }, (_, i) => ({ uid: `u${i}`, email: `u${i}@x.io` }));
  const calls = { list: [], update: [] };
  const page1 = await listUsersPage(fakeAuth(users, calls), {});
  assert.equal(page1.users.length, 200);
  assert.equal(page1.nextPageToken, '200');
  const page2 = await listUsersPage(fakeAuth(users, calls), { pageToken: '200' });
  assert.deepEqual(page2.users.map((u) => u.uid), ['u200']);
  assert.equal(page2.nextPageToken, null);
});

test('setUserDisabled guards shape and self-lockout', async () => {
  const calls = { list: [], update: [] };
  const auth = fakeAuth([], calls);
  await assert.rejects(setUserDisabled(auth, { uid: '   ', disabled: true }), (e) => e.status === 400);
  await assert.rejects(setUserDisabled(auth, { uid: 'x'.repeat(129), disabled: true }), (e) => e.status === 400);
  await assert.rejects(
    setUserDisabled(auth, { uid: 'me', disabled: true, actorUid: 'me' }),
    (e) => e.status === 403 && e.code === 'self_disable_refused',
  );
  assert.equal(calls.update.length, 0);
  const r = await setUserDisabled(auth, { uid: 'me', disabled: false, actorUid: 'me' });
  assert.deepEqual(r, { uid: 'me', disabled: false });
});

test('users router: list, disable, enable, with audit', async () => {
  const calls = { list: [], update: [] };
  const audits = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.admin = { uid: 'admin-1', email: 'admin@x.io' }; next(); });
  app.use('/api/admin/users', createUsersRouter({
    getAuth: () => fakeAuth([{ uid: 'u9', email: 'u9@x.io', disabled: false }], calls),
    audit: (req, action, target) => audits.push({ action, target }),
  }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message, code: err.code }));

  const server = await listen(app);
  try {
    const list = await (await fetch(`${server.url}/api/admin/users`)).json();
    assert.equal(list.users[0].uid, 'u9');

    const off = await fetch(`${server.url}/api/admin/users/u9/disable`, { method: 'POST' });
    assert.deepEqual(await off.json(), { uid: 'u9', disabled: true });

    const self = await fetch(`${server.url}/api/admin/users/admin-1/disable`, { method: 'POST' });
    assert.equal(self.status, 403);
    assert.equal((await self.json()).code, 'self_disable_refused');

    await fetch(`${server.url}/api/admin/users/u9/enable`, { method: 'POST' });
    assert.deepEqual(calls.update.map((c) => c.disabled), [true, false]);
    assert.deepEqual(audits, [
      { action: 'user:disable', target: 'u9' },
      { action: 'user:enable', target: 'u9' },
    ]);
  } finally {
    await server.close();
  }
});
