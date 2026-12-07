'use strict';

// Server-side persistence API for the workflow designer (schema v2). The
// gateway mounts this behind auth + organization context; per-workspace store
// routing (Firestore root `aifleet_workspace_<hash>`) means every function
// here operates strictly inside the caller's tenant. Platform-global default
// overrides live in the legacy singleton root (readLegacyStore).

const { readStore, writeStore, readLegacyStore, writeLegacyStore } = require('../store.js');
const model = require('./model.js');
const defaults = require('../workflow-defaults.js');
const globalStore = require('./global-store.js');

const DEFAULT_PERSONA = defaults.DEFAULT_TENANT_SEED.defaultPersona;
// The canonical lane's id. The binding for a project that has none yet defaults to
// it, and `full-lifecycle` is what the default project is locked to.
const CANONICAL_WORKFLOW_ID = 'full-lifecycle';
// The node-level fields a project may rebind without forking the shared graph.
// Everything else on a node (its id, kind, position, edge wiring) is structure, and
// structure changes go through a project copy — not an override.
const BINDING_OVERRIDE_FIELDS = Object.freeze(['harness', 'model', 'modelFamily', 'taskTier', 'systemPrompt', 'connectors']);

/**
 * The value a caller sent, or the stored one it omitted. A component save from the
 * designer carries the card's fields only, and a missing one must not read as a
 * request to clear it. Never sanitize here: an unsafe value has to reach the
 * validator and be refused, not quietly rewritten.
 */
function present(next, fallback) {
  if (next !== undefined && next !== null && String(next).trim() !== '') return next;
  return fallback === undefined || fallback === null ? next : fallback;
}

function nowIso() {
  return new Date().toISOString();
}

function byId(list) {
  return new Map(list.map((item) => [item.id, item]));
}

// ------------------------------------------------------------------ workflows

function listWorkflows() {
  // Read-time v2 -> v3 labelling only; never persisted from here. See
  // `migrateV2ToV3` for why re-normalizing would be wrong.
  return readStore().workflows.map((workflow) => model.migrateV2ToV3(workflow) || workflow);
}

function getWorkflow(id) {
  return listWorkflows().find((workflow) => workflow.id === id) || null;
}

/**
 * Create or replace one workflow graph. `expectedRevision` (when given) must
 * match the stored revision — a mismatch returns { conflict: true, workflow }
 * with the server copy so the client can rebase. Returns
 * { ok, workflow } | { conflict, workflow } | { error, errors? }.
 *
 * `guard` ({ projectId, isAdmin }) is the lock seam. It is optional only so the
 * internal callers that run before a project context exists keep working; every
 * gateway mutation path passes it, and `assertWorkflowWritable` refuses the write
 * there. A caller that omits it is a caller that has decided not to check, which is
 * why the reserved-id refusal below is NOT inside the guard: no caller, guarded or
 * not, may store a tenant document under a global graph's id.
 */
function putWorkflow(input, { expectedRevision = null, actor = null, guard = null } = {}) {
  const validated = model.validateWorkflowGraphV3(input);
  if (!validated.ok) return { error: validated.errors[0] || 'Workflow is invalid.', errors: validated.errors };
  if (globalStore.isGlobalWorkflowId(validated.workflow.id)) {
    return {
      error: 'This workflow id belongs to the platform workflow; duplicate it to customize the components.',
      code: 'workflow_reserved_id',
    };
  }
  if (guard) {
    const allowed = assertWorkflowWritable(validated.workflow.id, guard);
    if (!allowed.ok) return allowed;
  }
  const current = readStore();
  const existing = current.workflows.find((workflow) => workflow.id === validated.workflow.id) || null;
  const storedRevision = existing ? Number(existing.revision) || 0 : 0;
  if (expectedRevision != null && Number(expectedRevision) !== storedRevision) {
    return { conflict: true, workflow: existing };
  }
  const workflow = {
    ...validated.workflow,
    revision: storedRevision + 1,
    updatedAt: nowIso(),
    updatedBy: actor ? String(actor) : null,
  };
  const workflows = existing
    ? current.workflows.map((item) => (item.id === workflow.id ? workflow : item))
    : [...current.workflows, workflow];
  writeStore({ ...current, workflows });
  return { ok: true, workflow };
}

function deleteWorkflow(id, { guard = null } = {}) {
  if (guard) {
    const allowed = assertWorkflowWritable(id, guard);
    if (!allowed.ok) return allowed;
  }
  const current = readStore();
  const remaining = current.workflows.filter((workflow) => workflow.id !== id);
  if (remaining.length === current.workflows.length) return { ok: false, error: 'Workflow was not found.' };
  writeStore({ ...current, workflows: remaining });
  return { ok: true };
}

function duplicateWorkflow(id, { name, actor = null, guard = null } = {}) {
  if (guard) {
    // Duplicating a platform lane IS the customize path for a new project, so the
    // reserved-id refusal must not apply here — only the project's own lock does.
    // In a locked project the lane may be read and run but not forked, or the lock
    // would be one "Save as" deep.
    const allowed = assertProjectUnlocked(guard);
    if (!allowed.ok) return allowed;
  }
  const source = getWorkflow(id) || globalStore.getGlobalWorkflow(id);
  if (!source) return { error: 'Workflow was not found.' };
  const existingIds = new Set(listWorkflows().map((workflow) => workflow.id));
  let copyId = model.stableId(`${source.id}-copy`) || `${source.id}-copy`;
  for (let n = 2; existingIds.has(copyId); n += 1) copyId = `${id}-copy-${n}`;
  // A copy of a global lane records where it came from and is a plain tenant graph:
  // `scope`/`locked` are deliberately not carried over, since the copy is exactly the
  // editable artifact the shared document refuses to be.
  return putWorkflow(
    { ...source, id: copyId, name: name || `${source.name} (copy)`, scope: undefined, locked: undefined, exampleId: source.id, isExample: true },
    { expectedRevision: 0, actor, guard },
  );
}

