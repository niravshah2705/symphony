'use strict';

// Isolate the store on a throwaway data dir BEFORE requiring it: the backend is
// bound at module load from CONFIG (file backend + SOFTWARE_FACTORY_DATA_DIR).
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-global-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../store.js');
const globalStore = require('./global-store.js');
const defaults = require('../workflow-defaults.js');

const inOrg = (organizationId, fn) => core.runWithWorkspaceContext({ organizationId }, fn);

function resetLegacy() {
  core.writeLegacyStore({ ...core.normalizeStore({}), globalWorkflows: [], globalWorkflowsSeededAt: null });
}

test('the seed writes the canonical lane once and never resurrects a deletion', () => {
  resetLegacy();
  const first = globalStore.seedGlobalWorkflows();
  assert.equal(first.seeded, true);
  assert.equal(first.workflows, 1);
  assert.equal(globalStore.getGlobalWorkflow('full-lifecycle').name, 'Full lifecycle - Ideation to Deploy');

  // Second boot: the marker says this deployment has already seeded.
  const second = globalStore.seedGlobalWorkflows();
  assert.equal(second.seeded, false);
  assert.equal(globalStore.listGlobalWorkflows().length, 1);

  // An operator who deleted the lane is not overruled by the next restart —
  // the same rule `seedTenantFromDefaults` applies to a tenant's graphs.
  core.writeLegacyStore({ ...core.readLegacyStore(), globalWorkflows: [] });
  assert.deepEqual(globalStore.listGlobalWorkflows(), []);
  assert.equal(globalStore.seedGlobalWorkflows().seeded, false);
  assert.deepEqual(globalStore.listGlobalWorkflows(), []);
});

test('a global graph is locked at rest even if the stored document says otherwise', () => {
  resetLegacy();
  core.writeLegacyStore({
    ...core.readLegacyStore(),
    globalWorkflows: [{
      id: 'full-lifecycle',
      name: 'Hand-edited lane',
      nodes: defaults.cloneDefaults().globalWorkflows[0].nodes,
      edges: [],
      locked: false,
      scope: 'tenant',
    }],
  });
  const wf = globalStore.getGlobalWorkflow('full-lifecycle');
  assert.equal(wf.locked, true, 'the shared lane cannot be unlocked from the console');
  assert.equal(wf.scope, 'global');
});

test('an unreadable stored graph is skipped instead of served to every tenant', () => {
  resetLegacy();
  core.writeLegacyStore({
    ...core.readLegacyStore(),
    globalWorkflows: [
      { id: 'full-lifecycle', name: 'Good', nodes: [], edges: [] },
      { id: '', name: 'No id' },
      'not-an-object',
    ],
  });
  assert.deepEqual(globalStore.listGlobalWorkflows().map((wf) => wf.id), ['full-lifecycle']);
});

test('putGlobalWorkflow validates, stamps the actor, bumps revision, and conflicts on a stale write', () => {
  resetLegacy();
  const graph = defaults.cloneDefaults().globalWorkflows[0];

  assert.equal(globalStore.putGlobalWorkflow({ id: '', name: '' }).error !== undefined, true);

  const created = globalStore.putGlobalWorkflow({ ...graph, locked: false }, { actor: 'platform@t.test' });
  assert.equal(created.ok, true);
  assert.equal(created.workflow.revision, 1);
  assert.equal(created.workflow.locked, true, 'the write path asserts the lock rather than trusting the body');
  assert.equal(created.workflow.scope, 'global');
  assert.equal(created.workflow.updatedBy, 'platform@t.test');

  const stale = globalStore.putGlobalWorkflow(graph, { expectedRevision: 0, actor: 'other@t.test' });
  assert.equal(stale.conflict, true);
  assert.equal(stale.workflow.revision, 1);

  const updated = globalStore.putGlobalWorkflow({ ...graph, name: 'Renamed lane' }, { expectedRevision: 1, actor: 'other@t.test' });
  assert.equal(updated.ok, true);
  assert.equal(updated.workflow.revision, 2);
  assert.equal(updated.workflow.name, 'Renamed lane');
});

test('globals never leak into a tenant collection: a tenant reads its own graphs only', () => {
  resetLegacy();
  globalStore.seedGlobalWorkflows();
  inOrg('org_global_isolation', () => {
    core.writeStore({ ...core.readStore(), workflows: [{ id: 'tenant-only', name: 'Mine', nodes: [], edges: [] }] });
    const stored = core.readStore();
    assert.deepEqual(stored.workflows.map((wf) => wf.id), ['tenant-only']);
    assert.equal(stored.globalWorkflows.length, 0, 'the tenant root must never hold the global copy');
  });
});

test('isGlobalWorkflowId reserves the canonical id against tenant writes', () => {
  resetLegacy();
  globalStore.seedGlobalWorkflows();
  assert.equal(globalStore.isGlobalWorkflowId('full-lifecycle'), true);
  assert.equal(globalStore.isGlobalWorkflowId('default-adlc'), false);
  assert.equal(globalStore.isGlobalWorkflowId(''), false);
});
