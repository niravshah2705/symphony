'use strict';

// Persistence for workflow lane executions.
//
// A run row is LINKAGE ONLY: it records which graph revision ran, which kagent
// A2A task carried each node, and where the lane is paused. It never holds the
// transcript — kagent's own session store does, reached with GetTask
// (includeArtifacts:true) when a viewer needs the text. Two consequences follow
// from that and both are load-bearing:
//
//   1. A run survives a gateway restart, because everything needed to re-enter
//      the lane is in the row (contextId + taskId per node), not in a promise.
//   2. A run row can never leak a credential. Nothing here stores a bearer, a
//      header, or a resolved upstream URL; `namespace` and `crs` are re-read
//      from the workflow binding on every dial rather than copied in, so the row
//      cannot go stale as a claim about where a CR lives.
//
// Merge rule, deliberately different from workflow/store.js `present()`/`keep()`:
// `undefined` means "do not touch this field", `null` means "clear it". A
// resolved deadline has to be erasable once a node settles, and `present()`
// cannot express that.

const { randomUUID } = require('node:crypto');
const { readStore, writeStore } = require('../store.js');

// Newest-first, oldest dropped — the same shape as the conversation cap. A lane
// history is an operator debug log, not an archive.
const MAX_WORKFLOW_RUNS = 200;
// A graph bigger than this is a planning error, not a lane; refusing beats
// silently truncating a pipeline someone believes they drew.
const MAX_RUN_NODES = 60;
const MAX_INPUT_CHARS = 4000;
const MAX_DETAIL_CHARS = 500;

const RUN_STATUS_RANK = {
  running: 1,
  waiting_approval: 1,
  waiting_input: 1,
  cancelling: 2,
  succeeded: 3,
  partial: 3,
  failed: 3,
  cancelled: 3,
};
const NODE_STATUS_RANK = {
  pending: 1,
  running: 2,
  waiting_approval: 3,
  waiting_input: 3,
  succeeded: 4,
  skipped: 4,
  failed: 4,
  cancelled: 4,
  stale: 4,
};
const isTerminal = (status) => RUN_STATUS_RANK[status] === 3;
const isNodeSettled = (status) => NODE_STATUS_RANK[status] === 4;

// Fields a settled run may still accept. Everything else is refused once the
// lane is closed: a late observation is legitimate, a late status change would
// mean a row that was reported finished reopened itself.
const NODE_OBSERVATION_FIELDS = Object.freeze([
  'taskId', 'contextId', 'lastObservedAt', 'artifactChars', 'elapsedMs',
]);
const RUN_OBSERVATION_FIELDS = Object.freeze(['lastObservedAt', 'error']);

function nowIso() {
  return new Date().toISOString();
}

function text(value, max = MAX_DETAIL_CHARS) {
  if (value === undefined || value === null) return undefined;
  return String(value).slice(0, max);
}

/** `undefined` is absent (leave the stored value alone); `null` clears. */
function keep(next, stored) {
  return next === undefined ? stored : next;
}

function normalizeScope(scope = {}) {
  return {
    organizationId: text(scope.organizationId, 200) || null,
    projectId: text(scope.projectId, 200) || null,
  };
}

function normalizeNode(node = {}) {
  return {
    nodeId: String(node.nodeId || node.id || ''),
    name: text(node.name, 200) || '',
    kind: node.kind || 'agent',
    backend: node.backend || 'kagent',
    harness: node.harness || '',
    sequence: Number.isFinite(node.sequence) ? node.sequence : 0,
    status: NODE_STATUS_RANK[node.status] ? node.status : 'pending',
    verdict: node.verdict || null,
    attempts: Number.isFinite(node.attempts) ? node.attempts : 0,
    // The CR this node was dialled as, and WHICH naming authority produced that
    // name. Two derivations exist in this repo (materialize's prefixed
    // `p<hash>-<graph>-<node>` and publish's bare `<graph>-<node>`) and a wrong
    // name is otherwise indistinguishable from a wrong namespace from the UI.
    crdName: text(node.crdName, 200) || null,
    targetSource: node.targetSource || null,
    contextId: text(node.contextId, 200) || null,
    taskId: text(node.taskId, 200) || null,
    startedAt: node.startedAt || null,
    settledAt: node.settledAt || null,
    deadlineAt: node.deadlineAt || null,
    lastObservedAt: node.lastObservedAt || null,
    reason: text(node.reason),
    detail: text(node.detail, 1200),
    decision: node.decision || null,
    decidedBy: text(node.decidedBy, 200) || null,
    gateVerdict: node.gateVerdict || null,
    artifactChars: Number.isFinite(node.artifactChars) ? node.artifactChars : 0,
    droppedInputs: Array.isArray(node.droppedInputs) ? node.droppedInputs.slice(0, 60) : [],
  };
}