/**
 * First-load seed: copy the platform default WORKFLOWS into a tenant whose
 * collection has never been initialized. Agent profiles are not copied — the
 * merged read (platform defaults + tenant overrides by id) already presents
 * them, and only genuine tenant edits create stored overrides.
 *
 * Graphs seed once per tenant and never again: `workflowGraphsSeededAt` records
 * that the collection has been initialized, so an operator who deletes every
 * graph is not overruled by the next read. Emptiness alone cannot make that
 * call — it is both "never seeded" and "deliberately emptied". Tenants that
 * predate the marker are stamped on the first read that finds graphs, which is
 * what keeps delete-all honest for them too.
 *
 * `seedGraphs: false` defers the copy for the v1-migration read (see
 * `?migrate=1` in the gateway route), where an empty answer must stay empty so
 * the client can see it has somewhere to import into. Grants keep seeding on
 * emptiness: `personaGrants()` merges the stored records over
 * `DEFAULT_PERSONA_GRANTS`, so an empty collection already reads as the
 * defaults and there is no deliberate state for a marker to protect.
 */
function seedTenantFromDefaults({ seedGraphs = true } = {}) {
  const current = readStore();
  const seeded = { workflows: false, agents: false, personaGrants: false };
  let next = current;
  let marked = false;
  if (!next.workflowGraphsSeededAt) {
    const stamp = nowIso();
    if (next.workflows.length) {
      next = { ...next, workflowGraphsSeededAt: stamp };
      marked = true;
    } else if (seedGraphs) {
      next = {
        ...next,
        workflowGraphsSeededAt: stamp,
        workflows: defaults.cloneDefaults().workflows.map((workflow) => ({
          ...workflow, revision: 1, updatedAt: stamp, updatedBy: null,
        })),
      };
      seeded.workflows = true;
      marked = true;
    }
  }
  if (!next.personaGrants.length) {
    next = { ...next, personaGrants: defaults.cloneDefaults().roleGrants };
    seeded.personaGrants = true;
  }
  if (seeded.workflows || seeded.personaGrants || marked) writeStore(next);
  return { seeded, workflows: readStore().workflows.length };
}

/**
 * One-time import of graphs carried over from the localStorage (v1) designer.
 * Refuses while the tenant already has workflows — the client imports only
 * against an empty collection, so a two-tab race can never duplicate.
 */
function importV1Workflows(graphs, { guard = null } = {}) {
  if (guard) {
    // Checked before the emptiness rule: a locked project is refused because it is
    // locked, not because of whatever state its collection happens to be in.
    const allowed = assertProjectUnlocked(guard);
    if (!allowed.ok) return allowed;
  }
  const current = readStore();
  if (current.workflows.length) {
    return { ok: false, skipped: true, reason: 'Tenant already has workflows; import skipped.', workflows: current.workflows };
  }
  if (!Array.isArray(graphs) || !graphs.length) return { ok: false, skipped: true, reason: 'No workflows supplied.', workflows: current.workflows };
  // An import is a bulk write, so it cannot be allowed to plant a tenant document
  // over a global id — that would shadow the shared lane for this org.
  const reserved = graphs
    .map((graph) => model.stableId(graph && graph.id))
    .filter((id) => id && globalStore.isGlobalWorkflowId(id));
  if (reserved.length) return { ok: false, reason: `Import refuses platform workflow ids: ${reserved.join(', ')}` };
  const stamp = nowIso();
  const imported = [];
  const seen = new Set();
  for (const raw of graphs.slice(0, 100)) {
    const migrated = model.migrateV1ToV2(raw);
    if (!migrated || seen.has(migrated.id)) continue;
    seen.add(migrated.id);
    imported.push({ ...model.migrateV2ToV3(migrated), revision: 1, updatedAt: stamp, updatedBy: 'v1-import' });
  }
  if (!imported.length) return { ok: false, skipped: true, reason: 'No supplied workflow was valid.', workflows: current.workflows };
  writeStore({ ...current, workflows: imported, workflowGraphsSeededAt: current.workflowGraphsSeededAt || stamp });
  return { ok: true, skipped: false, imported: imported.length, workflows: imported };
}

/** Reset the tenant copy of a component back to the platform default. */
function resetTenantToDefaults({ actor = null, guard = null } = {}) {
  // A reset clears the tenant's `agents` overrides too, which are the components the
  // locked lane renders from — so it is a mutation of a locked project's workflow.
  if (guard) {
    const allowed = assertProjectUnlocked(guard);
    if (!allowed.ok) return allowed;
  }
  const current = readStore();
  const fresh = defaults.cloneDefaults();
  const stamp = nowIso();
  writeStore({
    ...current,
    // The reset *is* the initialization this tenant asked for, so the marker
    // moves with it; deleting the restored graphs afterwards must not seed again.
    workflowGraphsSeededAt: current.workflowGraphsSeededAt || stamp,
    workflows: fresh.workflows.map((workflow) => ({ ...workflow, revision: (0 | Number(current.workflows.find((w) => w.id === workflow.id)?.revision)) + 1, updatedAt: stamp, updatedBy: actor ? String(actor) : 'reset' })),
    agents: [],
    // `contexts` deliberately survives a reset. An agent row is a *copy* of a
    // platform default, so clearing it returns the component to its authored
    // state; a context profile has no platform original to fall back to, and
    // deleting the tenant's own designs would be data loss wearing a restore.
    personaGrants: fresh.roleGrants,
  });
  return { workflows: readStore().workflows };
}

// ------------------------------------------------------- project bindings + lock

/**
 * A project's use of a workflow: which graph it runs, whether it may be edited, and
 * the node-level component rebinding that lets a new project change harness/model/
 * prompt WITHOUT forking the shared lane.
 *
 * Stored in the tenant root keyed by projectId, because a project id is only
 * meaningful inside its organization and the workspace root already isolates
 * organizations (a binding from another tenant simply is not here).
 */
function listWorkflowBindings() {
  const stored = readStore().workflowBindings;
  return (Array.isArray(stored) ? stored : []).filter((record) => record && record.projectId);
}

function getWorkflowBinding(projectId) {
  const wanted = model.stableId(projectId);
  if (!wanted) return null;
  return listWorkflowBindings().find((record) => record.projectId === wanted) || null;
}

/**
 * Create or update one project's binding.
 *
 * `isDefaultProject` is the reason this function refuses rather than trusts: the
 * default project's lock is a platform rule, so a client that could write
 * `locked: false` here would have found the one API that undoes the feature. The
 * caller (the gateway) learns the verdict from the org service, never from a header.
 */
