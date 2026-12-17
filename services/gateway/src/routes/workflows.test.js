'use strict';

// Isolate the durable store on a throwaway dir BEFORE requiring anything that
// binds CONFIG: the file backend and the legacy root both live under
// SOFTWARE_FACTORY_DATA_DIR, and every test here asserts through them.
const os = require('node:os');
const fs = require('node:fs');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'gw-workflows-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('@software-factory/shared-core/store');
const express = require('express');
const { createWorkflowsRouter } = require('./workflows');
const wfStore = require('@software-factory/shared-core/workflow/store');
const globalStore = require('@software-factory/shared-core/workflow/global-store');
const { renderAgentCrd } = require('@software-factory/shared-core/agent/kagent');

const IDENTITIES = {
  builder: { authenticated: true, mode: 'firebase', role: 'operator', user: { sub: 'uid-builder', email: 'build@t.test' } },
  designer: { authenticated: true, mode: 'firebase', role: 'viewer', user: { sub: 'uid-designer', email: 'pd@t.test' } },
  admin: { authenticated: true, mode: 'firebase', role: 'admin', user: { sub: 'uid-admin', email: 'admin@t.test' } },
};

function buildApp({ identity = IDENTITIES.builder, kagentAdapter = null, substrateAdapter = null, context = null } = {}) {
  const app = express();
  app.use(express.json());
  const state = { identity, context };
  app.use((req, _res, next) => {
    req.auth = state.identity;
    // The shape createContextValidationMiddleware attaches: the org service's
    // verdict, which is the only route by which `isDefaultProject` can arrive.
    if (state.context) req.fleetContext = Object.freeze(state.context);
    next();
  });
  app.use('/api/workflows', createWorkflowsRouter({ kagentAdapter, substrateAdapter }));
  return { app, state };
}

