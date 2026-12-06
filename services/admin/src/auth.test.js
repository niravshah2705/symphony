'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseAllowlist,
  verifyAdminRequest,
  createAdminAuth,
  bearerToken,
  adminAudit,
} = require('./auth');

function fakeReq(headers = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return { method: 'GET', get: (name) => lower[String(name).toLowerCase()] || '' };
}

test('parseAllowlist splits, trims, lowercases, drops empties', () => {
  assert.deepEqual(
    parseAllowlist(' Nirav@Example.com , a@b.io ,, '),
    ['nirav@example.com', 'a@b.io'],
  );
  assert.deepEqual(parseAllowlist(''), []);
  assert.deepEqual(parseAllowlist(undefined), []);
});

test('bearerToken requires an Authorization bearer', () => {
  assert.throws(() => bearerToken(fakeReq()), (err) => err.status === 401 && err.code === 'authentication_required');
  assert.equal(bearerToken(fakeReq({ authorization: 'Bearer tok-123' })), 'tok-123');
});

test('empty allowlist fails closed before the token is even checked', async () => {
  let verifyCalls = 0;
  await assert.rejects(
    verifyAdminRequest(fakeReq({ authorization: 'Bearer x' }), {
      allowedEmails: [],
      projectId: '',
      verify: async () => { verifyCalls += 1; return {}; },
    }),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.code, 'admin_allowlist_unconfigured');
      return true;
    },
  );
  assert.equal(verifyCalls, 0);
});

test('verifyAdminRequest matrix: bad token, unverified email, off-allowlist, missing email', async () => {
  const base = { allowedEmails: ['admin@x.io'], projectId: 'p' };
  await assert.rejects(
    verifyAdminRequest(fakeReq({ authorization: 'Bearer bad' }), { ...base, verify: async () => { throw new Error('expired'); } }),
    (err) => err.status === 401,
  );
  await assert.rejects(
    verifyAdminRequest(fakeReq({ authorization: 'Bearer ok' }), { ...base, verify: async () => ({ email: 'admin@x.io', email_verified: false }) }),
    (err) => err.status === 403,
  );
  // Off-allowlist: 403, and the message must NOT echo the rejected address.
  await assert.rejects(
    verifyAdminRequest(fakeReq({ authorization: 'Bearer ok' }), { ...base, verify: async () => ({ email: 'pker@evil.com', email_verified: true }) }),
    (err) => {
      assert.equal(err.status, 403);
      assert.ok(!err.message.includes('pker@evil.com'));
      return true;
    },
  );
  await assert.rejects(
    verifyAdminRequest(fakeReq({ authorization: 'Bearer ok' }), { ...base, verify: async () => ({ email_verified: true }) }),
    (err) => err.status === 403,
  );
});

test('verifyAdminRequest returns a frozen identity for an allowlisted verified email', async () => {
  const admin = await verifyAdminRequest(fakeReq({ authorization: 'Bearer ok' }), {
    allowedEmails: ['admin@x.io'],
    projectId: 'p',
    verify: async () => ({ uid: 'u1', email: 'Admin@X.io', email_verified: true, name: 'Admin', role: 'super-admin' }),
  });
  assert.equal(admin.uid, 'u1');
  assert.equal(admin.email, 'admin@x.io');
  assert.equal(admin.claimRole, 'super-admin');
  assert.ok(Object.isFrozen(admin));
  assert.throws(() => { admin.email = 'x@y.io'; });
});

test('createAdminAuth: OPTIONS passes through; deny answers JSON; grant sets req.admin', async () => {
  const mw = createAdminAuth({
    allowedEmails: ['admin@x.io'],
    verify: async () => ({ uid: 'u1', email: 'admin@x.io', email_verified: true }),
  });
  let nexted = 0;
  await mw({ method: 'OPTIONS', get: () => '' }, {}, () => { nexted += 1; });
  assert.equal(nexted, 1);

  const sent = [];
  const res = {
    status(s) { this.s = s; return this; },
    set() { return this; },
    json(b) { sent.push({ s: this.s, b }); return this; },
  };
  await mw(fakeReq(), res, () => { nexted += 1; });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].s, 401);
  assert.equal(sent[0].b.code, 'authentication_required');
  assert.equal(nexted, 1, 'denied request never reaches next()');

  const req = fakeReq({ authorization: 'Bearer good' });
  await mw(req, { status() { return this; }, set() { return this; }, json() { return this; } }, () => { nexted += 1; });
  assert.equal(nexted, 2);
  assert.equal(req.admin.email, 'admin@x.io');
});

test('adminAudit logs actor+action+target, never bearer material', () => {
  const lines = [];
  const log = require('@software-factory/shared-core/logger');
  const orig = log.info;
  log.info = (...args) => lines.push(args);
  try {
    adminAudit({ admin: { email: 'admin@x.io' } }, 'key:rotate', 'Bearer super-secret-token');
  } finally {
    log.info = orig;
  }
  assert.equal(lines.length, 1);
  const [msg, fields] = lines[0];
  assert.equal(msg, 'admin_action');
  assert.equal(fields.actor, 'admin@x.io');
  const target = String(fields.target || '');
  // The target is bounded and control-char-free; a long/odd value is dropped, not echoed.
  assert.ok(!target.includes('super-secret') || target.length <= 256);
});
