'use strict';

const log = require('@software-factory/shared-core/logger');

/**
 * Admin-console authentication — a fail-CLOSED fork of the gateway's
 * `verifyFirebaseIdToken` (services/gateway/src/auth.js).
 *
 * The gateway attaches an identity and lets authorization deny per-route; here
 * the ONLY identity that proceeds is a verified email on ADMIN_ALLOWED_EMAILS.
 * Differences from the gateway, deliberate and load-bearing:
 *  - an EMPTY or unset allowlist denies everything (the gateway treats an empty
 *    allowlist as permissive);
 *  - the `role` custom claim is never a grant on its own — it is recorded as a
 *    signal only for an email already allowlisted;
 *  - every decision that reaches a mutating route is audited (email + action +
 *    target, never a secret value).
 *
 * firebase-admin is required lazily (ADC on Cloud Run supplies credentials) and
 * `verify` is injectable so unit tests never load the SDK.
 */

function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code || (status === 403 ? 'access_denied' : 'authentication_required');
  return error;
}

function bearerToken(req) {
  const header = (req.get && req.get('authorization')) || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(header).trim());
  if (!match) throw httpError(401, 'Authentication bearer token is missing');
  return match[1];
}

function bounded(value, maxLength) {
  const text = String(value || '').trim();
  if (!text || /[\r\n\0]/.test(text) || text.length > maxLength) return '';
  return text;
}

function parseAllowlist(raw) {
  return String(raw || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

let firebaseAuth = null;
function getFirebaseAuth(config) {
  if (firebaseAuth) return firebaseAuth;
  const { initializeApp, getApps } = require('firebase-admin/app');
  const { getAuth } = require('firebase-admin/auth');
  if (!getApps().length) initializeApp({ projectId: config.projectId });
  firebaseAuth = getAuth();
  return firebaseAuth;
}

async function defaultVerify(token, config) {
  return getFirebaseAuth(config).verifyIdToken(token);
}

/**
 * Verify the bearer and enforce the allowlist; returns the frozen admin
 * identity or throws a 401/403.
 */
async function verifyAdminRequest(req, { allowedEmails, projectId, verify }) {
  if (!allowedEmails.length) {
    throw httpError(403, 'The admin allowlist is not configured', 'admin_allowlist_unconfigured');
  }
  const token = bearerToken(req);
  let decoded;
  try {
    decoded = await verify(token, { projectId });
  } catch (_) {
    throw httpError(401, 'Authentication token is invalid or expired');
  }
  if (!decoded || decoded.email_verified !== true) {
    throw httpError(403, 'A verified email is required');
  }
  const email = bounded(decoded.email, 320).toLowerCase();
  if (!email) throw httpError(403, 'Authentication email is missing');
  if (!allowedEmails.includes(email)) {
    // Never echo the rejected email back to the browser; log it server-side so
    // an operator can see someone knocked.
    throw httpError(403, 'This account is not an administrator');
  }
  return Object.freeze({
    uid: bounded(decoded.uid || decoded.sub, 512),
    email,
    name: bounded(decoded.name, 320),
    // Recorded signal only — authorization was the allowlist, not this claim.
    claimRole: bounded(decoded.role, 32),
  });
}

function createAdminAuth(options = {}) {
  const env = options.env || process.env;
  const allowedEmails = options.allowedEmails || parseAllowlist(env.ADMIN_ALLOWED_EMAILS);
  const projectId = options.projectId || env.FIREBASE_PROJECT_ID || '';
  const verify = options.verify || defaultVerify;
  return async function adminAuth(req, res, next) {
    if (req.method === 'OPTIONS') return next(); // preflight handled by CORS
    try {
      req.admin = await verifyAdminRequest(req, { allowedEmails, projectId, verify });
      return next();
    } catch (err) {
      log.warn('admin_access_denied', { code: err.code || 'access_denied' });
      res
        .status(err.status || 401)
        .set('Cache-Control', 'no-store')
        .json({ error: err.message, code: err.code });
      return undefined;
    }
  };
}

/** Structured audit line for every admin mutation. No secrets, ever. */
function adminAudit(req, action, target) {
  log.info('admin_action', {
    action,
    actor: req && req.admin ? req.admin.email : 'anonymous',
    target: bounded(target, 256) || null,
  });
}

module.exports = {
  createAdminAuth,
  verifyAdminRequest,
  parseAllowlist,
  bearerToken,
  adminAudit,
  httpError,
  defaultVerify,
};
