'use strict';

const { TRACEPARENT_HEADER, cleanTraceparent } = require('@software-factory/shared-core/traceparent');

/** Browser-selected native Software Factory scope. These names are part of the public API. */
const ORGANIZATION_HEADER = 'x-ai-fleet-organization-id';
const PROJECT_HEADER = 'x-ai-fleet-project-id';
// Per-request LLM gateway feature flag (browser opt-in). Unlike the tenant ids
// above it is not identity — just an allowlisted selector — so it is parsed
// directly from the header on both the validated and raw context branches.
const LLM_GATEWAY_HEADER = 'x-ai-fleet-llm-gateway';
// Allowlist lives in shared-core (CONFIG.LLM_GATEWAY_MODES) so a mode accepted
// here cannot be silently dropped by a downstream hop that re-spells the names.
// Per-request opt-in (browser header, e.g. via the ModHeader extension) for the
// global notifications workspace stream — see public/js/notifications.js. Off
// by default: an open SSE stream keeps the gateway's Cloud Run instance
// continuously billed (cpu_idle only saves cost in gaps BETWEEN requests, and a
// long-lived stream never creates one), so nobody gets it unless they ask.
const NOTIFICATIONS_HEADER = 'x-ai-fleet-notifications';
// Per-request opt-in (browser header) for the deprecated SPA tabs (Business,
// Board, Identity, Agent jobs). They are removed from the default sidebar and
// stay reachable only when the request carries `x-ai-fleet-deprecated: true`.
const DEPRECATED_HEADER = 'x-ai-fleet-deprecated';
// Per-request opt-in (browser header) for the to-be-released SPA pages (Call
// Recorder, Projects, Organization, Analytics, Cost, Usage, Troubleshooting,
// Settings). They are hidden from the sidebar and direct links until these
// features ship, and stay reachable only when the request carries
// `x-ai-fleet-to-bereleased: true`.
const TO_BE_RELEASED_HEADER = 'x-ai-fleet-to-bereleased';
// W3C trace context. Unlike the ids above this is not tenant state — it is the
// handle that ties one run's logs, Pub/Sub messages, jobs and traces together,
// so it is read from the request and re-emitted on every downstream call.
const MAX_CONTEXT_ID_CHARS = 160;

function cleanContextId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id || id.length > MAX_CONTEXT_ID_CHARS) return '';
  // Context ids are opaque, but never allow control characters or separators
  // that cannot occur in UUID/document ids and are unsafe in HTTP headers.
  return /^[A-Za-z0-9._:-]+$/.test(id) ? id : '';
}

function header(req, name) {
  if (req && typeof req.get === 'function') return req.get(name) || '';
  return req && req.headers ? req.headers[name] || '' : '';
}

/** Normalize the llm-gateway selector; anything off the allowlist is dropped. */
function cleanLlmGateway(value) {
  return require('@software-factory/shared-core/config').normalizeLlmGatewayMode(value);
}

/** True when the request opted into the notifications stream via any non-blank header value. */
function notificationsRequested(req) {
  return header(req, NOTIFICATIONS_HEADER).trim() !== '';
}

/** True only when the request explicitly opted into the deprecated SPA tabs. */
function deprecatedUiRequested(req) {
  return header(req, DEPRECATED_HEADER).trim().toLowerCase() === 'true';
}

/** True only when the request explicitly opted into the to-be-released SPA pages. */
function toBeReleasedUiRequested(req) {
  return header(req, TO_BE_RELEASED_HEADER).trim().toLowerCase() === 'true';
}

/**
 * Availability gate for the per-request llm-gateway flag: a deployment with no
 * provisioned gateway drops the header at ingestion, so no task record ever
 * carries a dead flag. This is a coarse "at least one mode is provisioned"
 * gate — the mode itself is allowlisted by cleanLlmGateway (CONFIG.LLM_GATEWAY_MODES,
 * langsmith only) and re-checked per-mode in resolveLlm, so a run flagged for
 * an unprovisioned gateway stays on the direct path rather than a broken one.
 * Lazy require keeps this module import-light for tests.
 */
