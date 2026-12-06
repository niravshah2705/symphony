'use strict';

const { CONFIG } = require('@software-factory/shared-core/config');
const { PUBLIC_PERMISSIONS } = require('@software-factory/shared-core/authz');
const { getEulaUser } = require('@software-factory/shared-core/store');

/**
 * End User License Agreement acceptance gate.
 *
 * A signed-in user may not use the workspace until they accept the current EULA
 * version. The API — not the UI — is the trust boundary: `createEulaGateMiddleware`
 * narrows an unaccepted caller to `PUBLIC_PERMISSIONS` (the same read-only Agent
 * surface an anonymous visitor gets) and the guard factories in ./auth.js turn any
 * request that needs more into 403 EULA_REQUIRED. Declining is therefore not a way
 * in — it leaves exactly the surface a logged-out visitor has.
 *
 * `requireEulaAccepted` remains the explicit per-route gate for "actual work"
 * endpoints (task creation, business prepare, pipeline start, attachments) so a
 * route added without a permission guard still cannot do paid work.
 *
 * Acceptance keys on the person, never on their organisation: the store's
 * `eula.orgs` records are no longer consulted, because a colleague's acceptance
 * cannot be this caller's signature.
 */

/**
 * Stable per-user key for the acceptance record, derived ONLY from the verified
 * identity on `req.auth` (never from the request body). In AUTH_MODE=disabled
 * there is no user, so the single local operator shares one key. An auth-enabled
 * caller with no verified identity has NO key: reading the local record for such
 * a request would credit someone else's acceptance to an anonymous caller.
 * @param {{ auth?: { mode?: string, user?: { sub?: string, email?: string } } }} req
 * @returns {string} empty string when there is no identity to key on
 */
function eulaUserKey(req) {
  const auth = req && req.auth;
  const user = auth && auth.user;
  const id = user && (user.sub || user.email);
  if (id) return `user:${String(id).toLowerCase()}`;
  return auth && auth.mode === 'disabled' ? 'user:__local__' : '';
}

/** A record counts as accepted only when it accepted the CURRENT version. */
function isAcceptedRecord(record, version) {
  return Boolean(record && record.status === 'accepted' && record.version === version);
}

/**
 * Resolve the caller's EULA status. `readUser`/`version` are injectable for tests.
 * @param {object} req
 * @param {{ readUser?: (key: string) => object|null, version?: string }} [deps]
 */
function resolveEulaStatus(req, deps = {}) {
  const readUser = deps.readUser || getEulaUser;
  const version = deps.version || CONFIG.EULA_VERSION;
  const key = eulaUserKey(req);
  // Local single-operator mode (AUTH_MODE=disabled) is the trusted, fully-open
  // deployment — there is no login or organisation to gate. Treat it as accepted
  // so the gate only applies to signed-in (Firebase) users, which is what the
  // acceptance model targets.
  if (req && req.auth && req.auth.mode === 'disabled') {
    return { key, version, status: 'accepted', acceptedVersion: version, via: 'local', at: null, accepted: true };
  }
  if (!key) {
    return { key: null, version, status: null, acceptedVersion: null, via: null, at: null, accepted: false };
  }
  const record = readUser(key) || null;
  return {
    key,
    version,
    status: record ? record.status : null,
    acceptedVersion: record ? record.version : null,
    via: record ? record.via : null,
    at: record ? record.at : null,
    accepted: isAcceptedRecord(record, version),
  };
}

/**
 * Resolve the caller's acceptance once per request and enforce it as a
 * permission downgrade rather than a denial, so a declined-but-signed-in user
 * keeps the public read-only surface instead of being logged out.
 *
 * `req.auth` is rebuilt with `PUBLIC_PERMISSIONS` + `eulaUnaccepted: true`;
 * `authenticated`, `user`, `role` and `mode` are deliberately preserved —
 * flipping `authenticated` would make /api/auth/me and every
 * requireAuthenticated() route answer 401, which the SPA reads as an expired
 * session and turns into a forced sign-out. A mount added above this one in
 * index.js sees `req.eula === undefined` and falls back to the per-route
 * `requireEulaAccepted()` gate, which is a safe degradation.
 *
 * @param {{ readUser?: (key: string) => object|null, version?: string }} [deps]
 */
function createEulaGateMiddleware(deps = {}) {
  return function eulaGate(req, res, next) {
    if (req.method === 'OPTIONS') return next(); // CORS preflight — never gated
    const auth = req.auth;
    // Anonymous callers already hold PUBLIC_AUTH; skip the store read entirely.
    if (!auth || !auth.authenticated) return next();
    const status = resolveEulaStatus(req, deps);
    req.eula = status;
    if (status.accepted) return next();
    req.auth = Object.freeze({ ...auth, permissions: PUBLIC_PERMISSIONS, eulaUnaccepted: true });
    return next();
  };
}

/** 403 (never 401) telling the caller the terms must be accepted first. */
function eulaRequiredResponse(res, status = {}) {
  return res.status(403).set('Cache-Control', 'no-store').json({
    error: 'Accept the End User License Agreement before using this workspace.',
    code: 'EULA_REQUIRED',
    version: status.version || CONFIG.EULA_VERSION,
  });
}

/**
 * Route guard: 403 EULA_REQUIRED until the caller has accepted the current EULA.
 * @param {{ readUser?: (key: string) => object|null, version?: string }} [deps]
 */
function requireEulaAccepted(deps = {}) {
  return function gate(req, res, next) {
    if (req.method === 'OPTIONS') return next(); // CORS preflight — never gated
    const status = req.eula || resolveEulaStatus(req, deps);
    if (status.accepted) return next();
    return eulaRequiredResponse(res, status);
  };
}

module.exports = {
  eulaUserKey,
  isAcceptedRecord,
  resolveEulaStatus,
  createEulaGateMiddleware,
  eulaRequiredResponse,
  requireEulaAccepted,
};
