'use strict';

// Isolate the store on a throwaway data dir BEFORE requiring it (see
// global-store.test.js for the rationale).
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-cards-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../store.js');
const cards = require('./cards.js');
const model = require('./model.js');
const defaults = require('../workflow-defaults.js');

function resetLegacy() {
  core.writeLegacyStore({ ...core.normalizeStore({}), workflowCards: [], workflowCardsSeededAt: null });
}

function agentNode() {
  return {
    id: 'planning', kind: 'agent', refId: 'planning', name: 'Planner Agent',
    description: 'Plans the change.', x: 0, y: 0,
    backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic', taskTier: 'complex',
  };
}

function sampleCard(overrides = {}) {
  return {
    id: 'card-planning',
    title: 'Planning step',
    summary: 'Turn requirements into a plan.',
    workflowType: cards.DEFAULT_CARD_WORKFLOW_TYPE,
    source: { workflowId: 'default-adlc', nodeId: 'planning' },
    node: agentNode(),
    router: { mode: 'default', prompt: '', examples: [] },
    implementation: { objective: 'Produce an execution plan.', steps: ['Read brief'], acceptanceCriteria: ['Plan reviewed'] },
    ...overrides,
  };
}

test('normalizeCard round-trips and rejects anything without id/title/workflowType/agent node', () => {
  const card = cards.normalizeCard(sampleCard());
  assert.ok(card);
  assert.equal(card.id, 'card-planning');
  assert.equal(card.node.kind, 'agent');
  assert.equal(cards.normalizeCard({ ...card, node: { ...card.node, kind: 'approval' } }), null);
  assert.equal(cards.normalizeCard({ ...card, id: '' }), null);
  assert.equal(cards.normalizeCard({ ...card, workflowType: '' }), null);
  assert.equal(cards.normalizeCard(null), null);
});

test('a custom router without a prompt fails validation; default mode drops the prompt', () => {
  const bad = cards.validateCard(sampleCard({ router: { mode: 'custom', prompt: '  ' } }));
  assert.equal(bad.ok, false);
  const ok = cards.validateCard(sampleCard({ router: { mode: 'default', prompt: 'ignored' } }));
  assert.equal(ok.ok, true);
  assert.equal(ok.card.router.prompt, '');
});

test('cardGraph projects a card into a valid schema-v3 single-node workflow', () => {
  const card = cards.normalizeCard(sampleCard());
  const graph = cards.cardGraph(card);
  const result = model.validateWorkflowGraphV3(graph);
  assert.equal(result.ok, true, (result.errors || []).join('; '));
  assert.equal(result.workflow.nodes.length, 1);
  assert.equal(result.workflow.nodes[0].id, 'planning');
  assert.deepEqual(result.workflow.edges, []);
});

test('cardFromGraphNode derives the gallery card from the shipped default workflow', () => {
  const workflow = defaults.DEFAULT_ADLC_WORKFLOW;
  const node = workflow.nodes.find((n) => n.id === 'planning');
  const card = cards.cardFromGraphNode(workflow, node);
  assert.ok(card);
  assert.equal(card.id, 'card-planning');
  assert.equal(card.workflowType, cards.DEFAULT_CARD_WORKFLOW_TYPE);
  assert.deepEqual(card.source, { workflowId: 'default-adlc', nodeId: 'planning' });
  assert.equal(card.node.harness, 'claude-code');
  assert.ok(card.implementation.objective.length > 0, 'the profile purpose seeds the implementation brief');
});

test('the seed writes the default-adlc cards once and never resurrects a deletion', () => {
  resetLegacy();
  const first = cards.seedWorkflowCards();
  assert.equal(first.seeded, true);
  const agentCount = defaults.DEFAULT_ADLC_WORKFLOW.nodes.filter((n) => n.kind === 'agent').length;
  assert.equal(first.cards, agentCount);

  assert.equal(cards.seedWorkflowCards().seeded, false);
  assert.equal(cards.listCards().length, agentCount);

  core.writeLegacyStore({ ...core.readLegacyStore(), workflowCards: [] });
  assert.deepEqual(cards.listCards(), []);
  assert.equal(cards.seedWorkflowCards().seeded, false);
  assert.deepEqual(cards.listCards(), []);
});

test('a broken stored card is skipped on read, not served to anonymous traffic', () => {
  resetLegacy();
  core.writeLegacyStore({
    ...core.readLegacyStore(),
    workflowCards: [
      sampleCard(),
      { id: '', title: 'No id' },
      'not-an-object',
    ],
  });
  assert.deepEqual(cards.listCards().map((c) => c.id), ['card-planning']);
});

test('listCards filters by type and listed flag and orders by order/title', () => {
  resetLegacy();
  cards.putCard(sampleCard({ id: 'card-b', title: 'Bee', order: 2 }));
  cards.putCard(sampleCard({ id: 'card-a', title: 'Aye', order: 1 }));
  cards.putCard(sampleCard({ id: 'card-x', title: 'Hidden', workflowType: 'other-type' }));
  cards.putCard(sampleCard({ id: 'card-u', title: 'Unlisted', listed: false }));
  const anonymous = cards.listCards({ workflowType: cards.DEFAULT_CARD_WORKFLOW_TYPE, listedOnly: true });
  assert.deepEqual(anonymous.map((c) => c.id), ['card-a', 'card-b']);
  assert.equal(cards.listCards({ listedOnly: true }).some((c) => c.id === 'card-x'), true);
});

test('putCard stamps revision/actor, and a stale expectedRevision conflicts', () => {
  resetLegacy();
  const created = cards.putCard(sampleCard(), { actor: 'platform@t.test' });
  assert.equal(created.ok, true);
  assert.equal(created.card.revision, 1);
  assert.equal(created.card.updatedBy, 'platform@t.test');

  const stale = cards.putCard(sampleCard({ title: 'Renamed' }), { expectedRevision: 0, actor: 'other@t.test' });
  assert.equal(stale.conflict, true);
  assert.equal(stale.card.revision, 1);

  const updated = cards.putCard(sampleCard({ title: 'Renamed' }), { expectedRevision: 1, actor: 'other@t.test' });
  assert.equal(updated.ok, true);
  assert.equal(updated.card.revision, 2);
  assert.equal(updated.card.title, 'Renamed');

  assert.equal(cards.deleteCard('card-planning').removed, true);
  assert.equal(cards.getCard('card-planning'), null);
  assert.equal(cards.deleteCard('card-planning').removed, false);
});
