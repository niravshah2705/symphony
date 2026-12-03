'use strict';

// Platform-global workflow graphs: the canonical lanes authored ONCE and shared by
// every tenant, so a fix to the lane is made in one place instead of being
// re-applied to each organization's copy.
//
// They live in the LEGACY SINGLETON root (`globalWorkflows`, one Firestore doc per
// graph), never in a tenant root. `readStore()` would be wrong here: it routes to
// the caller's organization, which is the opposite of global. The tenant-shaped
// keys are still present in every workspace backend, but nothing writes them —
// this module is the only writer, and it writes through `readLegacyStore`.
//
// Invariant: `scope: 'global'` implies `locked: true`. A shared graph is
// uneditable from any project, which is what makes "the default project cannot
// modify the workflow" a property of the data rather than a UI convention. Edits
// to the lane itself happen only through the platform-admin surface
// (`PUT /api/workflows/global/:id`), and a project that wants its own variant
// stores a binding + overrides (workflow/store.js) rather than mutating this copy.

const { readLegacyStore, writeLegacyStore } = require('../store.js');
const model = require('./model.js');
const defaults = require('../workflow-defaults.js');

const GLOBAL_SCOPE = 'global';

function nowIso() {
  return new Date().toISOString();
}

/** Re-shape one stored document into a servable global graph, or drop it.
 *
 * Re-normalizing on READ is deliberate: the flag is meant to be editable from the
 * Firestore console, and a hand-broken graph must not be served to every tenant at
 * once — it is skipped, exactly as an invalid node is dropped on the write path.
 * `locked` is asserted rather than trusted so a console edit cannot unlock the
 * shared lane.
 */
function hydrate(stored) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const normalized = model.normalizeWorkflowV2({ ...stored, scope: GLOBAL_SCOPE, locked: true });
  if (!normalized) return null;
  return {
    ...normalized,
    scope: GLOBAL_SCOPE,
    locked: true,
    revision: Number(stored.revision) || 0,
    updatedBy: typeof stored.updatedBy === 'string' ? stored.updatedBy : null,
  };
}

function listGlobalWorkflows() {
  const stored = readLegacyStore().globalWorkflows;
  return (Array.isArray(stored) ? stored : []).map(hydrate).filter(Boolean);
}

function getGlobalWorkflow(id) {
  const wanted = model.stableId(id);
  if (!wanted) return null;
  return listGlobalWorkflows().find((workflow) => workflow.id === wanted) || null;
}

function isGlobalWorkflowId(id) {
  return Boolean(getGlobalWorkflow(id));
}

/**
 * Create or replace one global graph. Platform-admin only — the caller's route
 * enforces the role; nothing here can, because this module is also what a locked
 * project reads. `expectedRevision` behaves exactly as on the tenant path so two
 * operators editing the lane get a visible conflict rather than a silent loss.
 */
function putGlobalWorkflow(input, { expectedRevision = null, actor = null } = {}) {
  const validated = model.validateWorkflowGraphV2({ ...asRecord(input), scope: GLOBAL_SCOPE, locked: true });
  if (!validated.ok) return { error: validated.errors[0] || 'Global workflow is invalid.', errors: validated.errors };
  const current = readLegacyStore();
  const stored = Array.isArray(current.globalWorkflows) ? current.globalWorkflows : [];
  const existing = stored.find((item) => item && item.id === validated.workflow.id) || null;
  const storedRevision = existing ? Number(existing.revision) || 0 : 0;
  if (expectedRevision != null && Number(expectedRevision) !== storedRevision) {
    return { conflict: true, workflow: hydrate(existing) };
  }
  const workflow = {
    ...validated.workflow,
    scope: GLOBAL_SCOPE,
    locked: true,
    revision: storedRevision + 1,
    updatedAt: nowIso(),
    updatedBy: actor ? String(actor) : null,
  };
  const globalWorkflows = existing
    ? stored.map((item) => (item && item.id === workflow.id ? workflow : item))
    : [...stored, workflow];
  writeLegacyStore({ ...current, globalWorkflows });
  return { ok: true, workflow };
}

/**
 * Seed the platform lane once per deployment. Mirrors `seedTenantFromDefaults`:
 * the marker distinguishes "never seeded" from "the operator deleted it", so a
 * deliberate removal is not overruled by the next boot.
 *
 * Called at gateway startup rather than on the request path — the canonical graph
 * must exist before any tenant's first read, and a read that seeds would make
 * every GET a potential write.
 */
function seedGlobalWorkflows({ force = false } = {}) {
  const current = readLegacyStore();
  if (current.globalWorkflowsSeededAt && !force) {
    return { seeded: false, workflows: listGlobalWorkflows().length };
  }
  const stamp = nowIso();
  const existing = Array.isArray(current.globalWorkflows) ? current.globalWorkflows : [];
  const existingIds = new Set(existing.map((item) => item && item.id));
  const fresh = defaults.cloneDefaults().globalWorkflows.map((workflow) => ({
    ...workflow, revision: 1, updatedAt: stamp, updatedBy: null,
  })).filter((workflow) => !existingIds.has(workflow.id));
  writeLegacyStore({
    ...current,
    globalWorkflows: [...existing, ...fresh],
    globalWorkflowsSeededAt: current.globalWorkflowsSeededAt || stamp,
  });
  return { seeded: fresh.length > 0, added: fresh.length, workflows: listGlobalWorkflows().length };
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

module.exports = {
  GLOBAL_SCOPE,
  listGlobalWorkflows,
  getGlobalWorkflow,
  isGlobalWorkflowId,
  putGlobalWorkflow,
  seedGlobalWorkflows,
};