function llmGatewayAvailable() {
  const modes = Object.values(require('@software-factory/shared-core/config').CONFIG.LLM_GATEWAY_MODES);
  return modes.some((entry) => entry.block.enabled);
}

function requestContext(req, { llmGatewayEnabled = llmGatewayAvailable() } = {}) {
  const llmGateway = llmGatewayEnabled ? cleanLlmGateway(header(req, LLM_GATEWAY_HEADER)) : '';
  const traceparent = cleanTraceparent(header(req, TRACEPARENT_HEADER));
  const validated = req && req.fleetContext;
  if (validated && typeof validated === 'object') {
    return Object.freeze({
      organizationId: cleanContextId(validated.organizationId),
      projectId: cleanContextId(validated.projectId),
      // The default-project verdict comes from the org service's context payload
      // and nothing else: it is deliberately absent from the header branch below,
      // so a caller cannot assert it, and contextHeaders never forwards it.
      isDefaultProject: validated.isDefaultProject === true,
      llmGateway,
      traceparent,
    });
  }
  return Object.freeze({
    organizationId: cleanContextId(header(req, ORGANIZATION_HEADER)),
    projectId: cleanContextId(header(req, PROJECT_HEADER)),
    isDefaultProject: false,
    llmGateway,
    traceparent,
  });
}

function contextHeaders(context) {
  const source = context || {};
  const organizationId = cleanContextId(source.organizationId);
  const projectId = cleanContextId(source.projectId);
  const llmGateway = cleanLlmGateway(source.llmGateway);
  // Continues the caller's trace rather than starting a new one. Emitted for
  // every downstream hop, including internal service-to-service calls.
  const traceparent = cleanTraceparent(source.traceparent);
  return {
    ...(organizationId ? { [ORGANIZATION_HEADER]: organizationId } : {}),
    ...(projectId ? { [PROJECT_HEADER]: projectId } : {}),
    ...(llmGateway ? { [LLM_GATEWAY_HEADER]: llmGateway } : {}),
    ...(traceparent ? { [TRACEPARENT_HEADER]: traceparent } : {}),
  };
}

function forwardRequestContext(req, headers) {
  Object.assign(headers, contextHeaders(requestContext(req)));
  return headers;
}

/** A dedicated tenant gateway must never act for a different selected org. */
function enforcePinnedOrganization(pinnedOrganizationId) {
  const pinned = cleanContextId(pinnedOrganizationId);
  return function pinnedOrganization(req, res, next) {
    const selected = requestContext(req).organizationId;
    if (pinned && selected && selected !== pinned) {
      return res.status(404).json({ error: 'Organization context not found.', code: 'context_not_found' });
    }
    return next();
  };
}

/** Operational tenant routes require an authoritative selected organization. */
function requireOrganizationContext() {
  return function selectedOrganization(req, res, next) {
    if (req && req.auth && req.auth.mode === 'disabled') return next();
    const selected = requestContext(req).organizationId;
    if (!selected) {
      return res.status(403).json({
        error: 'Select an organization before using this workspace.',
        code: 'organization_context_required',
      });
    }
    return next();
  };
}

module.exports = {
  ORGANIZATION_HEADER,
  PROJECT_HEADER,
  LLM_GATEWAY_HEADER,
  NOTIFICATIONS_HEADER,
  DEPRECATED_HEADER,
  TO_BE_RELEASED_HEADER,
  MAX_CONTEXT_ID_CHARS,
  cleanContextId,
  cleanLlmGateway,
  notificationsRequested,
  deprecatedUiRequested,
  toBeReleasedUiRequested,
  requestContext,
  contextHeaders,
  forwardRequestContext,
  enforcePinnedOrganization,
  requireOrganizationContext,
};
