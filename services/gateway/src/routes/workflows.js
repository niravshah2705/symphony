'use strict';

/**
 * Workflow designer persistence API (schema v3 — agent substrate + kagent) and the
 * lane execution surface (`/runs`), which drives a graph against kagent's A2A plane.
 *
 * Mounted (in index.js) behind requireAuthenticated + requirePermission
 * ('workspace') + requireOrganizationContext, so every handler runs inside the
 * caller's per-workspace store scope; cross-org ids simply do not exist (404),
 * never 403. Persona gating is enforced HERE, server-side: the browser's
 * persona filter is a convenience, this is the boundary. The persona comes from
 * the verified Firebase uid → tenant userProfiles record, default 'builder'.
 */

const express = require('express');
const { asyncHandler } = require('@software-factory/shared-core/util');
const wfStore = require('@software-factory/shared-core/workflow/store');
const globalStore = require('@software-factory/shared-core/workflow/global-store');
const cardStore = require('@software-factory/shared-core/workflow/cards');
const atespaceStore = require('@software-factory/shared-core/agent/atespace-store');
const materialize = require('@software-factory/shared-core/workflow/materialize');
const runs = require('@software-factory/shared-core/workflow/runs');
const { PERSONAS, personaAllowsCategory } = require('@software-factory/shared-core/workflow/model');
const { globalCatalog } = require('@software-factory/shared-core/agent/global-catalog');
const { harnessTemplate } = require('@software-factory/shared-core/agent/harness-templates');
const { CONFIG } = require('@software-factory/shared-core/config');
const events = require('@software-factory/shared-core/messaging/events');
const log = require('@software-factory/shared-core/logger');
const { cleanContextId, requestContext } = require('../request-context');
const { createA2aClient, isAssertedMode } = require('../kagent-a2a');
const { createRunExecutor } = require('../workflow-run');
const { demoSurface } = require('@software-factory/shared-core/workflow/demo');

function callerUid(req) {
  const user = req.auth && req.auth.user;
  if (user && user.sub) return String(user.sub);
  if (user && user.email) return String(user.email);
  return 'local-operator';
}

function isGlobalAdmin(req) {
  return Boolean(req.auth && req.auth.role === 'admin');
}

function callerContext(req) {
  const uid = callerUid(req);
  const personaRecord = wfStore.getUserPersona(uid);
  const { projectId, isDefaultProject, organizationId } = requestContext(req);
  const isAdmin = isGlobalAdmin(req);
  return {
    uid,
    actor: (req.auth && req.auth.user && (req.auth.user.email || req.auth.user.name)) || uid,
    persona: personaRecord.persona,
    displayName: personaRecord.displayName,
    grants: wfStore.personaGrants(),
    isAdmin,
    projectId,
    isDefaultProject,
    // A lane run records the organization it belongs to INSIDE the row, so a later
    // re-entry binds the row's scope instead of trusting whoever woke it up.
    organizationId,
    // Passed to every store mutation. Assembling it here, once, is what keeps a
    // handler from shipping a guard that silently omits the project.
    guard: { projectId, isAdmin, isDefaultProject },
  };
}

/** Store refusal code -> HTTP status. An unknown code stays a 400, like a validation error. */
const STORE_STATUS = {
  workflow_locked: 403,
  workflow_reserved_id: 409,
  workflow_not_found: 404,
  invalid_workflow_id: 400,
  kagent_not_configured: 503,
  a2a_not_configured: 503,
  // Lane execution. A plan that cannot run is the caller's graph or the caller's
  // persona, so it is a conflict with an explanation rather than a server fault.
  run_not_found: 404,
  run_settled: 409,
  not_paused: 409,
  no_runnable_nodes: 409,
  cyclic_graph: 409,
  empty_graph: 400,
  too_many_nodes: 400,
  unknown_decision: 400,
  empty_answer: 400,
  unknown_node: 404,
};

function storeFailure(res, result, fallbackError) {
  const status = STORE_STATUS[result.code] || 400;
  return res.status(status).json({
    error: result.error || fallbackError || 'Workflow could not be saved.',
    code: result.code,
    errors: result.errors,
    // A plan diagnosis travels with the refusal that produced it: when no run row was
    // ever written, this response is the only place "which step, and why" exists.
    ...(Array.isArray(result.unmet) ? { unmet: result.unmet } : {}),
    ...(Array.isArray(result.warnings) ? { warnings: result.warnings } : {}),
  });
}

/** The kagent client the CR writer needs; the module adapter exposes it as `client`. */
function kagentClient(kagentAdapter) {
  if (!kagentAdapter) return null;
  if (typeof kagentAdapter.apply === 'function') return kagentAdapter;
  if (typeof kagentAdapter.client === 'function') return kagentAdapter.client();
  return null;
}

/**
 * The lane executor is stateless by construction — the run ROW is the state — so one
 * per process is enough, and a second one would only mean two lease owners per
 * container. `laneRuntime` below builds it lazily so an deployment that never runs a
 * lane never resolves a bearer or opens a socket.
 */
let sharedRuntime = null;

function denyPersona(res, violations) {
  return res.status(403).json({
    error: 'Your persona is not granted one or more agents in this workflow.',
    code: 'persona_denied',
    violations,
  });
}

function assertGraphPersona(res, ctx, graph) {
  if (ctx.isAdmin) return true;
  const violations = wfStore.graphPersonaViolations(graph, ctx.persona, ctx.grants);
  return violations.length ? (denyPersona(res, violations), false) : true;
}

function workflowId(req) {
  return cleanContextId(String(req.params.id || ''));
}

/**
 * The graph a chat read should be answered from, for the caller's project.
 *
 * Same seam the publish and materialize routes use: a project that borrows the
 * shared lane gets the merged view — its binding overrides applied — so the agent
 * list names the runtime that would actually answer, not the tenant's stale copy.
 */