function putWorkflowBinding(projectId, patch = {}, { actor = null, isDefaultProject = false } = {}) {
  const wanted = model.stableId(projectId);
  if (!wanted) return { error: 'Project id is required.' };
  const current = readStore();
  const bindings = listWorkflowBindings();
  const existing = bindings.find((record) => record.projectId === wanted) || null;
  const requestedWorkflowId = model.stableId(patch.workflowId || (existing && existing.workflowId) || CANONICAL_WORKFLOW_ID);
  const exists = Boolean(getWorkflow(requestedWorkflowId) || globalStore.getGlobalWorkflow(requestedWorkflowId));
  if (!exists) return { error: `Workflow "${requestedWorkflowId}" was not found.` };

  let workflowId = requestedWorkflowId;
  let source = patch.source || (existing && existing.source) || 'project';
  let locked = patch.locked != null ? Boolean(patch.locked) : Boolean(existing && existing.locked);
  if (isDefaultProject) {
    // The default project is locked to the canonical lane, full stop: a binding that
    // points at a tenant copy would be an editable workflow in disguise.
    workflowId = CANONICAL_WORKFLOW_ID;
    source = 'global';
    locked = true;
  }
  const graph = getWorkflow(workflowId) || globalStore.getGlobalWorkflow(workflowId);
  const overrides = normalizeBindingOverrides(
    patch.overrides != null ? patch.overrides : (existing && existing.overrides),
    graph,
  );
  const binding = {
    id: wanted,
    projectId: wanted,
    workflowId,
    source,
    locked,
    overrides,
    // The Kubernetes namespace the project's CRs live in, written by the materialize
    // step. Surfaced on reads so the designer can show where a lane actually runs;
    // null until something has been placed there.
    namespace: patch.namespace || (existing && existing.namespace) || null,
    crs: Array.isArray(patch.crs) ? patch.crs : (Array.isArray(existing && existing.crs) ? existing.crs : []),
    materializedAt: patch.materializedAt || (existing && existing.materializedAt) || null,
    updatedAt: nowIso(),
    updatedBy: actor ? String(actor) : null,
  };
  const next = existing
    ? bindings.map((record) => (record.projectId === wanted ? binding : record))
    : [...bindings, binding];
  writeStore({ ...current, workflowBindings: next });
  return { ok: true, binding };
}

/**
 * The default project's binding, written the first time the gateway resolves that a
 * project IS the default one. Idempotent: a project already bound to the locked lane
 * returns its record without a write.
 */
function ensureDefaultProjectBinding(projectId, { actor = null } = {}) {
  const existing = getWorkflowBinding(projectId);
  if (existing && existing.workflowId === CANONICAL_WORKFLOW_ID && existing.locked === true) return existing;
  const result = putWorkflowBinding(projectId, { workflowId: CANONICAL_WORKFLOW_ID }, { actor, isDefaultProject: true });
  return result.ok ? result.binding : existing;
}

/** Whitelist + coerce the node-level overrides so a bad patch cannot store a value
 * that later renders an invalid CR. Unknown node ids are dropped: an override for a
 * step the lane does not have is noise, not a pending insert. */
function normalizeBindingOverrides(input, graph) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const overrides = {};
  const nodeIds = graph ? new Set((graph.nodes || []).map((node) => node.id)) : null;
  for (const [rawNodeId, rawPatch] of Object.entries(source)) {
    const nodeId = model.stableId(rawNodeId);
    if (!nodeId) continue;
    if (nodeIds && !nodeIds.has(nodeId)) continue;
    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) continue;
    const entry = {};
    // Same acceptance rule as an agent profile: a known harness name, or a DNS-shaped
    // one the cluster reported through /kagent/capabilities.
    if (rawPatch.harness != null) {
      entry.harness = model.HARNESS_OPTIONS.includes(rawPatch.harness) ? rawPatch.harness
        : (/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(String(rawPatch.harness || '')) ? String(rawPatch.harness).slice(0, 63) : '');
    }
    if (rawPatch.model != null) entry.model = model.plainText(rawPatch.model, 128);
    if (rawPatch.modelFamily != null) entry.modelFamily = model.normalizeModelFamily(rawPatch.modelFamily);
    if (rawPatch.taskTier != null) entry.taskTier = model.TASK_TIERS.includes(rawPatch.taskTier) ? rawPatch.taskTier : 'medium';
    if (rawPatch.systemPrompt != null) entry.systemPrompt = model.plainText(rawPatch.systemPrompt, 16000);
    if (rawPatch.connectors != null) {
      entry.connectors = Array.isArray(rawPatch.connectors)
        ? rawPatch.connectors.map((value) => model.plainText(value, 80)).filter(Boolean).slice(0, 20)
        : [];
    }
    if (Object.keys(entry).length) overrides[nodeId] = entry;
  }
  return overrides;
}

/** Project one graph through a binding's overrides (read-time only — the shared
 * document and the tenant copy both stay exactly as stored). */
function applyBindingOverrides(graph, overrides) {
  if (!graph || !overrides || !Object.keys(overrides).length) return graph;
  const nodes = (graph.nodes || []).map((node) => {
    const patch = overrides[node.id];
    if (!patch || node.kind !== 'agent') return node;
    return { ...node, ...patch };
  });
  return { ...graph, nodes };
}

/**
 * Whether one project may write the graph `id`. Returns { ok } or
 * { ok:false, error, code }.
 *
 * Two refusals, in this order. A platform graph is never writable from a tenant path
 * at all — the shared lane is edited through the platform-admin surface only, and it
 * is refused for every project, locked or not, so a new project cannot shadow it. And
 * a locked project writes no workflow at all: "the default project follows the fixed
 * workflow" means the lane is what it runs, not that it may keep the lane plus a
 * private variant. `isAdmin` is the PLATFORM admin: it repairs a stored binding that
 * says locked when it should not, and it unlocks nothing else — the org service's
 * verdict is a fact about the project, not a permission, so an operator edits the lane
 * itself through the global surface like everyone else.
 */
