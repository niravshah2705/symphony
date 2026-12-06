'use strict';

// The cluster is faked at the transport seam: createKagentClient(config, requestImpl)
// takes the same (method, path, body) contract the API server does, so these tests
// assert the two things that actually cost something when they are wrong — which
// namespace the object is written to, and whether a shared graph was copied into it.
const os = require('node:os');
const fs = require('node:fs');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'wf-mat-'));
process.env.SUBSTRATE_ATESPACE = 'tenant-t0123456789ab';

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../store.js');
const { createKagentClient } = require('../agent/kagent.js');
const wf = require('./store.js');
const globalStore = require('./global-store.js');
const materialize = require('./materialize.js');

const PROJECT = 'proj-alpha';
const ORG = 'org-mat';

function fakeCluster() {
  const calls = [];
  const live = new Map();
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === 'GET') {
      return live.has(path) ? { status: 200, body: live.get(path) } : { status: 404, body: null, text: '' };
    }
    if (method === 'POST') {
      live.set(path.replace(/\/$/, ''), { ...body, metadata: { ...body.metadata, resourceVersion: '1' } });
      return { status: 201, body, text: '' };
    }
    if (method === 'PUT') {
      live.set(path, body);
      return { status: 200, body, text: '' };
    }
    return { status: 405, body: null, text: '' };
  };
  // kagentConfig only returns a client when it can read a service-account token, so the
  // fake mounts one: that is the gate the "unconfigured cluster" path tests against.
  const tokenFile = require('node:path').join(process.env.SOFTWARE_FACTORY_DATA_DIR, 'sa-token');
  fs.writeFileSync(tokenFile, 'fake-sa-token\n');
  const client = createKagentClient(
    { enabled: true, apiUrl: 'https://cluster.invalid', namespace: 'kagent', group: 'api.kagent.dev', version: 'v1alpha3', tokenFile },
    request,
  );
  return { client, calls, live };
}

function lane() {
  globalStore.seedGlobalWorkflows({ force: true });
  return globalStore.getGlobalWorkflow('full-lifecycle');
}

test('names are project-prefixed and deterministic, and never a new namespace', () => {
  const prefix = materialize.projectPrefix(PROJECT);
  assert.match(prefix, /^p[0-9a-f]{8}$/);
  assert.equal(prefix, materialize.projectPrefix(PROJECT), 'a re-run must name the same objects');
  assert.notEqual(prefix, materialize.projectPrefix('proj-beta'));

  const graph = { id: 'full-lifecycle', nodes: [{ id: 'code', kind: 'agent', backend: 'kagent', refId: 'coding', harness: 'claude-code', systemPrompt: 'Ship it.' }] };
  const rendered = materialize.renderWorkflowCrs({ graph, projectId: PROJECT, organizationId: ORG });
  assert.equal(rendered.ok, true, JSON.stringify(rendered.errors));
  assert.equal(rendered.namespace, 'tenant-t0123456789ab', 'the org tenant namespace, not a per-project one');
  const agent = rendered.agents[0].documents.find((doc) => doc.kind === 'Agent');
  assert.equal(agent.metadata.name, `${prefix}-full-lifecycle-code`);
  assert.equal(agent.metadata.namespace, 'tenant-t0123456789ab');
  // The references the Agent cannot resolve without: both are project-owned names in
  // the same namespace, which is what renderRuntimeCrss is asked to create.
  assert.equal(agent.spec.harnessRef.name, `${prefix}-harness-claude-code`);
  assert.equal(agent.spec.template.inline.modelConfig.name, `${prefix}-model-default`);
  assert.deepEqual(
    rendered.runtime.map((doc) => `${doc.kind}/${doc.metadata.name}`),
    [`Harness/${prefix}-harness-claude-code`, `ModelConfig/${prefix}-model-default`],
  );
  assert.equal(rendered.runtime[0].spec.substrate.workerPoolRef.name, 'kagent-default');
  assert.equal(JSON.stringify(rendered.runtime).includes('sk-'), false, 'no credential material reaches a rendered CR');
});

test('the claude engine is named for the CRD, not the designer', () => {
  const graph = {
    id: 'wf', nodes: [
      { id: 'a', kind: 'agent', backend: 'kagent', harness: 'claude-code', systemPrompt: 'x' },
      { id: 'b', kind: 'agent', backend: 'kagent', harness: 'codex', systemPrompt: 'x' },
      { id: 'c', kind: 'agent', backend: 'kagent', harness: 'deepagent', systemPrompt: 'x' },
    ],
  };
  const rendered = materialize.renderWorkflowCrs({ graph, projectId: PROJECT, organizationId: ORG });
  const engines = rendered.runtime.filter((doc) => doc.kind === 'Harness').map((doc) => Object.keys(doc.spec)[0]);
  assert.deepEqual(engines, ['claude', 'codex', 'kagent'], 'claude-code is the product name; claude is the engine');
});

