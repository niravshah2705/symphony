'use strict';

// kagent's A2A + Sessions plane, from the gateway control plane.
//
// This is deliberately NOT built on agent/kagent.js. That client is the Kubernetes
// CRD API and pins `node:https` with `port || 443`; the A2A endpoint is plain HTTP
// on :8083, so reusing it would speak TLS at a port that does not terminate it.
// Two protocols, two transports, one shared idea of "which Agent CR am I dialling".
//
// Protocol (confirmed against the live controller in fleet-local, and pinned by
// the tests here):
//   POST {a2aUrl}/agents/{namespace}/{name}
//   JSON-RPC 2.0, PascalCase method names (SendMessage, not tasks/send — the
//     lowercase spelling answers METHOD_NOT_FOUND)
//   A2A-Version: 1.0 is mandatory
//   contextId IS the session, and kagent MINTS it: a first send carries none and
//     the adopted value comes back on the task. There is no "we generate it".
//   An application failure arrives as HTTP 200 with an `error` member, so the
//     status code can never be the verdict — see verdictOf.
//
// Nothing here logs a header, a body, a bearer, or a query string. The unmatched
// path segment is caller-selected, so `path` is built from validated names only.

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { CONFIG } = require('@software-factory/shared-core/config');

const A2A_VERSION = '1.0';
// The RPC method set, as the proto names them.
const A2A_METHODS = Object.freeze({
  send: 'SendMessage',
  stream: 'SendStreamingMessage',
  getTask: 'GetTask',
  listTasks: 'ListTasks',
  cancelTask: 'CancelTask',
  subscribe: 'SubscribeToTask',
});

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REASON_CHARS = 500;
// A SendMessage is the whole agent turn, so it is minutes, not seconds.
const SEND_TIMEOUT_MS = 180000;
const READ_TIMEOUT_MS = 15000;

// Headers this hop owns. An inbound one is ALWAYS replaced, never merged:
// public/js/api.js stamps the fleet headers on every browser request, so a
// caller-supplied x-fleet-user-email would otherwise ride straight into kagent,
// where trusted-proxy auth reads that claim as the identity without checking
// anything about it.
const FLEET_HEADER_PREFIX = 'x-fleet-';
const STRIPPED_INBOUND = Object.freeze(['authorization', 'cookie', 'proxy-authorization', 'x-session-id']);

const RUN_STATUS_WORDS = Object.freeze(['running', 'waiting_approval', 'waiting_input', 'cancelling']);
const TERMINAL_TASK_STATES = Object.freeze(['completed', 'failed', 'canceled', 'cancelled', 'rejected']);

let rpcId = 0;
const nextRpcId = () => (rpcId += 1);

// ------------------------------------------------------------------ pure parts

function dnsSafe(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9.-]/g, '').replace(/^[^a-z0-9]+/, '').slice(0, 253);
}

/** {a2aUrl}/agents/{namespace}/{name} — both segments sanitized, nothing else appended. */
function agentUrl(baseUrl, namespace, name) {
  if (!baseUrl) return null;
  const trimmed = String(baseUrl).replace(/\/+$/, '');
  const ns = dnsSafe(namespace);
  const nm = dnsSafe(name);
  if (!ns || !nm) return null;
  return `${trimmed}/agents/${ns}/${nm}`;
}

function envelope(method, params) {
  // A counter, not a constant: fleet-local ships id:1 on every call, which makes
  // two in-flight requests indistinguishable in a log and unusable for matching
  // a response back to the call that produced it.
  return { jsonrpc: '2.0', id: nextRpcId(), method, params };
}

/**
 * The A2A Part in the spelling the controller's Go SDK decodes: exactly one of
 * text/raw/data/url flattened onto the part. The REST-shaped `{file:{…}}` object
 * is refused outright ("unknown part content type: [file]") because the
 * unmarshaller counts the flattened keys and finds none.
 */
function textPart(text) {
  return { text: String(text == null ? '' : text) };
}