function assertWorkflowWritable(id, { projectId = null, isAdmin = false, isDefaultProject = false } = {}) {
  const wanted = model.stableId(id);
  if (!wanted) return { ok: false, error: 'Workflow id is required.', code: 'invalid_workflow_id' };
  if (globalStore.isGlobalWorkflowId(wanted)) {
    return {
      ok: false,
      code: 'workflow_locked',
      error: 'The platform workflow is shared by every organization and cannot be edited from a project. Duplicate it to customize the components.',
    };
  }
  const project = assertProjectUnlocked({ projectId, isAdmin, isDefaultProject });
  if (!project.ok) return project;
  const binding = projectId ? getWorkflowBinding(projectId) : null;
  if (!isAdmin && binding && binding.locked === true && binding.workflowId === wanted) {
    return { ok: false, code: 'workflow_locked', error: 'This workflow is locked for the default project.' };
  }
  return { ok: true };
}

/**
 * Whether the project itself may change any of its workflow state. Unlike
 * `assertWorkflowWritable` this says nothing about a particular id, so it is the gate
 * for the operations that consume a platform graph without claiming it: duplicating
 * the lane, resetting the tenant, importing.
 *
 * The lock comes from TWO places, because either can be missing. `isDefaultProject` is
 * the org service's verdict on this request — the authoritative answer, and the one
 * that works before any binding row has ever been written. `binding.locked` is the
 * stored state, which is what a project that was demoted from default keeps honouring,
 * and the only half a platform admin may override (to repair a row that is wrong).
 */
function assertProjectUnlocked({ projectId = null, isAdmin = false, isDefaultProject = false } = {}) {
  if (!projectId) return { ok: true };
  if (isDefaultProject) return lockedProject();
  const binding = getWorkflowBinding(projectId);
  if (!isAdmin && binding && binding.locked === true) return lockedProject();
  return { ok: true };
}

function lockedProject() {
  return {
    ok: false,
    code: 'workflow_locked',
    error: 'The default project runs the locked platform workflow. Create a new project to change its components.',
  };
}

/**
 * Agent profiles that the *locked* project may not rewrite: the ones its bound graph
 * references. Deliberately keyed on the lock rather than on the platform graph's
 * at-rest flag — a platform lane is always locked, and a new project customizes it
 * precisely by editing those profiles in its own namespace.
 */
function protectedProfileIds(projectId = null, { isDefaultProject = false, kind = 'agent' } = {}) {
  const ids = new Set();
  if (!projectId) return ids;
  const binding = getWorkflowBinding(projectId);
  const locked = isDefaultProject || Boolean(binding && binding.locked === true);
  if (!locked) return ids;
  const workflowId = (binding && binding.workflowId) || CANONICAL_WORKFLOW_ID;
  const graph = getWorkflow(workflowId) || globalStore.getGlobalWorkflow(workflowId);
  for (const node of (graph && graph.nodes) || []) {
    if (node.kind === kind && node.refId) ids.add(node.refId);
  }
  return ids;
}

/**
 * The designer's workflow list: the tenant's own graphs plus the platform lanes,
 * merged so a global reads as if it were stored in this project. Nothing is copied —
 * that is the whole point of the global root, and it means a revised lane reaches
 * every project on the next read instead of waiting for a per-org migration.
 *
 * `scope` selects the view: 'all' (default) merges, 'tenant' is the historical
 * tenant-only list, 'global' is the platform set. A binding's overrides are projected
 * onto the graph it points at, so a new project sees the components it actually
 * reconfigured while the shared document stays untouched.
 */
function listWorkflowsMerged({ projectId = null, scope = 'all', isDefaultProject = false } = {}) {
  const tenant = listWorkflows();
  const globals = scope === 'tenant' ? [] : globalStore.listGlobalWorkflows();
  const stored = projectId ? getWorkflowBinding(projectId) : null;
  // A default project with no binding row yet still runs the locked lane: the org
  // verdict is the authority, the row is the memory of it.
  const binding = isDefaultProject
    ? { ...(stored || {}), workflowId: CANONICAL_WORKFLOW_ID, source: 'global', locked: true }
    : stored;
  const globalIds = new Set(globals.map((graph) => graph.id));
  const merged = [];
  for (const graph of globals) {
    const isBound = Boolean(binding && binding.workflowId === graph.id);
    merged.push({
      // A platform graph is locked at rest for every project — that is the invariant
      // the read must not be able to break. Whether the *project* is locked to it is
      // the binding's own answer, surfaced on `binding.locked`.
      ...applyBindingOverrides(graph, isBound ? binding.overrides : null),
      locked: true,
      canEdit: false,
      namespace: (isBound && binding.namespace) || null,
      binding: isBound ? { workflowId: graph.id, source: binding.source, locked: binding.locked } : null,
    });
  }
  for (const graph of tenant) {
    // A tenant document can only share a global id if it predates the reservation
    // check; the platform copy wins in the list rather than the other way round.
    if (globalIds.has(graph.id)) continue;
    const isBound = Boolean(binding && binding.workflowId === graph.id);
    // A locked project locks every graph in it, not only the bound one: `assertProjectUnlocked`
    // refuses writes to any of them, so the read must not advertise one as editable.
    const projectLocked = Boolean(binding && binding.locked === true);
    merged.push({
      ...applyBindingOverrides(graph, isBound ? binding.overrides : null),
      scope: 'tenant',
      locked: projectLocked,
      canEdit: !projectLocked,
      namespace: (isBound && binding.namespace) || null,
      binding: isBound ? { workflowId: graph.id, source: binding.source, locked: binding.locked } : null,
    });
  }
  return scope === 'global' ? merged.filter((graph) => graph.scope === 'global') : merged;
}

/** One graph by id across both scopes, with the caller's binding applied. */
function getEffectiveWorkflow(id, { projectId = null, isDefaultProject = false } = {}) {
  const wanted = model.stableId(id);
  return listWorkflowsMerged({ projectId, isDefaultProject }).find((graph) => graph.id === wanted) || null;
}

// -------------------------------------------------------------- agent profiles

/** Tenant profiles merged over the platform defaults (tenant copy wins by id). */
function listAgentProfiles() {
  const merged = byId(defaults.DEFAULT_AGENT_PROFILES.map((profile) => ({ ...profile })));
  for (const profile of readStore().agents) merged.set(profile.id, profile);
  return [...merged.values()];
}

function getAgentProfile(id) {
  return listAgentProfiles().find((profile) => profile.id === id) || null;
}