test('a node env row lands on the project Harness instead of a shared one', () => {
  const graph = {
    id: 'wf', nodes: [{
      id: 'a', kind: 'agent', backend: 'kagent', harness: 'codex', systemPrompt: 'x',
      kagentSpec: { modelConfig: { name: 'default-model-config' }, env: [{ name: 'LOG_LEVEL', value: 'debug' }] },
    }],
  };
  const rendered = materialize.renderWorkflowCrs({ graph, projectId: PROJECT, organizationId: ORG });
  const harness = rendered.runtime.find((doc) => doc.kind === 'Harness');
  assert.deepEqual(harness.spec.env, [{ name: 'LOG_LEVEL', value: 'debug' }]);
  const agent = rendered.agents[0].documents.find((doc) => doc.kind === 'Agent');
  assert.equal(JSON.stringify(agent).includes('LOG_LEVEL'), false, 'the Agent no longer carries env the Harness owns');
});

/** One node wired to every object kind the Agent references but does not create. */
function referencingGraph(overrides = {}) {
  return {
    id: 'refs-lane',
    name: 'References',
    nodes: [{
      id: 'code',
      kind: 'agent',
      backend: 'kagent',
      name: 'Coding',
      harness: overrides.harness || 'claude-code',
      systemPrompt: 'Ship it.',
      kagentSpec: {
        tools: [
          { kind: 'mcp', server: 'kagent-tool-server', tools: ['search'] },
          { kind: 'subAgent', name: 'reviewer', templateRef: 'code-review', description: 'Delegate reviews' },
        ],
        egressPolicyRefs: ['deny-cluster-egress'],
      },
    }],
    edges: [],
  };
}

test('preflight renders the whole CR set without touching the cluster', () => {
  const { client, calls } = fakeCluster();
  const prefix = materialize.projectPrefix(PROJECT);
  const report = materialize.preflightWorkflow({
    graph: lane(),
    projectId: PROJECT,
    organizationId: ORG,
    client,
  });
  assert.equal(calls.length, 0, 'a preflight that applies anything is a materialize with extra steps');
  assert.equal(report.cluster.read, false, 'no names were supplied, so nothing is claimed about them');
  assert.equal(report.namespace, 'tenant-t0123456789ab');
  assert.deepEqual(report.crds, { group: 'api.kagent.dev', expected: 'v1alpha3', served: [], storage: '', read: false });
  // The exact objects a materialize would write: one Agent per kagent node (the
  // Start/End bounds are not nodes), then the shared runtime half. A reviewer has
  // to be able to check this list before the write, which is the whole point.
  assert.deepEqual(
    report.wouldWrite.filter((row) => row.kind === 'Agent').map((row) => row.name),
    ['analyze', 'plan', 'code', 'deploy', 'observe'].map((id) => `${prefix}-full-lifecycle-${id}`),
  );
  assert.deepEqual(
    report.runtime.map((row) => `${row.kind}/${row.name}`),
    [
      `Harness/${prefix}-harness-claude-code`,
      `ModelConfig/${prefix}-model-anthropic`,
      `Harness/${prefix}-harness-codex`,
      `ModelConfig/${prefix}-model-openai`,
      `Harness/${prefix}-harness-deepagent`,
      `ModelConfig/${prefix}-model-byok`,
    ],
    'one Harness per distinct runtime, one ModelConfig per distinct family',
  );
  assert.equal(report.wouldWrite.every((row) => row.namespace === 'tenant-t0123456789ab'), true);
  // Each Agent row carries the fingerprint materialize skips a node on. That is what
  // turns the readiness panel's object list from "would write" into "would change",
  // and it has to be the same hash the write compares against, not a second one.
  assert.equal(report.wouldWrite.filter((row) => row.kind === 'Agent')
    .every((row) => /^[0-9a-f]{8,}$/.test(String(row.hash || ''))), true);
  assert.equal(report.wouldWrite.filter((row) => row.kind !== 'Agent')
    .every((row) => row.hash === undefined), true, 'only an Agent step has a fingerprint to drift on');
  assert.deepEqual(report.promptLengths.map((row) => row.node), ['analyze', 'plan', 'code', 'deploy', 'observe']);
  assert.equal(report.promptLengths.every((row) => row.chars > 0 && row.inConfigMap === false && row.configMap === null), true,
    'the shipped prompts are short enough to go inline, and the report says so');
});