function userMessage(parts, { contextId, taskId, metadata, extensions } = {}) {
  const message = { messageId: randomUUID(), role: 'ROLE_USER', parts: Array.isArray(parts) ? parts : [parts] };
  if (contextId) message.contextId = contextId;
  if (taskId) message.taskId = taskId;
  if (metadata) message.metadata = metadata;
  // A message answering an extension payload must DECLARE the extension or the
  // controller never parses its metadata and refuses the resume.
  if (extensions && extensions.length) message.extensions = extensions;
  return message;
}

/**
 * Task states as the controller spells them, plus every spelling we have seen:
 * proto's `TASK_STATE_INPUT_REQUIRED`, snake_case, kebab-case, and the single-L
 * `CANCELED` that is not the English word our status vocabulary uses.
 */
function normalizeState(raw) {
  if (!raw || typeof raw !== 'string') return 'unknown';
  const key = raw.trim().toLowerCase()
    .replace(/^task_state[_-]?/, '')
    .replace(/[-\s]+/g, '_');
  if (key === 'cancelled') return 'canceled';
  const known = ['submitted', 'working', 'completed', 'failed', 'canceled', 'rejected', 'input_required', 'auth_required', 'unknown'];
  return known.includes(key) ? key : 'unknown';
}

const isTerminalState = (state) => TERMINAL_TASK_STATES.includes(normalizeState(state));
const isAwaitingState = (state) => normalizeState(state) === 'input_required' || normalizeState(state) === 'auth_required';

/** Pulls the visible text out of a task's artifacts, newest artifact last. */
function taskText(task) {
  const parts = [];
  for (const artifact of (task && Array.isArray(task.artifacts)) ? task.artifacts : []) {
    for (const part of (artifact && Array.isArray(artifact.parts)) ? artifact.parts : []) {
      if (part && typeof part.text === 'string') parts.push(part.text);
    }
  }
  return parts.join('\n').trim();
}

/**
 * THE verdict. One flat shape, checked in this order, because each earlier case
 * would otherwise be misread by a later one:
 *   timeout          — inconclusive: the turn may still be running upstream, so
 *                      the caller must NOT re-send and must not call this failed
 *   transport_error  — could not reach kagent at all
 *   rpc_error        — HTTP 200 carrying `error` (kagent's app-failure channel)
 *   http_error       — a non-2xx with or without an envelope
 *   malformed        — 2xx, no error member, no parsable result
 * `status` alone is never the answer; a 200 with an error member is a failure.
 */
function verdictOf({ status = 0, body = null, transportError = null, timedOut = false } = {}) {
  const out = { ok: false, verdict: 'ok', reason: '', rpcCode: null, status, task: null, tasks: null, text: '' };
  if (timedOut) {
    out.verdict = 'timeout';
    out.reason = `no response within the call timeout; the task may still be running upstream`;
    return out;
  }
  if (transportError) {
    out.verdict = 'transport_error';
    out.reason = redact(String(transportError && transportError.message ? transportError.message : transportError));
    return out;
  }
  const error = body && typeof body === 'object' ? body.error : null;
  if (error) {
    out.verdict = 'rpc_error';
    out.rpcCode = Number.isFinite(error.code) ? error.code : null;
    out.reason = redact(`${error.code != null ? `${error.code} ` : ''}${error.message || 'a2a rpc error'}`);
    return out;
  }
  if (status < 200 || status >= 300) {
    out.verdict = 'http_error';
    out.reason = redact(`upstream answered ${status}`);
    return out;
  }
  const result = body && typeof body === 'object' ? body.result : null;
  if (!result || typeof result !== 'object') {
    out.verdict = 'malformed';
    out.reason = `upstream answered ${status} with no result member`;
    return out;
  }
  // GetTask/CancelTask/SubscribeToTask return a Task; ListTasks returns
  // {tasks}; SendStreamingMessage frames carry statusUpdate/artifactUpdate.
  const task = result.task || result.statusUpdate || result.artifactUpdate || (result.id ? result : null);
  out.ok = true;
  out.task = task && (task.id || task.taskId) ? task : null;
  out.tasks = Array.isArray(result.tasks) ? result.tasks : (Array.isArray(result) ? result : null);
  out.text = out.task ? taskText(out.task) : '';
  return out;
}