function upsertAgentProfile(input, { actor = null, projectId = null, isDefaultProject = false } = {}) {
  const id = model.stableId(input && input.id);
  const name = model.plainText(input && input.name, 120);
  if (!id || !name) return { error: 'Agent profile needs a valid id and name.' };
  // The side door on the lock: a node renders its CR from the profile it references,
  // so overwriting `coding` in the default project would edit the fixed lane through
  // the component list. Only a locked project is gated — a new project customizes
  // precisely by rewriting these profiles in its own namespace.
  if (protectedProfileIds(projectId, { isDefaultProject }).has(id)) {
    return {
      error: 'This agent profile is used by the locked platform workflow. Duplicate the workflow in a new project to change its components.',
      code: 'workflow_locked',
    };
  }
  // Normalize whatever backend claims the spec for. The credential-shaped env
  // rows `normalizeKagentSpec` drops only stay out of the document if the
  // normalized result is what gets written — validating and then storing the
  // input left the row in Firestore and in the API response. Shape errors refuse
  // a kagent profile, which has no other runtime to fall back to, and are left to
  // the publish path for any other backend, as they are for graph nodes.
  const normalized = input.kagent == null ? null : model.normalizeKagentSpec(input.kagent);
  if (normalized && input.backend === 'kagent' && normalized.errors.length) {
    return { error: normalized.errors[0], errors: normalized.errors };
  }
  // A component save from the designer carries the agent card's fields and nothing
  // else. The runtime binding the node-publish path writes onto the SAME document —
  // backend, harness, model, system prompt, kagent spec — is not in that request, and
  // rebuilding the profile from defaults would quietly undo a materialization on the
  // next keystroke in a name box. So: what the caller sent, otherwise what is stored.
  const current = readStore();
  const existing = current.agents.find((item) => item.id === id) || null;
  const keep = (field, next) => (Object.prototype.hasOwnProperty.call(input, field)
    ? next
    : (existing && existing[field] !== undefined ? existing[field] : next));
  const profile = {
    schemaVersion: 2,
    custom: true,
    id,
    name,
    category: keep('category', model.normalizeCategory(input.category)),
    persona: keep('persona', model.PERSONAS.includes(input.persona) ? input.persona : DEFAULT_PERSONA),
    purpose: model.plainText(input.purpose, 600),
    // The designer's own three fields. A canvas-created component POSTs to this
    // route, and a profile that came back without its description or its skill
    // names would render as a different agent than the one the person wrote down —
    // the same round-trip rule `kagent` follows above.
    description: model.plainText(input.description, 300),
    skills: Array.isArray(input.skills) ? input.skills.map((v) => model.plainText(v, 64)).filter(Boolean).slice(0, 40) : [],
    modelPreference: model.plainText(input.modelPreference, 40),
    inputs: Array.isArray(input.inputs) ? input.inputs.map((v) => model.plainText(v, 240)).filter(Boolean).slice(0, 20) : [],
    outputs: Array.isArray(input.outputs) ? input.outputs.map((v) => model.plainText(v, 240)).filter(Boolean).slice(0, 20) : [],
    guardrails: Array.isArray(input.guardrails) ? input.guardrails.map((v) => model.plainText(v, 240)).filter(Boolean).slice(0, 20) : [],
    tools: Array.isArray(input.tools) ? input.tools.map((v) => model.plainText(v, 80)).filter(Boolean).slice(0, 40) : [],
    backend: keep('backend', model.WORKFLOW_NODE_BACKENDS.includes(input.backend) ? input.backend : 'substrate'),
    // Same rule as the graph node: the dropdown is populated from the cluster
    // and the global runtime-image registry, so any DNS-shaped name is valid.
    harness: keep('harness', model.HARNESS_OPTIONS.includes(input.harness) ? input.harness
      : (/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(String(input.harness || '')) ? String(input.harness).slice(0, 63) : '')),
    modelFamily: keep('modelFamily', model.normalizeModelFamily(input.modelFamily)),
    model: keep('model', model.plainText(input.model, 128)),
    taskTier: keep('taskTier', model.TASK_TIERS.includes(input.taskTier) ? input.taskTier : 'medium'),
    connectors: keep('connectors', input.connectors || []),
    systemPrompt: keep('systemPrompt', model.plainText(input.systemPrompt, 16000)),
    kagent: keep('kagent', normalized ? normalized.spec : null),
    runtime: keep('runtime', model.plainText(input.runtime, 60)),
    updatedBy: actor ? String(actor) : null,
    updatedAt: nowIso(),
  };
  const agents = current.agents.some((item) => item.id === id)
    ? current.agents.map((item) => (item.id === id ? profile : item))
    : [...current.agents, profile];
  writeStore({ ...current, agents });
  return { ok: true, profile };
}

function deleteAgentProfile(id) {
  const current = readStore();
  const remaining = current.agents.filter((item) => item.id !== id);
  if (remaining.length === current.agents.length) {
    if (defaults.DEFAULT_AGENT_PROFILES.some((profile) => profile.id === id)) {
      return { ok: false, error: 'Platform default profiles cannot be deleted; edit a tenant copy instead.' };
    }
    return { ok: false, error: 'Agent profile was not found.' };
  }
  const referenced = current.workflows
    .filter((workflow) => (workflow.nodes || []).some((node) => node.kind === 'agent' && node.refId === id))
    .map((workflow) => workflow.id);
  if (referenced.length) return { ok: false, error: `Agent is used by workflow(s): ${referenced.join(', ')}` };
  writeStore({ ...current, agents: remaining });
  return { ok: true };
}

// ------------------------------------------------------------- context profiles

/**
 * The tenant's own context profiles. Unlike `agents` there is nothing to merge
 * over: the designer's built-in context list is a browser constant, so a stored
 * row is always a tenant authorship, and a read that returns it adds to the
 * catalog rather than overriding one.
 */
function listContextProfiles() {
  return readStore().contexts;
}

function getContextProfile(id) {
  const wanted = model.stableId(id);
  return listContextProfiles().find((profile) => profile.id === wanted) || null;
}