test('preflight says which cluster object a node names that the namespace does not have', () => {
  const graph = referencingGraph();
  const bare = materialize.preflightWorkflow({ graph, projectId: PROJECT, organizationId: ORG });
  assert.equal(bare.ok, true, 'an unread cluster is not a verdict that the names are wrong');
  assert.deepEqual(bare.references.remoteMcpServers, [{ name: 'kagent-tool-server', present: null, nodes: ['code'] }]);
  assert.equal(bare.workerPool.known, null, 'a cluster that reports no pools cannot be said to be missing one');
  assert.ok(bare.issues.some((row) => row.code === 'clusterNotRead' && row.level === 'info'));

  const missing = materialize.preflightWorkflow({
    graph,
    projectId: PROJECT,
    organizationId: ORG,
    capabilities: {
      namespace: 'fleet-agents',
      harnesses: [], modelConfigs: [], remoteMcpServers: [], agentTemplates: [], egressPolicies: [],
      api: { ok: false, code: 'kagent_version_mismatch', group: 'api.kagent.dev', expected: 'v1alpha3', served: ['v1alpha1'], storage: 'v1alpha1' },
    },
  });
  assert.equal(missing.ok, false);
  assert.deepEqual(
    missing.issues.filter((row) => row.level === 'error').map((row) => row.code).sort(),
    ['agentTemplateMissing', 'crdVersionMismatch', 'egressPolicyMissing', 'mcpServerMissing'],
    'each reference kind the render path assumes, named separately',
  );
  assert.match(missing.issues.find((row) => row.code === 'egressPolicyMissing').message, /is not in fleet-agents/);
  // The WorkerPool is only blocking for a cluster that actually lists pools; an
  // empty list means the same as no list, because the substrate CRD may be absent.
  assert.deepEqual(missing.workerPool, { name: 'kagent-default', known: null, blocking: false });

  const noPool = materialize.preflightWorkflow({
    graph,
    projectId: PROJECT,
    organizationId: ORG,
    capabilities: { namespace: 'fleet-agents', workerPools: [] },
  });
  assert.equal(noPool.ok, false);
  assert.deepEqual(noPool.workerPool, { name: 'kagent-default', known: false, blocking: true });
  assert.match(noPool.issues.find((row) => row.code === 'workerPoolMissing').message, /WorkerPoolNotFound/);

  const present = materialize.preflightWorkflow({
    graph,
    projectId: PROJECT,
    organizationId: ORG,
    capabilities: {
      remoteMcpServers: ['kagent-tool-server'],
      agentTemplates: ['code-review'],
      egressPolicies: ['deny-cluster-egress'],
      harnesses: [materialize.nodeCrNames({ prefix: materialize.projectPrefix(PROJECT), node: { harness: 'claude-code' } }).harness],
      workerPools: ['kagent-default'],
      api: { ok: true, group: 'api.kagent.dev', expected: 'v1alpha3', served: ['v1alpha3'], storage: 'v1alpha3' },
    },
  });
  assert.equal(present.ok, true, JSON.stringify(present.issues));
  assert.equal(present.workerPool.known, true);
  assert.deepEqual(present.references.remoteMcpServers, [{ name: 'kagent-tool-server', present: true, nodes: ['code'] }]);
  assert.deepEqual(present.references.egressPolicies, [{ name: 'deny-cluster-egress', present: true, nodes: ['code'] }]);
  // A Harness the namespace already holds is an update, not a new object: that is
  // the difference between a first materialize and a re-run, and the Agent names
  // are deterministic so a reviewer can see which is which.
  assert.deepEqual(present.references.harnesses, [
    { name: `${materialize.projectPrefix(PROJECT)}-harness-claude-code`, present: true, nodes: ['code'], created: true, exists: true },
  ]);
  assert.deepEqual(present.references.modelConfigs, [
    { name: `${materialize.projectPrefix(PROJECT)}-model-default`, present: null, nodes: ['code'], created: true },
  ], 'no ModelConfig list was supplied, so the name is reported as created and unverified');
});

test('preflight reports the engine each harness renders on, including the fallback', () => {
  const report = materialize.preflightWorkflow({
    graph: referencingGraph({ harness: 'deepagent' }),
    projectId: PROJECT,
    organizationId: ORG,
  });
  assert.deepEqual(report.harnessEngines, [{ harness: 'deepagent', engine: 'kagent', mapped: false }], 'the generic door, named as the fallback it is');
  assert.ok(report.issues.some((row) => row.code === 'harnessEngineUnmapped' && row.level === 'warning' && /byo/.test(row.message)));
  assert.equal(report.ok, true, 'an unmapped harness still materializes; it just may not run what the operator chose');

  const pinned = materialize.preflightWorkflow({ graph: referencingGraph(), projectId: PROJECT, organizationId: ORG });
  assert.deepEqual(pinned.harnessEngines, [{ harness: 'claude-code', engine: 'claude', mapped: true }]);
  assert.equal(pinned.issues.filter((row) => row.code === 'harnessEngineUnmapped').length, 0);

  assert.deepEqual(Object.keys(materialize.renderRuntimeCrss({ nodes: [{ harness: 'qoder' }], namespace: 'ns', prefix: 'p1' })[0].spec).sort(), ['kagent', 'substrate'],
    'the byo key stays unused until a workload image is pinned, so nothing silently changes engine');
});

