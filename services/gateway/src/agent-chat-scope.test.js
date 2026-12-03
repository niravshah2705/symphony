'use strict';

// Isolate the workspace store on a throwaway data dir BEFORE requiring it, the
// same way workflow/store.test.js does: the backend is bound at module load.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-chat-scope-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('@software-factory/shared-core/store');
const wf = require('@software-factory/shared-core/workflow/store');
const { authorizeChatTarget } = require('./agent-chat-scope');

function fakeRes() {
  const out = { status: 200, body: null };
  return {
    out,
    status(code) { out.status = code; return this; },
    json(payload) { out.body = payload; return this; },
  };
}

function decide(body, uid = 'user-1') {
  const req = { auth: { user: { sub: uid } }, body };
  const res = fakeRes();
  const allowed = authorizeChatTarget(req, res);
  return { allowed, req, status: res.out.status, payload: res.out.body };
}

const gate = (passRate) => ({
  id: 'gc', title: 'Specs', cards: [{ id: 'c1', title: 'Readiness', items: ['a'], threshold: 80, passRate }],
});

const GRAPH = () => ({
  id: 'scope-flow', name: 'Scope flow', schemaVersion: 3,
  nodes: [
    { id: 'g1', kind: 'gate', name: 'Specs gate', gateConfig: gate(null) },
    { id: 's1', kind: 'agent', refId: 'coding', name: 'Build', chat: true },
    { id: 's2', kind: 'agent', refId: 'planning', name: 'Plan', chat: true },
    { id: 's3', kind: 'agent', refId: 'launch', name: 'Launch', chat: true },
    { id: 's4', kind: 'agent', refId: 'testing', name: 'Test' },
  ],
  edges: [{ id: 'e1', source: 'g1', target: 's2' }],
});

const inOrg = (organizationId, fn) => core.runWithWorkspaceContext({ organizationId }, fn);

test('an unscoped message passes straight through, and a half-scope is a 400', () => {
  inOrg('scope-passthrough', () => {
    wf.seedTenantFromDefaults();
    assert.equal(decide({ input: 'hello' }).allowed, true, 'the general router is not this module\'s business');
    assert.equal(decide({ input: 'hello', workflowId: 'scope-flow' }).status, 400);
  });
});

test('the gateway refuses what the persona or the gate refuses, and stamps what it allows', () => {
  inOrg('scope-refusals', () => {
    wf.seedTenantFromDefaults();
    wf.putWorkflow(GRAPH());

    const allowed = decide({ input: 'x', workflowId: 'scope-flow', agentId: 's1' });
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.req.body.agent.workflowId, 'scope-flow');
    assert.equal(allowed.req.body.agent.nodeId, 's1');
    assert.equal(allowed.req.body.agent.backend, 'substrate', 'a node with no explicit backend is a substrate step');
    // The ids the browser sent are replaced by the resolved row, so a stale name
    // or a forged profileId cannot reach the agent service.
    assert.equal(allowed.req.body.agent.name, 'Build');

    const gated = decide({ input: 'x', workflowId: 'scope-flow', agentId: 's2' });
    assert.equal(gated.allowed, null);
    assert.equal(gated.status, 409);
    assert.equal(gated.payload.code, 'gate_unassessed');

    const denied = decide({ input: 'x', workflowId: 'scope-flow', agentId: 's3' });
    assert.equal(denied.status, 403, 'a persona denial is an access answer');
    assert.equal(denied.payload.code, 'persona_denied');

    const unoffered = decide({ input: 'x', workflowId: 'scope-flow', agentId: 's4' });
    assert.equal(unoffered.status, 404, 'a node nobody offered is not in this picker at all');

    assert.equal(decide({ input: 'x', workflowId: 'nope', agentId: 's1' }).status, 404);
  });
});

test('a kagent step is offered but honestly refuses the message', () => {
  inOrg('scope-kagent', () => {
    wf.seedTenantFromDefaults();
    const graph = GRAPH();
    graph.nodes[1].backend = 'kagent';
    wf.putWorkflow(graph);
    const result = decide({ input: 'x', workflowId: 'scope-flow', agentId: 's1' });
    assert.equal(result.status, 501);
    assert.equal(result.payload.code, 'runtime_not_bound');
    assert.match(result.payload.error, /kagent/);
  });

  inOrg('scope-substrate', () => {
    wf.seedTenantFromDefaults();
    const graph = GRAPH();
    graph.nodes[1].backend = 'substrate';
    wf.putWorkflow(graph);
    assert.equal(decide({ input: 'x', workflowId: 'scope-flow', agentId: 's1' }).allowed, true);
  });
});

test('an admin persona reaches what a builder cannot', () => {
  inOrg('scope-admin', () => {
    wf.seedTenantFromDefaults();
    wf.putWorkflow(GRAPH());
    wf.setUserPersona('admin-1', 'org-admin', 'Ada');
    assert.equal(decide({ input: 'x', workflowId: 'scope-flow', agentId: 's3' }, 'admin-1').allowed, true);
    assert.equal(decide({ input: 'x', workflowId: 'scope-flow', agentId: 's3' }).status, 403,
      'the persona comes from the verified uid, not from the request');
  });
});