function upsertContextProfile(input, { actor = null, projectId = null, isDefaultProject = false } = {}) {
  // The same side door as an agent profile: an `environment` step renders from the
  // context its `refId` names, so rewriting that id in a locked project would edit
  // the fixed lane through the component list. Creating a NEW context is always
  // allowed — that is what a new project customizes.
  if (protectedProfileIds(projectId, { isDefaultProject, kind: 'environment' }).has(model.stableId(input && input.id))) {
    return {
      error: 'This context is used by the locked platform workflow. Duplicate the workflow in a new project to change its components.',
      code: 'workflow_locked',
    };
  }
  // One merge, then one validation. A canvas save sends the designer's fields and
  // nothing else, so an unsent field keeps its stored value; an id or a name the
  // designer clamps shorter than the store does resolves to the same text on either
  // path, or a write that succeeded would come back as a context nobody authored.
  const current = readStore();
  const existing = current.contexts.find((item) => item.id === model.stableId(input && input.id)) || null;
  // A field the caller sent is rewritten; a field it omitted keeps its stored value.
  // `present` never sanitizes, so unsafe text still reaches the validator and is
  // refused rather than quietly rewritten.
  const id = present(input && input.id, existing && existing.id);
  const name = present(input && input.name, existing && existing.name);
  const result = model.normalizeContextProfile({
    ...(existing || {}),
    ...(input || {}),
    id,
    name,
    custom: true,
  });
  if (!result.value) return { error: result.error };
  const profile = {
    ...result.value,
    schemaVersion: 2,
    updatedBy: actor ? String(actor) : null,
    updatedAt: nowIso(),
  };
  const contexts = current.contexts.some((item) => item.id === profile.id)
    ? current.contexts.map((item) => (item.id === profile.id ? profile : item))
    : [...current.contexts, profile];
  writeStore({ ...current, contexts });
  return { ok: true, profile };
}

/**
 * Deleting a context is refused while an `environment` step names it, for the same
 * reason `deleteAgentProfile` refuses: the node's `refId` would survive as a string
 * pointing at nothing, and the graph would still save — the break shows up as an
 * empty context dropdown for the next person, which is not traceable to this call.
 *
 * The check reads the STORED graphs, so a caller holding an unsaved canvas that
 * references the profile can still delete it; the browser is the one place that
 * knows about that canvas, and it guards the reference there.
 */
function deleteContextProfile(id) {
  const wanted = model.stableId(id);
  const current = readStore();
  const remaining = current.contexts.filter((item) => item.id !== wanted);
  if (remaining.length === current.contexts.length) return { ok: false, error: 'Context profile was not found.' };
  const referenced = current.workflows
    .filter((workflow) => (workflow.nodes || []).some((node) => node.kind === 'environment' && node.refId === wanted))
    .map((workflow) => workflow.id);
  if (referenced.length) return { ok: false, error: `Context is used by workflow(s): ${referenced.join(', ')}` };
  writeStore({ ...current, contexts: remaining });
  return { ok: true };
}

// ---------------------------------------------------------- personas & grants

function personaGrants() {
  const stored = readStore().personaGrants;
  const grants = { ...model.DEFAULT_PERSONA_GRANTS };
  for (const record of stored) {
    if (record && model.PERSONAS.includes(record.persona)) {
      grants[record.persona] = record.allowedCategories == null ? null : [...record.allowedCategories];
    }
  }
  return grants;
}

function getUserPersona(uid) {
  const profiles = readStore().userProfiles || {};
  const record = profiles[String(uid || '')] || null;
  const persona = record && model.PERSONAS.includes(record.persona) ? record.persona : DEFAULT_PERSONA;
  return { persona, displayName: record ? record.displayName : '', hasExplicitPersona: Boolean(record && model.PERSONAS.includes(record.persona)) };
}

function setUserPersona(uid, persona, displayName) {
  if (!model.PERSONAS.includes(persona)) return { error: 'Unknown persona.' };
  const current = readStore();
  const userProfiles = { ...(current.userProfiles || {}) };
  userProfiles[String(uid)] = {
    persona,
    displayName: model.plainText(displayName, 120) || (userProfiles[String(uid)] || {}).displayName || '',
  };
  writeStore({ ...current, userProfiles });
  return { ok: true, persona: userProfiles[String(uid)] };
}

/**
 * Persona gate for one workflow graph: every agent node must reference a
 * profile whose category the persona may use. Returns the list of violations.
 */
function graphPersonaViolations(graph, persona, grants = personaGrants()) {
  const profiles = byId(listAgentProfiles());
  const violations = [];
  for (const node of Array.isArray(graph && graph.nodes) ? graph.nodes : []) {
    if (!node || node.kind !== 'agent') continue;
    const profile = profiles.get(node.refId);
    const category = profile ? profile.category : 'Custom';
    if (!model.personaAllowsCategory(persona, category, grants)) {
      violations.push(`${node.name || node.refId} (category "${category}" is not granted to ${persona})`);
    }
  }
  return violations;
}

// ------------------------------------------------------------- chat agents

/**
 * Waterfall position per node: longest-path depth over the DAG (sources at 0,
 * every other node one past its deepest predecessor). Gate and approval nodes
 * count in the chain, so an agent downstream of two stages ranks higher than
 * one downstream of a single card. Derived from the edges and never stored —
 * same reasoning as the gate dependency in chatAgentsForWorkflow below. Stored
 * graphs are acyclic by normalization; a node left in a cycle (hand-edited
 * data) falls back to its array index rather than an unreachable rank.
 */
function workflowSequence(nodes, edges) {
  const rank = new Map();
  const incoming = new Map();
  const outgoing = new Map();
  for (const node of nodes) {
    if (!node || !node.id) continue;
    rank.set(node.id, 0);
    incoming.set(node.id, 0);
  }
  for (const edge of edges) {
    if (!edge || !incoming.has(edge.source) || !incoming.has(edge.target) || edge.source === edge.target) continue;
    incoming.set(edge.target, incoming.get(edge.target) + 1);
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
    outgoing.get(edge.source).push(edge.target);
  }
  const queue = [...incoming.keys()].filter((id) => incoming.get(id) === 0);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift();
    visited += 1;
    for (const next of outgoing.get(id) || []) {
      rank.set(next, Math.max(rank.get(next), rank.get(id) + 1));
      incoming.set(next, incoming.get(next) - 1);
      if (incoming.get(next) === 0) queue.push(next);
    }
  }
  if (visited < rank.size) {
    nodes.forEach((node, index) => {
      if (node && node.id && incoming.get(node.id) > 0) rank.set(node.id, index);
    });
  }
  return rank;
}

