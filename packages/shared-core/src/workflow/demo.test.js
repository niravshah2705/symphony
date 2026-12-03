'use strict';

// Isolate the store on a throwaway data dir BEFORE requiring it: demoSurface reads
// the legacy root to prefer a revised lane, so the backend must be a temp file.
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
const globalStore = require('./global-store.js');
const defaults = require('../workflow-defaults.js');

test('the demo surface is the five-stage lane, bound to the claude actor, read-only', () => {
  const surface = demo.demoSurface();
  assert.equal(surface.workflows.length, 1);
  const wf = surface.workflows[0];
  assert.equal(wf.id, 'full-lifecycle');
  assert.equal(wf.name, 'Full lifecycle - Ideation to Deploy');
  assert.deepEqual(wf.nodes.map((node) => node.id), ['analyze', 'plan', 'code', 'deploy', 'observe']);
  for (const node of wf.nodes) {
    if (node.kind !== 'agent') continue;
    assert.equal(node.backend, 'kagent', `${node.id} must name the kagent backend`);
    assert.equal(node.harness, demo.DEMO_HARNESS, `${node.id} must run the claude actor`);
    assert.equal(node.modelFamily, 'anthropic');
  }
  assert.equal(wf.locked, true);
  assert.equal(wf.readOnly, true);
  assert.equal(wf.canEdit, false);
  assert.equal(wf.namespace, 'demo');
  assert.equal(surface.readOnly, true);
  assert.equal(surface.namespace, 'demo');
  assert.equal(surface.canAdminDefaults, false);
  // Shape parity with GET /api/workflows so the SPA needs one renderer, not two.
  for (const key of ['workflows', 'agents', 'persona', 'displayName', 'grants', 'personas', 'gateTemplate', 'canAdminDefaults']) {
    assert.ok(key in surface, `demo payload is missing "${key}"`);
  }
});

test('every demo node still normalizes: the claude rewrite cannot invent an invalid graph', () => {
  const wf = demo.demoSurface().workflows[0];
  const result = model.validateWorkflowGraphV2(wf);
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.workflow.nodes.length, wf.nodes.length, 'a node was dropped as invalid');
  assert.equal(result.workflow.edges.length, wf.edges.length, 'an edge was dropped as invalid');
});

test('building the demo touches no store', () => {
  core.writeLegacyStore({ ...core.normalizeStore({}), globalWorkflows: [], globalWorkflowsSeededAt: null });
  const before = JSON.stringify(core.readLegacyStore());
  inTenant();
  const beforeTenant = JSON.stringify(core.readStore());
  demo.demoSurface();
  assert.equal(JSON.stringify(core.readLegacyStore()), before);
  assert.equal(JSON.stringify(core.readStore()), beforeTenant);

  function inTenant() {
    return core.runWithWorkspaceContext({ organizationId: 'org_demo_readonly' }, () => {
      core.writeStore({ ...core.readStore(), workflows: [] });
    });
  }
});

test('the demo follows a revised global lane instead of the build-time fixture', () => {
  core.writeLegacyStore({ ...core.normalizeStore({}), globalWorkflows: [], globalWorkflowsSeededAt: null });
  const revised = { ...defaults.cloneDefaults().globalWorkflows[0], name: 'Full lifecycle (revised)' };
  globalStore.putGlobalWorkflow(revised, { actor: 'platform@t.test' });
  const wf = demo.demoSurface().workflows[0];
  assert.equal(wf.name, 'Full lifecycle (revised)');
  assert.equal(wf.locked, true);
});