async function start(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function call(base, method, path, { body, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

function graph(overrides = {}) {
  return {
    id: 'gw-flow', name: 'Gateway flow',
    nodes: [{ id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 0, y: 0 }],
    edges: [],
    ...overrides,
  };
}

test('GET / lazily seeds the tenant from platform defaults', async () => {
  const { app } = buildApp();
  const { server, url } = await start(app);
  try {
    const first = await call(url, 'GET', '/api/workflows');
    assert.equal(first.status, 200);
    assert.ok(first.body.workflows.some((w) => w.id === 'default-adlc'));
    assert.ok(first.body.agents.some((a) => a.id === 'ideation'));
    assert.equal(first.body.persona, 'builder');
    assert.equal(first.body.gateTemplate.cards.length, 6);
    assert.equal(first.body.canAdminDefaults, false);
    const second = await call(url, 'GET', '/api/workflows');
    assert.deepEqual(second.body.workflows.map((w) => w.id), first.body.workflows.map((w) => w.id), 'seeding is idempotent');
  } finally { server.close(); }
});

test('POST + PUT enforce the optimistic revision with a 409 carrying the server copy', async () => {
  const { app } = buildApp();
  const { server, url } = await start(app);
  try {
    const created = await call(url, 'POST', '/api/workflows', { body: graph() });
    assert.equal(created.status, 201);
    assert.equal(created.body.revision, 1);

    const stale = await call(url, 'PUT', '/api/workflows/gw-flow', {
      body: graph({ name: 'Renamed' }), headers: { 'if-match': '0' },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'revision_conflict');
    assert.equal(stale.body.workflow.name, 'Gateway flow');

    const fresh = await call(url, 'PUT', '/api/workflows/gw-flow', {
      body: graph({ name: 'Renamed' }), headers: { 'if-match': '1' },
    });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.revision, 2);
    assert.equal(fresh.body.name, 'Renamed');
    assert.equal(fresh.body.updatedBy, 'build@t.test');

    const dup = await call(url, 'POST', '/api/workflows', { body: graph() });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'already_exists');
  } finally { server.close(); }
});

test('a saved lane keeps its start and end bounds through the store', async () => {
  const { app } = buildApp();
  const { server, url } = await start(app);
  try {
    const created = await call(url, 'POST', '/api/workflows', {
      body: graph({
        id: 'gw-bounded',
        nodes: [
          { id: 's', kind: 'start', x: 0, y: 0 },
          { id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 200, y: 0 },
          { id: 'e', kind: 'end', x: 400, y: 0 },
        ],
        edges: [{ id: 'l1', source: 's', target: 'n1' }, { id: 'l2', source: 'n1', target: 'e' }],
      }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.nodes.map((node) => node.kind), ['start', 'agent', 'end']);
    assert.deepEqual(created.body.nodes.filter((node) => node.kind !== 'agent').map((node) => node.refId), [null, null]);
    // The write accepting a kind is only half of it: an unlisted store key or a
    // read-side re-normalization drops it silently, so the bounds must survive a GET.
    const read = await call(url, 'GET', '/api/workflows');
    const lane = read.body.workflows.find((workflow) => workflow.id === 'gw-bounded');
    assert.deepEqual(lane.nodes.map((node) => node.id), ['s', 'n1', 'e']);
    assert.deepEqual(lane.edges.map((edge) => `${edge.source}->${edge.target}`), ['s->n1', 'n1->e']);
    // These tests share one store, so the graph is left where it was found.
    assert.equal((await call(url, 'DELETE', '/api/workflows/gw-bounded')).status, 200);
  } finally { server.close(); }
});

test('persona gating is enforced server-side, not just in the palette', async () => {
  const { app, state } = buildApp();
  const { server, url } = await start(app);
  try {
    await call(url, 'GET', '/api/workflows');
    assert.equal((await call(url, 'PUT', '/api/workflows/me/persona', { body: { persona: 'product-designer' } })).status, 200);
    const denied = await call(url, 'POST', '/api/workflows', {
      body: graph({ id: 'pd-denied-flow' }),
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'persona_denied');
    assert.match(denied.body.violations[0], /Coding/);

    const me = await call(url, 'GET', '/api/workflows/me');
    assert.equal(me.body.persona, 'product-designer');
    const pdFlow = await call(url, 'POST', '/api/workflows', {
      body: graph({ id: 'pd-flow', nodes: [{ id: 'n1', kind: 'agent', refId: 'requirements', name: 'Reqs', x: 0, y: 0 }] }),
    });
    assert.equal(pdFlow.status, 201);

    await call(url, 'PUT', '/api/workflows/me/persona', { body: { persona: 'org-admin' } });
    assert.equal((await call(url, 'POST', '/api/workflows', { body: graph({ id: 'admin-flow' }) })).status, 201);
    const restored = await call(url, 'PUT', '/api/workflows/me/persona', { body: { persona: 'builder' } });
    assert.equal(restored.body.persona.persona, 'builder');
    state.identity = IDENTITIES.admin;
    assert.equal((await call(url, 'GET', '/api/workflows')).body.canAdminDefaults, true);
  } finally { server.close(); }
});

test('unknown ids 404 and v1 import refuses to clobber existing graphs', async () => {
  const { app } = buildApp();
  const { server, url } = await start(app);
  try {
    assert.equal((await call(url, 'DELETE', '/api/workflows/nope')).status, 404);
    await call(url, 'GET', '/api/workflows');
    const imported = await call(url, 'POST', '/api/workflows/import', {
      body: { workflows: [{ id: 'v1-legacy', name: 'Old', nodes: [{ id: 'a', kind: 'agent', refId: 'coding', name: 'A', x: 0, y: 0 }], edges: [] }] },
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.body.skipped, true);
    assert.ok(imported.body.workflows.every((w) => w.id !== 'v1-legacy'));
  } finally { server.close(); }
});

test('v1 import passes the same persona gate as a graph write', async () => {
  // Import was the one graph write without the gate, and the browser can reach it
  // with a persona the write routes refuse: `canWrite` comes from the org role,
  // the gate reads the stored per-uid persona, and those are separate records.
  const { app, state } = buildApp();
  const { server, url } = await start(app);
  const payload = {
    workflows: [{
      id: 'v1-gated', name: 'Old', edges: [],
      nodes: [{ id: 'a', kind: 'agent', refId: 'coding', name: 'A', x: 0, y: 0 }],
    }],
  };
  try {
    await call(url, 'GET', '/api/workflows');
    state.identity = IDENTITIES.designer;
    assert.equal((await call(url, 'GET', '/api/workflows/me')).body.persona, 'builder', 'a fresh uid starts at the default persona');

    await call(url, 'PUT', '/api/workflows/me/persona', { body: { persona: 'product-designer' } });
    const denied = await call(url, 'POST', '/api/workflows/import', { body: payload });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'persona_denied');
    assert.match(denied.body.violations[0], /Coding/);
    assert.ok(!wfStore.listWorkflows().some((workflow) => workflow.id === 'v1-gated'), 'the refused graph reached the store anyway');

    // Byte-identical payload, granted persona: the gate is persona-driven and not
    // a blanket block on import. It then lands in the existing-graphs refusal.
    await call(url, 'PUT', '/api/workflows/me/persona', { body: { persona: 'builder' } });
    const allowed = await call(url, 'POST', '/api/workflows/import', { body: payload });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.skipped, true);
  } finally { server.close(); }
});

test('agent profile CRUD validates kagent specs and guards referenced deletes', async () => {
  const { app } = buildApp();
  const { server, url } = await start(app);
  try {
    const bad = await call(url, 'PUT', '/api/workflows/agents/k-coding', {
      body: { name: 'K Coding', backend: 'kagent', kagent: { skills: [{ name: 's', source: { oci: 'no-pin' } }] } },
    });
    assert.equal(bad.status, 400);

    const ok = await call(url, 'PUT', '/api/workflows/agents/k-coding', {
      body: {
        name: 'K Coding', category: 'Coding', backend: 'kagent', harness: 'claude-code',
        kagent: { modelConfig: { name: 'default-model-config' }, env: [{ name: 'LOG_LEVEL', value: 'info' }] },
      },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.backend, 'kagent');

    await call(url, 'POST', '/api/workflows', { body: graph({ id: 'ref-flow', nodes: [{ id: 'n1', kind: 'agent', refId: 'k-coding', name: 'K', x: 0, y: 0 }] }) });
    const blocked = await call(url, 'DELETE', '/api/workflows/agents/k-coding');
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /ref-flow/);

    const deleteDefault = await call(url, 'DELETE', '/api/workflows/agents/coding');
    assert.equal(deleteDefault.status, 400);
    assert.match(deleteDefault.body.error, /Platform default/);
  } finally { server.close(); }
});

test('a credential-shaped kagent env row never reaches a stored agent profile, on either backend', async () => {
  // The invariant docs/WORKFLOWS_AUTHENTICATION.md states for `kagentSpec.env`:
  // the row is dropped rather than stored. Graph nodes got that by persisting the
  // normalized spec; a profile that validates the spec and then writes the input
  // back keeps the credential in the tenant document AND echoes it to every reader
  // of GET /api/workflows. Both halves are asserted because the publish path
  // re-normalizes, so a clean CR is not evidence the document is clean.
  const { app } = buildApp();
  const { server, url } = await start(app);
  // Matched by the NAME half of the SECRETISH test, so the fixture never carries
  // a live-looking key literal while still being the row the rule must drop.
  const secret = 'must-not-be-stored-here';
  try {
    for (const backend of ['kagent', 'substrate']) {
      const id = `leak-${backend}`;
      const saved = await call(url, 'PUT', `/api/workflows/agents/${id}`, {
        body: {
          name: `Leak ${backend}`, category: 'Coding', backend,
          kagent: {
            modelConfig: { name: 'default-model-config' },
            env: [{ name: 'LOG_LEVEL', value: 'info' }, { name: 'ANTHROPIC_API_KEY', value: secret }],
          },
        },
      });
      assert.equal(saved.status, 200);
      assert.ok(!JSON.stringify(saved.body).includes(secret), `${backend}: create response echoed the credential`);

      const stored = wfStore.listAgentProfiles().find((profile) => profile.id === id);
      assert.ok(stored, `${backend}: profile was not stored`);
      assert.ok(!JSON.stringify(stored).includes(secret), `${backend}: credential persisted in the stored profile`);
      assert.deepEqual(stored.kagent.env, [{ name: 'LOG_LEVEL', value: 'info' }], `${backend}: dropped the row along with the secret`);
    }

    const list = await call(url, 'GET', '/api/workflows');
    assert.equal(list.status, 200);
    assert.ok(!JSON.stringify(list.body).includes(secret), 'GET /api/workflows echoed a stored credential');
  } finally { server.close(); }
});

test('kagent capabilities report disabled and publish refuses with 503 until configured', async () => {
  // A project is part of the context because a preflight needs it: a project id is
  // what names the objects, and without one the report says so instead of listing
  // an empty CR set.
  const { app } = buildApp({ context: { organizationId: 'org-1', projectId: 'proj-disabled', isDefaultProject: false } });
  const { server, url } = await start(app);
  try {
    const caps = await call(url, 'GET', '/api/workflows/kagent/capabilities');
    assert.equal(caps.status, 200);
    assert.equal(caps.body.enabled, false);
    assert.equal(caps.body.reason, 'kagent_not_configured');
    // The disabled answer carries every key the enabled answer can, or a field that
    // reads one of them sees `undefined` here and `[]` there.
    assert.deepEqual(Object.keys(caps.body).sort(), [
      'agentTemplates', 'agents', 'api', 'egressPolicies', 'enabled', 'error', 'harnesses',
      'modelConfigs', 'reason', 'remoteMcpServers',
    ].filter((key) => key !== 'error').sort());

    // Preflight is the read-only half, so it answers without a cluster: the CR set
    // is a fact about the graph, and the reference checks degrade to unverified.
    await call(url, 'POST', '/api/workflows', {
      body: graph({ id: 'preflight-flow', nodes: [{ id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 0, y: 0, backend: 'kagent', harness: 'qoder' }] }),
    });
    const pre = await call(url, 'POST', '/api/workflows/preflight-flow/preflight', { body: {} });
    assert.equal(pre.status, 200);
    assert.equal(pre.body.cluster.read, false);
    assert.ok(pre.body.issues.some((row) => row.code === 'clusterNotRead'));
    assert.deepEqual(pre.body.harnessEngines, [{ harness: 'qoder', engine: 'kagent', mapped: false }]);
    assert.equal(pre.body.wouldWrite.filter((row) => row.kind === 'Agent').length, 1);
    const missing = await call(url, 'POST', '/api/workflows/no-such-lane/preflight', { body: {} });
    assert.equal(missing.status, 404);

    await call(url, 'PUT', '/api/workflows/agents/k-coding', {
      body: { name: 'K Coding', category: 'Coding', backend: 'kagent', kagent: { modelConfig: { name: 'default-model-config' } } },
    });
    const publish = await call(url, 'POST', '/api/workflows/agents/k-coding/publish');
    assert.equal(publish.status, 503);
    assert.equal(publish.body.error, 'kagent_not_configured');

    // An unconfigured cluster refuses the node route the same way: the designer
    // can save a kagent binding, but nothing renders until the switch is on.
    await call(url, 'POST', '/api/workflows', {
      body: graph({ id: 'unconfigured-node-flow', nodes: [{ id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 0, y: 0, backend: 'kagent' }] }),
    });
    const nodePublish = await call(url, 'POST', '/api/workflows/unconfigured-node-flow/nodes/n1/publish');
    assert.equal(nodePublish.status, 503);
    assert.equal(nodePublish.body.error, 'kagent_not_configured');
  } finally { server.close(); }
});

test('publishing a node renders the node binding rather than a copy of the profile', async () => {
  const published = [];
  const kagentAdapter = {
    enabled: () => true,
    capabilities: async () => ({ namespace: 'kagent', harnesses: [], modelConfigs: [], remoteMcpServers: [], agentTemplates: [] }),
    publishProfile: async (node) => {
      published.push(node);
      return { ok: true, name: node.refId, namespace: 'kagent', created: true };
    },
  };
  const { app } = buildApp({ kagentAdapter });
  const { server, url } = await start(app);
  try {
    await call(url, 'POST', '/api/workflows', {
      body: graph({
        id: 'node-binding-flow',
        nodes: [
          {
            id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 0, y: 0,
            backend: 'kagent', harness: 'claude-code', taskTier: 'complex', systemPrompt: 'Base prompt.',
            kagentSpec: {
              modelConfig: { name: 'default-model-config' },
              env: [{ name: 'LOG_LEVEL', value: 'debug' }],
              tools: [{ kind: 'mcp', server: 'kagent-tool-server', tools: [] }],
            },
          },
          { id: 'n2', kind: 'approval', refId: '', name: 'Sign off', x: 300, y: 0 },
        ],
      }),
    });

    const outcome = await call(url, 'POST', '/api/workflows/node-binding-flow/nodes/n1/publish');
    assert.equal(outcome.status, 200);
    assert.equal(outcome.body.backend, 'kagent');
    assert.equal(outcome.body.nodeId, 'n1');
    assert.equal(published.length, 1);
    assert.equal(published[0].id, 'n1', 'the renderer receives the node the canvas saved');
    assert.equal(published[0].refId, 'coding');
    assert.equal(published[0].crdName, 'node-binding-flow-n1', 'the CR is named by where the binding lives, so two graphs with a node called n1 do not overwrite each other');
    assert.equal(published[0].kagentSpec.env[0].name, 'LOG_LEVEL', 'the harness environment the canvas saved reaches the renderer');

    const notAnAgent = await call(url, 'POST', '/api/workflows/node-binding-flow/nodes/n2/publish');
    assert.equal(notAnAgent.status, 400);

    const missingNode = await call(url, 'POST', '/api/workflows/node-binding-flow/nodes/nope/publish');
    assert.equal(missingNode.status, 404);
    const missingGraph = await call(url, 'POST', '/api/workflows/nope-flow/nodes/n1/publish');
    assert.equal(missingGraph.status, 404);
  } finally { server.close(); }
});

test('a substrate node publishes the profile behind it, and the persona gate still applies', async () => {
  const published = [];
  const { app, state } = buildApp({
    substrateAdapter: { publishProfile: async (profile) => { published.push(profile.id); return { ok: true, name: profile.id }; } },
  });
  const { server, url } = await start(app);
  try {
    await call(url, 'POST', '/api/workflows', {
      body: graph({ id: 'node-actor-flow', nodes: [{ id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 0, y: 0, backend: 'substrate' }] }),
    });

    const allowed = await call(url, 'POST', '/api/workflows/node-actor-flow/nodes/n1/publish');
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.backend, 'substrate');
    assert.deepEqual(published, ['coding'], 'an actor runs the curated profile, not the node drawing of it');

    // The persona is a stored record per uid, not the credential: swapping the
    // identity alone would keep publishing as whoever that uid was last set to.
    state.identity = IDENTITIES.designer;
    await call(url, 'GET', '/api/workflows');
    assert.equal((await call(url, 'PUT', '/api/workflows/me/persona', { body: { persona: 'product-designer' } })).status, 200);
    const denied = await call(url, 'POST', '/api/workflows/node-actor-flow/nodes/n1/publish');
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'persona_denied');
    assert.match(denied.body.violations[0], /Coding/, 'the node it points at, not the graph, is what the grant is checked against');
    assert.equal(published.length, 1, 'a denied publish never reached the runtime');
  } finally { server.close(); }
});

test('GET /catalog serves the global component catalog with AgentCard tags', async () => {
  const { app } = buildApp();
  const { server, url } = await start(app);
  try {
    const res = await call(url, 'GET', '/api/workflows/catalog');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.harnesses) && res.body.harnesses.length, 'runtime images present');
    assert.ok(res.body.harnesses.every((row) => row.runtime && row.image && row.version));
    assert.ok(res.body.plugins.every((row) => row.id && Array.isArray(row.tags)));
    assert.ok(res.body.skills.every((row) => row.id && Array.isArray(row.tags)));
    assert.ok(res.body.modelFamilies.some((row) => row.id === 'anthropic' && row.providers.includes('claude')),
      'model families come from the registry file, not a browser constant');
    assert.deepEqual(res.body.modelFamilyProblems, []);
    const ecc = res.body.plugins.find((row) => row.id === 'ecc');
    assert.ok(ecc && ecc.tags.includes('coding'));
  } finally { server.close(); }
});