/**
 * Per-intent coverage over the project's full agent list: every agent node in
 * the graph, offered for chat or not. The composer's intent-aware suggestions
 * gate on this wider list, so a waterfall stage is a barrier even before an
 * author makes it chat-pickable. A node whose profile is missing (or is
 * Custom) carries no intents and claims none.
 *
 * Merge rule per intent: a reachable node wins over blocked ones (a parallel
 * lane is not blocked by another lane's gate), otherwise the lowest sequence
 * decides the answer — the earliest stage both positions and explains the row.
 */
function intentCoverage(nodes, edges, profiles, sequence, gateState, persona, grants) {
  const covered = {};
  const blockFor = (node, profile) => {
    if (!profile) return { reason: 'profile_missing', detail: 'This step points at an agent profile that no longer exists.' };
    const category = profile.category;
    if (!model.personaAllowsCategory(persona, category, grants)) {
      return { reason: 'persona_denied', detail: `The "${category}" category is not granted to the ${persona} persona.` };
    }
    const blocking = gateState.filter((gate) => !gate.verdict.passed && model.pathExists(edges, gate.id, node.id));
    if (!blocking.length) return null;
    const unassessed = blocking.find((gate) => gate.verdict.unassessed);
    const gate = unassessed || blocking[0];
    const verdict = gate.verdict;
    return {
      reason: unassessed ? 'gate_unassessed' : 'gate_not_passed',
      detail: unassessed
        ? `${gate.name}: ${verdict.unassessed} of ${verdict.total} cards have not been assessed.`
        : `${gate.name}: ${verdict.total - verdict.met} of ${verdict.total} cards are below their threshold.`,
    };
  };
  for (const node of nodes) {
    if (!node || node.kind !== 'agent') continue;
    const profile = node.refId ? profiles.get(node.refId) : null;
    const intents = model.intentsForCategory(profile ? profile.category : 'Custom');
    if (!intents.length) continue;
    const block = blockFor(node, profile);
    const rank = sequence.get(node.id) ?? 0;
    for (const intent of intents) {
      const current = covered[intent];
      const wins = !current
        || (current.blocked && !block)
        || (Boolean(current.blocked) === Boolean(block) && rank < current.sequence);
      if (wins) covered[intent] = { sequence: rank, blocked: Boolean(block), ...(block || {}) };
    }
  }
  return covered;
}

/**
 * Per-node authorization for one workflow, computed once and asked per node.
 *
 * This is the four-condition body of `chatAgentsForWorkflow` MINUS the
 * `chat: true` filter. The filter is an *offer* decision (should the chat picker
 * show this step?) and not an *authorization* one, so a lane runner must not
 * inherit it — the canonical `full-lifecycle` graph never sets `chat`, and
 * reusing the picker's list verbatim would refuse the default project's own
 * lane. Sharing the rest keeps one authority on what "allowed" means.
 *
 * Returns `{ ok, item }`. `item` is the node's descriptor in every case;
 * a refusal adds `reason` + `detail` (and `gateIds` for a gate).
 */
function workflowAccess(workflow, { persona, grants = personaGrants() } = {}) {
  const nodes = workflow && Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const edges = Array.isArray(workflow.edges) ? workflow.edges : [];
  const profiles = byId(listAgentProfiles());
  const sequence = workflowSequence(nodes, edges);
  const describe = (node, profile) => ({
    nodeId: node.id,
    name: node.name || (profile ? profile.name : node.id),
    profileId: profile ? profile.id : null,
    category: profile ? profile.category : 'Custom',
    intents: model.intentsForCategory(profile ? profile.category : 'Custom'),
    sequence: sequence.get(node.id) ?? 0,
    backend: node.backend || 'substrate',
    harness: node.harness || '',
    modelFamily: node.modelFamily || '',
    taskTier: node.taskTier || 'medium',
    // Deterministic, so the runtime identity is derived here rather than stored:
    // a published node becomes the CR named `${workflow}-${node}` (the graph is
    // in the name because a bare `n1` collides across every tenant workflow).
    crdName: workflow.id ? `${workflow.id}-${node.id}` : null,
  });
  const gateState = nodes
    .filter((node) => node && node.kind === 'gate' && node.gateConfig)
    .map((gate) => ({ id: gate.id, name: gate.name, verdict: model.gateVerdict(gate.gateConfig.cards) }));

  return {
    profiles,
    sequence,
    gateState,
    edges,
    evaluate(node) {
      if (!node || node.kind !== 'agent') return null;
      const profile = node.refId ? profiles.get(node.refId) : null;
      if (!profile) {
        return { ok: false, item: { ...describe(node, null), reason: 'profile_missing', detail: 'This step points at an agent profile that no longer exists.' } };
      }
      if (!model.personaAllowsCategory(persona, profile.category, grants)) {
        return {
          ok: false,
          item: {
            ...describe(node, profile),
            reason: 'persona_denied',
            detail: `The "${profile.category}" category is not granted to the ${persona} persona.`,
          },
        };
      }
      const upstream = gateState.filter((gate) => model.pathExists(edges, gate.id, node.id));
      const blocking = upstream.filter((gate) => !gate.verdict.passed);
      if (blocking.length) {
        // Unassessed outranks below-threshold: "nobody has scored this yet" is the
        // actionable answer, and reporting a 0% against the bar would read as a
        // failed assessment that already happened.
        const unassessed = blocking.find((gate) => gate.verdict.unassessed);
        const gate = unassessed || blocking[0];
        const verdict = gate.verdict;
        return {
          ok: false,
          item: {
            ...describe(node, profile),
            reason: unassessed ? 'gate_unassessed' : 'gate_not_passed',
            gateIds: blocking.map((item) => item.id),
            detail: unassessed
              ? `${gate.name}: ${verdict.unassessed} of ${verdict.total} cards have not been assessed.`
              : `${gate.name}: ${verdict.total - verdict.met} of ${verdict.total} cards are below their threshold.`,
          },
        };
      }
      return { ok: true, item: { ...describe(node, profile), gateIds: upstream.map((gate) => gate.id) } };
    },
  };
}

/**
 * Whether this caller may run this one node, ignoring whether the author offered
 * it in the chat picker. Null when the node is absent or is not an agent node.
 */
function nodeAccessFor(workflow, nodeId, options = {}) {
  const nodes = workflow && Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const node = nodes.find((item) => item && item.id === nodeId);
  if (!node || node.kind !== 'agent') return null;
  return workflowAccess(workflow, options).evaluate(node);
}