function normalizeRun(run = {}) {
  const nodes = Array.isArray(run.nodes) ? run.nodes.slice(0, MAX_RUN_NODES).map(normalizeNode) : [];
  return {
    id: run.id || `wfrun_${randomUUID()}`,
    workflowId: text(run.workflowId, 200) || null,
    // The graph revision that was frozen at start. A later designer save must not
    // change what an in-flight lane is doing, so the run carries its own copy of
    // the plan's identity rather than re-reading the graph.
    graphRevision: Number.isFinite(run.graphRevision) ? run.graphRevision : null,
    conversationId: text(run.conversationId, 200) || null,
    status: RUN_STATUS_RANK[run.status] ? run.status : 'running',
    revision: 1,
    scope: normalizeScope(run.scope),
    lease: {
      owner: text(run.lease && run.lease.owner, 200) || null,
      until: (run.lease && run.lease.until) || null,
    },
    initiatedBy: text(run.initiatedBy, 200) || null,
    // Which identity mode dialled kagent, frozen at start: `asserted` and `oidc`
    // mean different things about WHO the controller thinks is calling, so an
    // operator reading a run later must not have to guess which it was.
    authModeAtStart: run.authModeAtStart || null,
    principalIsSelfAsserted: Boolean(run.principalIsSelfAsserted),
    input: {
      text: text(run.input && run.input.text, MAX_INPUT_CHARS) || '',
      truncated: Boolean(run.input && run.input.truncated),
    },
    // Nodes the plan refused to run and why — the honest half of `partial`.
    unmetNodes: Array.isArray(run.unmetNodes) ? run.unmetNodes.slice(0, MAX_RUN_NODES).map((item) => ({
      nodeId: text(item && item.nodeId, 200) || '',
      reason: text(item && item.reason, 80) || 'unmet',
      detail: text(item && item.detail, MAX_DETAIL_CHARS) || '',
    })) : [],
    // The plan's cautions, frozen at start like the refusals above. A warning is a fact
    // about WHICH naming authority this lane dialled, so it has to survive a reload: a
    // reader that only saw the 202 body would lose the one notice that explains a
    // mis dialled step.
    planWarnings: Array.isArray(run.planWarnings) ? run.planWarnings.slice(0, MAX_RUN_NODES).map((item) => ({
      code: text(item && item.code, 80) || 'warning',
      detail: text(item && item.detail, MAX_DETAIL_CHARS) || '',
      nodeId: text(item && item.nodeId, 200) || '',
    })) : [],
    cancelRequestedAt: run.cancelRequestedAt || null,
    warning: text(run.warning, 80) || null,
    error: text(run.error, MAX_DETAIL_CHARS) || null,
    startedAt: run.startedAt || nowIso(),
    settledAt: run.settledAt || (isTerminal(run.status) ? nowIso() : null),
    lastObservedAt: run.lastObservedAt || null,
    nodes,
  };
}

// ----------------------------------------------------------------------- write

function createWorkflowRun(input = {}) {
  const record = normalizeRun(input);
  if (!record.workflowId) throw new Error('createWorkflowRun requires workflowId');
  if (record.nodes.length > MAX_RUN_NODES) throw new Error(`a run may not exceed ${MAX_RUN_NODES} nodes`);
  const current = readStore();
  const runs = [record, ...current.workflowRuns].slice(0, MAX_WORKFLOW_RUNS);
  writeStore({ ...current, workflowRuns: runs });
  return record;
}

