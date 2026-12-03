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