/**
 * The agents one stored workflow offers in the chat picker, and why the ones
 * that are missing do not appear.
 *
 * Four conditions, ordered to produce the most useful explanation: the author
 * opted the node in (`chat: true`), its `refId` still resolves to a profile, the
 * caller's persona is granted that profile's category, and every gate node
 * upstream of it has passed. The last three are `workflowAccess`'s.
 *
 * The gate dependency is DERIVED from the edges and never stored. The DAG is
 * what the author drew, and a `requiresGates[]` copied off it would go stale the
 * moment an edge moved — two authorities disagreeing on reload, with nothing
 * reconciling them. Reachability is transitive, so a late gate locks the whole
 * lane below it rather than only its immediate neighbour.
 *
 * Nodes the author never offered are skipped rather than reported: an
 * un-offered step is not blocked, it is just not a chat agent, and listing one
 * per node would bury the three exclusions an operator can actually act on.
 *
 * The third field, `intents`, is different: the project's full agent list —
 * offered or not — collapsed per intent, so the composer's suggestions honour
 * a waterfall barrier at a stage the picker does not even show yet.
 */
function chatAgentsForWorkflow(workflow, { persona, grants = personaGrants() } = {}) {
  const agents = [];
  const excluded = [];
  if (!workflow || !Array.isArray(workflow.nodes)) return { agents, excluded, intents: {} };
  const access = workflowAccess(workflow, { persona, grants });

  for (const node of workflow.nodes) {
    if (!node || node.kind !== 'agent' || node.chat !== true) continue;
    const result = access.evaluate(node);
    if (result.ok) agents.push(result.item);
    else excluded.push(result.item);
  }
  return {
    agents,
    excluded,
    intents: intentCoverage(workflow.nodes, workflow.edges || [], access.profiles, access.sequence, access.gateState, persona, grants),
  };
}

/**
 * One agent node the picker may offer, or the reason it may not. Returns null
 * when the node is not an agent, is not in this workflow, or is excluded for
 * this caller — the caller decides between 404 and 403.
 */
function chatAgentById(workflow, nodeId, options = {}) {
  const { agents, excluded } = chatAgentsForWorkflow(workflow, options);
  const allowed = agents.find((agent) => agent.nodeId === nodeId);
  if (allowed) return { ok: true, agent: allowed };
  const blocked = excluded.find((agent) => agent.nodeId === nodeId);
  if (blocked) return { ok: false, status: blocked.reason === 'persona_denied' ? 403 : 409, reason: blocked.reason, detail: blocked.detail };
  return { ok: false, status: 404, reason: 'unknown_agent' };
}

// ------------------------------------------------------- platform-global layer

/** Merged platform defaults: code fixtures overridden by the legacy singleton. */
function effectiveWorkflowDefaults() {
  const base = defaults.cloneDefaults();
  const overrides = (readLegacyStore().workflowDefaults) || {};
  if (Array.isArray(overrides.agentProfiles) && overrides.agentProfiles.length) {
    const merged = byId(base.agentProfiles);
    for (const profile of overrides.agentProfiles) if (profile && profile.id) merged.set(profile.id, profile);
    base.agentProfiles = [...merged.values()];
  }
  if (Array.isArray(overrides.workflows) && overrides.workflows.length) {
    const merged = byId(base.workflows);
    for (const workflow of overrides.workflows) if (workflow && workflow.id) merged.set(workflow.id, workflow);
    base.workflows = [...merged.values()];
  }
  if (overrides.gateTemplate && Array.isArray(overrides.gateTemplate.cards) && overrides.gateTemplate.cards.length) {
    base.gateTemplate = overrides.gateTemplate;
  }
  return base;
}

/** Admin-only override of one defaults section, stored in the legacy root. */
function setWorkflowDefaultsSection(section, value) {
  const current = readLegacyStore();
  const workflowDefaults = { ...(current.workflowDefaults || {}) };
  if (section === 'gate') {
    const validation = model.validateGateConfig(value);
    if (!validation.ok) return { error: validation.error };
    workflowDefaults.gateTemplate = { ...validation.config, id: defaults.DEFAULT_GATE_TEMPLATE.id, passRates: undefined };
  } else if (section === 'agents') {
    if (!Array.isArray(value)) return { error: 'agents defaults must be an array.' };
    workflowDefaults.agentProfiles = value;
  } else if (section === 'workflows') {
    if (!Array.isArray(value)) return { error: 'workflows defaults must be an array.' };
    const graphs = value.map((graph) => model.validateWorkflowGraphV3(graph)).filter((r) => r.ok).map((r) => r.workflow);
    if (graphs.length !== value.length) return { error: 'One or more default workflows failed v2 validation.' };
    // The tenant seed is the examples list, and every graph it contains lands in a
    // tenant scope where it would shadow the shared lane by id. An operator who wants
    // to change the lane changes it through the global surface; keeping the two
    // addressable sets disjoint is what makes the lock mean something.
    const reserved = graphs.map((graph) => graph.id).filter((id) => globalStore.isGlobalWorkflowId(id));
    if (reserved.length) {
      return { error: `Default workflows may not redefine platform workflow ids: ${reserved.join(', ')}` };
    }
    workflowDefaults.workflows = graphs;
  } else {
    return { error: `Unknown defaults section "${section}".` };
  }
  writeLegacyStore({ ...current, workflowDefaults });
  return { ok: true, section };
}

module.exports = {
  DEFAULT_PERSONA,
  listWorkflows,
  getWorkflow,
  putWorkflow,
  deleteWorkflow,
  duplicateWorkflow,
  seedTenantFromDefaults,
  importV1Workflows,
  resetTenantToDefaults,
  listWorkflowBindings,
  getWorkflowBinding,
  putWorkflowBinding,
  ensureDefaultProjectBinding,
  assertWorkflowWritable,
  assertProjectUnlocked,
  protectedProfileIds,
  listWorkflowsMerged,
  getEffectiveWorkflow,
  listAgentProfiles,
  getAgentProfile,
  upsertAgentProfile,
  deleteAgentProfile,
  listContextProfiles,
  getContextProfile,
  upsertContextProfile,
  deleteContextProfile,
  personaGrants,
  getUserPersona,
  setUserPersona,
  graphPersonaViolations,
  chatAgentsForWorkflow,
  chatAgentById,
  nodeAccessFor,
  effectiveWorkflowDefaults,
  setWorkflowDefaultsSection,
};