test('an agent node keeps a global runtime harness and a preset model id', async () => {
  const { app } = buildApp();
  const { server, url } = await start(app);
  try {
    const saved = await call(url, 'POST', '/api/workflows', {
      body: graph({
        id: 'catalog-node-flow',
        nodes: [{
          id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 0, y: 0,
          backend: 'kagent', harness: 'deepseek', modelFamily: 'anthropic', model: 'claude-opus-4-8',
          kagentSpec: { plugins: [{ source: { oci: `ghcr.io/x/ecc@sha256:${'a'.repeat(64)}` }, skills: ['tdd-workflow'] }] },
        }],
      }),
    });
    assert.equal(saved.status, 201);
    const read = await call(url, 'GET', '/api/workflows');
    const node = read.body.workflows.find((row) => row.id === 'catalog-node-flow').nodes[0];
    assert.equal(node.harness, 'deepseek');
    assert.equal(node.model, 'claude-opus-4-8');
    assert.equal(node.kagentSpec.plugins.length, 1);
    assert.deepEqual(node.kagentSpec.plugins[0].skills, ['tdd-workflow']);

    // A name that cannot be a CR name is still refused.
    const bad = await call(url, 'POST', '/api/workflows', {
      body: graph({ id: 'bad-harness-flow', nodes: [{ id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 0, y: 0, harness: 'Not A Name!' }] }),
    });
    assert.equal(bad.status, 201);
    const badRead = await call(url, 'GET', '/api/workflows');
    const badNode = badRead.body.workflows.find((row) => row.id === 'bad-harness-flow').nodes[0];
    assert.equal(badNode.harness, '');
  } finally { server.close(); }
});

test('a live kagent adapter receives publishes and surfaces capabilities', async () => {
  const published = [];
  const kagentAdapter = {
    enabled: () => true,
    capabilities: async () => ({ harnesses: ['my-first-harness'], modelConfigs: ['default-model-config'], remoteMcpServers: ['kagent-tool-server'], agentTemplates: [] }),
    publishProfile: async (profile) => { published.push(profile.id); return { ok: true, name: profile.id }; },
  };
  const { app } = buildApp({ kagentAdapter });
  const { server, url } = await start(app);
  try {
    const caps = await call(url, 'GET', '/api/workflows/kagent/capabilities');
    assert.deepEqual(caps.body.harnesses, ['my-first-harness']);
    await call(url, 'PUT', '/api/workflows/agents/k-coding', {
      body: { name: 'K Coding', category: 'Coding', backend: 'kagent', kagent: { modelConfig: { name: 'default-model-config' } } },
    });
    const publish = await call(url, 'POST', '/api/workflows/agents/k-coding/publish');
    assert.equal(publish.status, 200);
    assert.deepEqual(published, ['k-coding']);
  } finally { server.close(); }
});

