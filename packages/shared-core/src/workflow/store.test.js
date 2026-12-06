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
const globalStore = require('./global-store.js');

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

test('chat rows carry the intent mapping and the waterfall sequence', () => {
  inOrg('chat-seq', () => {
    wf.seedTenantFromDefaults();
    const graph = CHAT_GRAPH();
    // a6 listed before a2 so the rank can only come from the edges, not the array.
    graph.nodes = [graph.nodes[0], graph.nodes[1], graph.nodes[3], graph.nodes[2], graph.nodes[4], graph.nodes[5], graph.nodes[6]];
    const { agents, excluded, intents } = wf.chatAgentsForWorkflow(wf.putWorkflow(graph).workflow, { persona: 'builder' });
    const row = (nodeId) => [...agents, ...excluded].find((agent) => agent.nodeId === nodeId);
    assert.equal(row('a1').sequence, 0, 'a source node starts the waterfall');
    assert.equal(row('a2').sequence, 1, 'one hop past the gate');
    assert.equal(row('a6').sequence, 2, 'two hops past the gate, regardless of node-array order');
    assert.ok(row('a1').intents.includes('implementation'), 'the Coding profile serves the implementation intent');
    assert.ok(row('a3').intents.includes('business'), 'the Launch profile serves the business intent');
    assert.deepEqual(row('a5').intents, [], 'a missing profile resolves to Custom, which serves no intent');
    assert.ok(excluded.every((agent) => Array.isArray(agent.intents)), 'excluded rows carry the same shape, reason included');
    assert.equal(row('a3').reason, 'persona_denied', 'the server wording survives the new fields');
    assert.equal(intents.business.blocked, true, 'the only business stage is persona-denied for the builder');
    assert.equal(intents.business.reason, 'persona_denied');
    assert.equal(intents.implementation.blocked, false, 'the un-offered Review node (rank 0, allowed) keeps implementation reachable');
    assert.ok(!('knowledge' in intents) && !('troubleshooting' in intents), 'the project agent list claims these intents at no stage');
  });
});

