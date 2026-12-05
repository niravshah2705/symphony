'use strict';

/**
 * The org service's internal (S2S) surface — the one client for `/api/v1/internal/*`.
 *
 * These calls carry NO user principal, so two guards travel on every request,
 * mirroring the ones in `services/org/app/api/v1/routes_internal.py`: a shared
 * `x-internal-token` (unset => refuse to ask at all, never send an unauthenticated
 * request) and, in cloud mode, a Google ID token minted for the org service's own
 * URL, because that service is IAM-gated. The token is read per call rather than at
 * require time so a job that sets its environment after boot is not shadowed by
 * module load order, and the OIDC client is loaded lazily so a local run never
 * touches `google-auth-library`.
 *
 * Nothing here interprets an answer: `{ status, notFound, ok, body }` comes back and
 * the caller decides whether a 404 is a skip or an error. Only the status is ever
 * logged or thrown, never the body — an internal route's error payload can name a
 * tenant, and this module's callers include a job that runs across all of them.
 */

const { CONFIG } = require('../config');

let googleAuth = null;
const idTokenClients = new Map();

/** The bearer for an IAM-gated Cloud Run target, or '' outside cloud mode. */
async function idTokenHeader(audience) {
  if (CONFIG.MESSAGING_MODE !== 'pubsub') return '';
  if (!googleAuth) {
    const { GoogleAuth } = require('google-auth-library');
    googleAuth = new GoogleAuth();
  }
  if (!idTokenClients.has(audience)) {
    idTokenClients.set(audience, await googleAuth.getIdTokenClient(audience));
  }
  const headers = await idTokenClients.get(audience).getRequestHeaders();
  // google-auth-library v10+ returns a WHATWG Headers object; v9 returned a plain
  // object. Read via .get() when available so the OIDC token survives.
  if (typeof headers.get === 'function') return headers.get('authorization') || '';
  return headers.Authorization || headers.authorization || '';
}

function target(deps = {}) {
  const baseUrl = String(deps.baseUrl ?? CONFIG.SERVICES.orgUrl ?? '').trim().replace(/\/+$/, '');
  const token = String(deps.token ?? process.env.ORG_INTERNAL_API_TOKEN
    ?? process.env.INTERNAL_API_TOKEN ?? '').trim();
  return { baseUrl, token };
}

/**
 * One call on the internal surface. Throws when the target is unconfigured (an
 * unwired org service is a deployment defect, not a per-org condition to ride out)
 * and on a transport failure; a non-2xx response is RETURNED so the caller picks
 * its own meaning for 404 vs 500.
 */
async function orgInternalCall({ path, method = 'GET', body, deps = {} } = {}) {
  if (!path) throw new Error('org s2s: path is required');
  const { baseUrl, token } = target(deps);
  if (!baseUrl) throw new Error('org service URL is not configured (ORG_URL)');
  if (!token) throw new Error('org service internal token is not configured');

  const doFetch = deps.fetchImpl || globalThis.fetch;
  if (!doFetch) throw new Error('no fetch transport available');

  let origin;
  try {
    origin = new URL(baseUrl).origin;
  } catch (_) {
    origin = baseUrl;
  }
  const headers = { 'x-internal-token': token, accept: 'application/json' };
  const bearer = deps.idTokenHeader ? await deps.idTokenHeader(origin) : await idTokenHeader(origin);
  if (bearer) headers.authorization = bearer;

  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(Number.isFinite(deps.timeoutMs) ? deps.timeoutMs : 10_000),
  };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await doFetch(`${baseUrl}${path}`, init);
  if (!res || typeof res.status !== 'number') {
    throw new Error('org service returned no response');
  }
  let parsed = null;
  if (res.ok && typeof res.json === 'function') {
    parsed = await res.json().catch(() => null);
  }
  return { status: res.status, ok: Boolean(res.ok), notFound: res.status === 404, body: parsed };
}

module.exports = {
  orgInternalCall,
  idTokenHeader,
  target,
};