function getWorkflowRun(id) {
  return readStore().workflowRuns.find((run) => run.id === id) || null;
}

/** Summary rows for history: what ran, how it ended, when. No per-node detail. */
function runSummary(run) {
  const counts = { pending: 0, running: 0, waiting: 0, settled: 0 };
  for (const node of run.nodes) {
    if (node.status === 'pending') counts.pending += 1;
    else if (node.status === 'running') counts.running += 1;
    else if (isNodeSettled(node.status)) counts.settled += 1;
    else counts.waiting += 1;
  }
  return {
    id: run.id,
    workflowId: run.workflowId,
    graphRevision: run.graphRevision,
    conversationId: run.conversationId,
    status: run.status,
    startedAt: run.startedAt,
    settledAt: run.settledAt,
    initiatedBy: run.initiatedBy,
    nodeCount: run.nodes.length,
    counts,
    // The list route carries no per-node detail, so the two things a run list must
    // still say honestly are how much of the lane never ran and how much of it ran
    // under a caution.
    unmetCount: (run.unmetNodes || []).length,
    warningCount: (run.planWarnings || []).length,
    warning: run.warning,
    error: run.error,
  };
}

function listWorkflowRuns({ workflowId, conversationId, projectId, limit = 20 } = {}) {
  return readStore().workflowRuns
    .filter((run) => (!workflowId || run.workflowId === workflowId)
      && (!conversationId || run.conversationId === conversationId)
      && (!projectId || (run.scope && run.scope.projectId === projectId)))
    .slice(0, Math.max(1, Math.min(Number(limit) || 20, MAX_WORKFLOW_RUNS)));
}

/**
 * Apply a partial update to one run, honouring the terminal guard.
 *
 * Returns { ok, run } on success, { ok:false, reason:'settled' } when the patch
 * tried to change control state of a closed run. Observation fields always
 * apply: without that, a run that settled between a send and its GetTask
 * response can never record the task id, which turns a restart into a
 * permanently unrecoverable lane.
 */
function patchWorkflowRun(id, patch = {}) {
  const current = readStore();
  const index = current.workflowRuns.findIndex((run) => run.id === id);
  if (index < 0) return { ok: false, reason: 'not_found' };
  const existing = current.workflowRuns[index];
  const closed = isTerminal(existing.status);

  const next = { ...existing };
  const refused = [];

  for (const field of ['settledAt', 'cancelRequestedAt', 'warning', 'error', 'lease', 'conversationId', 'unmetNodes', 'lastObservedAt']) {
    if (patch[field] === undefined) continue;
    if (closed && !RUN_OBSERVATION_FIELDS.includes(field)) { refused.push(field); continue; }
    next[field] = patch[field];
  }
  // Status is checked against the rank BEFORE it is assigned: the loop above
  // would otherwise have written a reopening value and only then noted that it
  // objected to it.
  if (patch.status !== undefined && RUN_STATUS_RANK[patch.status] && patch.status !== existing.status) {
    const from = RUN_STATUS_RANK[existing.status] || 0;
    const to = RUN_STATUS_RANK[patch.status];
    // Equal ranks may move between each other (running <-> waiting_approval), but
    // never out of `cancelling`: a step reporting completion while the cancel is
    // in flight must not resume a lane the operator asked to stop.
    const sideways = to === from && existing.status !== 'cancelling';
    if (closed) refused.push('status');
    else if (to > from || sideways) {
      next.status = patch.status;
      if (isTerminal(patch.status) && patch.settledAt === undefined) next.settledAt = nowIso();
    } else refused.push('status');
  }

  // `input`/`scope` are written once at create and never patched; anything
  // reaching here would be a caller trying to rewrite what the user asked for.
  if (Array.isArray(patch.nodes) && patch.nodes.length) {
    const byId = new Map(existing.nodes.map((node) => [node.nodeId, node]));
    for (const update of patch.nodes) {
      const nodeId = update && (update.nodeId || update.id);
      const stored = byId.get(nodeId);
      if (!stored) continue;
      const merged = { ...stored };
      const settled = isNodeSettled(stored.status);
      for (const [field, value] of Object.entries(update)) {
        if (field === 'nodeId' || value === undefined) continue;
        if (settled && !NODE_OBSERVATION_FIELDS.includes(field)) continue;
        merged[field] = value;
      }
      // A node that settles has no pending pause: leaving the deadline set means
      // the staleness timer keeps firing on a finished step. An explicit
      // `deadlineAt` in the same patch still wins.
      if (isNodeSettled(merged.status) && !('deadlineAt' in update)) merged.deadlineAt = null;
      byId.set(nodeId, merged);
    }
    next.nodes = [...byId.values()];
  }

  // Bump only on a real change, so a poll that revives nothing does not make
  // every reader think the row moved.
  const changed = JSON.stringify(next) !== JSON.stringify(existing);
  if (changed) next.revision = (existing.revision || 0) + 1;
  const runs = [...current.workflowRuns];
  if (changed) runs[index] = next;
  if (changed) writeStore({ ...current, workflowRuns: runs });
  return { ok: true, run: next, changed, refused };
}

