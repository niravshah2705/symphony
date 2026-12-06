'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  eulaUserKey,
  isAcceptedRecord,
  resolveEulaStatus,
  createEulaGateMiddleware,
  requireEulaAccepted,
} = require('./eula');
const { PUBLIC_PERMISSIONS, ADMIN_PERMISSIONS } = require('@software-factory/shared-core/authz');

const VERSION = '1.0.0';

function req(auth, method = 'POST') {
  return { method, auth };
}
function responseRecorder() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[String(name).toLowerCase()] = value; return this; },
    json(body) { this.body = body; return this; },
  };
}
// A store stub: pre-load acceptance records keyed exactly as the gate keys them.
function readerFrom(records = {}) {
  return (key) => records[key] || null;
}

/* ----------------------------- key derivation ---------------------------- */

test('eulaUserKey: local key only when AUTH is disabled, never for an identity-less request', () => {
  assert.equal(eulaUserKey({ auth: { mode: 'disabled', user: null } }), 'user:__local__');
  // An auth-enabled caller with no verified identity has no key: reading the
  // record for it would credit someone else's acceptance to an anonymous caller.
  assert.equal(eulaUserKey({}), '');
  assert.equal(eulaUserKey({ auth: undefined }), '');
  assert.equal(eulaUserKey({ auth: { mode: 'firebase', user: null } }), '');
  assert.equal(eulaUserKey({ auth: { mode: 'firebase', user: {} } }), '');
});

test('eulaUserKey: firebase user keyed by uid, lowercased; email fallback', () => {
  assert.equal(eulaUserKey({ auth: { user: { sub: 'UID-1', email: 'a@b.com' } } }), 'user:uid-1');
  assert.equal(eulaUserKey({ auth: { user: { email: 'Op@UiPath.com' } } }), 'user:op@uipath.com');
});

test('eulaUserKey is derived from req.auth only — a body cannot spoof it', () => {
  // A body-supplied id must be ignored (the gate never reads req.body).
  const request = { method: 'POST', auth: { user: { sub: 'real' } }, body: { userId: 'attacker', key: 'user:admin' } };
  assert.equal(eulaUserKey(request), 'user:real');
});

/* ------------------------------ acceptance ------------------------------- */

test('isAcceptedRecord requires accepted status AND the current version', () => {
  assert.equal(isAcceptedRecord({ status: 'accepted', version: VERSION }, VERSION), true);
  assert.equal(isAcceptedRecord({ status: 'accepted', version: '0.9.0' }, VERSION), false); // stale version re-prompts
  assert.equal(isAcceptedRecord({ status: 'rejected', version: VERSION }, VERSION), false);
  assert.equal(isAcceptedRecord(null, VERSION), false);
});

test('resolveEulaStatus reports accepted for the caller with a current record', () => {
  const status = resolveEulaStatus(req({ user: { sub: 'u1' } }), {
    readUser: readerFrom({ 'user:u1': { status: 'accepted', version: VERSION, via: 'user', at: 'T' } }),
    version: VERSION,
  });
  assert.equal(status.accepted, true);
  assert.equal(status.key, 'user:u1');
  assert.equal(status.acceptedVersion, VERSION);
});

test('resolveEulaStatus reports not-accepted when the record is a rejection', () => {
  const status = resolveEulaStatus(req({ user: { sub: 'u1' } }), {
    readUser: readerFrom({ 'user:u1': { status: 'rejected', version: VERSION } }),
    version: VERSION,
  });
  assert.equal(status.accepted, false);
  assert.equal(status.status, 'rejected');
});

/* -------------------------------- gate ----------------------------------- */

test('resolveEulaStatus: no key means not accepted and the store is never read', () => {
  // Creditting an anonymous caller with the local record would be a bypass.
  const status = resolveEulaStatus(req({ mode: 'firebase', user: null }), {
    readUser: throwingReader(),
    version: VERSION,
  });
  assert.equal(status.key, null);
  assert.equal(status.accepted, false);
  assert.equal(status.status, null);
});

