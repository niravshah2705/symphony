// Client for the HOSTED fleet control-plane edge (fleet-bff, role=edge) running on its own
// Cloud Run origin (window.__FLEET_BFF__). The platform workspace page calls it CROSS-ORIGIN.
//
// Two facts shape this module, and neither is true of the same-origin api.js:
//   1. Auth is the signed-in user's Firebase ID token, sent as `Authorization: Bearer`. The
//      edge verifies it against the Google STS JWKS (auth/firebase.ts) and merges the identity
//      by email, so it is the same person the gateway already knows.
//   2. credentials is ALWAYS 'omit'. The edge also mints a sameSite=lax session cookie, but
//      *.run.app is on the public-suffix list, so that cookie is third-party from this site and
//      the browser would neither store nor send it. The edge therefore falls back to the
//      in-request session token it minted from the Bearer (request.fleetSessionToken) for the
//      routes that dial kagent — a Bearer-only request works end to end.
//
// An empty base (__FLEET_BFF__ unset) means "no hosted edge here": every call rejects with a
// configured=false error the view renders as a hint, and NO request is issued.

import { getFirebaseIdToken } from './auth.js';

export class FleetApiError extends Error {
  constructor(status, message, configured = true) {
    super(message);
    this.name = 'FleetApiError';
    this.status = status;
    this.configured = configured;
  }
}

/** Absolute base URL of the hosted fleet edge. Empty = the feature is not deployed here. */
export function getFleetBase() {
  const base = (typeof window !== 'undefined' && window.__FLEET_BFF__) ? String(window.__FLEET_BFF__) : '';
  return base.replace(/\/+$/, '');
}

async function authedHeaders(extra = {}) {
  const token = await getFirebaseIdToken();
  const headers = { ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

// The edge's error body is { error: "msg" } (orgs.ts refused()) or, on an auth miss, a thrown
// 'unauthenticated' surfaced by the Fastify error handler as { error: "unauthenticated" }.
function messageFrom(status, data, text) {
  const err = data && data.error;
  if (typeof err === 'string' && err) return err;
  if (err && typeof err === 'object' && err.message) return err.message;
  if (status === 401) return 'Sign in again to reach the fleet control plane.';
  return text || `Request failed (${status}).`;
}

async function request(path, options = {}) {
  const base = getFleetBase();
  if (!base) throw new FleetApiError(0, 'The fleet control plane is not configured for this deployment.', false);
  const headers = await authedHeaders(options.headers);
  if (options.body != null && !hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}/api${path}`, { ...options, headers, credentials: 'omit' });
  const text = await res.text().catch(() => '');
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = {}; }
  if (!res.ok) throw new FleetApiError(res.status, messageFrom(res.status, data, text));
  return data;
}

function hasHeader(headers, name) {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

// EventSource is GET-only and cannot carry an Authorization header, and the onboarding/
// offboarding runs stream over a POST. So we read the fetch body and split SSE frames
// ourselves — the same splitter as the fleet SPA's api.ts, with the Bearer attached.
async function readSSE(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      let event = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trim());
      }
      const payload = data.join('\n');
      if (payload) onEvent(event, payload);
    }
  }
}

async function stream(path, { method, body, lastEventId }, onEvent, signal) {
  const base = getFleetBase();
  if (!base) throw new FleetApiError(0, 'The fleet control plane is not configured for this deployment.', false);
  const headers = await authedHeaders({ Accept: 'text/event-stream' });
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (lastEventId) headers['Last-Event-ID'] = String(lastEventId);
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'omit',
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new FleetApiError(res.status, text || `Stream failed (${res.status}).`);
  }
  await readSSE(res.body, onEvent);
}

export const fleetApi = {
  me: () => request('/me'),
  listOrgs: () => request('/orgs'),
  createOrg: (name, dedicatedPool = false, agentIds) =>
    request('/orgs', {
      method: 'POST',
      body: JSON.stringify({ name, dedicatedPool, ...(agentIds && agentIds.length > 0 ? { agents: agentIds } : {}) }),
    }),
  setOrgStatus: (orgId, status) =>
    request(`/orgs/${encodeURIComponent(orgId)}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  getOnboard: (orgId) => request(`/orgs/${encodeURIComponent(orgId)}/onboard`),
  runOnboard: (orgId, onEvent, signal) =>
    stream(`/orgs/${encodeURIComponent(orgId)}/onboard`, { method: 'POST', body: {} }, onEvent, signal),
  watchOnboard: (orgId, onEvent, signal, lastEventId) =>
    stream(`/orgs/${encodeURIComponent(orgId)}/onboard/events`, { method: 'GET', lastEventId }, onEvent, signal),
  getOffboard: (orgId) => request(`/orgs/${encodeURIComponent(orgId)}/offboard`),
  runOffboard: (orgId, onEvent, signal) =>
    stream(`/orgs/${encodeURIComponent(orgId)}/offboard`, { method: 'POST', body: {} }, onEvent, signal),
  getCosts: (orgId, days = 30) => request(`/orgs/${encodeURIComponent(orgId)}/costs?days=${days}`),
  listProjects: (orgId) => request(`/orgs/${encodeURIComponent(orgId)}/projects`),
  listSessions: (orgId, projectId) =>
    request(`/orgs/${encodeURIComponent(orgId)}/sessions${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  getSecureCredentials: (orgId) => request(`/orgs/${encodeURIComponent(orgId)}/secure-credential`),
  setSecureCredential: (orgId, body) =>
    request(`/orgs/${encodeURIComponent(orgId)}/secure-credential`, { method: 'POST', body: JSON.stringify(body) }),
};
