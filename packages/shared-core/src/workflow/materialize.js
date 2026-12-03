'use strict';

/**
 * Materialize a workflow graph into a project's namespace.
 *
 * The lane itself is shared (workflow/global-store.js) and a project's changes are
 * overrides (workflow/store.js); this module is where those two become cluster objects.
 * One graph can therefore serve every organization without ever being copied, while
 * each project still gets Agents it can point at, in a namespace it owns.
 *
 * Two facts from the CRD drive the whole design:
 *   - `renderAgentCrd` emits an Agent (+ a prompt ConfigMap when the composed prompt is
 *     over the inline limit) and NOTHING ELSE. `spec.harnessRef` and
 *     `template.inline.modelConfig` are *references*: the objects they name must
 *     already exist in that namespace, or the Agent sits NotReady on ResolvedRefs.
 *     Hence `ensureTenantRuntime` runs before `materializeWorkflowCrs`.
 *   - A node's `kagentSpec.env[]` comes back as `harnessEnv` with a warning, because
 *     env belongs to the Harness and a shared Harness cannot take one project's vars.
 *     Materializing a per-project Harness is what turns that warning into somewhere
 *     the env can actually go, so it is applied here rather than dropped.
 *
 * Naming: the org's tenant namespace (its atespace) is the placement, and every object
 * is prefixed by a hash of the project id. Two projects in one namespace can then run
 * the same lane with different components, and deleting one project's set cannot touch
 * the other's. The prefix is a hash rather than the raw id because a project id is
 * operator-chosen text and a Kubernetes name is not.
 */

const crypto = require('node:crypto');

const { CONFIG } = require('../config.js');
const { createKagentClient, dnsLabel } = require('../agent/kagent.js');
const substrate = require('../agent/substrate.js');
const wfStore = require('./store.js');

const API_VERSION = 'api.kagent.dev/v1alpha3';
// The node harness vocabulary is the product's name for a runtime; the Harness CRD
// takes an engine enum. Anything without an entry runs on the kagent engine, which is
// the generic one — the platform's own runtime images ride it.
const HARNESS_ENGINES = Object.freeze({ 'claude-code': 'claude', codex: 'codex', kagent: 'kagent' });
const DEFAULT_WORKER_POOL = 'kagent-default';
const DEFAULT_SNAPSHOT_LOCATION = 's3://ate-snapshots/kagent/';
const LABEL_MANAGED = 'app.kubernetes.io/managed-by';
const MANAGED_BY = 'agentix-workflows';

function hash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

/** `p<a9>` — short, stable, and free of whatever characters a project id contains. */
function projectPrefix(projectId) {
  return dnsLabel(`p${hash(projectId).slice(0, 8)}`, 'project');
}

/**
 * Where a project's CRs go: the organization's tenant namespace (its atespace), never a
 * new Namespace per project. Provisioning a namespace is a cluster-admin act and the
 * RBAC in deploy/gcp is granted for the tenant's own, so the project is a *name prefix*
 * inside the namespace it already owns.
 */
function projectNamespace({ organizationId = null, namespace = null } = {}) {
  if (namespace) return dnsLabel(namespace, 'kagent');
  try {
    return substrate.resolveSubstrateAtespace({ organizationId });
  } catch (_) {
    // An unprovisioned deployment (local dev, a single-stack install) has no atespace
    // binding; fall back to the configured kagent namespace rather than failing the call.
    return (CONFIG.KAGENT && CONFIG.KAGENT.namespace) || 'kagent';
  }
}

/**
 * The instruction an Agent runs with. `renderAgentCrd` requires a non-empty prompt, and
 * the shipped lane composes it from the step rather than storing it on every profile —
 * a prompt that says "you are the Deploy stage of <workflow>" is what makes the five
 * nodes behave differently while binding the same coding agent.
 */
function nodeSystemPrompt(node, graph, profile) {
  const explicit = String(node.systemPrompt || (profile && profile.systemPrompt) || '').trim();
  const parts = [];
  if (explicit) parts.push(explicit);
  parts.push(
    `You are the "${node.name || node.id}" stage of the "${graph.name || graph.id}" workflow.`,
    'Complete this stage and hand off; do not start a later stage\'s work.',
  );
  const purpose = profile && profile.purpose ? ` ${profile.purpose.trim()}` : '';
  if (purpose) parts.push(purpose.trim());
  return parts.join(' ').slice(0, 16000);
}