/** Credential-shaped text never leaves this module in a log line. */
function redact(value) {
  return String(value || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/(ey[A-Za-z0-9_-]{10,})\.?[A-Za-z0-9_.-]*/g, '[jwt]')
    .slice(0, MAX_REASON_CHARS);
}

/**
 * Outbound identity headers, built ONLY from server-side scope. Inbound headers
 * are not an input to this function at all — that is the whole point.
 *
 * Empty means "this hop does not know", not "the identity is empty": sending a
 * blank would overwrite a downstream hop's real value with nothing.
 */
function identityHeaders(scope = {}) {
  const pairs = {
    'x-fleet-org-id': scope.organizationId,
    'x-fleet-project-id': scope.projectId,
    'x-fleet-user-id': scope.userId,
    'x-fleet-user-email': scope.userEmail,
    'x-fleet-harness-id': scope.harnessId,
    // contextId IS the session on this protocol, so the adopted A2A conversation
    // id is what the billing event downstream reports as session_id.
    'x-fleet-session-id': scope.contextId || scope.sessionId,
  };
  const headers = {};
  for (const [name, value] of Object.entries(pairs)) {
    if (value) headers[name] = String(value).slice(0, 200);
  }
  // kagent's own channel header, stamped from the same adopted context.
  if (pairs['x-fleet-session-id']) headers['x-session-id'] = headers['x-fleet-session-id'];
  return headers;
}

/** Drops every header this hop sets itself, for merging a caller's extras safely. */
function publicHeaders(inbound = {}) {
  const out = {};
  for (const [key, value] of Object.entries(inbound || {})) {
    const lower = String(key).toLowerCase();
    if (lower.startsWith(FLEET_HEADER_PREFIX)) continue;
    if (STRIPPED_INBOUND.includes(lower)) continue;
    out[lower] = value;
  }
  return out;
}

// --------------------------------------------------------------------- identity

function base64url(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The ONE place that decides which identity mode files a transcript under a name the
 * gateway claimed instead of one an IdP signed. Both the run row and the capability
 * endpoint read this, so an operator-facing honesty flag cannot drift from the mode
 * that is actually dialling.
 */
function isAssertedMode(mode) {
  return String(mode || '').trim().toLowerCase() === 'asserted';
}

/**
 * An UNSIGNED assertion of an email, the way fleet-local's oauth2-proxy front
 * delivers it. kagent reads `userIdClaim: email` from the Bearer JWT WITHOUT
 * verifying the signature — its NetworkPolicy is the access control, not the
 * token. Using this against a controller this repo has not fronted means anyone
 * who can reach the port is anyone they claim to be, so it is opt-in and the
 * caller MUST surface `principalIsSelfAsserted` to the operator.
 */
function assertEmailToken(email, ttlMs = 15 * 60 * 1000) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url({ alg: 'none', typ: 'JWT' });
  const payload = base64url({ email, sub: email, iss: 'software-factory', iat: now, exp: now + Math.floor(ttlMs / 1000) });
  return `${header}.${payload}.`;
}

/**
 * The single place that decides WHO kagent sees. Every mode but `none` yields a
 * bearer; an empty or unrecognised mode yields null and the caller fails closed.
 * There is no default to "no auth", because the deployment that forgets the mode
 * is the one that reaches a controller with no signature check.
 */
