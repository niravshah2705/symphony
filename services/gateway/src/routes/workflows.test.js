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

const express = require('express');
const { createWorkflowsRouter } = require('./workflows');
const wfStore = require('@software-factory/shared-core/workflow/store');

const IDENTITIES = {
  builder: { authenticated: true, mode: 'firebase', role: 'operator', user: { sub: 'uid-builder', email: 'build@t.test' } },
  designer: { authenticated: true, mode: 'firebase', role: 'viewer', user: { sub: 'uid-designer', email: 'pd@t.test' } },
  admin: { authenticated: true, mode: 'firebase', role: 'admin', user: { sub: 'uid-admin', email: 'admin@t.test' } },
};

function buildApp({ identity = IDENTITIES.builder, kagentAdapter = null, substrateAdapter = null } = {}) {
  const app = express();
  app.use(express.json());
  const state = { identity };
  app.use((req, _res, next) => { req.auth = state.identity; next(); });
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
  const { app } = buildApp();
  const { server, url } = await start(app);
  try {
    const caps = await call(url, 'GET', '/api/workflows/kagent/capabilities');
    assert.equal(caps.status, 200);
    assert.equal(caps.body.enabled, false);
    assert.equal(caps.body.reason, 'kagent_not_configured');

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
    assert.deepEqual(reset.body.workflows.map((w) => w.id).sort(), ['default-adlc', 'default-quickstart']);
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
