'use strict';

// Isolate the store on a throwaway data dir BEFORE requiring it: demoSurface reads
// the legacy `workflowCards` gallery, so the backend must be a temp file.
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

function emptyGallery() {
  core.writeLegacyStore({
    ...core.normalizeStore({}),
    workflowCards: [], workflowCardsSeededAt: null,
    globalWorkflows: [], globalWorkflowsSeededAt: null,
  });
}

const ADLC_AGENT_IDS = defaults.DEFAULT_ADLC_WORKFLOW.nodes
  .filter((node) => node.kind === 'agent')
  .map((node) => node.id);

test('the demo surface is the default-workflow card gallery, claude-bound, read-only', () => {
  emptyGallery();
  cardStore.seedWorkflowCards();
  const surface = demo.demoSurface();
  assert.deepEqual(surface.workflows.map((wf) => wf.id), ADLC_AGENT_IDS.map((id) => `card-${id}`));
  assert.equal(surface.workflows.some((wf) => wf.id === 'full-lifecycle'), false,
    'the full-lifecycle lane must not appear for anonymous visitors');
  for (const wf of surface.workflows) {
    assert.equal(wf.nodes.length, 1, 'every card renders as a single-harness workflow');
    const node = wf.nodes[0];
    assert.equal(node.kind, 'agent');
    assert.equal(node.backend, 'kagent');
    assert.equal(node.harness, demo.DEMO_HARNESS, `${node.id} must run the claude actor`);
    assert.equal(node.modelFamily, 'anthropic');
    assert.equal(wf.locked, true);
    assert.equal(wf.readOnly, true);
    assert.equal(wf.canEdit, false);
    assert.equal(wf.namespace, 'demo');
  }
  assert.equal(surface.readOnly, true);
  assert.equal(surface.namespace, 'demo');
  assert.equal(surface.canAdminDefaults, false);
  // The gallery list travels with the graphs so the SPA needs one renderer.
  assert.deepEqual(surface.cards.map((card) => card.id), ADLC_AGENT_IDS.map((id) => `card-${id}`));
  for (const key of ['workflows', 'cards', 'agents', 'persona', 'displayName', 'grants', 'personas', 'gateTemplate', 'canAdminDefaults']) {
    assert.ok(key in surface, `demo payload is missing "${key}"`);
  }
});

test('an unseeded gallery falls back to fixture-derived cards, so the demo never goes blank', () => {
  emptyGallery();
  const surface = demo.demoSurface();
  assert.equal(surface.workflows.length, ADLC_AGENT_IDS.length);
  assert.equal(surface.workflows[0].nodes[0].kind, 'agent');
});

test('every demo card graph still normalizes: the claude rewrite cannot invent an invalid graph', () => {
  emptyGallery();
  cardStore.seedWorkflowCards();
  for (const wf of demo.demoSurface().workflows) {
    const result = model.validateWorkflowGraphV3(wf);
    assert.equal(result.ok, true, result.errors.join('; '));
    assert.equal(result.workflow.nodes.length, wf.nodes.length, 'a node was dropped as invalid');
  }
});

test('building the demo touches no store and never a tenant root', () => {
  emptyGallery();
  cardStore.seedWorkflowCards();
  const before = JSON.stringify(core.readLegacyStore());
  inTenant();
  const beforeTenant = JSON.stringify(core.readStore());
  demo.demoSurface();
  assert.equal(JSON.stringify(core.readLegacyStore()), before);
  assert.equal(JSON.stringify(core.readStore()), beforeTenant);

  function inTenant() {
    return core.runWithWorkspaceContext({ organizationId: 'org_demo_readonly' }, () => {
      core.writeStore({ ...core.readStore(), workflows: [{ id: 'tenant-secret', name: 'Private', nodes: [], edges: [] }] });
    });
  }
});

test('a revised or delisted card is what the anonymous surface serves', () => {
  emptyGallery();
  cardStore.seedWorkflowCards();
  const first = cardStore.listCards({ workflowType: cardStore.DEFAULT_CARD_WORKFLOW_TYPE, listedOnly: true })[0];
  cardStore.putCard({ ...first, title: 'Renamed step' }, { expectedRevision: first.revision, actor: 'platform@t.test' });
  const second = cardStore.listCards({ workflowType: cardStore.DEFAULT_CARD_WORKFLOW_TYPE, listedOnly: true })[1];
  cardStore.putCard({ ...second, listed: false }, { expectedRevision: second.revision });

  const surface = demo.demoSurface();
  const served = surface.workflows.find((wf) => wf.id === first.id);
  assert.equal(served.name, 'Renamed step');
  assert.equal(surface.workflows.some((wf) => wf.id === second.id), false, 'a delisted card must leave the anonymous surface');
});
