'use strict';

// Isolate the store on a throwaway data dir BEFORE requiring it: the point of
// this file is that the demo surface ignores the store entirely, so the test
// asserts that against a REAL (seeded) gallery rather than an absent one.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-demo-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../store.js');
const demo = require('./demo.js');
const model = require('./model.js');
const cardStore = require('./cards.js');
const defaults = require('../workflow-defaults.js');

function seededGallery() {
  core.writeLegacyStore({
    ...core.normalizeStore({}),
    workflowCards: [], workflowCardsSeededAt: null,
    globalWorkflows: [], globalWorkflowsSeededAt: null,
  });
  cardStore.seedWorkflowCards();
}

test('the demo surface is exactly ONE bespoke Games Archagentix card, deepagent-bound, read-only', () => {
  seededGallery();
  const surface = demo.demoSurface();
  assert.deepEqual(surface.cards.map((card) => card.id), [demo.GAMES_CARD_ID]);
  assert.deepEqual(surface.workflows.map((wf) => wf.id), [demo.GAMES_CARD_ID]);
  assert.equal(surface.workflows.length, 1, 'no gallery card may join the anonymous surface');

  const wf = surface.workflows[0];
  assert.equal(wf.nodes.length, 1);
  const node = wf.nodes[0];
  assert.equal(node.kind, 'agent');
  assert.equal(node.id, 'games');
  assert.equal(node.refId, 'games-archagentix');
  assert.equal(node.backend, 'substrate', 'the card describes the harness the demo actually runs on');
  assert.equal(node.harness, demo.DEMO_HARNESS);
  assert.equal(demo.DEMO_HARNESS, 'deepagent');
  assert.equal(node.chat, true);
  assert.equal(wf.locked, true);
  assert.equal(wf.readOnly, true);
  assert.equal(wf.canEdit, false);
  assert.equal(wf.namespace, 'demo');

  // The palette serves the ONE profile — the same agent the card points at.
  assert.deepEqual(surface.agents.map((profile) => profile.id), ['games-archagentix']);
  assert.equal(surface.agents[0].harness, 'deepagent');
  assert.equal(surface.agents[0].systemPrompt, defaults.GAMES_SYSTEM_PROMPT);

  assert.equal(surface.readOnly, true);
  assert.equal(surface.locked, true);
  assert.equal(surface.namespace, 'demo');
  assert.equal(surface.scope, 'demo');
  assert.equal(surface.canAdminDefaults, false);
  for (const key of ['workflows', 'cards', 'agents', 'demoChoices', 'persona', 'displayName', 'grants', 'personas', 'gateTemplate', 'canAdminDefaults']) {
    assert.ok(key in surface, `demo payload is missing "${key}"`);
  }
});

test('the demo surface is store-independent: a revised or delisted gallery card cannot move it', () => {
  seededGallery();
  const before = demo.demoSurface();
  const first = cardStore.listCards({ workflowType: cardStore.DEFAULT_CARD_WORKFLOW_TYPE, listedOnly: true })[0];
  cardStore.putCard({ ...first, title: 'Renamed step', listed: false }, { expectedRevision: first.revision, actor: 'platform@t.test' });
  const after = demo.demoSurface();
  assert.deepEqual(after.cards, before.cards, 'the stored gallery must not feed the anonymous surface');
  assert.equal(after.cards[0].title, 'Games Archagentix');
});

test('the demo choice table is served with the surface and matches the system prompt', () => {
  const surface = demo.demoSurface();
  const ids = surface.demoChoices.map((choice) => choice.id);
  assert.equal(ids.length, 4);
  for (const id of ids) {
    assert.ok(defaults.GAMES_SYSTEM_PROMPT.includes(id), `GAMES_SYSTEM_PROMPT must name the choice slug ${id}`);
    const choice = surface.demoChoices.find((item) => item.id === id);
    assert.ok(choice.label && choice.description);
    assert.equal(choice.prompt, undefined, 'prompts stay server-side; the surface ships display data only');
  }
});

test('every demo graph still validates: the bespoke card cannot invent an invalid graph', () => {
  seededGallery();
  for (const wf of demo.demoSurface().workflows) {
    const result = model.validateWorkflowGraphV3(wf);
    assert.equal(result.ok, true, result.errors.join('; '));
    assert.equal(result.workflow.nodes.length, wf.nodes.length, 'a node was dropped as invalid');
  }
});

test('building the demo twice is byte-identical, touches no store, and never a tenant root', () => {
  seededGallery();
  const before = JSON.stringify(core.readLegacyStore());
  const first = demo.demoSurface();
  inTenant();
  const beforeTenant = JSON.stringify(core.readStore());
  const second = demo.demoSurface();

  assert.equal(JSON.stringify(second), JSON.stringify(first));
  assert.equal(JSON.stringify(core.readLegacyStore()), before);
  assert.equal(JSON.stringify(core.readStore()), beforeTenant);

  function inTenant() {
    return core.runWithWorkspaceContext({ organizationId: 'org_demo_readonly' }, () => {
      core.writeStore({ ...core.readStore(), workflows: [{ id: 'tenant-secret', name: 'Private', nodes: [], edges: [] }] });
    });
  }
});