test('requireEulaAccepted calls next() when the caller has accepted', () => {
  const gate = requireEulaAccepted({ readUser: readerFrom({ 'user:u1': { status: 'accepted', version: VERSION } }), version: VERSION });
  const res = responseRecorder();
  let called = false;
  gate(req({ user: { sub: 'u1' } }), res, () => { called = true; });
  assert.equal(called, true);
  assert.equal(res.statusCode, 200);
});

test('requireEulaAccepted returns 403 EULA_REQUIRED when not accepted', () => {
  const gate = requireEulaAccepted({ readUser: readerFrom({}), version: VERSION });
  const res = responseRecorder();
  let called = false;
  gate(req({ user: { sub: 'u1' } }), res, () => { called = true; });
  assert.equal(called, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'EULA_REQUIRED');
  assert.equal(res.body.version, VERSION);
});

test('requireEulaAccepted 403s a stale-version acceptance (re-prompt on bump)', () => {
  const gate = requireEulaAccepted({ readUser: readerFrom({ 'user:u1': { status: 'accepted', version: '0.9.0' } }), version: VERSION });
  const res = responseRecorder();
  let called = false;
  gate(req({ user: { sub: 'u1' } }), res, () => { called = true; });
  assert.equal(called, false);
  assert.equal(res.statusCode, 403);
});

test('AUTH_MODE=disabled (local single operator) is treated as accepted', () => {
  // No stored record, yet resolveEulaStatus reports accepted and the gate opens.
  const request = { method: 'POST', auth: { mode: 'disabled', authenticated: true, user: null } };
  const status = resolveEulaStatus(request, { readUser: readerFrom({}), version: VERSION });
  assert.equal(status.accepted, true);
  assert.equal(status.via, 'local');
  const res = responseRecorder();
  let called = false;
  requireEulaAccepted({ readUser: readerFrom({}), version: VERSION })(request, res, () => { called = true; });
  assert.equal(called, true);
});

test('firebase mode still gates an un-accepted user (boundary of the disabled exemption)', () => {
  const request = { method: 'POST', auth: { mode: 'firebase', authenticated: true, user: { sub: 'u1' } } };
  const res = responseRecorder();
  let called = false;
  requireEulaAccepted({ readUser: readerFrom({}), version: VERSION })(request, res, () => { called = true; });
  assert.equal(called, false);
  assert.equal(res.statusCode, 403);
});

test('requireEulaAccepted never gates a CORS preflight', () => {
  const gate = requireEulaAccepted({ readUser: readerFrom({}), version: VERSION });
  const res = responseRecorder();
  let called = false;
  gate(req({ user: { sub: 'u1' } }, 'OPTIONS'), res, () => { called = true; });
  assert.equal(called, true);
});

test('requireEulaAccepted reports the version from the per-request verdict, not a second read', () => {
  // req.eula is what the gate middleware resolved; a route guard added above the
  // mount re-reads, so both paths must be exercised.
  let reads = 0;
  const gate = requireEulaAccepted({
    readUser: () => { reads += 1; return null; },
    version: VERSION,
  });
  const res = responseRecorder();
  const request = req({ user: { sub: 'u1' } });
  request.eula = { version: '9.9.9', accepted: false };
  let called = false;
  gate(request, res, () => { called = true; });
  assert.equal(called, false);
  assert.equal(reads, 0);
  assert.equal(res.body.version, '9.9.9');
});

test('requireEulaAccepted opens on a pre-resolved accepted verdict without re-reading the store', () => {
  let reads = 0;
  const res = responseRecorder();
  let called = false;
  requireEulaAccepted({ readUser: () => { reads += 1; return null; }, version: VERSION })(
    { method: 'POST', auth: { user: { sub: 'u1' } }, eula: { version: VERSION, accepted: true } },
    res,
    () => { called = true; },
  );
  assert.equal(called, true);
  assert.equal(reads, 0);
  assert.equal(res.statusCode, 200);
});

/* ------------------------- request gate middleware ------------------------ */

function throwingReader() {
  return () => { throw new Error('store must not be read'); };
}

test('gate: an anonymous caller passes through untouched and costs no store read', () => {
  const request = req({ mode: 'firebase', authenticated: false, role: 'public', user: null, permissions: PUBLIC_PERMISSIONS });
  const before = request.auth;
  const res = responseRecorder();
  let called = false;
  createEulaGateMiddleware({ readUser: throwingReader(), version: VERSION })(request, res, () => { called = true; });
  assert.equal(called, true);
  assert.equal(request.auth, before);
  assert.equal(request.eula, undefined);
});