test('materialize writes into the tenant namespace and records hashes on the binding', async () => {
  const { client, calls, live } = fakeCluster();
  await core.runWithWorkspaceContext({ organizationId: ORG }, async () => {
    const graph = lane();
    wf.putWorkflowBinding(PROJECT, { workflowId: graph.id, locked: false });
    const first = await materialize.materializeWorkflowCrs({ graph, projectId: PROJECT, organizationId: ORG, client, actor: 'op@t.test' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.applied.filter((row) => row.kind === 'Agent').length, 5, 'one Agent per node');
    assert.ok(calls.every((call) => call.path.includes('/namespaces/tenant-t0123456789ab/')), 'every write is namespaced to the tenant');
    assert.equal(calls.some((call) => /namespaces\/kagent\//.test(call.path)), false, 'nothing was placed in the platform namespace');
    assert.equal(calls.some((call) => call.path.includes('-full-lifecycle-')), true, 'the objects carry the project prefix and the graph they came from');
    assert.equal(calls.some((call) => call.path.includes(`${materialize.projectPrefix(PROJECT)}-`)), true, 'every name is prefixed');

    const binding = wf.getWorkflowBinding(PROJECT);
    assert.equal(binding.namespace, 'tenant-t0123456789ab');
    assert.equal(binding.crs.filter((row) => row.kind === 'agent').length, 5);
    assert.ok(binding.crs.every((row) => row.hash), 'each node records what was applied');
    assert.ok(binding.materializedAt);

    const second = await materialize.materializeWorkflowCrs({ graph, projectId: PROJECT, organizationId: ORG, client, actor: 'op@t.test' });
    assert.equal(second.applied.filter((row) => row.node).length, 0, 'an unchanged node is not re-applied');
    assert.equal(second.skipped.length, 5);

    // One node changes component; only that node moves.
    const mutated = { ...graph, nodes: graph.nodes.map((node) => (node.id === 'code' ? { ...node, harness: 'codex' } : node)) };
    const third = await materialize.materializeWorkflowCrs({ graph: mutated, projectId: PROJECT, organizationId: ORG, client, actor: 'op@t.test' });
    assert.deepEqual(third.applied.filter((row) => row.node).map((row) => row.node), ['code']);
    assert.equal(third.skipped.length, 4);
    assert.ok(live.size > 0);

    // The shared lane stayed shared: no per-project copy of the graph was written.
    assert.equal(wf.listWorkflows().find((item) => item.id === 'full-lifecycle'), undefined);
  });
});

test('a locked project cannot materialize a graph it does not run', async () => {
  const { client, calls } = fakeCluster();
  await core.runWithWorkspaceContext({ organizationId: 'org-locked' }, async () => {
    globalStore.seedGlobalWorkflows({ force: true });
    wf.ensureDefaultProjectBinding('proj-locked');
    const own = wf.putWorkflow({ id: 'side', name: 'Side', nodes: [{ id: 'a', kind: 'agent', backend: 'kagent', refId: 'coding', harness: 'claude-code', systemPrompt: 'x' }], edges: [] }, { guard: null });
    assert.equal(own.ok, true);
    const refused = await materialize.materializeWorkflowCrs({ graph: own.workflow, projectId: 'proj-locked', organizationId: 'org-locked', client });
    assert.equal(refused.code, 'workflow_locked');
    assert.equal(calls.length, 0, 'refused before any cluster write');

    // The lane the project IS bound to still materializes.
    const ok = await materialize.materializeWorkflowCrs({ graph: wf.getEffectiveWorkflow('full-lifecycle', { projectId: 'proj-locked' }), projectId: 'proj-locked', organizationId: 'org-locked', client });
    assert.equal(ok.ok, true);
  });
});

test('an unconfigured cluster reports rather than half-applying', async () => {
  await core.runWithWorkspaceContext({ organizationId: ORG }, async () => {
    const graph = lane();
    const inert = createKagentClient({ enabled: false, apiUrl: '' }, async () => ({ status: 200, body: null, text: '' }));
    const result = await materialize.materializeWorkflowCrs({ graph, projectId: 'proj-none', organizationId: ORG, client: inert });
    assert.equal(result.code, 'kagent_not_configured');
  });
});