test('preflight reads the cluster and writes nothing', async () => {
  const client = fakeKagentClient();
  const names = { namespace: 'fleet-agents', harnesses: [], modelConfigs: [], agentTemplates: [], agents: [], workerPools: ['kagent-default'], remoteMcpServers: ['kagent-tool-server'], egressPolicies: [], api: { ok: true, group: 'api.kagent.dev', expected: 'v1alpha3', served: ['v1alpha3'], storage: 'v1alpha3' } };
  let readCaps = 0;
  client.capabilities = async () => { readCaps += 1; return names; };
  const { app } = buildApp({ identity: IDENTITIES.admin, kagentAdapter: client, context: { organizationId: 'org-1', projectId: 'proj-pre', isDefaultProject: false } });
  const { server, url } = await start(app);
  try {
    await call(url, 'POST', '/api/workflows', {
      body: graph({
        id: 'gw-preflight',
        nodes: [{
          id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 0, y: 0, backend: 'kagent', harness: 'claude-code',
          systemPrompt: 'Ship it.',
          kagentSpec: { tools: [{ kind: 'mcp', server: 'kagent-tool-server', tools: ['search'] }], egressPolicyRefs: ['deny-cluster-egress'] },
        }],
      }),
    });
    const pre = await call(url, 'POST', '/api/workflows/gw-preflight/preflight', { body: {} });
    assert.equal(pre.status, 200);
    assert.equal(readCaps, 1, 'the report reads the namespace once');
    assert.equal(client.applied.length, 0, 'a preflight that applies a CR is a materialize with extra steps');
    assert.equal(pre.body.ok, false, 'the node references an EgressPolicy this namespace does not have');
    assert.deepEqual(pre.body.issues.filter((row) => row.level === 'error').map((row) => row.code), ['egressPolicyMissing']);
    assert.deepEqual(pre.body.references.remoteMcpServers, [{ name: 'kagent-tool-server', present: true, nodes: ['n1'] }]);
    assert.equal(pre.body.workerPool.known, true);
    // Every object goes to one namespace, and it is the placement the write would
    // use — the cluster's own capabilities namespace is reported separately.
    assert.equal(pre.body.cluster.namespace, 'fleet-agents');
    assert.ok(pre.body.namespace);
    assert.equal(pre.body.wouldWrite.every((row) => row.namespace === pre.body.namespace), true);

    // With the policy present the same graph is clean, and `?readCluster=false`
    // skips the read entirely for a caller that only wants the CR list.
    names.egressPolicies = ['deny-cluster-egress'];
    const clean = await call(url, 'POST', '/api/workflows/gw-preflight/preflight', { body: {} });
    assert.equal(clean.body.ok, true, JSON.stringify(clean.body.issues));
    const local = await call(url, 'POST', '/api/workflows/gw-preflight/preflight', { body: { readCluster: false } });
    assert.equal(readCaps, 2, 'an explicit no-read must not fetch the namespace');
    assert.equal(local.body.cluster.read, false);
    assert.equal(local.body.ok, true, 'the rendering alone is still a valid answer');
  } finally { server.close(); }
});

