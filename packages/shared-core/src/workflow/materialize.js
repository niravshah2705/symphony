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
const { renderDocument } = require('../agent/registry/agent-crset.js');
const substrate = require('../agent/substrate.js');
const wfStore = require('./store.js');

const API_VERSION = 'api.kagent.dev/v1alpha3';
// The node harness vocabulary is the product's name for a runtime; the Harness CRD
// takes an engine enum, and the enum is exactly these four keys
// (docs/HARNESS_CAPABILITY_MATRIX.md). Anything without an entry runs on the kagent
// engine, which is the generic one — the platform's own runtime images ride it.
const HARNESS_ENGINES = Object.freeze({ 'claude-code': 'claude', codex: 'codex', kagent: 'kagent' });
// Every key the CRD accepts. `byo` is deliberately NOT a value HARNESS_ENGINES
// hands out: a byo Harness is only valid with a pinned spec.workload.image, and
// this module emits no workload block (see renderRuntimeCrss). The runtimes that
// the platform mounts as byo (docs/RUNTIME_IMAGES.md) therefore render on the
// generic engine here and are reported by preflightWorkflow as unmapped, which is
// the honest difference between "this will apply" and "this will run what you chose".
const HARNESS_ENGINE_KEYS = Object.freeze(['kagent', 'codex', 'claude', 'byo']);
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
 * What a node would have to change for its CRs to change. Edges and positions are
 * deliberately absent: they are designer state and none of them reaches the
 * cluster. The node NAME is absent from this hash too, but it is not free —
 * `nodeSystemPrompt` interpolates it into the stage sentence, so a rename still
 * moves the fingerprint through the composed prompt it hashes.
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

/**
 * Which Harness engine a designer harness name implies, and whether that was a
 * mapping or the fallback. `mapped: false` is the case where the operator chose a
 * runtime this module cannot name for the CRD; the object still applies, so this
 * is reported rather than failed — but a caller who shows the field a value that
 * silently runs something else has to say so.
 */
function harnessEngineInfo(node) {
  const harness = node.harness || 'kagent';
  const engine = HARNESS_ENGINES[harness];
  return engine ? { harness, engine, mapped: true } : { harness, engine: 'kagent', mapped: false };
}

/** Which Harness engine a designer harness name implies. Everything without an entry
 * runs on the generic kagent engine, so a new runtime in HARNESS_OPTIONS materializes
 * instead of failing; a caller that needs a pinned workload image passes it on the node. */
function harnessEngine(node) {
  return harnessEngineInfo(node).engine;
}

/** One row per distinct harness the graph would render a Harness for. */
function harnessEngineRows(graph) {
  const rows = (graph && Array.isArray(graph.nodes) ? graph.nodes : [])
    .filter((node) => node && node.kind === 'agent' && node.backend !== 'substrate')
    .map((node) => harnessEngineInfo(node));
  return [...new Map(rows.map((row) => [row.harness, row])).values()];
}

/**
 * The unmapped engines, said once in one place. preflight and the CR preview both
 * report it, and two copies of the sentence would drift into saying different
 * things about the same Harness.
 */