/**
 * Claim one node attempt. Refuses when the node already settled or is already
 * claimed live, which is what stops a second concurrent `drive` — the UI's poll
 * and a request-driven revival — from dialling kagent twice for one step.
 */
function beginNodeAttempt(runId, nodeId, { owner, deadlineMs = 0 } = {}) {
  const run = getWorkflowRun(runId);
  if (!run) return { ok: false, reason: 'not_found' };
  const node = run.nodes.find((item) => item.nodeId === nodeId);
  if (!node) return { ok: false, reason: 'unknown_node' };
  if (isNodeSettled(node.status)) return { ok: false, reason: 'settled', node };
  if (node.status === 'running' && node.deadlineAt && node.deadlineAt > nowIso()) {
    return { ok: false, reason: 'claimed', node };
  }
  const result = patchWorkflowRun(runId, {
    lease: owner ? { owner, until: null } : run.lease,
    nodes: [{
      nodeId,
      status: 'running',
      attempts: (node.attempts || 0) + 1,
      startedAt: node.startedAt || nowIso(),
      settledAt: null,
      deadlineAt: deadlineMs > 0 ? new Date(Date.now() + deadlineMs).toISOString() : null,
      reason: null,
    }],
  });
  return result.ok ? { ok: true, node: result.run.nodes.find((item) => item.nodeId === nodeId) } : result;
}

/** Take or renew the run-level lease. Expired leases are reclaimable by anyone. */
function claimRunLease(runId, owner, ttlMs = 30000) {
  const run = getWorkflowRun(runId);
  if (!run) return { ok: false, reason: 'not_found' };
  if (isTerminal(run.status)) return { ok: false, reason: 'settled' };
  const held = run.lease && run.lease.owner && run.lease.until && run.lease.until > nowIso();
  if (held && run.lease.owner !== owner) return { ok: false, reason: 'leased_elsewhere', lease: run.lease };
  const result = patchWorkflowRun(runId, { lease: { owner, until: new Date(Date.now() + ttlMs).toISOString() } });
  return result.ok ? { ok: true, lease: result.run.lease } : result;
}

function releaseRunLease(runId) {
  return patchWorkflowRun(runId, { lease: { owner: null, until: null } });
}

/** Drops the oldest runs past the cap. Returns how many were removed. */
function pruneWorkflowRuns(limit = MAX_WORKFLOW_RUNS) {
  const current = readStore();
  if (current.workflowRuns.length <= limit) return 0;
  const runs = current.workflowRuns.slice(0, limit);
  writeStore({ ...current, workflowRuns: runs });
  return current.workflowRuns.length - runs.length;
}

module.exports = {
  MAX_WORKFLOW_RUNS,
  MAX_RUN_NODES,
  MAX_INPUT_CHARS,
  RUN_STATUS_RANK,
  NODE_STATUS_RANK,
  isTerminal,
  isNodeSettled,
  normalizeRun,
  normalizeNode,
  createWorkflowRun,
  getWorkflowRun,
  listWorkflowRuns,
  runSummary,
  patchWorkflowRun,
  beginNodeAttempt,
  claimRunLease,
  releaseRunLease,
  pruneWorkflowRuns,
};
