'use strict';

const { httpError } = require('./auth');

/**
 * Server-to-server JSON client for the admin service.
 *
 * Every call carries `x-internal-token: INTERNAL_API_TOKEN` — the guard the
 * org/settings/billing internal surfaces compare (org routes_internal.py,
 * settings routes_internal.py, billing trusted-caller.js proof 1). In the cloud
 * (MESSAGING_MODE=pubsub) those services are also IAM-gated, so a Google OIDC
 * ID token for the target origin rides in `Authorization` (minted by
 * google-auth-library from the instance's own service account — same pattern as
 * services/gateway/src/service-client.js). Unlike the gateway's callJson, the
 * internal token is sent in BOTH modes: this service has no end-user token to
 * forward, so the shared token IS the authorization.
 */

let googleAuth = null;
const idTokenClients = new Map();

async function defaultIdTokenHeader(audience) {
  if (!googleAuth) {
    const { GoogleAuth } = require('google-auth-library');
    googleAuth = new GoogleAuth();
  }
  if (!idTokenClients.has(audience)) {
    idTokenClients.set(audience, await googleAuth.getIdTokenClient(audience));
  }
  const headers = await idTokenClients.get(audience).getRequestHeaders();
  if (typeof headers.get === 'function') return headers.get('authorization') || '';
  return headers.Authorization || headers.authorization || '';
}

function originOf(baseUrl) {
  try {
    return new URL(baseUrl).origin;
  } catch (_) {
    return baseUrl;
  }
}

function createS2s(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetch || globalThis.fetch;
  const internalToken = options.internalToken ?? env.INTERNAL_API_TOKEN ?? '';
  const pubsubMode = options.messagingMode ?? (env.MESSAGING_MODE === 'pubsub');
  const idTokenHeader = options.idTokenHeader || defaultIdTokenHeader;
  const defaultTimeoutMs = options.timeoutMs || 8000;

  return async function call(baseUrl, path, opts = {}) {
    if (!baseUrl) {
      throw httpError(502, `Upstream base URL is not configured for ${path}`, 'upstream_unconfigured');
    }
    const headers = { ...(opts.headers || {}) };
    if (internalToken) headers['x-internal-token'] = String(internalToken);
    const init = { method: opts.method || 'GET', headers };
    if (opts.body !== undefined && init.method !== 'GET') {
      init.body = JSON.stringify(opts.body);
      headers['content-type'] = 'application/json';
    }
    if (pubsubMode) {
      // Cloud Run IAM rejects the request before the app ever sees it, so a
      // token mint failure is the call's failure — surface it as 502.
      try {
        const authorization = await idTokenHeader(originOf(baseUrl));
        if (authorization) headers.authorization = authorization;
      } catch (err) {
        throw httpError(502, `Could not mint a service token for ${originOf(baseUrl)}`, 'upstream_auth_unavailable');
      }
    }
    let resp;
    try {
      resp = await fetchImpl(`${String(baseUrl).replace(/\/$/, '')}${path}`, {
        ...init,
        signal: AbortSignal.timeout(opts.timeoutMs || defaultTimeoutMs),
      });
    } catch (err) {
      throw httpError(502, `Upstream call to ${path} failed: ${err && err.message ? err.message : err}`, 'upstream_unreachable');
    }
    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      data = null;
    }
    return { status: resp.status, data };
  };
}

module.exports = { createS2s, originOf };
