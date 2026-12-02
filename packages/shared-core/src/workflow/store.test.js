'use strict';

// Isolate the store on a throwaway data dir BEFORE requiring it: the backend is
// bound at module load from CONFIG (file backend + SOFTWARE_FACTORY_DATA_DIR). Each test
// runs inside its own organization context so seeding has a fresh tenant to
// reason about, the way the gateway routes every request.
const os = require('node:os');
const fs = require('node:fs');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'wf-seed-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../store.js');
const wf = require('./store.js');

const V1_GRAPH = {
  id: 'v1-legacy', name: 'Legacy flow',
  nodes: [{ id: 'a', kind: 'agent', refId: 'coding', name: 'Code', x: 0, y: 0 }],
  edges: [],
};

const inOrg = (organizationId, fn) => core.runWithWorkspaceContext({ organizationId }, fn);

function putStore(changes) {
  core.writeStore({ ...core.readStore(), ...changes });
}

test('a tenant seeds platform graphs once and stays empty after deleting them all', () => {
  inOrg('seed-once', () => {
    const first = wf.seedTenantFromDefaults();
    assert.equal(first.seeded.workflows, true);
    const ids = wf.listWorkflows().map((workflow) => workflow.id);
    assert.ok(ids.length > 1, 'the platform ships example graphs');

    for (const id of ids) wf.deleteWorkflow(id);
    assert.equal(wf.listWorkflows().length, 0, 'deleting every graph is a state the operator can reach');

    const again = wf.seedTenantFromDefaults();
    assert.equal(again.seeded.workflows, false, 'an emptied collection is a choice, not a missing seed');
    assert.equal(wf.listWorkflows().length, 0, 'the next read must not resurrect what was just deleted');
  });
});

test('a tenant that already had graphs is marked seeded on the first read', () => {
  // Pre-marker installs: the collection is non-empty but nothing records when
  // it started. Stamping on observation is what makes delete-all stick for them.
  inOrg('legacy-tenant', () => {
    putStore({ workflows: [{ id: 'old', name: 'Old', schemaVersion: 2, nodes: [], edges: [] }], workflowGraphsSeededAt: null });
    wf.seedTenantFromDefaults();
    assert.ok(core.readStore().workflowGraphsSeededAt, 'existing graphs count as an initialized collection');

    wf.deleteWorkflow('old');
    wf.seedTenantFromDefaults();
    assert.equal(wf.listWorkflows().length, 0, 'the platform examples do not move back in');
  });
});

test('a migration read leaves an unseeded tenant empty so the v1 import has somewhere to land', () => {
  inOrg('migrate-first', () => {
    const deferred = wf.seedTenantFromDefaults({ seedGraphs: false });
    assert.equal(deferred.seeded.workflows, false, 'deferring must not copy the examples');
    assert.equal(wf.listWorkflows().length, 0, 'the tenant reports its real emptiness to the migrating client');
    assert.equal(core.readStore().workflowGraphsSeededAt, null, 'a deferred read is not an initialization');
    assert.ok(core.readStore().personaGrants.length, 'grants still seed: the read merges the defaults either way');

    const imported = wf.importV1Workflows([V1_GRAPH]);
    assert.equal(imported.ok, true);
    assert.ok(core.readStore().workflowGraphsSeededAt, 'the import is the initialization it replaced');

    wf.deleteWorkflow(imported.workflows[0].id);
    wf.seedTenantFromDefaults();
    assert.equal(wf.listWorkflows().length, 0, 'after migrating, the examples never overwrite the imported graph');
  });
});

test('a seeded tenant refuses the v1 import and keeps its graphs', () => {
  inOrg('migrate-after-seed', () => {
    wf.seedTenantFromDefaults();
    const before = wf.listWorkflows().map((workflow) => workflow.id);
    const imported = wf.importV1Workflows([V1_GRAPH]);
    assert.equal(imported.ok, false);
    assert.equal(imported.skipped, true, 'a two-tab race cannot duplicate the imported graphs');
    assert.deepEqual(wf.listWorkflows().map((workflow) => workflow.id), before);
  });
});

test('a reset re-initializes the tenant and marks the collection seeded', () => {
  inOrg('reset-org', () => {
    putStore({ workflows: [], workflowGraphsSeededAt: null });
    const { workflows } = wf.resetTenantToDefaults({ actor: 'admin@t.test' });
    assert.ok(workflows.length, 'reset restores the platform graphs');
    assert.ok(core.readStore().workflowGraphsSeededAt, 'reset is the initialization this tenant asked for');

    for (const workflow of wf.listWorkflows()) wf.deleteWorkflow(workflow.id);
    wf.seedTenantFromDefaults();
    assert.equal(wf.listWorkflows().length, 0, 'deleting the restored graphs is again a deliberate empty');
  });
});

/**
 * The chat picker is derived, never stored: the same graph the canvas draws is
 * what the agent view lists. These pin the three reasons a node the author
 * offered can still be absent — a persona that was never granted the category,
 * an upstream gate nobody has assessed, and a profile that has since been
 * deleted — plus the one case that must stay open: an agent with no gate
 * upstream is offered on a fresh tenant, otherwise the picker is empty and
 * nothing in the product explains why.
 */
