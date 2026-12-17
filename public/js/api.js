// Runtime deployment configuration is a module dependency, so it executes
// before this client reads the API base without blocking the HTML parser.
import '/config.js';
import {
  shouldNotifyAuthenticationRequired,
  shouldRetryAuth,
  createSingleFlight,
} from './auth-retry.mjs';
import { mintedStreamContextQuerySuffix } from './stream-context.mjs';
import { readLlmGatewayFlag } from './llm-gateway.mjs';
import { EULA_REQUIRED_EVENT, isEulaRequiredPayload } from './eula-gate.mjs';

// Thin fetch wrapper around the backend API.

let accessTokenProvider = null;
let requestContext = Object.freeze({ organizationId: '', projectId: '' });

export function setAccessTokenProvider(provider) {
  accessTokenProvider = typeof provider === 'function' ? provider : null;
}

function contextId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && id.length <= 160 && /^[A-Za-z0-9._:-]+$/.test(id) ? id : '';
}

/** Set the validated native Software Factory org/project context applied to API calls. */
export function setRequestContext(value) {
  requestContext = Object.freeze({
    organizationId: contextId(value && value.organizationId),
    projectId: contextId(value && value.projectId),
  });
}

export function getRequestContext() {
  return requestContext;
}

/**
 * A query string from a params object, dropping anything unset.
 *
 * An empty value is never sent: `?project=` would ask the billing route for the
 * rows whose project id is the empty string, which is a different question from
 * "no filter".
 */
function query(params = {}) {
  const parts = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value).trim())}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

// Read per request (see llm-gateway.mjs for the storage contract), so toggling the
// flag applies to the next call without a reload.
function llmGatewayFlag() {
  return readLlmGatewayFlag({
    storage: typeof window === 'undefined' ? null : window.localStorage,
    organizationId: requestContext.organizationId,
  });
}

/** EventSource cannot send custom headers, so its short-lived token-bound context
 * is repeated in the URL. Normal fetch requests use the headers below. */
export function requestContextQuerySuffix() {
  const query = new URLSearchParams();
  if (requestContext.organizationId) query.set('organizationId', requestContext.organizationId);
  if (requestContext.projectId) query.set('projectId', requestContext.projectId);
  const value = query.toString();
  return value ? `&${value}` : '';
}

// A rejected app-auth 401 forces exactly one Firebase token refresh; a parallel
// batch of failing calls coalesces onto that single refresh (see auth-retry).
const runTokenRefresh = createSingleFlight();
function refreshAccessToken() {
  if (!accessTokenProvider) return Promise.resolve(null);
  return runTokenRefresh(() => accessTokenProvider(true));
}

async function readJson(res) {
  try {
    return await res.json();
  } catch (_) {
    return {}; /* empty body */
  }
}

// The gateway returns { error: "msg", code }; the org service returns a nested
// envelope { error: { code, message } }. Read the error code from either shape.
function errorCode(data) {
  const nested = data && data.error && typeof data.error === 'object' ? data.error : null;
  return (data && data.code) || (nested && nested.code) || '';
}

/**
 * Absolute base URL of the gateway API. Empty = same-origin (local dev, where
 * the gateway also serves the SPA). When the SPA is hosted on GCS, deploy-time
 * config.js sets window.__API_BASE__ to the gateway's Cloud Run URL so the
 * cross-origin calls (and SSE) target the API.
 */
export function getApiBase() {
  const base = (typeof window !== 'undefined' && window.__API_BASE__) ? String(window.__API_BASE__) : '';
  return base.replace(/\/+$/, '');
}

/**
 * Re-point the API base at runtime. The SPA bootstraps against the shared
 * gateway (window.__API_BASE__ from config.js), then — after sign-in — resolves
 * its per-org deployment via GET /api/config. When the caller's org has a
 * dedicated per-tenant gateway, auth.js calls setApiBase() with that URL so ALL
 * subsequent calls (REST + SSE, which read getApiBase()) target the tenant
 * gateway. A falsy value keeps same-origin. This is reset on every page load
 * (config.js reruns), so the per-org base is re-derived per session.
 */
export function setApiBase(url) {
  if (typeof window === 'undefined') return;
  window.__API_BASE__ = url ? String(url).replace(/\/+$/, '') : '';
}

/**
 * PUT a file's raw bytes directly to a v4 signed GCS URL minted by
 * api.mintAttachmentUpload(). Deliberately NOT routed through request() —
 * this targets GCS, not our API base, and carries no auth header (the signed
 * URL itself is the credential). XMLHttpRequest, not fetch, for upload progress.
 */