test('intent coverage reads the whole agent list, even with nothing offered in chat', () => {
  inOrg('chat-intent-only', () => {
    wf.seedTenantFromDefaults();
    const graph = { id: 'no-chat', name: 'No chat', nodes: [{ id: 'x1', kind: 'agent', refId: 'research', name: 'Research' }], edges: [] };
    const { agents, excluded, intents } = wf.chatAgentsForWorkflow(wf.putWorkflow(graph).workflow, { persona: 'builder' });
    assert.equal(agents.length, 0, 'the picker stays silent about un-offered nodes…');
    assert.equal(excluded.length, 0, '…and reports no exclusions for them…');
    assert.equal(intents.knowledge.blocked, true, '…but the waterfall coverage still counts the node: Builder is not granted Research');
    assert.equal(intents.knowledge.reason, 'persona_denied');
    assert.equal(intents.knowledge.sequence, 0);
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

// ------------------------------------------------- global read-through + bindings

const LANE = 'full-lifecycle';

/** A tenant that has the platform lane seeded globally and one ordinary graph of its own. */
function prepared(orgId, projectId) {
  return (fn) => inOrg(orgId, () => {
    globalStore.seedGlobalWorkflows({ force: true });
    wf.putWorkflow({ id: 'team-flow', name: 'Team flow', nodes: [{ id: 'a', kind: 'agent', refId: 'coding', name: 'A', x: 0, y: 0 }], edges: [] });
    return fn(projectId);
  });
}

test('the platform lane reads as if it were stored in the project', () => {
  prepared('merged-org', 'proj-1')((projectId) => {
    wf.ensureDefaultProjectBinding(projectId);
    const merged = wf.listWorkflowsMerged({ projectId });
    const lane = merged.find((graph) => graph.id === LANE);
    assert.ok(lane, 'the global graph appears without being copied into the tenant root');
    assert.equal(lane.scope, 'global');
    assert.equal(lane.locked, true);
    assert.equal(lane.canEdit, false);
    assert.deepEqual(lane.nodes.map((node) => node.id), ['analyze', 'plan', 'code', 'deploy', 'observe']);
    assert.deepEqual(merged.find((graph) => graph.id === 'team-flow').nodes.map((n) => n.id), ['a'], 'tenant graphs ride along');
    assert.equal(wf.listWorkflows().find((graph) => graph.id === LANE), undefined, 'nothing was written to the tenant collection');

    assert.equal(wf.listWorkflowsMerged({ projectId, scope: 'tenant' }).some((g) => g.id === LANE), false);
    assert.deepEqual(wf.listWorkflowsMerged({ projectId, scope: 'global' }).map((g) => g.id), [LANE]);
  });
});

test('the default project binding is forced onto the locked lane', () => {
  prepared('default-binding', 'proj-default')((projectId) => {
    const binding = wf.ensureDefaultProjectBinding(projectId);
    assert.equal(binding.workflowId, LANE);
    assert.equal(binding.source, 'global');
    assert.equal(binding.locked, true);

    // The unlock attempts, from the same API that created the record.
    const escaped = wf.putWorkflowBinding(projectId, { workflowId: 'team-flow', locked: false }, { isDefaultProject: true });
    assert.equal(escaped.binding.workflowId, LANE, 'a default project cannot re-point its binding at a copy');
    assert.equal(escaped.binding.locked, true, 'nor clear the lock');

    assert.equal(wf.ensureDefaultProjectBinding(projectId).updatedAt, escaped.binding.updatedAt, 'an already-locked binding is not rewritten');
  });
});

test('every mutation path refuses a locked project and a platform id', () => {
  prepared('locked-org', 'proj-lock')((projectId) => {
    wf.ensureDefaultProjectBinding(projectId);
    const guard = { projectId };
    const graph = globalStore.getGlobalWorkflow(LANE);

    const edit = wf.putWorkflow(graph, { guard });
    assert.equal(edit.code, 'workflow_reserved_id', 'the shared lane is refused before the project lock is even consulted');
    assert.equal(wf.deleteWorkflow(LANE, { guard }).code, 'workflow_locked');
    assert.equal(wf.deleteWorkflow('team-flow', { guard }).code, 'workflow_locked', 'the locked project keeps its bound copy too');
    assert.equal(wf.putWorkflow({ ...graph, id: 'team-flow' }, { guard }).code, 'workflow_locked', 'overwriting its own graph is refused as well');
    assert.equal(wf.duplicateWorkflow(LANE, { guard }).code, 'workflow_locked', 'forking is the side door the lock has to close');
    assert.equal(wf.resetTenantToDefaults({ guard }).code, 'workflow_locked');
    assert.equal(wf.importV1Workflows([{ id: 'x', name: 'X', nodes: [], edges: [] }], { guard }).code, 'workflow_locked');

    const protectedId = wf.protectedProfileIds(projectId);
    assert.ok(protectedId.has('coding'), 'the lane renders from these profiles');
    assert.equal(wf.upsertAgentProfile({ id: 'coding', name: 'Rewritten', category: 'Coding' }, { projectId }).code, 'workflow_locked');
    assert.equal(wf.upsertAgentProfile({ id: 'team-coding', name: 'Team coder', category: 'Coding' }, { projectId }).ok, true, 'a new profile is still the customization path');

    // A new project in the same org reads the same lane and may fork it.
    const other = 'proj-new';
    wf.putWorkflowBinding(other, { workflowId: LANE, locked: false });
    assert.equal(wf.duplicateWorkflow(LANE, { guard: { projectId: other } }).ok, true);
    assert.equal(wf.upsertAgentProfile({ id: 'coding', name: 'Rewritten', category: 'Coding' }, { projectId: other }).ok, true);
    assert.equal(wf.deleteWorkflow(LANE, { guard: { projectId: other } }).code, 'workflow_locked', 'read-only stays read-only for everyone');
  });
});

test('an unbound project stores a tenant graph under a fresh id and never on a platform id', () => {
  prepared('reserve-org', 'proj-free')((projectId) => {
    const guard = { projectId };
    const reserved = wf.putWorkflow({ id: LANE, name: 'Mine', nodes: [], edges: [] }, { guard });
    assert.equal(reserved.code, 'workflow_reserved_id', 'even a brand-new project cannot shadow the shared lane');

    const own = wf.putWorkflow({ id: 'team-flow-2', name: 'Team flow 2', nodes: [{ id: 'a', kind: 'agent', refId: 'coding', name: 'A', x: 0, y: 0 }], edges: [] }, { guard });
    assert.equal(own.ok, true);
  });
});

test('an import cannot plant the platform id in an empty tenant', () => {
  inOrg('trojan-org', () => {
    globalStore.seedGlobalWorkflows({ force: true });
    // An import that tries to plant the platform id is refused whole, not partially.
    const imported = wf.importV1Workflows([{ id: LANE, name: 'Trojan', nodes: [], edges: [] }]);
    assert.equal(imported.ok, false);
    assert.match(imported.reason, /platform workflow ids/);
    assert.equal(wf.listWorkflows().length, 0);
  });
});

test('binding overrides rebind a project components without touching the shared graph', () => {
  prepared('override-org', 'proj-override')((projectId) => {
    wf.putWorkflowBinding(projectId, {
      workflowId: LANE,
      locked: false,
      overrides: {
        code: { harness: 'codex', model: 'gpt-5', systemPrompt: 'Use the tenant runbook.', ghost: 'dropped' },
        nonexistent: { harness: 'codex' },
        plan: { harness: 'NOT A LABEL!!' },
      },
    });
    const lane = wf.listWorkflowsMerged({ projectId }).find((graph) => graph.id === LANE);
    assert.equal(lane.nodes.find((n) => n.id === 'code').harness, 'codex');
    assert.equal(lane.nodes.find((n) => n.id === 'code').systemPrompt, 'Use the tenant runbook.');
    assert.equal(lane.nodes.find((n) => n.id === 'code').ghost, undefined, 'whitelisted fields only');
    assert.equal(lane.nodes.find((n) => n.id === 'plan').harness, '', 'a value that cannot name a runtime is dropped');
    assert.equal(lane.nodes.find((n) => n.id === 'nonexistent'), undefined, 'no node is invented by an override');

    const stored = globalStore.getGlobalWorkflow(LANE);
    assert.equal(stored.nodes.find((n) => n.id === 'code').harness, 'claude-code', 'the shared document is untouched');
    assert.equal(Object.keys(wf.getWorkflowBinding(projectId).overrides).includes('nonexistent'), false);
  });
});

test('the org verdict locks a default project before any binding row exists', () => {
  inOrg('verdict-org', () => {
    globalStore.seedGlobalWorkflows({ force: true });
    wf.putWorkflow({ id: 'team-flow', name: 'Team', nodes: [{ id: 'a', kind: 'agent', refId: 'coding', name: 'A', x: 0, y: 0 }], edges: [] });
    const guard = { projectId: 'proj-fresh', isDefaultProject: true };
    assert.equal(wf.getWorkflowBinding('proj-fresh'), null, 'nothing has been written for this project yet');
    assert.equal(wf.deleteWorkflow('team-flow', { guard }).code, 'workflow_locked');
    assert.equal(wf.duplicateWorkflow(LANE, { guard }).code, 'workflow_locked');
    assert.equal(wf.upsertAgentProfile({ id: 'coding', name: 'Rewritten', category: 'Coding' }, { projectId: 'proj-fresh', isDefaultProject: true }).code, 'workflow_locked');

    const merged = wf.listWorkflowsMerged({ projectId: 'proj-fresh', isDefaultProject: true });
    const lane = merged.find((graph) => graph.id === LANE);
    assert.deepEqual(lane.binding, { workflowId: LANE, source: 'global', locked: true });
    assert.equal(merged.find((graph) => graph.id === 'team-flow').locked, true, 'the whole project is locked, not just the lane');

    // The same request without the verdict is an ordinary project.
    assert.equal(wf.duplicateWorkflow(LANE, { guard: { projectId: 'proj-fresh' } }).ok, true);
  });
});

test('bindings are per project and per organization', () => {
  const projectId = 'proj-shared-name';
  inOrg('binding-tenant-a', () => {
    globalStore.seedGlobalWorkflows({ force: true });
    wf.putWorkflowBinding(projectId, { workflowId: LANE, locked: true }, { isDefaultProject: true });
    assert.equal(wf.getWorkflowBinding(projectId).locked, true);
  });
  inOrg('binding-tenant-b', () => {
    assert.equal(wf.getWorkflowBinding(projectId), null, 'a project id from another org is not here');
    wf.seedTenantFromDefaults();
    assert.equal(wf.duplicateWorkflow(LANE, { guard: { projectId } }).ok, true, 'so the second tenant is not locked by the first');
  });
});