const gateCards = (passRate) => ({
  id: 'gc', title: 'Specs gate',
  cards: [{ id: 'c1', title: 'Readiness', items: ['Acceptance criteria are testable'], threshold: 80, passRate }],
});

const CHAT_GRAPH = () => ({
  id: 'chat-flow', name: 'Chat flow', schemaVersion: 3,
  nodes: [
    { id: 'g1', kind: 'gate', name: 'Specs gate', gateConfig: gateCards(null) },
    { id: 'a1', kind: 'agent', refId: 'coding', name: 'Build', chat: true },
    { id: 'a2', kind: 'agent', refId: 'planning', name: 'Plan', chat: true },
    { id: 'a6', kind: 'agent', refId: 'testing', name: 'Test', chat: true },
    { id: 'a3', kind: 'agent', refId: 'launch', name: 'Launch', chat: true },
    { id: 'a4', kind: 'agent', refId: 'security', name: 'Review' },
    { id: 'a5', kind: 'agent', refId: 'ghost', name: 'Ghost', chat: true },
  ],
  edges: [
    { id: 'e1', source: 'g1', target: 'a2' },
    { id: 'e2', source: 'a2', target: 'a6' },
  ],
});

test('the chat picker lists offered agents, and nothing the author did not offer', () => {
  inOrg('chat-picker', () => {
    wf.seedTenantFromDefaults();
    const saved = wf.putWorkflow(CHAT_GRAPH(), { actor: 'dev@t.test' });
    assert.equal(saved.ok, true, saved.error);
    assert.equal(saved.workflow.schemaVersion, 3, 'a saved graph is labelled with the version that produced it');

    const { agents, excluded } = wf.chatAgentsForWorkflow(saved.workflow, { persona: 'builder' });
    assert.deepEqual(agents.map((agent) => agent.nodeId), ['a1'], 'only the ungated offered agent is pickable');
    assert.equal(agents[0].profileId, 'coding');
    assert.equal(agents[0].crdName, 'chat-flow-a1', 'the runtime identity is derived, not stored');
    assert.deepEqual(excluded.map((row) => [row.nodeId, row.reason]), [
      ['a2', 'gate_unassessed'],
      ['a6', 'gate_unassessed'],
      ['a3', 'persona_denied'],
      ['a5', 'profile_missing'],
    ]);
    assert.ok(!excluded.some((row) => row.nodeId === 'a4'), 'an agent the author did not offer is silent, not an error row');
    assert.match(excluded[0].detail, /not been assessed/);
  });
});

test('a passed gate unlocks every agent downstream of it, transitively', () => {
  inOrg('chat-gate-pass', () => {
    wf.seedTenantFromDefaults();
    const graph = CHAT_GRAPH();
    graph.nodes[0].gateConfig = gateCards(95);
    const { agents, excluded } = wf.chatAgentsForWorkflow(wf.putWorkflow(graph).workflow, { persona: 'builder' });
    assert.deepEqual(agents.map((agent) => agent.nodeId), ['a1', 'a2', 'a6']);
    assert.deepEqual(agents[1].gateIds, ['g1'], 'a two-hop gate still counts as upstream');
    assert.deepEqual(excluded.map((row) => row.reason), ['persona_denied', 'profile_missing']);
  });

  inOrg('chat-gate-fail', () => {
    wf.seedTenantFromDefaults();
    const graph = CHAT_GRAPH();
    graph.nodes[0].gateConfig = gateCards(50);
    const { agents, excluded } = wf.chatAgentsForWorkflow(wf.putWorkflow(graph).workflow, { persona: 'builder' });
    assert.deepEqual(agents.map((agent) => agent.nodeId), ['a1']);
    assert.equal(excluded[0].reason, 'gate_not_passed', 'a scored bar below the threshold is a different answer than no score');
  });

  inOrg('chat-org-admin', () => {
    wf.seedTenantFromDefaults();
    const graph = CHAT_GRAPH();
    graph.nodes[0].gateConfig = gateCards(95);
    const { agents, excluded } = wf.chatAgentsForWorkflow(wf.putWorkflow(graph).workflow, { persona: 'org-admin' });
    assert.deepEqual(agents.map((agent) => agent.nodeId), ['a1', 'a2', 'a6', 'a3'], 'org-admin is the wildcard grant');
    assert.deepEqual(excluded.map((row) => row.reason), ['profile_missing']);
  });
});

test('chatAgentById answers 403, 409 and 404 for the three kinds of no', () => {
  inOrg('chat-by-id', () => {
    wf.seedTenantFromDefaults();
    const graph = wf.putWorkflow(CHAT_GRAPH()).workflow;
    assert.equal(wf.chatAgentById(graph, 'a1', { persona: 'builder' }).ok, true);
    const denied = wf.chatAgentById(graph, 'a3', { persona: 'builder' });
    assert.equal(denied.status, 403, 'a persona denial is an access answer, not a state of the world');
    assert.equal(denied.reason, 'persona_denied');
    assert.equal(wf.chatAgentById(graph, 'a2', { persona: 'builder' }).status, 409);
    assert.equal(wf.chatAgentById(graph, 'a4', { persona: 'builder' }).status, 404, 'an un-offered node is not in this picker at all');
    assert.equal(wf.chatAgentById(graph, 'nope', { persona: 'builder' }).status, 404);
  });
});