function reportUnmappedEngines(rows, add) {
  for (const row of rows.filter((item) => !item.mapped)) {
    add('warning', 'harnessEngineUnmapped', `Harness "${row.harness}" has no ${HARNESS_ENGINE_KEYS.join('|')} engine key, so its Harness renders on "${row.engine}"; the platform mounts it as a byo workload with a pinned image (docs/RUNTIME_IMAGES.md).`, { harness: row.harness });
  }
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

// --------------------------------------------------------------------- preflight

/** The names an Agent CR points at without creating them. */
function agentReferences(agentDoc) {
  const inline = ((agentDoc.spec || {}).template || {}).inline || {};
  const tools = Array.isArray(inline.tools) ? inline.tools : [];
  return {
    harness: ((agentDoc.spec || {}).harnessRef || {}).name || '',
    modelConfig: (inline.modelConfig || {}).name || '',
    remoteMcpServers: tools.map((row) => (((row || {}).mcp || {}).server || {}).name || '').filter(Boolean),
    agentTemplates: tools.map((row) => (((row || {}).subAgent || {}).templateRef || {}).name || '').filter(Boolean),
    egressPolicies: (((agentDoc.spec || {}).egressPolicyRefs) || []).map((row) => (row || {}).name || '').filter(Boolean),
  };
}

/**
 * What materializing this graph would do, without doing it.
 *
 * `renderWorkflowCrs` already proves the documents are well-formed; what it cannot
 * say is whether the objects they *reference* exist, because that is a cluster
 * fact. A Harness and a ModelConfig are created by this same call, so they are
 * only checked when the caller supplies cluster names; a RemoteMCPServer, an
 * AgentTemplate, an EgressPolicy and the Substrate WorkerPool are assumed, so a
 * missing one is a node that sits NotReady on ResolvedRefs after a publish that
 * answered 200. This is where that is said before the write instead of after.
 *
 * Side-effect free: it renders, compares, and returns. It never calls `apply` and
 * never touches the project binding, so a caller can run it on a graph it has no
 * permission to materialize.
 *
 * @param {object} [capabilities] one kagent capabilities read (the six name lists
 *   plus `api`); absent or `null` means the cluster was not read, which downgrades
 *   every reference check to "unverified" rather than "missing".
 */
function preflightWorkflow({ graph, projectId, organizationId = null, namespace = null, client = null, workerPool = DEFAULT_WORKER_POOL, capabilities = null } = {}) {
  const issues = [];
  const add = (level, code, message, extra = {}) => issues.push({ level, code, message, ...extra });

  const rendered = renderWorkflowCrs({
    graph,
    projectId,
    organizationId,
    namespace,
    client: client || undefined,
    workerPool,
  });
  if (!rendered.ok) {
    for (const message of rendered.errors || []) add('error', 'renderFailed', message);
  }

  const clusterRead = Boolean(capabilities && !capabilities.error);
  const known = (key) => (clusterRead && Array.isArray(capabilities[key]) ? capabilities[key] : null);

  const crs = [];
  const promptLengths = [];
  const references = { harnesses: [], modelConfigs: [], remoteMcpServers: [], agentTemplates: [], egressPolicies: [] };
  /**
   * Record one reference kind. `required` kinds are objects this call assumes
   * already exist, so a name the namespace does not have is an error; the Harness
   * and ModelConfig are created by the same pass, so they are only reported as
   * existing-or-new.
   */
  const record = (key, names, node, { required = false, code = '', label = '' } = {}) => {
    const list = known(key);
    for (const name of [...new Set(names.filter(Boolean))]) {
      let row = references[key].find((item) => item.name === name);
      if (!row) {
        row = { name, present: list ? list.includes(name) : null, nodes: [] };
        references[key].push(row);
      }
      const isNewNode = Boolean(node) && !row.nodes.includes(node);
      if (isNewNode) row.nodes.push(node);
      if (required && isNewNode && row.present === false) {
        add('error', code, `${label} "${name}" referenced by ${node} is not in ${capabilities.namespace || 'the namespace'}.`, { node, name });
      }
    }
  };

  for (const item of rendered.agents || []) {
    const agentDoc = (item.documents || []).find((doc) => doc.kind === 'Agent');
    const configMap = (item.documents || []).find((doc) => doc.kind === 'ConfigMap');
    for (const doc of item.documents || []) {
      crs.push({
        kind: doc.kind,
        name: doc.metadata.name,
        namespace: doc.metadata.namespace,
        node: item.node,
        // The same fingerprint materialize compares against `binding.crs` to decide
        // whether to skip a node. Carrying it here is what lets the designer say
        // "changed since the last finalise" instead of only "would write".
        ...(doc.kind === 'Agent' ? { hash: item.fingerprint } : {}),
      });
    }
    if (!agentDoc) continue;
    const refs = agentReferences(agentDoc);
    record('harnesses', [refs.harness], item.node);
    record('modelConfigs', [refs.modelConfig], item.node);
    record('remoteMcpServers', refs.remoteMcpServers, item.node, { required: true, code: 'mcpServerMissing', label: 'RemoteMCPServer' });
    record('agentTemplates', refs.agentTemplates, item.node, { required: true, code: 'agentTemplateMissing', label: 'AgentTemplate' });
    record('egressPolicies', refs.egressPolicies, item.node, { required: true, code: 'egressPolicyMissing', label: 'EgressPolicy' });
    const inline = agentDoc.spec.template.inline;
    promptLengths.push({
      node: item.node,
      name: item.names.agent,
      chars: String(inline.systemPrompt || '').length,
      inConfigMap: Boolean(configMap),
      configMap: configMap ? configMap.metadata.name : null,
    });
    for (const message of item.warnings || []) add('warning', 'renderWarning', message, { node: item.node });
  }
  for (const doc of rendered.runtime || []) {
    crs.push({ kind: doc.kind, name: doc.metadata.name, namespace: doc.metadata.namespace, node: null });
  }
  // Harness and ModelConfig are the two kinds this call creates, so their cluster
  // lists are context (an existing name means an update, not a new object) rather
  // than a prerequisite.
  for (const row of references.harnesses) {
    row.created = true;
    if (known('harnesses')) row.exists = capabilities.harnesses.includes(row.name);
  }
  for (const row of references.modelConfigs) {
    row.created = true;
    if (known('modelConfigs')) row.exists = capabilities.modelConfigs.includes(row.name);
  }

  const harnesses = harnessEngineRows(graph);
  reportUnmappedEngines(harnesses, add);

  const api = (clusterRead && capabilities.api) || null;
  if (api && api.ok === false) {
    if (api.code === 'kagent_crd_missing') add('error', 'crdsMissing', `The cluster serves no ${api.group || 'api.kagent.dev'} objects, so nothing here can be applied.`);
    else if (api.code === 'kagent_version_mismatch') add('error', 'crdVersionMismatch', `The cluster does not serve ${api.expected}: it has ${(api.served || []).join(', ') || 'none'}. CRs render ${API_VERSION.split('/')[1]}.`);
    else add('warning', 'crdApiUnreadable', `The API group could not be read (${api.error || 'no response'}); the name checks below are unverified.`);
  }
  if (api && api.storage && api.storage !== api.expected) {
    add('warning', 'crdStorageVersion', `${api.group || 'api.kagent.dev'} stores ${api.storage} while publish writes ${api.expected}.`);
  }

  // The WorkerPool is the single most common Ready failure and is never created by
  // this call — it belongs to the substrate install. Only a cluster that reports
  // pools can call it missing; a deployment that does not list them is unknown.
  const pools = known('workerPools');
  const pool = { name: workerPool, known: pools ? pools.includes(workerPool) : null, blocking: false };
  if (pools && !pool.known) {
    pool.blocking = true;
    add('error', 'workerPoolMissing', `Substrate WorkerPool "${workerPool}" does not exist in this namespace, so every Agent here fails ResolvedRefs/WorkerPoolNotFound.`);
  }
  for (const problem of (clusterRead && capabilities.problems) || []) {
    add('warning', 'kindUnreadable', `${problem.kind} could not be read (${problem.error}); its references are unverified.`);
  }
  if (!clusterRead) {
    add('info', 'clusterNotRead', 'The cluster was not read, so every reference below is unverified; the CR set is what would be written.');
  }
  if (!(rendered.agents || []).length) {
    add('info', 'noKagentNodes', 'No agent node in this graph runs on kagent, so materialize would write nothing.');
  }

  return {
    ok: !issues.some((issue) => issue.level === 'error'),
    issues,
    graphId: (graph && graph.id) || '',
    namespace: rendered.namespace,
    prefix: rendered.prefix,
    crds: { group: (api && api.group) || 'api.kagent.dev', expected: API_VERSION.split('/')[1], served: (api && api.served) || [], storage: (api && api.storage) || '', read: clusterRead },
    cluster: { read: clusterRead, namespace: (clusterRead && capabilities.namespace) || '', problems: (clusterRead && capabilities.problems) || [] },
    harnessEngines: harnesses,
    workerPool: pool,
    references,
    promptLengths,
    runtime: (rendered.runtime || []).map((doc) => ({ kind: doc.kind, name: doc.metadata.name })),
    wouldWrite: crs,
  };
}

// ------------------------------------------------------------------ CR preview

/**
 * Where a pre-stored template's declared intent does not reach the body the
 * renderer produced.
 *
 * `renderRuntimeCrss` builds its ModelConfig from the node plus a fixed default
 * and reads nothing else, so a template's own provider, apiFormat, baseUrl and
 * Secret are never consulted — and it emits no EgressPolicy object at all, so the
 * names an Agent carries in `egressPolicyRefs` are created by nothing on this
 * path. A pre-stored template is a promise about what an operator gets, and this
 * is where the preview says whether the promise holds rather than letting the
 * divergence pass for a match.
 */
function reportIntentDivergence(intent, rendered, add) {
  const id = intent.id;
  if (intent.materializable === false) {
    add('info', 'noKagentCr', `Template "${id}" renders no kagent CR: ${intent.harness} composes a backend:substrate node, which renderWorkflowCrs filters out, so there is no Harness, ModelConfig or Agent to write.`);
    return;
  }
  const declared = intent.modelConfig;
  if (!declared) return;
  const doc = (rendered.runtime || []).find((row) => row.kind === 'ModelConfig');
  if (!doc) {
    add('error', 'modelConfigNotRendered', `Template "${id}" declares a ModelConfig but this renderer produced none.`);
    return;
  }
  const spec = doc.spec || {};
  const block = spec.openAI || spec.anthropic || {};
  const name = doc.metadata.name;
  const diverge = (code, level, key, renderedValue, shown, why) => add(level, code,
    `Template "${id}" declares modelConfig.${key} ${JSON.stringify(declared[key])} but the rendered ModelConfig "${name}" carries ${shown}${why ? ` — ${why}` : ''}.`,
    { name, field: `modelConfig.${key}`, declared: declared[key], rendered: renderedValue });

  if (declared.provider !== spec.provider) diverge('modelProviderMismatch', 'error', 'provider', spec.provider, JSON.stringify(spec.provider), 'a ModelConfig for a different provider is a different object');
  if (declared.model !== spec.model) diverge('modelMismatch', 'error', 'model', spec.model, JSON.stringify(spec.model));
  if (declared.baseUrl !== (block.baseUrl || '')) diverge('modelBaseUrlMismatch', 'error', 'baseUrl', block.baseUrl || '', JSON.stringify(block.baseUrl || ''), 'the rendered block points at a different upstream');
  if (declared.apiKeySecret !== spec.apiKeySecret) diverge('modelSecretMismatch', 'error', 'apiKeySecret', spec.apiKeySecret, JSON.stringify(spec.apiKeySecret), 'the rendered reference may name a Secret this namespace does not have');
  if (declared.apiKeySecretKey !== spec.apiKeySecretKey) diverge('modelSecretMismatch', 'error', 'apiKeySecretKey', spec.apiKeySecretKey, JSON.stringify(spec.apiKeySecretKey), 'the rendered reference may name a Secret key this namespace does not have');
  if (declared.stream !== spec.stream) diverge('modelStreamMismatch', 'warning', 'stream', spec.stream, JSON.stringify(spec.stream));
  // apiFormat has no rendered counterpart at all, so the CRD default is what
  // applies — and the codex harness rejects that.
  const apiFormat = block.apiFormat || '';
  if (declared.apiFormat && declared.apiFormat !== apiFormat) {
    diverge('apiFormatNotRendered', 'error', 'apiFormat', apiFormat, apiFormat ? JSON.stringify(apiFormat) : 'no apiFormat',
      `the CRD default "chatCompletions" applies instead${intent.harness === 'codex' ? ', and the codex harness requires "responses"' : ''}`);
  }
  for (const policy of Array.isArray(intent.egress) ? intent.egress : []) {
    add('error', 'egressPolicyNotRendered', `Template "${id}" declares EgressPolicy "${policy.name}" (${(policy.destinations || []).length} destination(s)) but this renderer emits no EgressPolicy object, so the Agent's egressPolicyRefs name something nothing on this path creates.`, { name: policy.name });
  }
}

/**
 * The documents `materialize` would write, as YAML bodies, plus the two things a
 * name-only preflight cannot say: whether each node has changed since the last
 * write, and where a pre-stored template's declared intent does not reach the
 * body the renderer produced.
 *
 * Side-effect free in the way preflightWorkflow is — it renders and compares, and
 * never calls `apply` nor touches the project binding — so a caller may run it on
 * a lane it has no permission to materialize.
 *
 * @param {object} [binding] the project's workflow binding, compared against each
 *   node's fingerprint. Omitted (with `compareDrift: false`) when there is no real
 *   graph to compare, which is the template preview's case.
 * @param {object} [intent] a template's declared `{id, harness, modelConfig,
 *   egress, materializable}`; absent for a saved graph, whose nodes are the intent.
 */
function crPreview({ graph, projectId, organizationId = null, namespace = null, client = null, workerPool, snapshotLocation, modelConfig = {}, binding = null, compareDrift = true, intent = null } = {}) {
  const issues = [];
  const add = (level, code, message, extra = {}) => issues.push({ level, code, message, ...extra });

  const rendered = renderWorkflowCrs({
    graph,
    projectId,
    organizationId,
    namespace,
    client: client || undefined,
    ...(workerPool ? { workerPool } : {}),
    ...(snapshotLocation ? { snapshotLocation } : {}),
    modelConfig,
  });
  if (!rendered.ok) {
    for (const message of rendered.errors || []) add('error', 'renderFailed', message);
  }

  const body = (doc) => ({
    kind: doc.kind,
    name: doc.metadata.name,
    namespace: doc.metadata.namespace,
    yaml: `${renderDocument(doc)}\n`,
  });

  const agents = (rendered.agents || []).map((item) => ({
    node: item.node,
    profile: item.profile,
    names: item.names,
    fingerprint: item.fingerprint,
    documents: (item.documents || []).map(body),
    warnings: item.warnings || [],
  }));
  for (const item of rendered.agents || []) {
    for (const message of item.warnings || []) add('warning', 'renderWarning', message, { node: item.node });
  }

  const drift = [];
  if (compareDrift) {
    // The same rule materializeWorkflowCrs uses to decide a skip, so the preview
    // cannot call a node unchanged that the write would re-apply.
    const previous = new Map(((binding && binding.crs) || []).filter((row) => row && row.name).map((row) => [row.name, row]));
    for (const item of rendered.agents || []) {
      const prior = previous.get(item.names.agent);
      drift.push({
        node: item.node,
        name: item.names.agent,
        state: !prior ? 'new' : prior.hash === item.fingerprint ? 'unchanged' : 'changed',
      });
    }
  } else {
    add('info', 'driftNotCompared', 'No project binding was compared, so this preview cannot say whether these objects are new or changed.');
  }

  const harnessEngines = harnessEngineRows(graph);
  reportUnmappedEngines(harnessEngines, add);
  if (intent) reportIntentDivergence(intent, rendered, add);
  if (!(rendered.agents || []).length && !(intent && intent.materializable === false)) {
    add('info', 'noKagentNodes', 'No agent node in this graph runs on kagent, so materialize would write nothing.');
  }

  return {
    ok: !issues.some((issue) => issue.level === 'error'),
    generatedAt: new Date().toISOString(),
    graphId: (graph && graph.id) || '',
    apiVersion: API_VERSION,
    namespace: rendered.namespace,
    prefix: rendered.prefix,
    // The names `renderRuntimeCrss` actually wrote, not the ones the caller hoped for: a manifest
    // bundle that stamps "kagent-default" from a browser-side guess is wrong the day an operator
    // overrides the pool, and the file is what they take to the cluster.
    workerPool: workerPool || DEFAULT_WORKER_POOL,
    snapshotLocation: snapshotLocation || DEFAULT_SNAPSHOT_LOCATION,
    runtime: (rendered.runtime || []).map(body),
    agents,
    harnessEngines,
    drift,
    issues,
  };
}

module.exports = {
  API_VERSION,
  HARNESS_ENGINES,
  HARNESS_ENGINE_KEYS,
  DEFAULT_WORKER_POOL,
  projectPrefix,
  projectNamespace,
  nodeCrNames,
  nodeFingerprint,
  harnessEngine,
  harnessEngineInfo,
  agentReferences,
  renderWorkflowCrs,
  renderRuntimeCrss,
  preflightWorkflow,
  crPreview,
  ensureTenantRuntime,
  materializeWorkflowCrs,
};
