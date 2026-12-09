'use strict';

// A JSON client for the two upstreams this service dials, with one deliberate departure from
// fleet-local/apps/control-plane/src/clients/http.ts: the error message names the ENDPOINT
// PATH, never the host. That implementation's message is `${url} -> ${status}: ${body}`,
// which is fine inside a BFF request log; here the same string would be emitted by every
// decision line, and the in-cluster LiteLLM/Flexprice addresses are what the usage-gate
// route goes out of its way to keep out of the proxy pod's stdout
// (fleet-local/apps/control-plane/src/routes/internal.ts:327-334). The status and the body
// stay on the error object for classification.

class HttpError extends Error {
  constructor(status, path, body) {
    super(`${path} -> ${status}`);
    this.name = 'HttpError';
    this.status = status;
    this.path = path;
    this.body = String(body || '').slice(0, 400);
  }
}

// A failed read must never be mistaken for an absent thing. This is
// fleet-local/apps/control-plane/src/offboarding/steps.ts:43-57's rule: a dead credential or
// an unreachable upstream answers "already gone", and a teardown that believes it deleted
// what it never touched reports success while the spend path stays live. Same hazard,
// opposite direction — here, an unreachable LiteLLM must not read as "no teams are blocked".
const UNREACHABLE_STATUS = new Set([401, 403, 429, 500, 502, 503, 504]);
const UNREACHABLE_CODE = /(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|abort)/i;

function isUnreachable(err) {
  if (err instanceof HttpError) return UNREACHABLE_STATUS.has(err.status);
  // AbortError from the timeout controller, and every transport-level failure.
  return UNREACHABLE_CODE.test(`${err && err.code} ${err && err.name} ${err && err.message}`);
}

function isMissing(err) {
  if (isUnreachable(err)) return false;
  if (err instanceof HttpError && err.status === 404) return true;
  return /not found|does not exist|no such|invalid key|no team|unknown team/i.test(String(err && err.body || err && err.message || ''));
}

function fetchJson(url, opts = {}) {
  const path = (() => {
    try {
      return new URL(url).pathname;
    } catch {
      return String(url).replace(/^[a-z]+:\/\/[^/]+/i, '').split('?')[0] || '/';
    }
  })();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 10_000);
  const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return fetch(url, {
    method: opts.method || (body !== undefined ? 'POST' : 'GET'),
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    body,
    signal: controller.signal,
  })
    .then(async (res) => {
      const text = await res.text();
      if (!res.ok) throw new HttpError(res.status, path, text);
      return text ? JSON.parse(text) : {};
    })
    .finally(() => clearTimeout(timer));
}

// The outcome vocabulary every caller reports, so a log line distinguishes "the answer was
// no" from "there was no answer" — the difference between blocking a broke org and blocking
// the fleet on a vendor blip.
function describeError(err) {
  if (isUnreachable(err)) {
    return err instanceof HttpError ? { reason: 'unreachable', status: err.status, path: err.path } : { reason: 'unreachable', name: err && err.name };
  }
  if (err instanceof HttpError) return { reason: 'rejected', status: err.status, path: err.path };
  return { reason: 'failed', name: err && err.name };
}

module.exports = { HttpError, fetchJson, isUnreachable, isMissing, describeError };