async function resolveBearer(mode = '', { cfg, scope, deps = {} } = {}) {
  const readToken = deps.readToken || ((file) => fs.readFileSync(file, 'utf8'));
  switch (String(mode || '').toLowerCase()) {
    case 'oidc': {
      // The gateway's own Google identity: signed, auto-rotating, and needing no
      // secret in Terraform (a plaintext KAGENT_A2A_TOKEN would be printed by any
      // `env` and is banned by the kagent env contract).
      const audience = cfg.a2aAudience;
      if (!audience) return { token: null, mode: 'oidc', error: 'KAGENT_A2A_AUDIENCE is unset, so an OIDC token has no audience' };
      const mint = deps.idTokenHeader || require('./service-client.js').idTokenHeader;
      try {
        const header = await mint(audience);
        if (!header) return { token: null, mode: 'oidc', error: 'the OIDC mint returned no header' };
        // idTokenHeader hands back the whole header value ("Bearer ey…").
        return { token: header.startsWith('Bearer ') ? header : `Bearer ${header}`, mode: 'oidc' };
      } catch (err) {
        return { token: null, mode: 'oidc', error: redact(err && err.message) };
      }
    }
    case 'service-account': {
      if (!cfg.tokenFile) return { token: null, mode: 'service-account', error: 'KAGENT_TOKEN_FILE is unset' };
      try {
        // Re-read per call: a Kubernetes SA token rotates, and a cached one turns
        // into an unreproducible 401 days later.
        const raw = String(readToken(cfg.tokenFile)).trim();
        return raw ? { token: `Bearer ${raw}`, mode: 'service-account' } : { token: null, mode: 'service-account', error: 'the mounted token file is empty' };
      } catch (err) {
        return { token: null, mode: 'service-account', error: redact(err && err.message) };
      }
    }
    case 'asserted': {
      const email = scope && scope.userEmail;
      if (!email) return { token: null, mode: 'asserted', error: 'no verified email in the caller context to assert' };
      return { token: `Bearer ${assertEmailToken(email)}`, mode: 'asserted', principalIsSelfAsserted: true };
    }
    case 'none':
      // Network policy is the only access control. Legal, but only where the
      // operator said so on purpose, hence the explicit marker.
      return { token: null, mode: 'none', explicit: true };
    default:
      return { token: null, mode: String(mode || ''), error: 'KAGENT_A2A_MODE is empty or unrecognised' };
  }
}

// -------------------------------------------------------------------- transport