export function uploadToSignedUrl(url, file, { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    if (typeof onProgress === 'function') {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(event.loaded / event.total);
      };
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Upload failed (${xhr.status}).`));
    };
    xhr.onerror = () => reject(new Error('Upload failed due to a network error.'));
    xhr.send(file);
  });
}

function notifyAuthenticationRequired(error) {
  window.dispatchEvent(new CustomEvent('software-factory:auth-required', {
    detail: { message: error?.message || 'Authentication required' },
  }));
}

// A 403 EULA_REQUIRED is a different answer from a 401: the session is fine and
// the caller simply has not accepted the agreement. Dispatched BEFORE the
// auth-required check below so a terms failure can never be routed into the
// expire-the-session path (that would sign the user out over a dialog they declined).
function notifyEulaRequired(error) {
  window.dispatchEvent(new CustomEvent(EULA_REQUIRED_EVENT, {
    detail: { message: error?.message || 'Accept the End User License Agreement to continue.', version: error?.payload?.version || '' },
  }));
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers || {});
  // Context headers are application-owned. Replace rather than merge any
  // caller-supplied values so every request carries the final validated choice.
  headers.delete('X-AI-Fleet-Organization-Id');
  headers.delete('X-AI-Fleet-Project-Id');
  headers.delete('X-AI-Fleet-Llm-Gateway');
  if (requestContext.organizationId) {
    headers.set('X-AI-Fleet-Organization-Id', requestContext.organizationId);
  }
  if (requestContext.projectId) {
    headers.set('X-AI-Fleet-Project-Id', requestContext.projectId);
  }
  const llmGateway = llmGatewayFlag();
  if (llmGateway) headers.set('X-AI-Fleet-Llm-Gateway', llmGateway);
  // `application/json` is not a CORS-safelisted request header. Adding it to a
  // bodyless anonymous GET forces an otherwise unnecessary OPTIONS preflight.
  // Mutations that actually carry our JSON payload still advertise it.
  if (options.body != null && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (accessTokenProvider) {
    try {
      const token = await accessTokenProvider();
      if (token) headers.set('Authorization', `Bearer ${token}`);
    } catch (cause) {
      const error = new Error('Your session has expired. Sign in again to continue.');
      error.code = 'authentication_required';
      error.cause = cause;
      notifyAuthenticationRequired(error);
      throw error;
    }
  }

  let res = await fetch(`${getApiBase()}/api${path}`, { ...options, headers });
  let data = await readJson(res);

  // An app-auth 401 means our Firebase token was rejected mid-session (e.g.
  // clock skew or an expiry the client had not detected). Force ONE token
  // refresh and retry the request once; a parallel batch of failing calls
  // coalesces onto the single refresh. Every other outcome — a connected-tool
  // 401, 403, 500, or a network error — falls straight through untouched.
  if (!res.ok && accessTokenProvider
      && shouldRetryAuth({ status: res.status, code: errorCode(data), path })) {
    let fresh = null;
    try {
      fresh = await refreshAccessToken();
    } catch (_) {
      fresh = null;
    }
    if (fresh) {
      const retryHeaders = new Headers(headers);
      retryHeaders.set('Authorization', `Bearer ${fresh}`);
      res = await fetch(`${getApiBase()}/api${path}`, { ...options, headers: retryHeaders });
      data = await readJson(res);
    }
  }

  if (!res.ok) {
    const nested = data.error && typeof data.error === 'object' ? data.error : null;
    const message = nested ? nested.message : data.error;
    const error = new Error(message || `Request failed (${res.status})`);
    error.status = res.status;
    error.code = errorCode(data);
    // Some rejections carry the authoritative payload alongside the message -
    // a workflow revision conflict returns the current server graph. Without
    // this the caller could only re-fetch to discover what it overwrote.
    error.payload = data;
    if (isEulaRequiredPayload(data)) {
      notifyEulaRequired(error);
      throw error;
    }
    // Connected tools can also return 401. Lock the whole workspace only when
    // the gateway identified an application-auth failure (or while confirming
    // the current application identity), not for an unrelated provider key.
    if (shouldNotifyAuthenticationRequired({
      status: res.status,
      code: error.code,
      path,
      hasAccessTokenProvider: Boolean(accessTokenProvider),
    })) {
      notifyAuthenticationRequired(error);
    }
    throw error;
  }
  return data;
}

// SSE reconnection tuning. EventSource cannot send a bearer, so a short-lived
// stream token rides in the URL (stream-token TTL ~5 min). The native reconnect
// reuses the SAME token, which expires → 401 and the stream dies silently. So we
// own reconnection: re-mint a fresh token (also self-healing a secret rotation)
// and reopen with capped exponential backoff, giving up after a bounded run of
// consecutive failures (reset once a connection opens).
const STREAM_RECONNECT_BASE_MS = 1_000;
const STREAM_RECONNECT_MAX_MS = 30_000;
const STREAM_MAX_CONSECUTIVE_FAILURES = 6;
// A connection that dies before staying open this long is "flapping" rather
// than healthy, and keeps counting toward the consecutive-failure budget
// instead of resetting it — otherwise a platform regression that force-closes
// streams on a short, regular cadence (e.g. an unconfigured Cloud Run request
// timeout) looks like a "fresh success" every time and the breaker never
// engages. 60s clears the 15s SSE heartbeat (services/gateway/src/sse.js
// HEARTBEAT_MS) several times over while staying well below any reasonable
// connection ceiling.
const STREAM_HEALTHY_MS = 60_000;

/**
 * Open an SSE stream that owns its reconnection, and return a `{ close() }`
 * controller. `mintToken()` resolves to `{ token, organizationId, projectId }`;
 * `buildUrl(token, minted)` returns the SSE URL; `onEvent(parsed)` receives each
 * JSON message.
 */
async function openStream({ mintToken, buildUrl, onEvent }) {
  let source = null;
  let stopped = false;
  let failures = 0;
  let retryTimer = null;
  let openedAt = null;

  const mintFailureCanRetry = (error) => {
    if (error?.terminal || error?.code === 'authentication_required') return false;
    const status = Number(error && error.status) || 0;
    return status === 0 || status === 408 || status === 429 || status >= 500;
  };

  const scheduleReconnect = () => {
    if (stopped || failures >= STREAM_MAX_CONSECUTIVE_FAILURES) return;
    const delay = Math.min(STREAM_RECONNECT_BASE_MS * 2 ** failures, STREAM_RECONNECT_MAX_MS);
    failures += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect().catch((error) => {
        // A rejected request (auth, permission, or invalid context) will not
        // heal through retries. Transient network/server failures retain the
        // bounded backoff used for EventSource disconnects.
        if (mintFailureCanRetry(error)) scheduleReconnect();
      });
    }, delay);
  };

  async function connect() {
    if (stopped) return;
    const minted = await mintToken();
    const token = typeof minted?.token === 'string' ? minted.token.trim() : '';
    if (!token) {
      const error = new Error('Stream token is unavailable.');
      error.code = 'stream_token_missing';
      error.terminal = true;
      throw error;
    }
    if (stopped) return;
    openedAt = null;
    source = new EventSource(buildUrl(token, minted));
    source.onopen = () => { openedAt = Date.now(); };
    source.onmessage = (event) => {
      try {
        onEvent(JSON.parse(event.data));
      } catch (_) {
        /* comments/keepalives are not JSON */
      }
    };
    source.onerror = () => {
      // The native reconnect would reuse the (soon-)expired token, so take over:
      // close and re-mint after a backoff rather than let the stream die. Only
      // reset the backoff if this connection was actually healthy for a while
      // (see STREAM_HEALTHY_MS) — a connection that opens and dies faster than
      // that is flapping and must keep counting toward the failure budget even
      // though `onopen` fired.
      if (stopped) return;
      if (openedAt !== null && Date.now() - openedAt >= STREAM_HEALTHY_MS) failures = 0;
      try { source.close(); } catch (_) { /* ignore */ }
      scheduleReconnect();
    };
  }

  try {
    await connect();
  } catch (error) {
    // Preserve best-effort recovery for a temporary minting outage without
    // ever constructing an unauthenticated EventSource. Caller/actionable 4xx
    // responses still reject immediately.
    if (!mintFailureCanRetry(error)) throw error;
    scheduleReconnect();
  }
  return {
    close() {
      stopped = true;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (source) { try { source.close(); } catch (_) { /* ignore */ } }
    },
  };
}

export const api = {
  // Authentication
  getCurrentUser: (options = {}) => request('/auth/me', options),

  // Per-org deployment resolver. Returns { authenticated, status, gatewayUrl,
  // orgName } — which front-facing gateway this session should use. Always
  // fetched from the SHARED gateway (the bootstrap base) before any re-point.
  getRuntimeConfig: (options = {}) => request('/config', options),

  // End User License Agreement. The gateway holds every non-public route behind
  // this acceptance (services/gateway/src/eula.js), so a 403 EULA_REQUIRED from any
  // call means "answer the prompt", not "your session ended". The verdict the UI
  // shows rides on GET /auth/me; the record key is the verified identity, so this
  // body carries only the decision.
  recordEulaDecision: (decision) =>
    request('/eula', { method: 'POST', body: JSON.stringify({ decision }) }),

  // Settings
  getSettings: (options = {}) => request('/settings', options),

  // Workflow designer (per-organization, schema v2). PUT carries the revision
  // the server last returned, so a concurrent edit surfaces as a conflict
  // carrying the server copy instead of silently overwriting it.
  // `{ migrate: true }` asks the gateway to report an unseeded tenant as empty
  // rather than handing back the platform examples, so a localStorage graph
  // still has somewhere to be imported into. See /api/workflows?migrate=1.
  getWorkflows: ({ migrate = false } = {}) => request(migrate ? '/workflows?migrate=1' : '/workflows'),
  createWorkflow: (graph) => request('/workflows', { method: 'POST', body: JSON.stringify(graph) }),
  putWorkflow: (id, graph, revision) => request(`/workflows/${encodeURIComponent(id)}`, {
    method: 'PUT',
    ...(revision == null ? {} : { headers: { 'If-Match': String(revision) } }),
    body: JSON.stringify(graph),
  }),
  deleteWorkflow: (id) => request(`/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  importWorkflows: (workflows) => request('/workflows/import', { method: 'POST', body: JSON.stringify({ workflows }) }),
  // Which Harness / ModelConfig / RemoteMCPServer / AgentTemplate / Agent /
  // EgressPolicy names the kagent namespace actually holds, plus the API group
  // version it serves. Read-only, and answered even when kagent is off.
  kagentCapabilities: () => request('/workflows/kagent/capabilities'),
  // What materializing this workflow would write, and which cluster objects it
  // assumes already exist. Side-effect free: no CR is applied and no binding is
  // recorded, so it is safe to run on a lane the caller cannot publish.
  preflightWorkflow: (workflowId) => request(
    `/workflows/${encodeURIComponent(workflowId)}/preflight`, { method: 'POST', body: '{}' },
  ),
  // The same rendering with the CR bodies, plus whether each node has changed
  // since the last write. Side-effect free like the preflight: no CR is applied
  // and no binding is recorded.
  crPreviewWorkflow: (workflowId, payload = {}) => request(
    `/workflows/${encodeURIComponent(workflowId)}/cr-preview`, { method: 'POST', body: JSON.stringify(payload) },
  ),
  // The CRs one pre-stored harness template would produce. Takes no graph: the
  // server renders the template it stores, so the only inputs are which namespace
  // and WorkerPool to name — query parameters on a GET, because the read harness
  // and workflow viewers need is exactly this one and it changes nothing.
  crPreviewHarnessTemplate: (templateId, params = {}) => {
    const query = new URLSearchParams(
      Object.entries(params).filter(([, value]) => value).map(([key, value]) => [key, String(value)]),
    ).toString();
    return request(
      `/workflows/harness-templates/${encodeURIComponent(templateId)}/cr-preview${query ? `?${query}` : ''}`,
    );
  },
  // Place this graph's Agents (and their Harness/ModelConfig) in the project's
  // namespace. The write the preflight describes.
  materializeWorkflow: (workflowId, payload = {}) => request(
    `/workflows/${encodeURIComponent(workflowId)}/materialize`, { method: 'POST', body: JSON.stringify(payload) },
  ),
  // The runtime half alone: Harness + ModelConfig, for an operator who wants the
  // references in place before publishing Agents one node at a time.
  ensureWorkflowRuntime: (payload = {}) => request(
    '/workflows/runtime/ensure', { method: 'POST', body: JSON.stringify(payload) },
  ),
  // Canvas-created agents and contexts: the tenant's own components, persisted
  // server-side so they survive a different browser.
  getWorkflowAgents: () => request('/workflows/agents'),
  putWorkflowAgent: (id, profile) => request(
    `/workflows/agents/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(profile) },
  ),
  deleteWorkflowAgent: (id) => request(`/workflows/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // A context save carries the designer's fields only; the route keeps whatever the
  // canvas cannot see, so saving an agent card never blanks its runtime binding.
  getWorkflowContexts: () => request('/workflows/contexts'),
  putWorkflowContext: (id, profile) => request(
    `/workflows/contexts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(profile) },
  ),
  deleteWorkflowContext: (id) => request(`/workflows/contexts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  duplicateWorkflow: (id, name) => request(
    `/workflows/${encodeURIComponent(id)}/duplicate`, { method: 'POST', body: JSON.stringify({ name }) },
  ),
  // Platform-wide component list: current harness runtime images plus the
  // published plugin/skill bundle catalogs. Read-only.
  getWorkflowCatalog: () => request('/workflows/catalog'),
  publishWorkflowNode: (workflowId, nodeId) => request(
    `/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/publish`,
    { method: 'POST' },
  ),
  // Which agents the stored graphs offer in chat for THIS caller: the gateway
  // applies the persona grant and the upstream gate verdict, so the rail never
  // decides access in the browser. The collection form is what the agent view
  // uses, because there a person picks an agent rather than a workflow first.
  getChatAgents: () => request('/workflows/chat-agents'),
  getWorkflowChatAgents: (workflowId) => request(
    `/workflows/${encodeURIComponent(workflowId)}/chat-agents`,
  ),
  // ------------------------------------------------------------- lane runs
  //
  // The run ROW is the state machine and the gateway is scale-to-zero, so no call here
  // "runs a workflow": start answers 202 with a row id while the first pass is in
  // flight, and the view polls getWorkflowRun. A rejected start throws with
  // `error.code` ('a2a_not_configured', 'no_runnable_nodes', …) and `error.payload`
  // holding the plan's own diagnosis, which is the honesty table the tab renders.
  workflowRunCapability: () => request('/workflows/runs/capability'),
  startWorkflowRun: (workflowId, payload = {}) => request(
    `/workflows/${encodeURIComponent(workflowId)}/runs`, { method: 'POST', body: JSON.stringify(payload) },
  ),
  listWorkflowRuns: (workflowId, { limit = 0, conversationId = '' } = {}) => request(
    `/workflows/${encodeURIComponent(workflowId)}/runs?${new URLSearchParams({
      ...(limit ? { limit: String(limit) } : {}),
      ...(conversationId ? { conversationId } : {}),
    }).toString()}`,
  ),
  getWorkflowRun: (runId) => request(`/workflows/runs/${encodeURIComponent(runId)}`),
  // The re-entry a wedged row needs; `deferred` in the response means another container
  // holds the lease, which is a normal answer to a concurrent poll.
  continueWorkflowRun: (runId) => request(`/workflows/runs/${encodeURIComponent(runId)}/continue`, { method: 'POST', body: '{}' }),
  decideWorkflowRun: (runId, { decision, nodeId } = {}) => request(
    `/workflows/runs/${encodeURIComponent(runId)}/decision`, { method: 'POST', body: JSON.stringify({ decision, ...(nodeId ? { nodeId } : {}) }) },
  ),
  // Answers an agent parked in input_required. Goes back into the SAME A2A context, so
  // it continues that session instead of opening a new conversation.
  answerWorkflowRun: (runId, text) => request(
    `/workflows/runs/${encodeURIComponent(runId)}/answer`, { method: 'POST', body: JSON.stringify({ text }) },
  ),
  cancelWorkflowRun: (runId) => request(`/workflows/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', body: '{}' }),

  // Projects
  getProjects: () => request('/projects'),
  getTeams: () => request('/projects/teams'),
  getMilestones: (projectId) => request(`/projects/${projectId}/milestones`),

  // Issues / board
  getBoard: (projectId) => request(`/issues/board/${projectId}`),
  moveIssue: (issueId, stateId) =>
    request(`/issues/${issueId}/state`, { method: 'PATCH', body: JSON.stringify({ stateId }) }),
  createProjectTask: (payload) =>
    request('/issues', { method: 'POST', body: JSON.stringify(payload) }),

  // Businesses
  getBusinesses: () => request('/businesses'),
  createBusiness: (payload) =>
    request('/businesses', { method: 'POST', body: JSON.stringify(payload) }),
  updateBusiness: (id, payload) =>
    request(`/businesses/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteBusiness: (id) => request(`/businesses/${id}`, { method: 'DELETE' }),

  // Hosted LLM and Langfuse tracing settings
  getLlmPresets: () => request('/settings/llm-presets'),
  applyLlmPreset: (payload) =>
    request('/settings/llm-preset', { method: 'PUT', body: JSON.stringify(payload) }),
  applyLlmSelection: (payload) =>
    request('/settings/llm-selection', { method: 'PUT', body: JSON.stringify(payload) }),
  // Apply a curated complexity tier to every purpose role at once (the slider).
  applyLlmTier: (tier) =>
    request('/settings/complexity', { method: 'PUT', body: JSON.stringify({ tier }) }),
  saveLlm: (payload) => request('/settings/llm', { method: 'PUT', body: JSON.stringify(payload) }),
  saveLangfuse: (payload) =>
    request('/settings/langfuse', { method: 'PUT', body: JSON.stringify(payload) }),
  saveIntegrations: (payload) =>
    request('/settings/integrations', { method: 'PUT', body: JSON.stringify(payload) }),
  saveAgentRuntime: (payload) =>
    request('/settings/runtime', { method: 'PUT', body: JSON.stringify(payload) }),
  getSettingsJson: () => request('/settings/json'),
  saveSettingsJson: (settings) =>
    request('/settings/json', { method: 'PUT', body: JSON.stringify({ settings }) }),
  getProviderModels: (provider, refresh = false) => {
    const suffix = `?refresh=${refresh ? '1' : '0'}`;
    if (provider === 'codex' || provider === 'claude') {
      return request(`/settings/${provider}/models${suffix}`);
    }
    // Hugging Face has no live model-discovery endpoint (the router hosts many
    // thousands); the catalog presets and the manual model field cover selection.
    if (provider === 'huggingface') return Promise.resolve({ models: [], reachable: true, source: 'catalog' });
    // Antigravity (Gemini) has no live model-discovery endpoint here; the catalog
    // presets and the manual model field cover selection.
    if (provider === 'antigravity') return Promise.resolve({ models: [], reachable: true, source: 'catalog' });
    // Qoder inference runs inside qodercli (model tiers, not a listable endpoint);
    // the catalog presets and the manual model field cover selection.
    if (provider === 'qoder') return Promise.resolve({ models: [], reachable: true, source: 'catalog' });
    return Promise.reject(new Error(`Unsupported LLM provider: ${provider}`));
  },

  // Deep-agent provider selection + Codex (OpenAI via OAuth)
  setProvider: (llmProvider, role = 'global') =>
    request('/settings/provider', { method: 'PUT', body: JSON.stringify({ llmProvider, role }) }),
  getCodexStatus: () => request('/settings/codex'),
  saveCodex: (payload) => request('/settings/codex', { method: 'POST', body: JSON.stringify(payload) }),
  logoutCodex: () => request('/settings/codex', { method: 'DELETE' }),
  testCodex: () => request('/settings/codex/test', { method: 'POST' }),

  // Claude (Anthropic via OAuth). Paste-code flow: open the URL, paste code#state back.
  getClaudeStatus: () => request('/settings/claude'),
  startClaudeLogin: () => request('/settings/claude/login'),
  exchangeClaude: (code) => request('/settings/claude/exchange', { method: 'POST', body: JSON.stringify({ code }) }),
  saveClaude: (payload) => request('/settings/claude', { method: 'POST', body: JSON.stringify(payload) }),
  logoutClaude: () => request('/settings/claude', { method: 'DELETE' }),
  testClaude: () => request('/settings/claude/test', { method: 'POST' }),

  // Roles (assume member)
  getMembers: () => request('/roles/members'),
  getAssumedRole: () => request('/roles/assumed'),
  assumeRole: (id) => request('/roles/assumed', { method: 'PUT', body: JSON.stringify({ id }) }),
  clearRole: () => request('/roles/assumed', { method: 'DELETE' }),

  // Agent
  getAgentConfig: () => request('/agent/config'),
  saveAgentConfig: (payload) =>
    request('/agent/config', { method: 'PUT', body: JSON.stringify(payload) }),
  getAgentStatus: (options = {}) => request('/agent/status', options),
  getAgentModels: () => request('/agent/models'),
  getAgentLabels: () => request('/agent/labels'),
  getAgentCandidates: () => request('/agent/candidates'),
  getJobs: (options = {}) => request('/agent/jobs', options),
  getCoderStatus: (options = {}) => request('/coder', options),
  // Durable pipeline run: { run, stages }. The Repository rail reads branch + review
  // URL out of stages[].result.output, which is where the coding stage records them.
  getPipelineRun: (runId, options = {}) =>
    request(`/pipeline/runs/${encodeURIComponent(runId)}`, options),
  runAgentNow: () => request('/agent/run-now', { method: 'POST' }),
  enqueueProject: (payload) => request('/agent/enqueue', { method: 'POST', body: JSON.stringify(payload) }),
  // Short-lived token authorizing an EventSource (which cannot send a bearer header).
  getStreamToken: (conversationId) =>
    request(`/agent/stream-token?conversationId=${encodeURIComponent(conversationId)}`),
  // Open an SSE stream of a conversation's intermittent agent responses. Returns
  // a { close() } controller; onEvent receives each parsed event. Reconnection
  // (with a freshly-minted token) is handled internally — see openStream. The
  // Token-bound context returned by minting is repeated in the URL. Do not
  // re-read mutable requestContext here: the user may switch projects between
  // mint and EventSource construction.
  openAgentStream: (conversationId, onEvent) => openStream({
    mintToken: () => api.getStreamToken(conversationId),
    buildUrl: (token, minted) => `${getApiBase()}/api/agent/stream?conversationId=${encodeURIComponent(conversationId)}&t=${encodeURIComponent(token)}${mintedStreamContextQuerySuffix(minted)}`,
    onEvent,
  }),
  // Short-lived token authorizing the authenticated workspace EventSource.
  getWorkspaceStreamToken: () => request('/agent/workspace-stream-token'),
  // Open the workspace SSE stream — typed status/jobs/coder/gate snapshots that
  // replace the old 5s polling loops. Returns a { close() } controller; onEvent
  // receives each parsed event. Reconnection is handled internally (openStream).
  // The authoritative token-bound context is repeated in the URL.
  openWorkspaceStream: (onEvent) => openStream({
    mintToken: () => api.getWorkspaceStreamToken(),
    buildUrl: (token, minted) => `${getApiBase()}/api/agent/workspace-stream?t=${encodeURIComponent(token)}${mintedStreamContextQuerySuffix(minted)}`,
    onEvent,
  }),
  routeAgentMessage: (payload) =>
    request('/agent/message', { method: 'POST', body: JSON.stringify(payload) }),
  // Guest demo (routes mounted before the auth gate). The body is a bare
  // choiceId: the demo prompt is built server-side from the fixed table, and
  // the orchestrator pins the run to the demo org. Cost is demo-org rows only.
  runDemoChoice: (choiceId) =>
    request('/demo/run', { method: 'POST', body: JSON.stringify({ choiceId: String(choiceId || '') }) }),
  getDemoCost: () => request('/demo/cost'),
  // Agent Substrate (execution substrate) + unified guardrails.
  saveAgentPattern: (payload = {}) =>
    request('/agent/substrate/pattern', { method: 'POST', body: JSON.stringify(payload) }),
  getSubstrateStatus: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/agent/substrate/status${query ? `?${query}` : ''}`);
  },
  runSubstrateActor: (payload = {}) =>
    request('/agent/substrate/run', { method: 'POST', body: JSON.stringify(payload) }),
  // Actor lifecycle behind the run cards. Only the actor NAME travels from the
  // browser: the atespace every call is scoped to is resolved server-side from the
  // pinned workspace context, so a name from another tenant reads as absent. The
  // name is encoded into the path segment rather than a query, so it cannot widen
  // the route it targets.
  suspendSubstrateActor: (name) =>
    request(`/agent/substrate/actors/${encodeURIComponent(name)}/suspend`, { method: 'POST' }),
  resumeSubstrateActor: (name) =>
    request(`/agent/substrate/actors/${encodeURIComponent(name)}/resume`, { method: 'POST' }),
  deleteSubstrateActor: (name) =>
    request(`/agent/substrate/actors/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  syncSubstrateSecrets: (payload = {}) =>
    request('/agent/substrate/secrets/sync', { method: 'PUT', body: JSON.stringify(payload) }),
  getGuardrail: () => request('/agent/guardrail'),
  saveGuardrail: (spec) =>
    request('/agent/guardrail', { method: 'POST', body: JSON.stringify({ spec }) }),
  searchAgentKnowledge: (payload) =>
    request('/agent/knowledge-search', { method: 'POST', body: JSON.stringify(payload) }),
  // Typed workspace memory (user | business | project | task | workspace).
  searchMemory: (payload) =>
    request('/agent/memory-search', { method: 'POST', body: JSON.stringify(payload) }),
  saveMemory: (payload) =>
    request('/agent/memory', { method: 'POST', body: JSON.stringify(payload) }),
  listMemory: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/agent/memory${query ? `?${query}` : ''}`);
  },
  deleteMemory: (id) => request(`/agent/memory/${id}`, { method: 'DELETE' }),
  // The global discovery-question bank (platform defaults + this org's overrides)
  // and how much of it agent memory can already answer.
  listGlobalQuestions: () => request('/agent/global-questions'),
  createGlobalQuestion: (payload = {}) =>
    request('/agent/global-questions', { method: 'POST', body: JSON.stringify(payload) }),
  updateGlobalQuestion: (id, patch = {}) =>
    request(`/agent/global-questions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  removeGlobalQuestion: (id) =>
    request(`/agent/global-questions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Proposals only — nothing is written until the admin saves one.
  assistGlobalQuestions: (payload = {}) =>
    request('/agent/global-questions/ai-assist', { method: 'POST', body: JSON.stringify(payload) }),
  getQuestionCoverage: (payload = {}) =>
    request('/agent/global-questions/coverage', { method: 'POST', body: JSON.stringify(payload) }),
  // Requirement-readiness preflight — runs before the pipeline; returns a signal + criteria.
  evaluateBusiness: (payload) =>
    request('/agent/business/evaluate', { method: 'POST', body: JSON.stringify(payload) }),
  // Durable approval gates for amber/red requirements (poll, approve, refine).
  getBusinessGate: (id) => request(`/agent/business/gates/${id}`),
  approveBusinessGate: (id) =>
    request(`/agent/business/gates/${id}/approve`, { method: 'POST' }),
  reevaluateBusinessGate: (id, input) =>
    request(`/agent/business/gates/${id}/reevaluate`, { method: 'POST', body: JSON.stringify({ input }) }),
  // On-demand 6-step business pipeline (fraud, revenue, memory, spec, design, scheduler).
  prepareBusiness: (payload) =>
    request('/agent/business/prepare', { method: 'POST', body: JSON.stringify(payload) }),
  // Conversation threads (agent workspace history).
  listConversations: (options = {}) => request('/agent/conversations', options),
  createConversation: (payload = {}) =>
    request('/agent/conversations', { method: 'POST', body: JSON.stringify(payload) }),
  getConversation: (id, options = {}) => request(`/agent/conversations/${id}`, options),
  appendConversationMessages: (id, messages) =>
    request(`/agent/conversations/${id}/messages`, { method: 'POST', body: JSON.stringify({ messages }) }),
  renameConversation: (id, title) =>
    request(`/agent/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
  deleteConversation: (id) => request(`/agent/conversations/${id}`, { method: 'DELETE' }),
  // Chat attachments: mint a signed GCS upload URL, then PUT bytes directly to
  // it via uploadToSignedUrl() below (not through this request() wrapper —
  // that targets our own API base, not GCS).
  getAttachmentTypes: () => request('/agent/attachment-types'),
  mintAttachmentUpload: (conversationId, { filename, mimeType, size }) =>
    request(`/agent/conversations/${conversationId}/attachments`, { method: 'POST', body: JSON.stringify({ filename, mimeType, size }) }),
  completeAttachmentUpload: (conversationId, attachmentId) =>
    request(`/agent/conversations/${conversationId}/attachments/${attachmentId}/complete`, { method: 'POST' }),
  listAttachments: (conversationId) => request(`/agent/conversations/${conversationId}/attachments`),
  deleteAttachment: (conversationId, attachmentId) =>
    request(`/agent/conversations/${conversationId}/attachments/${attachmentId}`, { method: 'DELETE' }),
  searchAttachments: (conversationId, query) =>
    request(`/agent/conversations/${conversationId}/attachments/search?q=${encodeURIComponent(query)}`),
  askAboutAttachments: (conversationId, question) =>
    request(`/agent/conversations/${conversationId}/attachments/ask`, { method: 'POST', body: JSON.stringify({ question }) }),
  enrichInput: (payload) =>
    request('/agent/enrich-input', { method: 'POST', body: JSON.stringify(payload) }),
  clearFinishedJobs: () => request('/agent/jobs', { method: 'DELETE' }),
  deleteJob: (id) => request(`/agent/jobs/${id}`, { method: 'DELETE' }),

  // Locale suggestions use browser language hints plus best-effort server IP
  // geolocation. On-device model inference was removed, so translation answers
  // from its deterministic fallback path.
  getLocaleSuggestions: (languages = [], options = {}) => {
    const query = new URLSearchParams({ languages: languages.join(',') });
    return request(`/locale/suggestions?${query}`, options);
  },
  translateUi: (payload) =>
    request('/locale/translate', { method: 'POST', body: JSON.stringify(payload) }),

  // Operational views backed by bounded Langfuse and local health queries.
  getAnalytics: () => request('/observability/analytics'),
  getTroubleshooting: () => request('/observability/troubleshooting'),

  // Cost monitoring + billing (proxied to services/billing/src/billing-api.js).
  // The org is resolved SERVER-SIDE by the gateway from the caller's token — the
  // client never sends an org id. Mutations require org-admin (re-checked there).
  billing: {
    getSummary: () => request('/billing/summary'),
    getUsage: (groupBy = 'project', period = 'week') =>
      request(`/billing/usage?groupBy=${encodeURIComponent(groupBy)}&period=${encodeURIComponent(period)}`),
    getTaskUsage: (taskId) => request(`/billing/usage/task/${encodeURIComponent(taskId)}`),
    // POST /billing/recharge is a QUOTE: it returns the GST breakdown and credits
    // nothing. Credit only arrives from a settle of an order the gateway confirms,
    // so nothing here may be labelled "add credits". A quote names a package — the
    // rate card authors the price, and an `amountInr` in this body is a 400.
    rechargeQuote: (packageId) =>
      request('/billing/recharge', { method: 'POST', body: JSON.stringify({ packageId }) }),
    createRechargeOrder: (payload = {}) => request('/billing/recharge/create-order', { method: 'POST', body: JSON.stringify(payload) }),
    settleRecharge: (orderId) => request('/billing/recharge/settle', { method: 'POST', body: JSON.stringify({ orderId }) }),
    updateConfig: (payload) => request('/billing/config', { method: 'PUT', body: JSON.stringify(payload) }),
    createCashfreeMandate: (payload = {}) => request('/billing/cashfree/create-mandate', { method: 'POST', body: JSON.stringify(payload) }),
    verifyCashfreeMandate: (subscriptionId) => request('/billing/cashfree/verify-mandate', { method: 'POST', body: JSON.stringify({ subscriptionId }) }),
    createCashfreeOrder: (payload = {}) => request('/billing/cashfree/create-order', { method: 'POST', body: JSON.stringify(payload) }),
    verifyCashfreeOrder: (orderId) => request('/billing/cashfree/verify-order', { method: 'POST', body: JSON.stringify({ orderId }) }),
    createRazorpayOrder: (payload = {}) => request('/billing/razorpay/create-order', { method: 'POST', body: JSON.stringify(payload) }),
    verifyRazorpayOrder: (payload = {}) => request('/billing/razorpay/verify-order', { method: 'POST', body: JSON.stringify(payload) }),
    // The Usage page's FlexPrice reads (services/billing/src/flexprice-reads.js).
    // Read-only, and the org→wallet resolution is server-side: these send a range
    // or a page, never an org id, a key, or a FlexPrice endpoint.
    getFlexpriceOverview: () => request('/billing/flexprice/overview'),
    getFlexpriceHeatmap: (params = {}) => request(`/billing/flexprice/heatmap${query(params)}`),
    getFlexpriceTrend: (params = {}) => request(`/billing/flexprice/trend${query(params)}`),
    getFlexpriceBreakdown: (params = {}) => request(`/billing/flexprice/usage-breakdown${query(params)}`),
    getFlexpriceLog: (params = {}) => request(`/billing/flexprice/log${query(params)}`),
  },

  identity: {
    createSession: (checks) =>
      request('/identity/sessions', { method: 'POST', body: JSON.stringify({ checks }) }),
    getSession: (sessionId) => request(`/identity/sessions/${encodeURIComponent(sessionId)}`),
    getResult: (sessionId) => request(`/identity/sessions/${encodeURIComponent(sessionId)}/result`),
    completeMock: (sessionId) =>
      request(`/identity/sessions/${encodeURIComponent(sessionId)}/mock-complete`, { method: 'POST' }),
    revoke: (sessionId) =>
      request(`/identity/sessions/${encodeURIComponent(sessionId)}/revoke`, { method: 'POST' }),
  },

  // Organization service (services/org via /api/org/*). The `me` surface is
  // available to any signed-in user (personal projects + create-org); the org
  // tenant surface needs an org role and the org service enforces per-org RBAC.
  org: {
    // Personal workspace (org-less friendly) — /api/org/me/*
    getMe: () => request('/org/me'),
    getContext: () => request('/org/me/context'),
    createOrganization: (payload) =>
      request('/org/me/organizations', { method: 'POST', body: JSON.stringify(payload) }),
    listPersonalProjects: () => request('/org/me/projects'),
    createPersonalProject: (payload) =>
      request('/org/me/projects', { method: 'POST', body: JSON.stringify(payload) }),
    getPersonalProject: (id) => request(`/org/me/projects/${id}`),
    updatePersonalProject: (id, payload) =>
      request(`/org/me/projects/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
    deletePersonalProject: (id) => request(`/org/me/projects/${id}`, { method: 'DELETE' }),
    // Self-declared actor persona (engineer / client / org-manager), captured
    // once at onboarding.
    setPersona: (persona) =>
      request('/org/me/persona', { method: 'PUT', body: JSON.stringify({ persona }) }),
    // Pending org/project invitations addressed to the caller's email (surfacing
    // only — acceptance still consumes the emailed single-use token).
    listPendingInvitations: () => request('/org/me/pending-invitations'),
    // Link a second sign-in method, proven by a second IdP token.
    linkIdentity: (token) =>
      request('/org/me/linked-identities', { method: 'POST', body: JSON.stringify({ token }) }),

    // Organization tenant surface — /api/org/*
    getCurrentOrganization: () => request('/org/organizations/current'),
    listOrgProjects: () => request('/org/projects'),
    createOrgProject: (payload) =>
      request('/org/projects', { method: 'POST', body: JSON.stringify(payload) }),
    listOrgUsers: () => request('/org/users'),
    listInvitations: () => request('/org/invitations'),
    createInvitation: (payload) =>
      request('/org/invitations', { method: 'POST', body: JSON.stringify(payload) }),
    resendInvitation: (id) =>
      request(`/org/invitations/${encodeURIComponent(id)}/resend`, { method: 'POST' }),
    revokeInvitation: (id) =>
      request(`/org/invitations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    acceptInvitation: (token) =>
      request('/org/invitations/accept', { method: 'POST', body: JSON.stringify({ token }) }),
    listProjectMembers: (projectId) => request(`/org/projects/${projectId}/members`),
    addProjectMember: (projectId, payload) =>
      request(`/org/projects/${projectId}/members`, { method: 'POST', body: JSON.stringify(payload) }),
    removeProjectMember: (projectId, userId) =>
      request(`/org/projects/${projectId}/members/${userId}`, { method: 'DELETE' }),

    // Project access mode: INVITE_ONLY (default) vs ORG_WIDE (every org member).
    setProjectAccessMode: (projectId, accessMode) =>
      request(`/org/projects/${projectId}/access-mode`, {
        method: 'PATCH', body: JSON.stringify({ access_mode: accessMode }),
      }),
    // Per-project invitations for a single outside-domain individual.
    listProjectInvitations: (projectId) => request(`/org/projects/${projectId}/invitations`),
    createProjectInvitation: (projectId, payload) =>
      request(`/org/projects/${projectId}/invitations`, { method: 'POST', body: JSON.stringify(payload) }),
    revokeProjectInvitation: (projectId, invitationId) =>
      request(`/org/projects/${projectId}/invitations/${encodeURIComponent(invitationId)}`, { method: 'DELETE' }),
    acceptProjectInvitation: (token) =>
      request('/org/project-invitations/accept', { method: 'POST', body: JSON.stringify({ token }) }),
    // External-org grants: hand a whole project to a partner org (outsourcing).
    listExternalGrants: (projectId) => request(`/org/projects/${projectId}/external-grants`),
    createExternalGrant: (projectId, payload) =>
      request(`/org/projects/${projectId}/external-grants`, { method: 'POST', body: JSON.stringify(payload) }),
    revokeExternalGrant: (projectId, collaboratorOrgId) =>
      request(`/org/projects/${projectId}/external-grants/${encodeURIComponent(collaboratorOrgId)}`, { method: 'DELETE' }),
  },

  // Settings-policy service (services/settings via /api/settings-policy/*). Stores
  // the org→project→user include/exclude cascade for harness/tools/skills/plugins.
  // The `me` surface is auth-only; org/project surfaces need an org role and the
  // service enforces per-org / per-project RBAC (cross-org → 404).
  settingsPolicy: {
    // Item universe (choices) + the caller's resolved effective policy.
    getUniverse: () => request('/settings-policy/settings/universe'),
    getEffective: (projectId) =>
      request(`/settings-policy/settings/effective${projectId ? `?project_id=${projectId}` : ''}`),
    preflight: (payload) =>
      request('/settings-policy/settings/preflight', { method: 'POST', body: JSON.stringify(payload) }),

    // Org-scope policy (org admin).
    getOrgPolicy: () => request('/settings-policy/settings/org'),
    setOrgPolicy: (payload) =>
      request('/settings-policy/settings/org', { method: 'PUT', body: JSON.stringify(payload) }),

    // Project-scope policy (project admin, org-scoped).
    getProjectPolicy: (projectId) => request(`/settings-policy/settings/project/${projectId}`),
    setProjectPolicy: (projectId, payload) =>
      request(`/settings-policy/settings/project/${projectId}`, { method: 'PUT', body: JSON.stringify(payload) }),

    // User-scope policy (any signed-in user) — /api/settings-policy/me/*
    getMyPolicy: () => request('/settings-policy/me/settings'),
    setMyPolicy: (payload) =>
      request('/settings-policy/me/settings', { method: 'PUT', body: JSON.stringify(payload) }),

    // Per-scope OPERATIONAL prefs (readable, non-secret; merge semantics). These
    // are the scope-ladder overrides for complexity/provider/runtime/tracker/
    // tracing; the effective response resolves them user > project > org.
    setOrgPrefs: (prefs) =>
      request('/settings-policy/settings/org', { method: 'PUT', body: JSON.stringify({ prefs }) }),
    setProjectPrefs: (projectId, prefs) =>
      request(`/settings-policy/settings/project/${projectId}`, { method: 'PUT', body: JSON.stringify({ prefs }) }),
    setMyPrefs: (prefs) =>
      request('/settings-policy/me/settings', { method: 'PUT', body: JSON.stringify({ prefs }) }),

    // Per-scope pref LOCKS (REPLACE semantics — the full list replaces this
    // scope's locks). A locked pref key can't be overridden by a lower scope.
    setOrgLocks: (locks) =>
      request('/settings-policy/settings/org', { method: 'PUT', body: JSON.stringify({ locks }) }),
    setProjectLocks: (projectId, locks) =>
      request(`/settings-policy/settings/project/${projectId}`, { method: 'PUT', body: JSON.stringify({ locks }) }),

    // Per-org KMS-encrypted secret VAULT (org admin). This is the credential
    // source proxied agents read (via the settings service S2S resolver), with a
    // per-key source capability. Write-only: GET returns only
    // `{set, source, allowed_sources}`. A combined values+selection PUT is atomic;
    // the dedicated selection routes remain for older clients.
    getOrgSecrets: () => request('/settings-policy/settings/org/secrets'),
    setOrgSecrets: (values, selection = undefined) =>
      request('/settings-policy/settings/org/secrets', {
        method: 'PUT',
        body: JSON.stringify({ values, ...(selection ? { selection } : {}) }),
      }),
    setOrgSecretSelection: (selection) =>
      request('/settings-policy/settings/org/secrets/selection', { method: 'PUT', body: JSON.stringify({ selection }) }),

    // Secure-token collection (secrets.archagentix.com) for the two credentials
    // that are NOT stored in the KMS vault: qoderAccessToken + openrouterApiKey.
    // The browser encrypts in the pop-up, the settings service decrypts the
    // one-time share and writes it to per-tenant Secret Manager. Org-admin, org
    // scope only. All three return the masked {provider, configured, source,
    // updated_at} — never the value.
    getSecureToken: (provider) =>
      request(`/settings-policy/settings/org/secure-token?provider=${encodeURIComponent(provider)}`),
    setSecureToken: (body) =>
      request('/settings-policy/settings/org/secure-token', { method: 'POST', body: JSON.stringify(body) }),
    deleteSecureToken: (provider) =>
      request(`/settings-policy/settings/org/secure-token?provider=${encodeURIComponent(provider)}`, { method: 'DELETE' }),
    getProjectSecrets: (projectId) =>
      request(`/settings-policy/settings/project/${projectId}/secrets`),
    setProjectSecrets: (projectId, values, selection = undefined) =>
      request(`/settings-policy/settings/project/${projectId}/secrets`, {
        method: 'PUT',
        body: JSON.stringify({ values, ...(selection ? { selection } : {}) }),
      }),
    setProjectSecretSelection: (projectId, selection) =>
      request(`/settings-policy/settings/project/${projectId}/secrets/selection`, {
        method: 'PUT', body: JSON.stringify({ selection }),
      }),

    // Non-secret org connector routing metadata. Jira origins are validated by
    // settings service as HTTPS Atlassian Cloud origins.
    getOrgConnectors: () => request('/settings-policy/settings/org/connectors'),
    setOrgConnectors: (payload) =>
      request('/settings-policy/settings/org/connectors', { method: 'PUT', body: JSON.stringify(payload) }),
    getConnectorReadiness: (projectId) =>
      request(`/settings-policy/settings/org/connectors/readiness${projectId ? `?project_id=${projectId}` : ''}`),
  },
};
