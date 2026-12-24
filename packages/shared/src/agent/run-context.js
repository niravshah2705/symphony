'use strict';

/**
 * One attribution spine for every traced agent run.
 *
 * A trace is only answerable if the run that produced it says who it was for. The
 * reference shape is `identityHeaders()` in services/gateway/src/kagent-a2a.js —
 * org / project / user / harness / session on one wire — and this module is the same
 * dimension set for the harness side, so the planner, the coder, a pipeline stage, a
 * substrate actor and a chat turn are all filterable on identical fields instead of
 * five local conventions.
 *
 * Two things this exists to fix, both observable today:
 *
 *   1. A substrate actor re-enters the dispatcher from an HTTP body
 *      (agent/substrate-actor.js) that carried no attribution, so the actor-side
 *      trace landed with `userId: null`, no session and no `org:`/`project:` tags —
 *      the run that actually spent the tokens was the one nobody could attribute.
 *      `toWire()` / `fromWire()` are the pair that crosses that boundary.
 *   2. `sessionId` was never a conversation. Callers minted a fresh uuid per run
 *      (agent/plan.js, agent/coder.js) and pipeline stages fell back to the Linear
 *      issue id, so a 24-turn run could not be read as one session and a chat could
 *      not be joined to the `conv_*` transcript the UI is showing. `sessionId` here
 *      prefers a real conversation and keeps `runId` as its own dimension — one
 *      session, many runs, which is what makes the per-turn grouping possible.
 *
 * Nothing is invented when a source omits it: an absent dimension is `''` and simply
 * does not appear in the metadata or the tags. A trace stamped with `user:` pointing
 * at an empty string is worse than one without the tag, because it reads as "this run
 * had no user" rather than "we do not know".
 *
 * This module owns the KEY NAMES for the attribution dimensions (the same rule
 * CLAUDE.md states for metric names — one owner, so writer and reader cannot drift).
 * Phase B's context keys live beside these, not in a second place.
 */

/** The one shape. Frozen, flat, strings only. */
const RUN_CONTEXT_KEYS = Object.freeze([
  'userId', 'orgId', 'projectId', 'projectName', 'agent',
  'harness', 'runtime', 'taskId', 'runId', 'sessionId',
]);

/**
 * Cap on every dimension. Values arrive from a request body the actor has to trust
 * only as far as its own JWT checks, and a tag of any length is accepted by the sink,
 * so the bound is what stops one malformed body from filling a trace field. `identityHeaders`
 * uses the same 200.
 */
const MAX_DIMENSION_CHARS = 200;
const MAX_TAGS = 64;

/**
 * Metadata keys, in the wire format the reader (fleet BFF, Analytics) queries.
 * `session_id` deliberately matches agent/trace-annotations.js so a run that was
 * annotated the old way and one built here group on the same field.
 */
const METADATA_KEYS = Object.freeze({
  userId: 'user_id',
  orgId: 'org_id',
  projectId: 'project_id',
  projectName: 'project_name',
  agent: 'agent_name',
  harness: 'harness_name',
  runtime: 'agent_runtime',
  taskId: 'task_id',
  runId: 'run_id',
  sessionId: 'session_id',
});

/**
 * Flat tags, for the runs list where metadata is not searchable. `org:` is the
 * tenancy filter agent/analytics.js `scopeFilters()` already queries, and `project:`
 * stays the project ID (not the name — trace-annotations.js tags the name, and a
 * renamed project must not silently split a filter). Anything here must stay bounded:
 * tags are a list, and a body that named 10 000 things would otherwise be one.
 */
const TAG_PREFIXES = Object.freeze({
  userId: 'user:',
  orgId: 'org:',
  projectId: 'project:',
  taskId: 'task:',
  runId: 'run:',
  sessionId: 'session:',
  agent: 'agent:',
});

/** Trimmed string, or '' for null/undefined/blank. Non-strings are stringified once. */
function clean(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.replace(/\r\n?/g, ' ').trim().slice(0, MAX_DIMENSION_CHARS);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).slice(0, MAX_DIMENSION_CHARS);
  return '';
}

/** First source that actually names the dimension. `''` counts as not naming it. */
function first(...values) {
  for (const value of values) {
    const text = clean(value);
    if (text) return text;
  }
  return '';
}

/**
 * Build the run context for one dispatch.
 *
 * `sources` is deliberately loose rather than a new argument list per call site: the
 * planner has `attribution` + `invokeConfig`, a pipeline stage has `command` + `agent`,
 * an actor has a request body, and every one of them has a different subset. Each
 * dimension resolves from the most authoritative place that holds it — an explicit
 * argument, then billing attribution (the caller's stated intent), then the invoke
 * config (what the trace was already annotated with), then `ctx`, then a wire body.
 *
 * @param {object} [sources]
 * @param {object} [sources.attribution]   billing attribution (orgId/projectId/userId/taskId)
 * @param {object} [sources.invokeConfig]  LangChain-style config with { runId, metadata, tags }
 * @param {object} [sources.ctx]           request/run context (organizationId, userId, …)
 * @param {object} [sources.body]          substrate actor request body (see fromWire)
 * @param {string} [sources.workflow]      workflow/agent name
 * @param {string} [sources.harness]       human harness label from the runtime registry
 * @param {string} [sources.runtime]       RESOLVED runtime id (not the requested one)
 * @param {string} [sources.conversationId] chat conversation id — wins the session
 * @param {string} [sources.sessionId]     explicit session override
 * @returns {Readonly<object>} frozen RUN_CONTEXT_KEYS object, '' where unknown
 */