test('platform defaults are readable by members but only writable by global admins', async () => {
  const { app, state } = buildApp();
  const { server, url } = await start(app);
  try {
    const read = await call(url, 'GET', '/api/workflows/defaults');
    assert.equal(read.status, 200);
    assert.equal(read.body.tenant.defaultPersona, 'builder');

    const denied = await call(url, 'PUT', '/api/workflows/defaults/gate', { body: { value: wfStore.effectiveWorkflowDefaults().gateTemplate } });
    assert.equal(denied.status, 403);

    state.identity = IDENTITIES.admin;
    const gate = wfStore.effectiveWorkflowDefaults().gateTemplate;
    const written = await call(url, 'PUT', '/api/workflows/defaults/gate', { body: { value: { ...gate, cards: gate.cards.map((c) => ({ ...c, threshold: 70 })) } } });
    assert.equal(written.status, 200);
    assert.equal(written.body.defaults.gateTemplate.cards[0].threshold, 70);
    const bad = await call(url, 'PUT', '/api/workflows/defaults/nonsense', { body: { value: {} } });
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});

test('reset re-copies the platform defaults over tenant edits', async () => {
  const { app } = buildApp();
  const { server, url } = await start(app);
  try {
    await call(url, 'GET', '/api/workflows');
    await call(url, 'POST', '/api/workflows', { body: graph() });
    const reset = await call(url, 'POST', '/api/workflows/reset');
    assert.equal(reset.status, 200);
    // Derived from the defaults module rather than a literal list: this asserts that
    // reset re-copies EVERY platform default, which a hardcoded pair of ids would
    // silently stop testing the moment a third example shipped.
    const expectedDefaults = require('@software-factory/shared-core/workflow-defaults')
      .cloneDefaults().workflows.map((workflow) => workflow.id).sort();
    assert.deepEqual(reset.body.workflows.map((w) => w.id).sort(), expectedDefaults);
    assert.equal(wfStore.getWorkflow('gw-flow'), null);
  } finally { server.close(); }
});

/**
 * The two reads the chat picker is built from. What matters here is that the
 * answer differs by caller: the same graph, served to a Builder and to an Org
 * Admin, must list different agents — because the persona comes from the verified
 * uid and not from anything the request carried.
 */
const pickable = (passRate, id = 'pick-flow') => ({
  id, name: 'Picker flow',
  nodes: [
    { id: 'g1', kind: 'gate', name: 'Specs gate', gateConfig: { id: 'gc', title: 'Specs', cards: [{ id: 'c1', title: 'Readiness', items: ['a'], threshold: 80, passRate }] } },
    { id: 's1', kind: 'agent', refId: 'coding', name: 'Build', chat: true, backend: 'substrate', x: 0, y: 0 },
    { id: 's2', kind: 'agent', refId: 'planning', name: 'Plan', chat: true, x: 60, y: 0 },
    { id: 's3', kind: 'agent', refId: 'launch', name: 'Launch', chat: true, x: 120, y: 0 },
    { id: 's4', kind: 'agent', refId: 'testing', name: 'Test', x: 180, y: 0 },
  ],
  edges: [{ id: 'e1', source: 'g1', target: 's2' }],
});

test('GET /:id/chat-agents answers for the caller persona, not the request', async () => {
  const { app, state } = buildApp();
  const { server, url } = await start(app);
  try {
    await call(url, 'GET', '/api/workflows');
    // Only an admin may save this graph: it references a Launch agent, which the
    // Builder save gate refuses. The picker read below is the point.
    state.identity = IDENTITIES.admin;
    const created = await call(url, 'POST', '/api/workflows', { body: pickable(null) });
    assert.equal(created.status, 201, created.body && created.body.error);

    state.identity = IDENTITIES.builder;
    const asBuilder = await call(url, 'GET', '/api/workflows/pick-flow/chat-agents');
    assert.equal(asBuilder.status, 200);
    assert.deepEqual(asBuilder.body.agents.map((a) => a.nodeId), ['s1']);
    assert.deepEqual(asBuilder.body.excluded.map((a) => [a.nodeId, a.reason]), [
      ['s2', 'gate_unassessed'], ['s3', 'persona_denied'],
    ]);
    assert.equal(asBuilder.body.persona, 'builder');
    assert.equal(asBuilder.body.revision, created.body.revision);
    assert.equal(asBuilder.body.agents[0].crdName, 'pick-flow-s1');
    assert.equal(typeof asBuilder.body.agents[0].sequence, 'number', 'rows carry the waterfall rank the composer orders by');
    assert.ok(Array.isArray(asBuilder.body.agents[0].intents), 'rows carry the intent mapping the composer selects by');
    assert.equal(asBuilder.body.excluded.find((a) => a.nodeId === 's2').sequence, 1, 'a step behind the gate ranks one past it, on excluded rows too');
    assert.equal(asBuilder.body.intents.business.blocked, true, 'the graph-level intent coverage rides the wire');
    assert.equal(asBuilder.body.intents.business.reason, 'persona_denied');
    assert.equal(asBuilder.body.intents.implementation.blocked, false, 'an un-offered node still counts in the coverage: Test sits at rank 0 and is allowed');
    assert.ok(!asBuilder.body.excluded.some((a) => a.nodeId === 's4'), 'an un-offered node is silent');

    state.identity = IDENTITIES.admin;
    const asAdmin = await call(url, 'GET', '/api/workflows/pick-flow/chat-agents');
    assert.deepEqual(asAdmin.body.agents.map((a) => a.nodeId), ['s1']);
    assert.deepEqual(asAdmin.body.excluded.map((a) => [a.nodeId, a.reason]), [
      ['s2', 'gate_unassessed'], ['s3', 'persona_denied'],
    ], 'the admin ROLE may save the graph, but the picker reads the admin PERSONA — which defaults to builder');

    // Score the gate through the same API a reviewer uses, and the list widens.
    const scored = await call(url, 'PUT', '/api/workflows/pick-flow', {
      body: { ...pickable(95), revision: asAdmin.body.revision },
    });
    assert.equal(scored.status, 200, scored.body && scored.body.error);

    state.identity = IDENTITIES.builder;
    const after = await call(url, 'GET', '/api/workflows/pick-flow/chat-agents');
    assert.deepEqual(after.body.agents.map((a) => a.nodeId), ['s1', 's2'],
      'a passed gate unlocks the step downstream of it for the persona that may use it');
    assert.deepEqual(after.body.excluded.map((a) => a.nodeId), ['s3']);

    assert.equal((await call(url, 'GET', '/api/workflows/nope/chat-agents')).status, 404);
  } finally { server.close(); }
});

test('GET /chat-agents aggregates the tenant, offering what is reachable and explaining the rest', async () => {
  const { app, state } = buildApp();
  const { server, url } = await start(app);
  try {
    await call(url, 'GET', '/api/workflows');
    state.identity = IDENTITIES.admin;
    await call(url, 'POST', '/api/workflows', { body: pickable(95, 'pick-2') });
    state.identity = IDENTITIES.builder;
    const list = await call(url, 'GET', '/api/workflows/chat-agents');
    assert.equal(list.status, 200);
    const ids = list.body.workflows.map((w) => w.id);
    assert.ok(ids.includes('pick-2'));
    assert.ok(ids.includes('default-adlc'), 'the platform graphs offer their own starts on a fresh tenant');
    assert.ok(ids.includes('default-quickstart'));
    const flow = list.body.workflows.find((w) => w.id === 'pick-2');
    assert.deepEqual(flow.agents.map((a) => a.nodeId), ['s1', 's2']);
    assert.ok(flow.intents && 'business' in flow.intents, 'the aggregate carries the same intent coverage');
    assert.equal(list.body.persona, 'builder');
    const quickstart = list.body.workflows.find((w) => w.id === 'default-quickstart');
    assert.deepEqual(quickstart.agents.map((a) => a.nodeId), ['qs-plan'],
      'a builder with nothing scored yet still has one agent they can talk to');
    const adlc = list.body.workflows.find((w) => w.id === 'default-adlc');
    assert.deepEqual(adlc.agents, [], 'every ADLC offer sits outside the Builder persona on a fresh tenant');
    assert.deepEqual(adlc.excluded.map((a) => [a.nodeId, a.reason]), [
      ['ideation', 'persona_denied'], ['monitoring', 'persona_denied'],
    ], 'a step the persona may not use never reports gate state — the denial is the whole answer');

    await call(url, 'PUT', '/api/workflows/me/persona', { body: { persona: 'sre' } });
    const asSre = await call(url, 'GET', '/api/workflows/chat-agents');
    const sreAdlc = asSre.body.workflows.find((w) => w.id === 'default-adlc');
    assert.deepEqual(sreAdlc.excluded.map((a) => [a.nodeId, a.reason]), [
      ['ideation', 'persona_denied'], ['monitoring', 'gate_unassessed'],
    ], 'the same node becomes an explained refusal once the persona holds it: the Specs Gate has no scores yet');
  } finally { server.close(); }
});

// ------------------------------------------------- platform lane, lock, materialize

const LANE = 'full-lifecycle';

function fakeKagentClient() {
  const applied = [];
  return {
    applied,
    enabled: () => true,
    render: renderAgentCrd,
    capabilities: async () => ({
      namespace: 'kagent',
      harnesses: [], modelConfigs: [], remoteMcpServers: [], agentTemplates: [], agents: [], egressPolicies: [],
      api: { ok: true, group: 'api.kagent.dev', expected: 'v1alpha3', served: ['v1alpha3'], storage: 'v1alpha3' },
    }),
    publishProfile: async () => ({ ok: true }),
    apply: async (doc) => { applied.push(doc); return { created: true }; },
  };
}

test('the merged read shows the platform lane, and a new project forks it', async () => {
  globalStore.seedGlobalWorkflows({ force: true });
  const client = fakeKagentClient();
  const { app } = buildApp({
    identity: IDENTITIES.admin,
    kagentAdapter: client,
    context: { organizationId: 'org-1', projectId: 'proj-new', isDefaultProject: false },
  });
  const { server, url } = await start(app);
  try {
    const list = await call(url, 'GET', '/api/workflows');
    assert.equal(list.status, 200);
    const lane = list.body.workflows.find((w) => w.id === LANE);
    assert.ok(lane, 'the shared lane reads as if it were stored in this project');
    assert.equal(lane.scope, 'global');
    assert.equal(lane.locked, true);
    assert.equal(lane.canEdit, false);
    assert.equal(list.body.locked, false);

    const globalsOnly = await call(url, 'GET', '/api/workflows?scope=global');
    assert.deepEqual(globalsOnly.body.workflows.map((w) => w.id), [LANE]);
    const tenantOnly = await call(url, 'GET', '/api/workflows?scope=tenant');
    assert.equal(tenantOnly.body.workflows.some((w) => w.id === LANE), false);

    // Forking the lane is the customize path for a new project.
    const fork = await call(url, 'POST', `/api/workflows/${LANE}/duplicate`, { body: { name: 'Our pipeline' } });
    assert.equal(fork.status, 201);
    assert.equal(fork.body.locked, undefined);
    assert.notEqual(fork.body.id, LANE);

    // The shared document is never claimed by a tenant write.
    const steal = await call(url, 'PUT', `/api/workflows/${LANE}`, { body: graph({ id: LANE, name: 'Mine' }) });
    assert.equal(steal.status, 409);
    assert.equal(steal.body.code, 'workflow_reserved_id');
    assert.equal(globalStore.getGlobalWorkflow(LANE).name !== 'Mine', true);
  } finally { server.close(); }
});

test('the default project cannot modify the workflow through any route', async () => {
  globalStore.seedGlobalWorkflows({ force: true });
  const client = fakeKagentClient();
  const { app } = buildApp({
    identity: IDENTITIES.admin,
    kagentAdapter: client,
    context: { organizationId: 'org-1', projectId: 'proj-default', isDefaultProject: true },
  });
  const { server, url } = await start(app);
  try {
    await call(url, 'GET', '/api/workflows');
    // A tenant graph that predates the verdict, written straight to the store.
    wfStore.putWorkflow(graph({ id: 'legacy-flow', name: 'Legacy' }));

    const list = await call(url, 'GET', '/api/workflows');
    assert.equal(list.body.locked, true);
    const lane = list.body.workflows.find((w) => w.id === LANE);
    assert.deepEqual(lane.binding, { workflowId: LANE, source: 'global', locked: true });
    assert.equal(list.body.workflows.find((w) => w.id === 'legacy-flow').canEdit, false);

    const refusals = [
      ['PUT', '/api/workflows/legacy-flow', graph({ id: 'legacy-flow', name: 'Edited' })],
      ['POST', '/api/workflows', graph({ id: 'new-flow' })],
      ['DELETE', '/api/workflows/legacy-flow', null],
      ['POST', '/api/workflows/legacy-flow/duplicate', { name: 'Copy' }],
      ['POST', '/api/workflows/reset', {}],
      ['POST', '/api/workflows/import', { workflows: [graph({ id: 'imported-flow' })] }],
      ['PUT', '/api/workflows/agents/coding', { name: 'Rewritten coder', category: 'Coding', backend: 'substrate' }],
    ];
    for (const [method, path, body] of refusals) {
      const res = await call(url, method, path, body ? { body } : {});
      assert.equal(res.status, 403, `${method} ${path} answered ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'workflow_locked', `${method} ${path}`);
    }
    assert.equal(wfStore.getWorkflow('legacy-flow').name, 'Legacy', 'the graph is byte-identical after the refusals');
    assert.equal(wfStore.getWorkflow('new-flow'), null);
    assert.equal(wfStore.getWorkflow('imported-flow'), null);

    // Publishing a node is not a workflow edit: the lane still runs, and the
    // operator still has to be able to place it.
    const publish = await call(url, 'POST', `/api/workflows/${LANE}/nodes/code/publish`);
    assert.equal(publish.status, 200);

    // ...and materializing the lane places this project's own CRs in its namespace.
    const done = await call(url, 'POST', `/api/workflows/${LANE}/materialize`);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.ok, true);
    assert.equal(done.body.graphId, LANE);
    assert.equal(client.applied.some((doc) => doc.kind === 'Harness'), true);
    const binding = wfStore.getWorkflowBinding('proj-default');
    assert.equal(binding.locked, true, 'the row remembers the org verdict');
    assert.equal(binding.workflowId, LANE);
    assert.ok(binding.namespace);
    assert.equal(wfStore.getWorkflow('full-lifecycle'), null, 'no per-project copy of the graph was written');

    // What the read now tells the designer, in the same row: the canvas can say which
    // objects the namespace holds apart from which ones it is drawing.
    const placed = await call(url, 'GET', '/api/workflows');
    assert.equal(placed.body.namespace, binding.namespace);
    assert.equal(placed.body.materializedAt, binding.materializedAt);
    assert.ok(placed.body.crs.length, 'the materialized set reads back');
    assert.equal(placed.body.crs.every((row) => row.kind && row.name), true);
    const rowKeys = new Set(placed.body.crs.flatMap((row) => Object.keys(row)));
    for (const forbidden of ['apikey', 'token', 'secret', 'kubeconfig', 'password']) {
      assert.equal([...rowKeys].some((key) => key.toLowerCase().includes(forbidden)), false,
        `a placement row must stay names and hashes, and carries ${forbidden}`);
    }
  } finally { server.close(); }
});

test('materialize reports an unconfigured cluster instead of guessing', async () => {
  const { app } = buildApp({ context: { organizationId: 'org-1', projectId: 'proj-x' } });
  const { server, url } = await start(app);
  try {
    await call(url, 'POST', '/api/workflows', { body: graph({ id: 'unplaced-flow' }) });
    const res = await call(url, 'POST', '/api/workflows/unplaced-flow/materialize');
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'kagent_not_configured');
    const runtime = await call(url, 'POST', '/api/workflows/runtime/ensure');
    assert.equal(runtime.status, 503);
  } finally { server.close(); }
});

test('platform lanes are authored by a global admin only', async () => {
  globalStore.seedGlobalWorkflows({ force: true });
  const { app, state } = buildApp();
  const { server, url } = await start(app);
  try {
    const lane = globalStore.getGlobalWorkflow(LANE);
    const denied = await call(url, 'PUT', `/api/workflows/global/${LANE}`, { body: lane });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'access_denied');

    state.identity = IDENTITIES.admin;
    const written = await call(url, 'PUT', `/api/workflows/global/${LANE}`, {
      body: { ...lane, name: 'Full lifecycle - Ideation to Deploy', revision: lane.revision },
      headers: { 'if-match': String(lane.revision) },
    });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    assert.equal(written.body.locked, true, 'a global write cannot unlock the lane');
    assert.equal(written.body.scope, 'global');

    // The examples list stays disjoint from the platform ids, or a tenant seed
    // would shadow the shared lane by id.
    const clash = await call(url, 'PUT', '/api/workflows/defaults/workflows', {
      body: { value: [lane] },
    });
    assert.equal(clash.status, 400);
    assert.match(clash.body.error, /platform workflow ids/);
  } finally { server.close(); }
});

test('an anonymous caller gets the one Games demo card and nothing else', async () => {
  const express = require('express');
  const { publicWorkflowsHandler } = require('./workflows');
  const cardStore = require('@software-factory/shared-core/workflow/cards');
  const demo = require('@software-factory/shared-core/workflow/demo');
  const defaults = require('@software-factory/shared-core/workflow-defaults');
  // Seed a REAL gallery: the anonymous surface is code-built, so none of these
  // cards may reach public traffic no matter what an admin writes.
  core.writeLegacyStore({ ...core.normalizeStore({}), workflowCards: [], workflowCardsSeededAt: null });
  cardStore.seedWorkflowCards();
  cardStore.putCard({ ...cardStore.listCards()[0], id: 'card-secret', workflowType: 'other-type' });
  const app = express();
  const state = { auth: { authenticated: false, mode: 'firebase', role: 'public', user: null } };
  app.use((req, _res, next) => { req.auth = state.auth; next(); });
  app.get('/api/workflows', publicWorkflowsHandler);
  app.use('/api/workflows', (_req, res) => res.status(401).json({ error: 'Authentication required' }));
  const { server, url } = await start(app);
  try {
    const res = await call(url, 'GET', '/api/workflows');
    assert.equal(res.status, 200);
    assert.equal(res.body.readOnly, true);
    assert.equal(res.body.scope, 'demo');
    assert.equal(res.body.namespace, 'demo');
    assert.deepEqual(res.body.workflows.map((wf) => wf.id), [demo.GAMES_CARD_ID]);
    assert.deepEqual(res.body.cards.map((card) => card.id), [demo.GAMES_CARD_ID]);
    assert.equal(res.body.workflows.some((wf) => wf.id === LANE), false, 'the full-lifecycle lane is not an anonymous default');
    assert.equal(res.body.workflows.some((wf) => wf.id === 'card-secret'), false, 'stored gallery cards never reach the surface');
    const node = res.body.workflows[0].nodes[0];
    assert.equal(node.harness, 'deepagent', 'the card describes the harness the demo actually runs on');
    assert.equal(node.backend, 'substrate');
    assert.equal(res.body.workflows[0].canEdit, false);
    assert.deepEqual(res.body.agents.map((profile) => profile.id), ['games-archagentix']);
    assert.equal(res.body.agents[0].systemPrompt, defaults.GAMES_SYSTEM_PROMPT);
    assert.equal(res.body.demoChoices.length, 4);
    assert.equal(res.body.demoChoices.every((choice) => choice.prompt === undefined), true, 'choice prompts stay server-side');
    assert.equal(res.body.canAdminDefaults, false);

    state.auth = IDENTITIES.builder;
    assert.equal((await call(url, 'GET', '/api/workflows')).status, 401, 'a signed-in caller reaches the tenant router');
  } finally { server.close(); }
});

// Authoring the anonymous gallery is platform-admin only: the same collection
// public traffic reads, so a non-admin write would be an unauthenticated
// content-injection path.
test('gallery card authoring is admin-only and revision-checked', async () => {
  const cardStore = require('@software-factory/shared-core/workflow/cards');
  core.writeLegacyStore({ ...core.normalizeStore({}), workflowCards: [], workflowCardsSeededAt: null });
  const cardBody = {
    title: 'Gateway card',
    summary: 'Route-written gallery entry.',
    workflowType: 'default-adlc',
    node: { id: 'planning', kind: 'agent', refId: 'planning', name: 'Planner', x: 0, y: 0, backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic' },
    router: { mode: 'default' },
    implementation: { objective: 'Plan.', steps: [], acceptanceCriteria: [] },
  };
  for (const [identity, label] of [[IDENTITIES.builder, 'builder'], [IDENTITIES.admin, 'admin']]) {
    const { app, state } = buildApp({ identity });
    const { server, url } = await start(app);
    try {
      const rejected = await call(url, 'PUT', '/api/workflows/cards/card-gateway', { body: cardBody });
      assert.equal(rejected.status, label === 'admin' ? 200 : 403, `${label} PUT /cards`);

      if (label === 'admin') {
        assert.equal(rejected.body.revision, 1);
        const stale = await call(url, 'PUT', '/api/workflows/cards/card-gateway', { body: cardBody, headers: { 'if-match': '0' } });
        assert.equal(stale.status, 409);
        assert.equal(stale.body.card.revision, 1);
        const invalid = await call(url, 'PUT', '/api/workflows/cards/card-bad', { body: { ...cardBody, node: { ...cardBody.node, kind: 'approval' } } });
        assert.equal(invalid.status, 400);
        const removed = await call(url, 'DELETE', '/api/workflows/cards/card-gateway');
        assert.equal(removed.status, 200);
        assert.equal(removed.body.removed, true);
        assert.equal(cardStore.getCard('card-gateway'), null);
      } else {
        const del = await call(url, 'DELETE', '/api/workflows/cards/card-gateway');
        assert.equal(del.status, 403, 'non-admin DELETE /cards');
      }
    } finally { server.close(); }
  }
});

// The picker reads through the project's merged view, the same seam publish and
// materialize use. Two consequences worth pinning: the default project is locked
// for writes and still gets a full agent list, and a platform-lane id resolves
// here instead of 404-ing the way a tenant-only read would.
test('a project locked to the shared lane still gets its chat agents', async () => {
  globalStore.seedGlobalWorkflows({ force: true });
  const ORG = { organizationId: 'org-locked-lane' };

  // Draw the graph from a project that may write, so the read below is testing the
  // picker and not the lock.
  const author = buildApp({ identity: IDENTITIES.admin, context: { ...ORG, projectId: 'proj-open', isDefaultProject: false } });
  const authorServer = await start(author.app);
  try {
    await call(authorServer.url, 'GET', '/api/workflows');
    const saved = await call(authorServer.url, 'POST', '/api/workflows', { body: pickable(95, 'pick-lane') });
    assert.equal(saved.status, 201);
  } finally { authorServer.server.close(); }

  const { app, state } = buildApp({
    identity: IDENTITIES.admin,
    context: { ...ORG, projectId: 'proj-default', isDefaultProject: true },
  });
  const { server, url } = await start(app);
  try {
    const refused = await call(url, 'POST', '/api/workflows', { body: pickable(95, 'pick-other') });
    assert.equal(refused.status, 403, 'the default project may not write — even as an admin');
    assert.equal(refused.body.code, 'workflow_locked');

    state.identity = IDENTITIES.builder;
    // Explicit, because an earlier test in this file moves uid-builder to 'sre' and
    // the persona record is the same durable row a real tenant would keep.
    await call(url, 'PUT', '/api/workflows/me/persona', { body: { persona: 'builder' } });
    const collection = await call(url, 'GET', '/api/workflows/chat-agents');
    assert.equal(collection.status, 200, 'the lock refuses writes, not reads');
    const mine = collection.body.workflows.find((w) => w.id === 'pick-lane');
    assert.deepEqual(mine.agents.map((a) => a.nodeId), ['s1', 's2'], 'so the graph drawn next door is still listed here');
    const laneRow = collection.body.workflows.find((w) => w.id === LANE);
    assert.ok(laneRow, 'the lane contributes even while it offers no chat node: intent coverage reads the whole agent list');
    assert.deepEqual([laneRow.agents, laneRow.excluded], [[], []], 'the picker itself stays empty for an offering-free graph');
    assert.ok(Object.keys(laneRow.intents).length, 'but its un-offered stages still position and gate the composer suggestions');

    const lane = await call(url, 'GET', `/api/workflows/${LANE}/chat-agents`);
    assert.equal(lane.status, 200, 'a global lane id resolves through the merged view');
    assert.equal(lane.body.workflowId, LANE);
    assert.deepEqual([lane.body.agents, lane.body.excluded], [[], []]);
  } finally { server.close(); }
});

/**
 * The canvas's components over the gateway. What is being pinned here is that the
 * read the designer loads from carries them — a graph whose `environment` step
 * names a context nobody can list is a dropdown with a hole in it — and that the
 * two refusals a component can earn (still referenced, locked lane) come back with
 * the status the browser already knows how to show.
 */
test('context profiles ride the merged read and answer 400 or 403 when they must', async () => {
  const context = { organizationId: 'org-ctx', projectId: 'proj-ctx', isDefaultProject: false };
  const { app } = buildApp({ context });
  const { server, url } = await start(app);
  try {
    const opened = await call(url, 'GET', '/api/workflows');
    assert.deepEqual(opened.body.contexts, [], 'a tenant that authored nothing reads no contexts');

    const created = await call(url, 'PUT', '/api/workflows/contexts/payments', {
      body: { name: 'Payments service', description: 'monorepo plus the billing schema' },
    });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, {
      id: 'payments', name: 'Payments service', description: 'monorepo plus the billing schema',
      custom: true, schemaVersion: 2, updatedBy: 'build@t.test', updatedAt: created.body.updatedAt,
    });

    const listed = await call(url, 'GET', '/api/workflows/contexts');
    assert.deepEqual(listed.body.contexts.map((row) => row.id), ['payments']);
    assert.equal((await call(url, 'GET', '/api/workflows')).body.contexts.length, 1, 'the designer read carries them too');

    const refused = await call(url, 'PUT', '/api/workflows/contexts/bad', { body: { name: '<img src=x onerror=alert(1)>' } });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /secrets, HTML, or executable code/);

    await call(url, 'PUT', '/api/workflows/env-flow', {
      body: {
        id: 'env-flow', name: 'Env flow',
        nodes: [{ id: 'e1', kind: 'environment', refId: 'payments', name: 'Payments', x: 0, y: 0 }],
        edges: [],
      },
    });
    const inUse = await call(url, 'DELETE', '/api/workflows/contexts/payments');
    assert.equal(inUse.status, 400, 'a step still names it');
    assert.match(inUse.body.error, /used by workflow\(s\): env-flow/);

    wfStore.putWorkflowBinding('proj-ctx', { workflowId: 'env-flow', locked: true });
    const locked = await call(url, 'PUT', '/api/workflows/contexts/payments', { body: { name: 'Rewritten' } });
    assert.equal(locked.status, 403);
    assert.equal(locked.body.code, 'workflow_locked');
    const fresh = await call(url, 'PUT', '/api/workflows/contexts/sandbox', { body: { name: 'Sandbox' } });
    assert.equal(fresh.status, 200, 'a locked project can still add a component the lane does not name');

    assert.equal((await call(url, 'DELETE', '/api/workflows/contexts/sandbox')).status, 200);
    assert.equal((await call(url, 'DELETE', '/api/workflows/contexts/gone')).status, 400);
  } finally { server.close(); }
});

test('cr-preview answers with document bodies and applies nothing', async () => {
  const client = fakeKagentClient();
  const { app } = buildApp({
    kagentAdapter: client,
    context: { organizationId: 'org-1', projectId: 'proj-preview', isDefaultProject: false },
  });
  const { server, url } = await start(app);
  try {
    // A gate, an approval and an environment node share the canvas with one agent:
    // only the agent may produce a Harness/ModelConfig pair, because
    // renderWorkflowCrs pre-filters and renderRuntimeCrss does not.
    await call(url, 'POST', '/api/workflows', {
      body: graph({
        id: 'preview-flow',
        nodes: [
          { id: 'g1', kind: 'gate', name: 'Gate', x: 0, y: 0 },
          { id: 'a1', kind: 'approval', name: 'Approve', x: 0, y: 0 },
          { id: 'e1', kind: 'environment', refId: 'sandbox', name: 'Env', x: 0, y: 0 },
          { id: 'n1', kind: 'agent', refId: 'coding', name: 'Coding', x: 0, y: 0, backend: 'kagent', harness: 'codex', systemPrompt: 'Ship it.' },
        ],
      }),
    });
    const preview = await call(url, 'POST', '/api/workflows/preview-flow/cr-preview', { body: {} });
    assert.equal(preview.status, 200);
    assert.equal(client.applied.length, 0, 'a preview that writes is a materialize with extra steps');
    assert.equal(preview.body.ok, true, JSON.stringify(preview.body.issues));
    assert.equal(preview.body.apiVersion, 'api.kagent.dev/v1alpha3');

    // Preflight answers the same question in names; this is the half it cannot.
    const agent = preview.body.agents[0];
    assert.equal(agent.node, 'n1');
    assert.deepEqual(agent.documents.map((doc) => doc.kind), ['Agent']);
    assert.match(agent.documents[0].yaml, /^# Agent: p[0-9a-f]{8}-preview-flow-n1\n/);
    assert.match(agent.documents[0].yaml, /^kind: Agent$/m);
    assert.deepEqual(preview.body.runtime.map((doc) => doc.kind), ['Harness', 'ModelConfig'], 'exactly one pair, for the one node that has one');
    assert.deepEqual(preview.body.harnessEngines, [{ harness: 'codex', engine: 'codex', mapped: true }]);

    // Nothing was ever materialized for this project, so every node is new.
    assert.deepEqual(preview.body.drift.map((row) => row.state), ['new']);

    const missing = await call(url, 'POST', '/api/workflows/no-such-lane/cr-preview', { body: {} });
    assert.equal(missing.status, 404);
  } finally { server.close(); }
});

test('a harness template previews the CRs it would really produce', async () => {
  const client = fakeKagentClient();
  const { app } = buildApp({
    kagentAdapter: client,
    context: { organizationId: 'org-1', projectId: 'proj-template', isDefaultProject: false },
  });
  const { server, url } = await start(app);
  try {
    const codex = await call(url, 'GET', '/api/workflows/harness-templates/codex-sarvam/cr-preview');
    assert.equal(codex.status, 200);
    assert.equal(client.applied.length, 0, 'a preview that writes is a materialize with extra steps');
    assert.equal(codex.body.template.id, 'codex-sarvam');
    assert.equal(codex.body.template.sovereign, 'india');
    assert.equal(codex.body.template.materializable, true);
    assert.deepEqual(codex.body.drift, [], 'a hypothetical graph has no binding to drift against');
    assert.ok(codex.body.issues.some((row) => row.code === 'driftNotCompared'));
    // The bodies are what the renderer produces, and the divergence from what the
    // template declares is reported rather than papered over.
    const modelConfig = codex.body.runtime.find((doc) => doc.kind === 'ModelConfig');
    assert.match(modelConfig.yaml, /^\s+model: 'sarvam-105b'$/m);
    assert.equal(/apiFormat/.test(modelConfig.yaml), false);
    assert.deepEqual(
      codex.body.issues.filter((row) => row.level === 'error').map((row) => row.code).sort(),
      ['apiFormatNotRendered', 'egressPolicyNotRendered', 'modelSecretMismatch'],
    );
    assert.equal(codex.body.ok, false, 'the template renders a ModelConfig codex would reject, and the preview says so');

    // A template that composes no CR must say so instead of fabricating an Agent.
    const openspec = await call(url, 'GET', '/api/workflows/harness-templates/openspec/cr-preview');
    assert.equal(openspec.status, 200);
    assert.equal(openspec.body.ok, true, JSON.stringify(openspec.body.issues));
    assert.deepEqual(openspec.body.runtime, []);
    assert.deepEqual(openspec.body.agents, []);
    assert.equal(openspec.body.template.materializable, false);
    assert.deepEqual(openspec.body.template.crKinds, []);
    assert.ok(openspec.body.issues.some((row) => row.code === 'noKagentCr'));

    const unknown = await call(url, 'GET', '/api/workflows/harness-templates/not-a-template/cr-preview');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, 'template_not_found');

    // GET, and only GET: the mount turns the method into the permission level
    // (packages/shared-core/src/authz.js requiredLevel), so a POST here would 403
    // the workspace:read member this preview exists for. The namespace and
    // WorkerPool the panel can name are query parameters for the same reason.
    const post = await call(url, 'POST', '/api/workflows/harness-templates/codex/cr-preview', { body: {} });
    assert.equal(post.status, 404, 'the write-shaped route is gone rather than shadowed by the read one');
    const scoped = await call(url, 'GET', '/api/workflows/harness-templates/claude-code/cr-preview?namespace=fleet-tenant-a&workerPool=kagent-default');
    assert.equal(scoped.status, 200);
    assert.equal(scoped.body.namespace, 'fleet-tenant-a');
    assert.ok(scoped.body.runtime.some((doc) => doc.yaml.includes('kagent-default')), 'the named WorkerPool reaches the Harness body');

    // The preview reports the names it actually rendered with, because the harness page prints them
    // in the header of a downloaded bundle. An echo of the query string would be circular: a value
    // cleanContextId drops never reaches the body, and a page that stamped its own guess would name
    // a pool the operator may have overridden server-side.
    assert.equal(scoped.body.workerPool, 'kagent-default');
    assert.match(scoped.body.snapshotLocation, /^s3:\/\//);
    const unscoped = await call(url, 'GET', '/api/workflows/harness-templates/claude-code/cr-preview');
    assert.equal(unscoped.body.workerPool, 'kagent-default', 'an unset pool reports the default it used');
    const malformed = await call(url, 'GET', '/api/workflows/harness-templates/claude-code/cr-preview?workerPool=not%20a%20name');
    assert.equal(malformed.status, 200);
    assert.equal(malformed.body.workerPool, 'kagent-default', 'a rejected pool name is not echoed as if it had been applied');
    assert.ok(malformed.body.runtime.some((doc) => doc.yaml.includes('kagent-default')));
  } finally { server.close(); }
});