test('gate: a CORS preflight passes through untouched', () => {
  const request = req({ mode: 'firebase', authenticated: true, role: 'member', user: { sub: 'u1' }, permissions: ADMIN_PERMISSIONS }, 'OPTIONS');
  const before = request.auth;
  let called = false;
  createEulaGateMiddleware({ readUser: throwingReader(), version: VERSION })(request, responseRecorder(), () => { called = true; });
  assert.equal(called, true);
  assert.equal(request.auth, before);
});

test('gate: an accepted caller keeps its role permissions', () => {
  const request = req({ mode: 'firebase', authenticated: true, role: 'admin', user: { sub: 'u1' }, permissions: ADMIN_PERMISSIONS });
  const res = responseRecorder();
  let called = false;
  createEulaGateMiddleware({
    readUser: readerFrom({ 'user:u1': { status: 'accepted', version: VERSION } }),
    version: VERSION,
  })(request, res, () => { called = true; });
  assert.equal(called, true);
  assert.equal(request.eula.accepted, true);
  assert.equal(request.auth.permissions, ADMIN_PERMISSIONS);
  assert.equal(request.auth.eulaUnaccepted, undefined);
  assert.equal(res.statusCode, 200);
});

test('gate: a declined caller is downgraded to the public surface, never denied or signed out', () => {
  const request = req({ mode: 'firebase', authenticated: true, role: 'admin', user: { sub: 'u1' }, permissions: ADMIN_PERMISSIONS });
  const res = responseRecorder();
  let called = false;
  createEulaGateMiddleware({ readUser: readerFrom({}), version: VERSION })(request, res, () => { called = true; });
  // next() — the request continues on the read-only surface rather than 401ing,
  // which the SPA would read as an expired session.
  assert.equal(called, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, null);
  assert.equal(request.auth.permissions, PUBLIC_PERMISSIONS);
  assert.equal(request.auth.eulaUnaccepted, true);
  // Identity half is deliberately preserved.
  assert.equal(request.auth.authenticated, true);
  assert.equal(request.auth.mode, 'firebase');
  assert.equal(request.auth.role, 'admin');
  assert.deepEqual(request.auth.user, { sub: 'u1' });
  assert.equal(request.eula.version, VERSION);
});

test('gate: an identity-less auth-enabled caller is downgraded, not credited with the local acceptance', () => {
  const request = req({ mode: 'firebase', authenticated: true, role: 'admin', user: null, permissions: ADMIN_PERMISSIONS });
  const res = responseRecorder();
  let called = false;
  createEulaGateMiddleware({ readUser: throwingReader(), version: VERSION })(request, res, () => { called = true; });
  assert.equal(called, true);
  assert.equal(request.eula.accepted, false);
  assert.equal(request.eula.key, null);
  assert.equal(request.auth.eulaUnaccepted, true);
});

test('gate: AUTH_MODE=disabled stays open', () => {
  const request = req({ mode: 'disabled', authenticated: true, role: 'admin', user: null, permissions: ADMIN_PERMISSIONS });
  const res = responseRecorder();
  let called = false;
  createEulaGateMiddleware({ readUser: throwingReader(), version: VERSION })(request, res, () => { called = true; });
  assert.equal(called, true);
  assert.equal(request.auth.permissions, ADMIN_PERMISSIONS);
  assert.equal(request.eula.via, 'local');
  assert.equal(res.statusCode, 200);
});

test('gate: a stale-version acceptance is re-prompted after a version bump', () => {
  const request = req({ mode: 'firebase', authenticated: true, role: 'member', user: { sub: 'u1' }, permissions: ADMIN_PERMISSIONS });
  createEulaGateMiddleware({
    readUser: readerFrom({ 'user:u1': { status: 'accepted', version: '0.9.0' } }),
    version: VERSION,
  })(request, responseRecorder(), () => {});
  assert.equal(request.auth.permissions, PUBLIC_PERMISSIONS);
  assert.equal(request.eula.accepted, false);
});