/** The deterministic object names for one node of one graph in one project. */
function nodeCrNames({ prefix, graphId = '', node }) {
  const base = dnsLabel(`${prefix}-${graphId}-${node.id}`, 'agent');
  return {
    agent: base,
    configMap: dnsLabel(`${base}-prompts`, 'agent-prompts'),
    harness: dnsLabel(`${prefix}-harness-${node.harness || 'kagent'}`, 'harness'),
    modelConfig: dnsLabel(`${prefix}-model-${(node.modelFamily || 'default').slice(0, 20)}`, 'model'),
  };
}

/**
 * What a node would have to change for its CRs to change. Edges, positions, and node
 * names are deliberately absent: they are designer state, and none of them reaches the
 * cluster, so a rename must not re-apply (and a reviewer must not read a re-apply as a
 * behavior change).
 */
function nodeFingerprint(node, profile, systemPrompt) {
  const spec = node.kagentSpec || (profile && profile.kagent) || {};
  return hash(JSON.stringify({
    refId: node.refId || null,
    backend: node.backend || null,
    harness: node.harness || null,
    model: node.model || null,
    modelFamily: node.modelFamily || null,
    systemPrompt: systemPrompt || '',
    category: (profile && profile.category) || node.category || '',
    skills: spec.skills || [],
    plugins: spec.plugins || [],
    tools: spec.tools || [],
    env: spec.env || [],
    egressPolicyRefs: spec.egressPolicyRefs || [],
  }));
}

/** Which Harness engine a designer harness name implies. Everything without an entry
 * runs on the generic kagent engine, so a new runtime in HARNESS_OPTIONS materializes
 * instead of failing; a caller that needs a pinned workload image passes it on the node. */
function harnessEngine(node) {
  return HARNESS_ENGINES[node.harness] || 'kagent';
}

/**
 * The runtime objects the graph's Agents reference, as pure documents (no cluster).
 * One Harness per distinct (harness, env) pair and one ModelConfig per distinct model
 * family, all namespaced to the project prefix.
 */
function renderRuntimeCrss({ nodes, namespace, prefix, workerPool = DEFAULT_WORKER_POOL, snapshotLocation = DEFAULT_SNAPSHOT_LOCATION, modelConfig = {} }) {
  const documents = [];
  const seen = new Set();
  for (const node of nodes) {
    // Only the harness/modelConfig halves of the name matter here; the Agent name is
    // the graph-scoped one, and renderWorkflowCrs builds it.
    const names = nodeCrNames({ prefix, node });
    if (!seen.has(names.harness)) {
      seen.add(names.harness);
      const engine = harnessEngine(node);
      const env = ((node.kagentSpec || {}).env || []).filter((row) => row && row.name);
      documents.push({
        apiVersion: API_VERSION,
        kind: 'Harness',
        metadata: {
          name: names.harness,
          namespace,
          labels: { [LABEL_MANAGED]: MANAGED_BY, 'fleet.agent/harness': dnsLabel(node.harness || 'kagent') },
        },
        spec: {
          [engine]: {},
          // No workload block: naming a tag silently changes the runtime underneath a
          // running agent, and the catalog carries no digest to pin instead. Omitting it
          // makes the Harness follow the installed kagent release default.
          ...(env.length ? { env } : {}),
          substrate: {
            // ResolvedRefs/WorkerPoolNotFound is the most common Ready failure, and it
            // is this name: the pool must exist in the tenant's atespace.
            workerPoolRef: { name: dnsLabel(workerPool) },
            snapshotPolicy: { location: snapshotLocation },
          },
        },
      });
    }
    if (!seen.has(names.modelConfig)) {
      seen.add(names.modelConfig);
      const cfg = { provider: 'OpenAI', model: node.model || 'gemini-3.6-flash', apiKeySecret: 'litellm-secrets', apiKeySecretKey: 'LITELLM_MASTER_KEY', baseUrl: 'http://litellm.litellm.svc.cluster.local:4000/v1', stream: true, ...modelConfig };
      documents.push({
        apiVersion: API_VERSION,
        kind: 'ModelConfig',
        metadata: { name: names.modelConfig, namespace, labels: { [LABEL_MANAGED]: MANAGED_BY } },
        spec: {
          provider: cfg.provider,
          model: cfg.model,
          // A *reference* to an in-cluster Secret, never a value: the egress rules keep
          // provider credentials out of anything this module can see.
          apiKeySecret: cfg.apiKeySecret,
          apiKeySecretKey: cfg.apiKeySecretKey,
          [cfg.provider === 'OpenAI' ? 'openAI' : cfg.provider.charAt(0).toLowerCase() + cfg.provider.slice(1)]: { baseUrl: cfg.baseUrl },
          stream: cfg.stream,
          allowedNamespaces: { from: 'Same' },
        },
      });
    }
  }
  return documents;
}

