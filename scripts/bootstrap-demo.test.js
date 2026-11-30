'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function load() {
  delete require.cache[require.resolve('./bootstrap-demo')];
  return require('./bootstrap-demo');
}

test('--org wins over the pinned environment, and the env pin is the fallback', () => {
  const previous = { fleet: process.env.FLEET_ORG_ID, aifleet: process.env.AIFLEET_ORG_ID };
  process.env.FLEET_ORG_ID = 'org-from-env';
  delete process.env.AIFLEET_ORG_ID;
  try {
    const { resolveOrg, tenantOrgId } = load();
    assert.equal(resolveOrg([]), 'org-from-env');
    assert.equal(tenantOrgId({ FLEET_ORG_ID: 'a', AIFLEET_ORG_ID: 'b' }), 'a');
    assert.equal(tenantOrgId({ AIFLEET_ORG_ID: 'b' }), 'b');
    assert.equal(tenantOrgId({}), null);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('a bare --org refuses instead of silently bootstrapping the default tenant', () => {
  const { resolveOrg } = load();
  assert.throws(() => resolveOrg(['--org']), /--org needs a value/);
});

test('the demo agent is a tenant-owned copy of the template, not the template', () => {
  const { demoAgentRecord, DEMO_AGENT_ID, DEMO_AGENT_NAME, TEMPLATE_ID } = load();
  const { DEFAULT_AGENT_PROFILES } = require('@software-factory/shared-core/workflow-defaults');
  const template = DEFAULT_AGENT_PROFILES.find((p) => p.id === TEMPLATE_ID);
  const record = demoAgentRecord(template);

  // custom:true is what makes it deletable by the tenant; a platform default is not
  // (workflow/store.js:232-247).
  assert.equal(record.id, DEMO_AGENT_ID);
  assert.equal(record.name, DEMO_AGENT_NAME);
  assert.equal(record.custom, true);
  assert.notEqual(record.id, template.id);
  assert.equal(record.systemPrompt, template.systemPrompt, 'the copy must carry the template rules');
  assert.equal(record.harness, 'deepagent');
});

test('the agent drift check ignores store-managed keys and catches a stale prompt', () => {
  const { agentDrift, demoAgentRecord, DEMO_AGENT_ID } = load();
  const { DEFAULT_AGENT_PROFILES } = require('@software-factory/shared-core/workflow-defaults');
  const template = DEFAULT_AGENT_PROFILES.find((p) => p.id === 'beep');
  const desired = demoAgentRecord(template);

  assert.equal(agentDrift(null, desired), true, 'an absent profile is drift');

  // What upsertAgentProfile actually stores: its own whitelist plus timestamps.
  const stored = {
    ...desired,
    schemaVersion: 2,
    model: '',
    kagent: null,
    runtime: '',
    revision: 4,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    updatedBy: 'demo-bootstrap',
  };
  assert.equal(agentDrift(stored, desired), false, 'store-added bookkeeping keys are not drift');

  assert.equal(agentDrift({ ...stored, systemPrompt: 'rewritten by hand' }, desired), true);
  assert.equal(agentDrift({ ...stored, harness: 'codex-sdk' }, desired), true);
});

test('the demo workflow id is the one the defaults ship, so the script cannot fork it', () => {
  const { DEMO_WORKFLOW_ID } = load();
  const { DEFAULT_DEMO_WORKFLOW } = require('@software-factory/shared-core/workflow-defaults');
  assert.equal(DEMO_WORKFLOW_ID, DEFAULT_DEMO_WORKFLOW.id);
  assert.equal(DEMO_WORKFLOW_ID, 'beep-demo');
});