async function readCapped(response, limit = MAX_RESPONSE_BYTES) {
  if (!response.body) return (await response.text()).slice(0, limit);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    chunks.push(value);
    // Past the cap the payload is a runaway agent artifact, not a control-plane
    // answer; releasing the reader is what cancels the upstream write.
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new Error(`response exceeded ${limit} bytes`);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function createA2aClient(options = {}) {
  const cfg = options.config || (CONFIG && CONFIG.KAGENT) || {};
  const fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
  const bearerResolver = options.resolveBearer || resolveBearer;
  const deps = options.deps || {};
  const log = options.log || console;

  const a2aUrl = () => String(cfg.a2aUrl || '').replace(/\/+$/, '');

  /** True only when an address exists AND an identity mode was named on purpose. */
  function configured() {
    return Boolean(a2aUrl()) && Boolean(String(cfg.a2aMode || '').trim());
  }

  /** One RPC. Never throws: every failure is a verdict on the returned object. */
  async function rpc(method, { namespace, name, params = {}, scope = {}, contextId, timeoutMs } = {}) {
    const startedAt = Date.now();
    // Checked before the URL is even built: an unset address or mode is an
    // operator state ("this deployment cannot run lanes"), which a caller must
    // be able to tell apart from a malformed request it sent.
    if (!configured()) {
      return { method, path: null, elapsedMs: 0, ok: false, verdict: 'not_configured', reason: 'kagent a2a is not configured', rpcCode: null, status: 0, task: null, tasks: null, text: '' };
    }
    const url = agentUrl(a2aUrl(), namespace, name);
    const target = { method, path: url ? new URL(url).pathname : null };
    if (!url) {
      return { ...target, elapsedMs: 0, ok: false, verdict: 'malformed', reason: 'no agent url: unset base, namespace, or name', rpcCode: null, status: 0, task: null, tasks: null, text: '' };
    }
    const bearer = await bearerResolver(cfg.a2aMode, { cfg, scope, deps });
    if (bearer && bearer.error) {
      return { ...target, elapsedMs: 0, ok: false, verdict: 'identity_error', reason: bearer.reason || bearer.error, rpcCode: null, status: 0, task: null, tasks: null, text: '', authMode: bearer.mode };
    }
    const headers = {
      'A2A-Version': A2A_VERSION,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...identityHeaders({ ...scope, contextId }),
      ...(bearer && bearer.token ? { Authorization: bearer.token } : {}),
    };
    const isSend = method === A2A_METHODS.send;
    const budget = timeoutMs || (isSend ? (cfg.a2aTimeoutMs || SEND_TIMEOUT_MS) : READ_TIMEOUT_MS);
    let response = null;
    let body = null;
    let transportError = null;
    let timedOut = false;
    try {
      response = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(envelope(method, params)), signal: AbortSignal.timeout(budget) });
      const raw = await readCapped(response);
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch (err) {
        // A non-JSON 200 is an upstream proxy page or an HTML error, not an answer.
        body = { jsonrpc: '2.0', error: { code: -32603, message: `non-JSON upstream response: ${redact(raw).slice(0, 180)}` } };
      }
    } catch (err) {
      timedOut = Boolean(err && (err.name === 'TimeoutError' || err.name === 'AbortError'));
      transportError = timedOut ? null : err;
    }
    const verdict = verdictOf({ status: response ? response.status : 0, body, transportError, timedOut });
    const record = {
      ...target,
      ...verdict,
      elapsedMs: Date.now() - startedAt,
      authMode: bearer ? bearer.mode : String(cfg.a2aMode || ''),
      principalIsSelfAsserted: Boolean(bearer && bearer.principalIsSelfAsserted),
    };
    // The one structured line per call, and only these fields. A header value,
    // the sentinel, a credential, a request body or a full query string must
    // never reach a log — and the unmatched path segment is caller-selected.
    log.info(`a2a ${record.method} ${record.path} ${record.status} ${record.verdict} ${record.elapsedMs}ms`);
    return record;
  }

  const calls = {
    /**
     * Starts (or resumes) one agent turn. Omit contextId for a fresh step and
     * read it back off the returned task — kagent mints the session.
     */
    send: ({ namespace, name, scope, text, contextId, taskId, metadata, extensions, timeoutMs }) => {
      const parts = [textPart(text)];
      const message = userMessage(parts, { contextId, taskId, metadata, extensions });
      return rpc(A2A_METHODS.send, { namespace, name, scope, contextId, params: { message }, timeoutMs });
    },
    getTask: ({ namespace, name, scope, taskId, contextId, includeArtifacts = false }) => rpc(A2A_METHODS.getTask, {
      namespace, name, scope, contextId, params: { id: taskId, includeArtifacts },
    }),
    listTasks: ({ namespace, name, scope, contextId, pageSize = 50 }) => rpc(A2A_METHODS.listTasks, {
      namespace, name, scope, contextId, params: { pageSize, includeArtifacts: false, ...(contextId ? { contextId } : {}) },
    }),
    cancelTask: ({ namespace, name, scope, taskId, contextId }) => rpc(A2A_METHODS.cancelTask, {
      namespace, name, scope, contextId, params: { id: taskId },
    }),
  };

  return {
    configured,
    rpc,
    calls,
    a2aUrl,
    // The resolved config, so a caller that needs the mode or the timeout reads the
    // SAME values this client dials with instead of re-reading CONFIG.
    config: cfg,
    // The pure parts, reachable from the client so a caller needs one object and
    // a test double has to implement one surface.
    identityHeaders,
    publicHeaders,
    normalizeState,
    isTerminalState,
    isAwaitingState,
    taskText,
  };
}

module.exports = {
  A2A_METHODS,
  A2A_VERSION,
  MAX_RESPONSE_BYTES,
  SEND_TIMEOUT_MS,
  READ_TIMEOUT_MS,
  FLEET_HEADER_PREFIX,
  agentUrl,
  envelope,
  textPart,
  userMessage,
  normalizeState,
  isTerminalState,
  isAwaitingState,
  taskText,
  verdictOf,
  redact,
  identityHeaders,
  publicHeaders,
  assertEmailToken,
  isAssertedMode,
  resolveBearer,
  createA2aClient,
};