/**
 * Render every kagent-backed agent node of a graph into the documents it implies.
 * Split from the apply step so the naming and the reference wiring are testable without
 * a cluster, which is where a wrong name actually costs something.
 */
function renderWorkflowCrs({ graph, projectId, organizationId = null, namespace = null, client = null, workerPool, snapshotLocation, modelConfig = {} } = {}) {
  if (!graph || !Array.isArray(graph.nodes)) return { ok: false, errors: ['A workflow graph with nodes is required.'] };
  if (!projectId) return { ok: false, errors: ['A project id is required: it is what names the objects.'] };
  const prefix = projectPrefix(projectId);
  const ns = projectNamespace({ organizationId, namespace });
  const agentNodes = graph.nodes.filter((node) => node.kind === 'agent' && node.backend !== 'substrate');
  const errors = [];
  const rendered = [];
  for (const node of agentNodes) {
    const profile = node.refId ? wfStore.getAgentProfile(node.refId) : null;
    // The node wins over its profile on every field the designer exposes; the profile
    // is the default the node was built from.
    const input = {
      ...node,
      category: node.category || (profile && profile.category),
      systemPrompt: nodeSystemPrompt(node, graph, profile),
      kagentSpec: node.kagentSpec || (profile && profile.kagent) || {},
    };
    const names = nodeCrNames({ prefix, graphId: graph.id, node });
    // The env rows belong to the Harness this project owns, so they are applied rather
    // than reported; leaving them in the node spec would re-emit the shared-Harness
    // warning the publish path cannot act on.
    const specForAgent = { ...(input.kagentSpec || {}), env: [], modelConfig: { name: names.modelConfig } };
    const result = (client ? client.render : require('../agent/kagent.js').renderAgentCrd)(
      { ...input, crdName: names.agent, harnessRef: names.harness, kagentSpec: specForAgent },
      { namespace: ns },
    );
    if (!result.ok) {
      errors.push(`${node.id}: ${(result.errors || []).join('; ')}`);
      continue;
    }
    rendered.push({
      node: node.id,
      profile: node.refId || null,
      names,
      fingerprint: nodeFingerprint(node, profile, input.systemPrompt),
      documents: [result.configMap, result.agent].filter(Boolean),
      warnings: result.warnings || [],
    });
  }
  const harnesses = renderRuntimeCrss({
    nodes: agentNodes,
    namespace: ns,
    prefix,
    ...(workerPool ? { workerPool } : {}),
    ...(snapshotLocation ? { snapshotLocation } : {}),
    modelConfig,
  });
  return {
    ok: errors.length === 0,
    ...(errors.length ? { errors } : {}),
    namespace: ns,
    prefix,
    runtime: harnesses,
    agents: rendered,
  };
}

/**
 * Create the Harness + ModelConfig objects a graph's Agents reference, in the project's
 * namespace. Idempotent by name: `apply` replaces, so re-running after an override
 * change converges instead of duplicating.
 */
async function ensureTenantRuntime({ graph = null, projectId, organizationId = null, namespace = null, client = null, workerPool, snapshotLocation, modelConfig = {}, record = true } = {}) {
  const k8s = client || createKagentClient({ ...CONFIG.KAGENT, enabled: true, namespace: namespace || undefined });
  if (!k8s.enabled()) return { ok: false, code: 'kagent_not_configured', error: 'The kagent control plane is not configured, so no runtime can be placed.' };
  const nodes = graph ? (graph.nodes || []).filter((node) => node.kind === 'agent' && node.backend !== 'substrate') : [];
  if (!nodes.length) return { ok: true, namespace: projectNamespace({ organizationId, namespace }), created: [], skipped: 'no kagent nodes' };
  const prefix = projectPrefix(projectId);
  const ns = projectNamespace({ organizationId, namespace });
  const documents = renderRuntimeCrss({
    nodes,
    namespace: ns,
    prefix,
    ...(workerPool ? { workerPool } : {}),
    ...(snapshotLocation ? { snapshotLocation } : {}),
    modelConfig,
  });
  const created = [];
  for (const doc of documents) {
    const outcome = await k8s.apply(doc);
    created.push({ kind: doc.kind, name: doc.metadata.name, namespace: ns, created: outcome.created });
  }
  if (record) {
    const binding = wfStore.getWorkflowBinding(projectId);
    const mine = (documents.map((doc) => ({ kind: doc.kind.toLowerCase(), name: doc.metadata.name, namespace: ns })));
    wfStore.putWorkflowBinding(projectId, {
      ...(binding || {}),
      namespace: ns,
      crs: [...((binding && binding.crs) || []).filter((row) => !mine.some((m) => m.kind === row.kind && m.name === row.name)), ...mine],
    });
  }
  return { ok: true, namespace: ns, prefix, created };
}