function buildRunContext(sources = {}) {
  const attribution = sources.attribution || {};
  const invokeConfig = sources.invokeConfig || {};
  const metadata = invokeConfig.metadata || {};
  const ctx = sources.ctx || {};
  const body = sources.body || {};

  const runId = first(sources.runId, invokeConfig.runId, attribution.runId, body.runId);
  // Session precedence is the whole point of this file: a conversation is the
  // session, and only when there is no conversation do we fall back to what the run
  // was already grouped by. `metadata.session_id` is the pre-existing annotation, so
  // an un-migrated caller keeps grouping exactly as it did before this change.
  const sessionId = first(
    sources.sessionId,
    sources.conversationId,
    attribution.sessionId,
    body.sessionId,
    ctx.sessionId,
    metadata.session_id,
    metadata.session,
    runId,
    attribution.taskId,
    metadata['task-id'],
    body.taskId,
  );

  return Object.freeze({
    userId: first(sources.userId, attribution.userId, ctx.userId, body.userId),
    orgId: first(sources.orgId, sources.organizationId, attribution.orgId, ctx.organizationId, body.organizationId),
    projectId: first(sources.projectId, attribution.projectId, metadata.projectId, ctx.projectId, body.projectId),
    projectName: first(
      sources.projectName,
      attribution.projectName,
      ctx.projectName,
      body.projectName,
      metadata.project,
    ),
    agent: first(sources.agent, sources.workflow, body.workflow, metadata.workflow_name),
    harness: first(sources.harness, body.harness, sources.runtime, body.runtime),
    runtime: first(sources.runtime, body.runtime, body.agentRuntime),
    taskId: first(sources.taskId, attribution.taskId, metadata['task-id'], body.taskId),
    runId,
    sessionId,
  });
}

/**
 * Re-hydrate a run context that arrived over the wire. Defensive by construction:
 * the actor's org check is a tenancy boundary, not a schema validator, so an unknown
 * key is dropped, a non-string is coerced or discarded, and only RUN_CONTEXT_KEYS
 * survive to be written onto a trace. Returns the same frozen shape as buildRunContext.
 */
function fromWire(value) {
  if (!value || typeof value !== 'object') return buildRunContext({});
  const out = {};
  for (const key of RUN_CONTEXT_KEYS) out[key] = clean(value[key]);
  return Object.freeze(out);
}

/** The serialized form for a substrate request body — empty dimensions omitted. */
function toWire(context) {
  const rc = context || buildRunContext({});
  const out = {};
  for (const key of RUN_CONTEXT_KEYS) {
    if (rc[key]) out[key] = rc[key];
  }
  return out;
}

/** Only the dimensions this context actually knows, so a merge cannot un-name a field. */
function knownDimensions(context) {
  const out = {};
  for (const key of RUN_CONTEXT_KEYS) {
    if (context && context[key]) out[key] = context[key];
  }
  return out;
}

/**
 * Trace metadata for a run context. Keys come from METADATA_KEYS, so the panel and the
 * collector read the same names the harness writes.
 */
function runContextMetadata(context) {
  const out = {};
  for (const [key, column] of Object.entries(METADATA_KEYS)) {
    if (context && context[key]) out[column] = context[key];
  }
  return out;
}

/**
 * Flat tags for a run context. Bounded by MAX_TAGS: dimensions are few, but the
 * function is also the place a future caller could hand it a list.
 */
function runContextTags(context) {
  const tags = [];
  for (const [key, prefix] of Object.entries(TAG_PREFIXES)) {
    if (context && context[key]) tags.push(`${prefix}${context[key]}`);
  }
  return tags.slice(0, MAX_TAGS);
}

/**
 * Fill only what `primary` is missing. The actor side dispatches with a body that may
 * carry less than the caller knew, and the caller's own values must never be overwritten
 * by an empty string on the way back.
 */
function mergeRunContext(primary, fallback) {
  const a = primary || {};
  const b = fallback || {};
  const out = {};
  for (const key of RUN_CONTEXT_KEYS) out[key] = first(a[key], b[key]);
  return Object.freeze(out);
}

/**
 * Whether a run context is attributable enough to be worth reading as one session in
 * the panel. An org is the minimum: without it a session cannot be scoped to a tenant,
 * so the caller must not offer a conversation view it cannot authorise later.
 */
function isAttributable(context) {
  return Boolean(context && context.orgId);
}

/**
 * Gate for the extra ingest this feature writes. Off by default (see CONFIG
 * .CONTEXT_TELEMETRY), and org-scoped when an allowlist is set, so enabling the
 * Context Inspector is a per-tenant decision rather than a global write amplification.
 *
 * @param {object} [context] a run context, or any object carrying `orgId`
 */
function contextTelemetryEnabled(context = {}) {
  const { CONFIG } = require('../config');
  const gate = (CONFIG && CONFIG.CONTEXT_TELEMETRY) || { enabled: false, orgAllowlist: [] };
  if (!gate.enabled) return false;
  const allowlist = Array.isArray(gate.orgAllowlist) ? gate.orgAllowlist : [];
  if (!allowlist.length) return true;
  const orgId = clean(context.orgId);
  return Boolean(orgId) && allowlist.includes(orgId);
}

module.exports = {
  RUN_CONTEXT_KEYS,
  METADATA_KEYS,
  TAG_PREFIXES,
  MAX_DIMENSION_CHARS,
  MAX_TAGS,
  buildRunContext,
  fromWire,
  toWire,
  knownDimensions,
  runContextMetadata,
  runContextTags,
  mergeRunContext,
  isAttributable,
  contextTelemetryEnabled,
};