function chatScopeGraph(req, ctx, id) {
  return wfStore.getEffectiveWorkflow(id, {
    projectId: ctx.projectId,
    isDefaultProject: ctx.isDefaultProject,
  });
}

function expectedRevision(req) {
  const header = req.get('if-match');
  const raw = header != null && header !== '' ? header : (req.body && req.body.revision);
  if (raw == null || raw === '') return null;
  const value = Number(String(raw).replace(/"/g, ''));
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function bodyOf(req) {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

/**
 * The anonymous designer surface, for mounting BEFORE the auth gate in index.js.
 * A signed-in caller falls through to the tenant router below; an unauthenticated
 * one gets the frozen demo projection, which has no store behind it and therefore
 * nothing to leak or mutate. GET-only by construction (index.js mounts it with
 * app.get), so this cannot be a write path for public traffic.
 */
function publicWorkflowsHandler(req, res, next) {
  if (req.auth && req.auth.authenticated) return next();
  return res.set('Cache-Control', 'no-store').json(demoSurface());
}

function createWorkflowsRouter({ kagentAdapter = null, substrateAdapter = null, a2a = null, runExecutor = null } = {}) {
  const router = express.Router();
  // Injection seam for the run surface only: a test supplies a client whose
  // transport is faked, and production supplies nothing (CONFIG.KAGENT is the source).
  const runDeps = a2a && runExecutor ? { a2a, runExecutor } : {};

  router.get('/', asyncHandler(async (req, res) => {
    // `?migrate=1` asks for the tenant's real emptiness instead of a seeded
    // copy: the designer sends it only when it holds localStorage graphs it
    // has not imported yet, and lazy seeding would answer that read with
    // platform examples, so the import would never find an empty collection.
    const migrate = String(req.query.migrate || '') === '1';
    // `?scope=` selects the read view: 'all' (default) is the tenant's own graphs
    // plus the platform lanes merged as if the lane were stored here, 'tenant' is
    // the historical tenant-only list, 'global' is the platform set alone.
    const scope = ['tenant', 'global'].includes(String(req.query.scope || '')) ? String(req.query.scope) : 'all';
    wfStore.seedTenantFromDefaults({ seedGraphs: !migrate });
    const ctx = callerContext(req);
    const binding = (ctx.projectId && wfStore.getWorkflowBinding(ctx.projectId)) || null;
    res.set('Cache-Control', 'no-store').json({
      workflows: wfStore.listWorkflowsMerged({
        projectId: ctx.projectId,
        scope,
        isDefaultProject: ctx.isDefaultProject,
      }),
      agents: wfStore.listAgentProfiles(),
      // The tenant's own context profiles. Not merged over anything: the built-in
      // list is a browser constant, so this is only what this organization authored.
      contexts: wfStore.listContextProfiles(),
      scope,
      locked: Boolean(ctx.isDefaultProject || (binding || {}).locked),
      // Where this project's lane actually runs — the atespace its CRs were placed in,
      // null until something has been materialized. Surfaced because "read-only" reads
      // like a permissions problem unless the screen can also say which namespace the
      // shared lane is deployed to.
      namespace: (binding || {}).namespace || null,
      // The objects this project was told to run, from the same row. A design on the
      // canvas and a lane in the namespace are different facts, and the designer has
      // to be able to tell them apart: this is what "finalise" already wrote.
      crs: Array.isArray((binding || {}).crs) ? binding.crs : [],
      materializedAt: (binding || {}).materializedAt || null,
      persona: ctx.persona,
      displayName: ctx.displayName,
      grants: ctx.grants,
      personas: [...PERSONAS],
      gateTemplate: wfStore.effectiveWorkflowDefaults().gateTemplate,
      canAdminDefaults: ctx.isAdmin,
    });
  }));

  router.post('/', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const graph = { ...bodyOf(req), id: cleanContextId(String(bodyOf(req).id || '')) };
    if (!graph.id) return res.status(400).json({ error: 'Workflow id is required.' });
    const exists = wfStore.getWorkflow(graph.id);
    if (exists) return res.status(409).json({ error: 'Workflow id already exists.', code: 'already_exists', workflow: exists });
    if (!assertGraphPersona(res, ctx, graph)) return undefined;
    const result = wfStore.putWorkflow(graph, { expectedRevision: 0, actor: ctx.actor, guard: ctx.guard });
    if (result.error) return storeFailure(res, result);
    return res.status(201).json(result.workflow);
  }));

  router.put('/:id', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const id = workflowId(req);
    const graph = { ...bodyOf(req), id };
    if (!assertGraphPersona(res, ctx, graph)) return undefined;
    const result = wfStore.putWorkflow(graph, { expectedRevision: expectedRevision(req), actor: ctx.actor, guard: ctx.guard });
    if (result.conflict) {
      return res.status(409).json({ error: 'revision_conflict', code: 'revision_conflict', workflow: result.workflow });
    }
    if (result.error) return storeFailure(res, result);
    return res.json(result.workflow);
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const id = workflowId(req);
    const result = wfStore.deleteWorkflow(id, { guard: ctx.guard });
    // A lock refusal is not a missing graph: 404 would tell a caller the lane does
    // not exist, and 400 would hide the reason the store already named.
    if (result.code) return storeFailure(res, result);
    if (!result.ok) return res.status(404).json({ error: result.error });
    return res.json({ ok: true, id });
  }));

  router.post('/:id/duplicate', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    // The merged read is what makes the platform lane duplicable: a new project
    // customizes the fixed workflow by forking it into its own scope, and the copy
    // is where it edits the components. An id that only exists globally still 404s.
    const source = wfStore.getEffectiveWorkflow(workflowId(req), {
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    if (!source) return res.status(404).json({ error: 'Workflow was not found.' });
    if (!assertGraphPersona(res, ctx, source)) return undefined;
    const result = wfStore.duplicateWorkflow(source.id, { name: bodyOf(req).name, actor: ctx.actor, guard: ctx.guard });
    if (result.error) return storeFailure(res, result);
    return res.status(201).json(result.workflow);
  }));

  router.post('/reset', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const result = wfStore.resetTenantToDefaults({ actor: ctx.actor, guard: ctx.guard });
    if (result.error) return storeFailure(res, result);
    return res.json({ ok: true, workflows: result.workflows });
  }));

  // One-time carry-over of graphs designed in the localStorage (v1) designer.
  router.post('/import', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const supplied = bodyOf(req).workflows;
    // Every other graph write passes this gate, and the v1 payload is a graph
    // write: `importV1Workflows` only defaults `backend`/`taskTier`, so the agent
    // nodes arrive with their `kind` and `refId` intact and are checked as stored.
    // Without it, a persona that `PUT /:id` refuses could still land the same
    // graph here — the browser sends an import with `canWrite` from the org role,
    // which is a different record from the persona this gate reads.
    if (Array.isArray(supplied)) {
      for (const graph of supplied) if (!assertGraphPersona(res, ctx, graph)) return undefined;
    }
    const result = wfStore.importV1Workflows(supplied, { guard: ctx.guard });
    if (!result.ok && !result.skipped) return storeFailure(res, result, result.reason);
    if (result.skipped && !result.workflows.length) return res.status(400).json({ error: result.reason });
    return res.json({
      imported: result.imported || 0,
      skipped: Boolean(result.skipped),
      workflows: wfStore.listWorkflowsMerged({ projectId: ctx.projectId, isDefaultProject: ctx.isDefaultProject }),
    });
  }));

  // ------------------------------------------------------------ agent profiles

  router.get('/agents', asyncHandler(async (req, res) => {
    res.json({ agents: wfStore.listAgentProfiles() });
  }));

  router.post('/agents', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const result = wfStore.upsertAgentProfile(bodyOf(req), {
      actor: ctx.actor,
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    if (result.error) return storeFailure(res, result);
    return res.status(201).json(result.profile);
  }));

  router.put('/agents/:id', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const input = { ...bodyOf(req), id: workflowId(req) };
    const result = wfStore.upsertAgentProfile(input, {
      actor: ctx.actor,
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    if (result.error) return storeFailure(res, result);
    return res.json(result.profile);
  }));

  router.delete('/agents/:id', asyncHandler(async (req, res) => {
    const result = wfStore.deleteAgentProfile(workflowId(req));
    if (!result.ok) return res.status(400).json({ error: result.error });
    return res.json({ ok: true, id: workflowId(req) });
  }));

  router.get('/gate-template', asyncHandler(async (req, res) => {
    res.json(wfStore.effectiveWorkflowDefaults().gateTemplate);
  }));

  // ---------------------------------------------------------- context profiles
  //
  // The designer's context library: what an `environment` step names as the code and
  // services a step works on. Same shape of surface as the agent profiles above, and
  // for the same reason — a component created on one device has to be pickable from
  // another, so it cannot live in that browser's localStorage.

  router.get('/contexts', asyncHandler(async (req, res) => {
    res.json({ contexts: wfStore.listContextProfiles() });
  }));

  router.post('/contexts', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const result = wfStore.upsertContextProfile(bodyOf(req), {
      actor: ctx.actor,
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    if (result.error) return storeFailure(res, result);
    return res.status(201).json(result.profile);
  }));

  router.put('/contexts/:id', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const result = wfStore.upsertContextProfile(
      { ...bodyOf(req), id: workflowId(req) },
      { actor: ctx.actor, projectId: ctx.projectId, isDefaultProject: ctx.isDefaultProject },
    );
    if (result.error) return storeFailure(res, result);
    return res.json(result.profile);
  }));

  router.delete('/contexts/:id', asyncHandler(async (req, res) => {
    const result = wfStore.deleteContextProfile(workflowId(req));
    if (!result.ok) return res.status(400).json({ error: result.error });
    return res.json({ ok: true, id: workflowId(req) });
  }));

  // --------------------------------------------------------- persona & me

  router.get('/me', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    res.json({ persona: ctx.persona, displayName: ctx.displayName, grants: ctx.grants, personas: [...PERSONAS] });
  }));

  router.put('/me/persona', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const persona = String(bodyOf(req).persona || '');
    if (!PERSONAS.includes(persona)) return res.status(400).json({ error: 'persona must be one of ' + PERSONAS.join(', ') });
    const result = wfStore.setUserPersona(ctx.uid, persona, bodyOf(req).displayName);
    if (result.error) return res.status(400).json({ error: result.error });
    return res.json({ persona: result.persona, grants: wfStore.personaGrants() });
  }));

  // ------------------------------------------------- kagent / substrate surface

  // The platform-wide component list the designer populates its dropdowns
  // from: current harness runtime images plus the plugin/skill bundle
  // catalogs. Read-only and identical for every org — the same files CI
  // stamps when it publishes the bundles.
  router.get('/catalog', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(globalCatalog());
  }));

  // The CRs one pre-stored harness template would actually produce, as bodies.
  //
  // It takes no graph at all: a shipped template is already normalised
  // server-side, so accepting an arbitrary graph here would be a new trust
  // surface for a route whose whole job is to render what the platform stores.
  // Read-only by construction — it renders and compares, and never applies.
  //
  // GET rather than POST because the mount derives the permission level from the
  // method (`requiredLevel`), and this route's whole audience is the read-only
  // harness page: under POST a workspace:read member got a 403 from a route that
  // touches nothing. The two optional inputs are query parameters for the same
  // reason they were body fields — they name what to render, not a change to make.
  router.get('/harness-templates/:templateId/cr-preview', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const template = harnessTemplate(cleanContextId(String(req.params.templateId || '')));
    if (!template) return res.status(404).json({ error: 'Harness template was not found.', code: 'template_not_found' });
    const query = req.query || {};
    const namespace = cleanContextId(String(query.namespace || ''));
    const workerPool = cleanContextId(String(query.workerPool || ''));
    const outcome = materialize.crPreview({
      graph: { id: template.id, name: template.label, nodes: [template.node] },
      projectId: ctx.projectId,
      organizationId: requestContext(req).organizationId,
      ...(namespace ? { namespace } : {}),
      client: kagentClient(kagentAdapter) || undefined,
      ...(workerPool ? { workerPool } : {}),
      // The graph is hypothetical, so no project binding describes these objects
      // and comparing one would invent a drift verdict out of synthetic names.
      compareDrift: false,
      intent: {
        id: template.id,
        harness: template.harness,
        modelConfig: template.modelConfig,
        egress: template.egress,
        materializable: template.materializable,
      },
    });
    return res.set('Cache-Control', 'no-store').json({
      ...outcome,
      template: {
        id: template.id,
        harness: template.harness,
        label: template.label,
        summary: template.summary,
        sovereign: template.sovereign,
        modelFamily: template.modelFamily,
        model: template.model,
        materializable: template.materializable,
        crKinds: template.crKinds,
        engine: template.engine,
        notes: template.notes,
      },
    });
  }));

  router.get('/kagent/capabilities', asyncHandler(async (req, res) => {
    if (!kagentAdapter || !kagentAdapter.enabled || !kagentAdapter.enabled()) {
      // Every key the enabled branch can return, empty. A browser that reads
      // `egressPolicies` to fill a field would otherwise see the field vanish on an
      // unconfigured deployment rather than see it answered as empty.
      return res.json({
        enabled: false,
        reason: 'kagent_not_configured',
        harnesses: [],
        modelConfigs: [],
        remoteMcpServers: [],
        agentTemplates: [],
        agents: [],
        egressPolicies: [],
        api: null,
      });
    }
    try {
      return res.json({ enabled: true, ...(await kagentAdapter.capabilities()) });
    } catch (error) {
      return res.status(502).json({ error: 'kagent_capabilities_failed', detail: String(error.message || error).slice(0, 300) });
    }
  }));

  router.post('/agents/:id/publish', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const profile = wfStore.getAgentProfile(workflowId(req));
    if (!profile) return res.status(404).json({ error: 'Agent profile was not found.' });
    if (!ctx.isAdmin) {
      if (!personaAllowsCategory(ctx.persona, profile.category, ctx.grants)) {
        return denyPersona(res, [`${profile.name} (category "${profile.category}")`]);
      }
    }
    if (profile.backend === 'kagent') {
      if (!kagentAdapter || !kagentAdapter.enabled || !kagentAdapter.enabled()) {
        return res.status(503).json({ error: 'kagent_not_configured' });
      }
      const outcome = await kagentAdapter.publishProfile(profile);
      return res.status(outcome.ok ? 200 : 502).json(outcome);
    }
    if (!substrateAdapter || !substrateAdapter.publishProfile) {
      return res.status(503).json({ error: 'substrate_not_configured' });
    }
    const outcome = await substrateAdapter.publishProfile(profile);
    return res.status(outcome.ok ? 200 : 502).json(outcome);
  }));

  // Publish one agent NODE of a saved graph. This is a node route because the
  // node is where the runtime binding lives: `renderAgentCrd` reads
  // `systemPrompt` / `kagentSpec` / `harness` off the same object the canvas
  // saved, so publishing the profile instead would render a CR for a binding
  // nobody edited. Substrate is the exception and it is deliberate: a substrate
  // run executes the curated profile as an actor, so the node contributes only
  // its location in the graph and the profile is what gets published.
  router.post('/:id/nodes/:nodeId/publish', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    // Through the merged view, because the lane this node belongs to is a platform
    // graph: a tenant-only lookup would 404 on exactly the workflow the default
    // project is required to run, and publishing its agents is the one thing a
    // locked project still has to be able to do.
    const graph = wfStore.getEffectiveWorkflow(cleanContextId(String(req.params.id || '')), {
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    if (!graph) return res.status(404).json({ error: 'Workflow was not found.' });
    const nodeId = cleanContextId(String(req.params.nodeId || ''));
    const node = (graph.nodes || []).find((candidate) => candidate.id === nodeId);
    if (!node) return res.status(404).json({ error: 'Agent node was not found in this workflow.' });
    if (node.kind !== 'agent') {
      return res.status(400).json({ error: 'Only an agent node can be published to a runtime.' });
    }
    if (!ctx.isAdmin) {
      // The same grant check as a graph save, applied to this node alone: an
      // agent node the persona may not run cannot be published by it either.
      const violations = wfStore.graphPersonaViolations(
        { ...graph, nodes: [node], edges: [] },
        ctx.persona,
        ctx.grants,
      );
      if (violations.length) return denyPersona(res, violations);
    }
    if (node.backend === 'kagent') {
      if (!kagentAdapter || !kagentAdapter.enabled || !kagentAdapter.enabled()) {
        return res.status(503).json({ error: 'kagent_not_configured' });
      }
      // The CR is named after where the binding lives, not after the bare node
      // id: `n1` is unique inside a graph and identical across every graph, so
      // two workflows would overwrite one another's Agent.
      const outcome = await kagentAdapter.publishProfile({ ...node, crdName: `${graph.id}-${node.id}` });
      return res.status(outcome.ok ? 200 : 502).json({ ...outcome, workflowId: graph.id, nodeId: node.id, backend: 'kagent' });
    }
    const profile = wfStore.getAgentProfile(node.refId);
    if (!profile) return res.status(404).json({ error: 'The agent profile behind this node was not found.' });
    if (!substrateAdapter || !substrateAdapter.publishProfile) {
      return res.status(503).json({ error: 'substrate_not_configured' });
    }
    const outcome = await substrateAdapter.publishProfile(profile);
    return res.status(outcome.ok ? 200 : 502).json({ ...outcome, workflowId: graph.id, nodeId: node.id, backend: 'substrate' });
  }));

  // Every graph the caller can reach, aggregated for the chat picker. The agent
  // view has no workflow selected — a person chooses an agent, not a workflow and
  // then an agent — so the rail lists across the collection in one request.
  // Merged, not tenant-only: a project pinned to the shared lane must still see
  // the agents it is allowed to talk to. A graph with nothing offered and nothing
  // to explain is dropped.
  router.get('/chat-agents', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const workflows = wfStore
      .listWorkflowsMerged({ projectId: ctx.projectId, isDefaultProject: ctx.isDefaultProject })
      .map((graph) => {
        const { agents, excluded, intents } = wfStore.chatAgentsForWorkflow(graph, { persona: ctx.persona, grants: ctx.grants });
        return { id: graph.id, name: graph.name, revision: graph.revision, agents, excluded, intents };
      })
      .filter((graph) => graph.agents.length || graph.excluded.length || Object.keys(graph.intents).length);
    return res.set('Cache-Control', 'no-store').json({ persona: ctx.persona, workflows });
  }));

  // The agent list the chat picker is built from, for one saved workflow.
  //
  // Computed server-side and never assembled from the browser's filtered copy:
  // the persona comes from the verified uid, and the gate verdicts come from the
  // stored cards. `excluded` carries a reason per unavailable node so the rail
  // can say why an agent is missing instead of showing a shorter list.
  router.get('/:id/chat-agents', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const graph = chatScopeGraph(req, ctx, workflowId(req));
    if (!graph) return res.status(404).json({ error: 'Workflow was not found.' });
    const { agents, excluded, intents } = wfStore.chatAgentsForWorkflow(graph, { persona: ctx.persona, grants: ctx.grants });
    return res.set('Cache-Control', 'no-store').json({
      workflowId: graph.id,
      revision: graph.revision,
      persona: ctx.persona,
      agents,
      excluded,
      intents,
    });
  }));

  // ------------------------------------------- per-tenant CR materialization

  // What `materialize` would do, without doing it: the CR set, the cluster objects
  // it assumes already exist, and the engine each Harness renders on. An operator
  // reading this before publishing is the cheap version of the failure; a node
  // sitting NotReady on ResolvedRefs in the namespace is the expensive one, and the
  // two report the same missing name.
  //
  // Side-effect free by construction: this reads the cluster and renders documents,
  // and never calls apply/putWorkflowBinding. A persona that may not write the lane
  // may still read the diagnosis.
  router.post('/:id/preflight', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const client = kagentClient(kagentAdapter);
    const graph = wfStore.getEffectiveWorkflow(workflowId(req), {
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    if (!graph) return res.status(404).json({ error: 'Workflow was not found.' });
    const body = bodyOf(req);
    let capabilities = null;
    // The cluster half of the report is best-effort: an unreachable or
    // unconfigured kagent turns "does this name exist" into "cluster unreadable",
    // which is a warning, not a reason to withhold the rendering.
    if (client && client.enabled() && body.readCluster !== false) {
      try {
        capabilities = await client.capabilities();
      } catch (error) {
        capabilities = { error: String(error.message || error).slice(0, 300) };
      }
    }
    const outcome = materialize.preflightWorkflow({
      graph,
      projectId: ctx.projectId,
      organizationId: requestContext(req).organizationId,
      ...(cleanContextId(String(body.namespace || '')) ? { namespace: cleanContextId(String(body.namespace || '')) } : {}),
      client: client || undefined,
      ...(cleanContextId(String(body.workerPool || '')) ? { workerPool: cleanContextId(String(body.workerPool || '')) } : {}),
      capabilities,
    });
    return res.set('Cache-Control', 'no-store').json(outcome);
  }));

  // The same rendering, with the bodies. Preflight answers "what would this
  // write" in names; this answers it in YAML, and adds whether each node has
  // changed since the last write — the question a name-only report cannot
  // answer. Side-effect free in the same way: it renders and compares, and never
  // applies nor touches the binding.
  router.post('/:id/cr-preview', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const client = kagentClient(kagentAdapter);
    const graph = wfStore.getEffectiveWorkflow(workflowId(req), {
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    if (!graph) return res.status(404).json({ error: 'Workflow was not found.' });
    const body = bodyOf(req);
    const outcome = materialize.crPreview({
      graph,
      projectId: ctx.projectId,
      organizationId: requestContext(req).organizationId,
      ...(cleanContextId(String(body.namespace || '')) ? { namespace: cleanContextId(String(body.namespace || '')) } : {}),
      client: client || undefined,
      ...(cleanContextId(String(body.workerPool || '')) ? { workerPool: cleanContextId(String(body.workerPool || '')) } : {}),
      binding: wfStore.getWorkflowBinding(ctx.projectId),
    });
    return res.set('Cache-Control', 'no-store').json(outcome);
  }));

  // A graph is data; the CRs are what makes it run. Because the lane is shared and
  // the Harness/ModelConfig it references must pre-exist in the namespace the Agent
  // is created in, "use this workflow in my project" is a placement step: this writes
  // the project's own Agent + Harness + ModelConfig into the org's tenant namespace,
  // named with the project prefix. No new Kubernetes Namespace is created — the
  // project is a name prefix inside the org's tenant namespace, and the workflow
  // document itself is never copied per tenant.
  router.post('/:id/materialize', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const client = kagentClient(kagentAdapter);
    if (!client || !client.enabled()) {
      return res.status(503).json({ error: 'The kagent control plane is not configured.', code: 'kagent_not_configured' });
    }
    // Read through the merged view so the project's binding overrides are what lands,
    // and a default project is handed the locked lane rather than a private copy.
    const graph = wfStore.getEffectiveWorkflow(workflowId(req), {
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    if (!graph) return res.status(404).json({ error: 'Workflow was not found.' });
    // The default project's row is what records where its lane runs; pinning it here
    // keeps `locked` true in storage instead of only in this request's verdict.
    if (ctx.isDefaultProject) wfStore.ensureDefaultProjectBinding(ctx.projectId, { actor: ctx.actor });
    const body = bodyOf(req);
    const outcome = await materialize.materializeWorkflowCrs({
      graph,
      projectId: ctx.projectId,
      organizationId: requestContext(req).organizationId,
      ...(cleanContextId(String(body.namespace || '')) ? { namespace: cleanContextId(String(body.namespace || '')) } : {}),
      client,
      actor: ctx.actor,
      ensureRuntime: body.ensureRuntime !== false,
      ...(cleanContextId(String(body.workerPool || '')) ? { workerPool: cleanContextId(String(body.workerPool || '')) } : {}),
    });
    if (!outcome.ok) return storeFailure(res, outcome, outcome.error);
    return res.json({ ...outcome, binding: wfStore.getWorkflowBinding(ctx.projectId) });
  }));

  // The runtime half alone — Harness + ModelConfig — for an operator who wants the
  // references in place before publishing Agents one node at a time.
  router.post('/runtime/ensure', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const client = kagentClient(kagentAdapter);
    if (!client || !client.enabled()) {
      return res.status(503).json({ error: 'The kagent control plane is not configured.', code: 'kagent_not_configured' });
    }
    const body = bodyOf(req);
    const graph = body.workflowId
      ? wfStore.getEffectiveWorkflow(cleanContextId(String(body.workflowId)), {
        projectId: ctx.projectId,
        isDefaultProject: ctx.isDefaultProject,
      })
      : null;
    if (body.workflowId && !graph) return res.status(404).json({ error: 'Workflow was not found.' });
    const outcome = await materialize.ensureTenantRuntime({
      graph,
      projectId: ctx.projectId,
      organizationId: requestContext(req).organizationId,
      ...(cleanContextId(String(body.namespace || '')) ? { namespace: cleanContextId(String(body.namespace || '')) } : {}),
      client,
      ...(cleanContextId(String(body.workerPool || '')) ? { workerPool: cleanContextId(String(body.workerPool || '')) } : {}),
    });
    if (!outcome.ok) return storeFailure(res, outcome, outcome.error);
    return res.json(outcome);
  }));

  // ------------------------------------------------------------ lane execution
  //
  // A lane run is a ROW (packages/shared-core/src/workflow/runs.js) plus the A2A
  // dials that carried it. This gateway is Cloud Run: CPU-idle, scale-to-zero, and
  // NOT a durable worker — so none of these endpoints "runs the workflow". They
  // enter the state machine the row already is, and the row is what survives the
  // container. POST answers 202 while the first pass is still in flight; the SPA
  // polls GET, and POST /continue is the re-entry that moves a wedged lane. GET
  // stays side-effect-free deliberately: a read that dialed an agent would make
  // every proxy retry cost someone a turn.

  function laneRuntime(deps = {}) {
    // An injected pair bypasses the cache, so a test never inherits a client built
    // by whichever router was constructed first.
    if (deps.a2a && deps.runExecutor) return { a2a: deps.a2a, executor: deps.runExecutor };
    if (!sharedRuntime) {
      const cfg = CONFIG.KAGENT || {};
      const a2a = createA2aClient({ config: cfg, log });
      sharedRuntime = {
        a2a,
        executor: createRunExecutor({
          a2a,
          config: cfg,
          events,
          log,
          // The lease token: one per container instance, so a second gateway can tell
          // its own live claim from another's and defer rather than double-dial.
          owner: `${process.env.K_SERVICE || 'gateway'}-${process.pid}`,
        }),
      };
    }
    return sharedRuntime;
  }

  /** The row shape the browser gets: linkage and status, never credential material. */
  function publicRun(run) {
    if (!run) return null;
    return {
      ...run,
      summary: runs.runSummary(run),
      // An operator has to be able to see that the identity kagent was told is
      // self-asserted by THIS gateway rather than verified by an IdP. Under kagent's
      // trusted-proxy mode that decides whose session the transcript is filed under,
      // so it is a deployment fact and not a detail.
      identityNote: run.principalIsSelfAsserted
        ? 'kagent received this identity from the gateway without an IdP-verified token (KAGENT_A2A_MODE=asserted); the controller-A2A NetworkPolicy is the access control for it.'
        : null,
    };
  }

  const runParam = (req) => cleanContextId(String(req.params.runId || ''));

  // The executor reports a missing row as `not_found`; on this surface that is
  // always the run, and `run_not_found` is the code the SPA branches on.
  const runFailure = (res, out, fallbackError) => storeFailure(res, {
    code: out.reason === 'not_found' ? 'run_not_found' : out.reason,
    error: out.detail || out.error || fallbackError,
    unmet: out.unmet,
    warnings: out.warnings,
  });

  router.post('/:id/runs', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const { a2a, executor } = laneRuntime(runDeps);
    const graph = wfStore.getEffectiveWorkflow(workflowId(req), {
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    if (!graph) return res.status(404).json({ error: 'Workflow was not found.' });
    const binding = (ctx.projectId && wfStore.getWorkflowBinding(ctx.projectId)) || null;
    const body = bodyOf(req);
    if (!a2a.configured()) {
      // Answer with the plan's own diagnosis instead of a bare 503: the caller sees
      // which steps WOULD have run and that this deployment simply has no A2A
      // address. Nothing was dialed, and nothing was written.
      const diagnosis = executor.planRun({
        workflow: graph,
        binding,
        persona: ctx.persona,
        grants: ctx.grants,
        namespace: (binding && binding.namespace) || CONFIG.KAGENT.namespace,
      });
      return res.status(503).json({
        error: 'Lane execution is not enabled on this deployment: set KAGENT_A2A_URL and KAGENT_A2A_MODE.',
        code: 'a2a_not_configured',
        unmet: diagnosis.unmet || [],
        warnings: diagnosis.warnings || [],
      });
    }
    const out = await executor.startRun({
      workflow: graph,
      binding,
      scope: { organizationId: ctx.organizationId, projectId: ctx.projectId },
      persona: ctx.persona,
      grants: ctx.grants,
      text: String(body.text || ''),
      conversationId: cleanContextId(String(body.conversationId || '')) || null,
      initiatedBy: ctx.uid,
      userEmail: (req.auth && req.auth.user && req.auth.user.email) || null,
    });
    if (!out.ok) {
      return runFailure(res, out, 'This lane has no step that the A2A runtime is allowed to dial.');
    }
    return res.status(202).json({
      run: publicRun(out.run),
      // The honesty surface: what will not run here, and why. Rendered, not hidden.
      unmet: out.plan.unmet,
      warnings: out.plan.warnings,
      dialled: out.plan.nodes
        .filter((node) => node.status === 'pending' && node.kind === 'agent')
        .map((node) => node.nodeId),
    });
  }));

  router.get('/:id/runs', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const limit = Math.min(Math.max(Number(req.query.limit || 20) || 20, 1), runs.MAX_WORKFLOW_RUNS);
    // A thread-scoped read: the page restores the lane belonging to the conversation it
    // reopened, and the id arrives from the browser, so it is cleaned like any other
    // input. Project scoping is NOT an opt-in here — the store partitions by
    // organization, so this filter is the only thing keeping another project's runs out.
    const conversationId = cleanContextId(String(req.query.conversationId || ''));
    const rows = runs.listWorkflowRuns({
      workflowId: workflowId(req),
      projectId: ctx.projectId || null,
      ...(conversationId ? { conversationId } : {}),
      limit,
    });
    return res.set('Cache-Control', 'no-store').json({ runs: rows.map((row) => runs.runSummary(row)) });
  }));

  // What the run surface can do, WITHOUT touching the cluster — declared before
  // /runs/:runId because that pattern would otherwise swallow it. The designer uses
  // it to label the Run control as unavailable instead of discovering it with a 503,
  // and to show the operator that a self-asserted identity mode is in play. The A2A
  // address itself is not returned: it is an in-cluster location, not the browser's
  // business.
  router.get('/runs/capability', asyncHandler(async (req, res) => {
    const { a2a } = laneRuntime(runDeps);
    // Read from the client's own resolved config, so what this answers is the mode the
    // dials will actually be made with — not a second reading of the environment.
    const cfg = a2a.config || CONFIG.KAGENT || {};
    return res.set('Cache-Control', 'no-store').json({
      configured: a2a.configured(),
      mode: String(cfg.a2aMode || '') || null,
      reason: a2a.configured() ? null : 'a2a_not_configured',
      timeoutMs: Number(cfg.a2aTimeoutMs || 180000),
      principalIsSelfAsserted: isAssertedMode(cfg.a2aMode),
    });
  }));

  router.get('/runs/:runId', asyncHandler(async (req, res) => {
    const run = runs.getWorkflowRun(runParam(req));
    if (!run) return res.status(404).json({ error: 'Run was not found.', code: 'run_not_found' });
    return res.set('Cache-Control', 'no-store').json({
      run: publicRun(run),
      // Tells the poll whether a POST /continue could do anything.
      drivable: !runs.isTerminal(run.status),
    });
  }));

  router.post('/runs/:runId/continue', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const { executor } = laneRuntime(runDeps);
    const run = runs.getWorkflowRun(runParam(req));
    if (!run) return res.status(404).json({ error: 'Run was not found.', code: 'run_not_found' });
    const graph = wfStore.getEffectiveWorkflow(run.workflowId, {
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    const out = await executor.continueRun(run.id, {
      ...(graph ? { workflow: graph } : {}),
      persona: ctx.persona,
      grants: ctx.grants,
    });
    if (!out.ok) return runFailure(res, out, 'This lane could not be continued.');
    return res.set('Cache-Control', 'no-store').json({
      run: publicRun(out.run),
      // `deferred` is a normal answer to a concurrent poll: another container holds
      // the lease, so this one reports the row as it stands and dialled nothing.
      deferred: Boolean(out.deferred),
      deferReason: out.deferReason || null,
      passes: out.passes || 0,
      truncated: Boolean(out.truncated),
    });
  }));

  // A sign-off, or a gate re-assessment, recorded by a human. Both resume the lane;
  // neither re-dials anything the rejected branch owned.
  router.post('/runs/:runId/decision', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const { executor } = laneRuntime(runDeps);
    const runId = runParam(req);
    const body = bodyOf(req);
    const nodeId = cleanContextId(String(body.nodeId || '')) || null;
    const existing = runs.getWorkflowRun(runId);
    if (!existing) return res.status(404).json({ error: 'Run was not found.', code: 'run_not_found' });
    const held = nodeId ? existing.nodes.find((node) => node.nodeId === nodeId && node.status === 'waiting_approval') : null;
    const recorded = held && held.kind === 'gate'
      ? executor.decideGate(runId, { nodeId, actor: ctx.uid })
      : executor.decideApproval(runId, { decision: String(body.decision || ''), actor: ctx.uid, nodeId });
    if (!recorded.ok) {
      return runFailure(res, recorded, 'This run has no step waiting for that decision.');
    }
    const graph = wfStore.getEffectiveWorkflow(recorded.run.workflowId, {
      projectId: ctx.projectId,
      isDefaultProject: ctx.isDefaultProject,
    });
    const out = await executor.continueRun(recorded.run.id, {
      ...(graph ? { workflow: graph } : {}),
      persona: ctx.persona,
      grants: ctx.grants,
    });
    return res.set('Cache-Control', 'no-store').json({
      run: publicRun(out.run || recorded.run),
      decided: recorded.nodeId || nodeId,
      deferred: Boolean(out.deferred),
    });
  }));

  // Answers an agent that parked the lane in `input_required`. The text goes into the
  // SAME A2A context, so it continues that session instead of opening a new one.
  router.post('/runs/:runId/answer', asyncHandler(async (req, res) => {
    const ctx = callerContext(req);
    const { executor } = laneRuntime(runDeps);
    const body = bodyOf(req);
    const out = await executor.answerInput(runParam(req), {
      text: String(body.text || ''),
      persona: ctx.persona,
      grants: ctx.grants,
    });
    if (!out.ok) return runFailure(res, out, 'This run has no step waiting for an answer.');
    return res.status(202).json({ run: publicRun(out.run), answered: out.answered || [], deferred: Boolean(out.deferred) });
  }));

  router.post('/runs/:runId/cancel', asyncHandler(async (req, res) => {
    const { executor } = laneRuntime(runDeps);
    const out = await executor.requestCancel(runParam(req));
    if (!out.ok) return runFailure(res, out, 'Run was not found.');
    // `cancel_unobserved` is a real outcome, not a failure: this gateway stopped its
    // lane and cannot assert the agent upstream stopped. The row says which.
    return res.set('Cache-Control', 'no-store').json({ run: publicRun(out.run), outcomes: out.outcomes || [] });
  }));

  // ---------------------------------------------- platform-global workflow API

  // The shared lanes, for the operator surface that authors them. Reading is the
  // same merged list with `?scope=global`; this writes them, and only a platform
  // admin may — a tenant admin's `isAdmin` is org-scoped and never reaches here.
  router.put('/global/:id', asyncHandler(async (req, res) => {
    if (!isGlobalAdmin(req)) return res.status(403).json({ error: 'Platform workflows require the global admin role.', code: 'access_denied' });
    const graph = { ...bodyOf(req), id: workflowId(req), scope: 'global', locked: true };
    const result = globalStore.putGlobalWorkflow(graph, { expectedRevision: expectedRevision(req), actor: callerUid(req) });
    if (result.conflict) {
      return res.status(409).json({ error: 'revision_conflict', code: 'revision_conflict', workflow: result.workflow });
    }
    if (result.error) return storeFailure(res, result);
    return res.json(result.workflow);
  }));

  // ------------------------------------------- anonymous gallery: cards + agents
  // The workflowCards / atespaceAgents collections ARE the anonymous visibility
  // boundary (workflow/cards.js): the public GET serves only default-type, listed
  // cards, so authoring here is platform-admin only and deleting a card removes
  // it from public traffic immediately.

  router.get('/cards', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json({ cards: cardStore.listCards() });
  }));

  router.put('/cards/:id', asyncHandler(async (req, res) => {
    if (!isGlobalAdmin(req)) return res.status(403).json({ error: 'Gallery cards require the global admin role.', code: 'access_denied' });
    const card = { ...bodyOf(req), id: workflowId(req) };
    const result = cardStore.putCard(card, { expectedRevision: expectedRevision(req), actor: callerUid(req) });
    if (result.conflict) {
      return res.status(409).json({ error: 'revision_conflict', code: 'revision_conflict', card: result.card });
    }
    if (result.error) return storeFailure(res, result);
    return res.json(result.card);
  }));

  router.delete('/cards/:id', asyncHandler(async (req, res) => {
    if (!isGlobalAdmin(req)) return res.status(403).json({ error: 'Gallery cards require the global admin role.', code: 'access_denied' });
    const result = cardStore.deleteCard(workflowId(req));
    if (!result.ok) return res.status(400).json({ error: 'invalid card id' });
    return res.json({ ok: true, removed: result.removed });
  }));

  router.get('/atespace/agents', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json({ agents: atespaceStore.listAtespaceAgents() });
  }));

  router.put('/atespace/agents/:id', asyncHandler(async (req, res) => {
    if (!isGlobalAdmin(req)) return res.status(403).json({ error: 'Atespace agent records require the global admin role.', code: 'access_denied' });
    const agent = { ...bodyOf(req), id: workflowId(req) };
    const result = atespaceStore.putAtespaceAgent(agent, { expectedRevision: expectedRevision(req), actor: callerUid(req) });
    if (result.conflict) {
      return res.status(409).json({ error: 'revision_conflict', code: 'revision_conflict', agent: result.agent });
    }
    if (result.error) return res.status(400).json({ error: result.error });
    return res.json(result.agent);
  }));

  // ---------------------------------------------- platform-global defaults API

  router.get('/defaults', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(wfStore.effectiveWorkflowDefaults());
  }));

  router.put('/defaults/:section', asyncHandler(async (req, res) => {
    if (!isGlobalAdmin(req)) return res.status(403).json({ error: 'Platform defaults require the global admin role.', code: 'access_denied' });
    const section = cleanContextId(String(req.params.section || ''));
    const result = wfStore.setWorkflowDefaultsSection(section, req.body && req.body.value);
    if (result.error) return res.status(400).json({ error: result.error });
    return res.json({ ok: true, section, defaults: wfStore.effectiveWorkflowDefaults() });
  }));

  return router;
}

module.exports = { createWorkflowsRouter, publicWorkflowsHandler, callerUid, expectedRevision };