/**
 * Apply one graph's Agents into the project's namespace, skipping nodes whose
 * fingerprint already matches the binding.
 *
 * The skip is what makes this safe to call from a button the designer may press twice:
 * an unchanged node is not re-applied, and the returned `skipped` list is the evidence.
 * It is a *report*, not a correctness guarantee — `apply` converges either way.
 */
async function materializeWorkflowCrs({ graph, projectId, organizationId = null, namespace = null, client = null, actor = null, ensureRuntime = true, workerPool, snapshotLocation, modelConfig = {} } = {}) {
  const k8s = client || createKagentClient({ ...CONFIG.KAGENT, enabled: true, namespace: namespace || undefined });
  if (!k8s.enabled()) return { ok: false, code: 'kagent_not_configured', error: 'The kagent control plane is not configured, so nothing can be materialized.' };
  const binding = wfStore.getWorkflowBinding(projectId);
  // A locked project runs the platform lane exactly as shipped: materializing overrides
  // it never had, or re-applying CRs it did not ask for, is a mutation of its workflow.
  if (binding && binding.locked === true && binding.workflowId !== (graph && graph.id)) {
    return { ok: false, code: 'workflow_locked', error: 'This project is locked to the platform workflow.' };
  }
  const target = graph || (binding ? wfStore.getEffectiveWorkflow(binding.workflowId, { projectId }) : null);
  if (!target) return { ok: false, code: 'workflow_not_found', error: 'No workflow to materialize for this project.' };

  const rendered = renderWorkflowCrs({
    graph: target,
    projectId,
    organizationId,
    namespace,
    client: k8s,
    ...(workerPool ? { workerPool } : {}),
    ...(snapshotLocation ? { snapshotLocation } : {}),
    modelConfig,
  });
  if (!rendered.ok) return { ok: false, code: 'kagent_spec_invalid', errors: rendered.errors, namespace: rendered.namespace };

  const previous = new Map(((binding && binding.crs) || []).filter((row) => row && row.name).map((row) => [row.name, row]));
  const applied = [];
  const skipped = [];
  const warnings = [];
  if (ensureRuntime) {
    const runtime = await ensureTenantRuntime({ graph: target, projectId, organizationId, namespace: rendered.namespace, client: k8s, record: false, ...(workerPool ? { workerPool } : {}), ...(snapshotLocation ? { snapshotLocation } : {}), modelConfig });
    if (!runtime.ok) return runtime;
    applied.push(...runtime.created.map((row) => ({ ...row, graphNode: null })));
  }
  for (const item of rendered.agents) {
    const prior = previous.get(item.names.agent);
    if (prior && prior.hash === item.fingerprint) {
      skipped.push({ node: item.node, name: item.names.agent, reason: 'unchanged' });
      continue;
    }
    for (const doc of item.documents) {
      const outcome = await k8s.apply(doc);
      applied.push({ kind: doc.kind, name: doc.metadata.name, namespace: rendered.namespace, created: outcome.created, node: item.node });
    }
    warnings.push(...(item.warnings || []).map((message) => ({ node: item.node, message })));
  }
  const crs = rendered.agents.map((item) => ({
    kind: 'agent',
    name: item.names.agent,
    namespace: rendered.namespace,
    node: item.node,
    profile: item.profile,
    hash: item.fingerprint,
  }));
  // The binding is the only record of where a project's lane actually runs, so the
  // node hashes live there: they are what the next call compares against to skip.
  const others = ((binding && binding.crs) || []).filter((row) => row && row.kind !== 'agent');
  wfStore.putWorkflowBinding(projectId, {
    ...(binding || {}),
    namespace: rendered.namespace,
    crs: [...others, ...crs],
    materializedAt: new Date().toISOString(),
  }, { actor });
  return { ok: true, namespace: rendered.namespace, prefix: rendered.prefix, graphId: target.id, applied, skipped, warnings };
}

module.exports = {
  API_VERSION,
  HARNESS_ENGINES,
  DEFAULT_WORKER_POOL,
  projectPrefix,
  projectNamespace,
  nodeCrNames,
  nodeFingerprint,
  renderWorkflowCrs,
  renderRuntimeCrss,
  ensureTenantRuntime,
  materializeWorkflowCrs,
};
