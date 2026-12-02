'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const defaults = require('./workflow-defaults.js');
const model = require('./workflow/model.js');

test('every default workflow is a valid v2 graph', () => {
  for (const workflow of [defaults.DEFAULT_ADLC_WORKFLOW, defaults.DEFAULT_QUICKSTART_WORKFLOW, defaults.DEFAULT_FULL_LIFECYCLE_WORKFLOW]) {
    const result = model.validateWorkflowGraphV2(workflow);
    assert.equal(result.ok, true, `${workflow.id}: ${result.errors.join('; ')}`);
    assert.equal(result.errors.length, 0);
    const dropped = workflow.nodes.length - result.workflow.nodes.length;
    assert.equal(dropped, 0, `${workflow.id} lost nodes during normalization`);
    const droppedEdges = workflow.edges.length - result.workflow.edges.length;
    assert.equal(droppedEdges, 0, `${workflow.id} lost edges during normalization`);
  }
});

test('the global full-lifecycle lane is the five-stage locked canonical workflow', () => {
  const wf = defaults.DEFAULT_FULL_LIFECYCLE_WORKFLOW;
  assert.equal(wf.id, 'full-lifecycle');
  assert.equal(wf.name, 'Full lifecycle - Ideation to Deploy');
  assert.equal(wf.scope, 'global');
  assert.equal(wf.locked, true);
  assert.deepEqual(wf.nodes.map((node) => node.id), ['analyze', 'plan', 'code', 'deploy', 'observe']);
  assert.deepEqual(wf.nodes.map((node) => node.name), ['Analyze', 'Plan', 'Code', 'Deploy', 'Observe']);
  // Strictly linear: four edges, one per step, so the lane has no branch a tenant
  // could mistake for an optional stage.
  assert.deepEqual(wf.edges.map((edge) => `${edge.source}->${edge.target}`), [
    'analyze->plan', 'plan->code', 'code->deploy', 'deploy->observe',
  ]);
  const profileIds = new Set(defaults.DEFAULT_AGENT_PROFILES.map((profile) => profile.id));
  for (const node of wf.nodes) {
    assert.equal(node.kind, 'agent', `${node.id} must be an agent step`);
    assert.ok(profileIds.has(node.refId), `${node.id} references a profile the platform does not ship`);
    // kagent on every node: the lane is the surface that materializes Agent +
    // AgentTemplate + Harness CRs into the tenant namespace.
    assert.equal(node.backend, 'kagent', `${node.id} is not kagent-backed`);
    assert.ok(model.HARNESS_OPTIONS.includes(node.harness), `${node.id} harness ${node.harness} is not a known runtime`);
    const normalized = model.normalizeKagentSpec(node.kagentSpec);
    assert.equal(normalized.errors.length, 0, `${node.id}: ${normalized.errors.join('; ')}`);
  }
  assert.deepEqual(defaults.DEFAULT_GLOBAL_WORKFLOWS, [wf]);
});

test('default agent profiles cover the ADLC palette and agree with persona grants', () => {
  const profiles = defaults.DEFAULT_AGENT_PROFILES;
  assert.ok(profiles.length >= 22);
  const ids = new Set(profiles.map((p) => p.id));
  for (const id of ['requirements', 'ideation', 'planning', 'coding', 'engineering', 'quality', 'testing', 'deployment', 'monitoring', 'observability', 'incident-triage']) {
    assert.ok(ids.has(id), `missing default profile ${id}`);
  }
  for (const profile of profiles) {
    assert.ok(model.PERSONAS.includes(profile.persona), `${profile.id} has unknown persona`);
    assert.ok(model.personaAllowsCategory(profile.persona, profile.category), `${profile.id}/${profile.category} violates its persona grant`);
    assert.ok(model.WORKFLOW_NODE_BACKENDS.includes(profile.backend));
    assert.ok(model.TASK_TIERS.includes(profile.taskTier));
    if (profile.backend === 'kagent') {
      const result = model.normalizeKagentSpec(profile.kagent);
      assert.equal(result.errors.length, 0, `${profile.id}: ${result.errors.join('; ')}`);
      assert.deepEqual(model.kagentSpecWarnings(result), []);
    }
  }
});

test('gate template matches the code.html Specs Gate shape', () => {
  const gate = defaults.DEFAULT_GATE_TEMPLATE;
  const validation = model.validateGateConfig({ id: gate.id, title: gate.title, cards: gate.cards });
  assert.equal(validation.ok, true);
  assert.equal(gate.cards.length, model.GATE_CARD_MAX);
  for (const card of gate.cards) {
    assert.equal(card.items.length, model.GATE_ITEM_MAX);
    assert.ok(card.threshold >= 0 && card.threshold <= 100);
  }
  assert.deepEqual(gate.cards.map((c) => c.title), [
    'Business Analysis', 'Cloud Selection', 'Cost Analysis',
    'Business Metrics', 'Revenue Model', 'Timeline Defined',
  ]);
});

test('defaults are frozen and cloneDefaults returns an isolated mutable copy', () => {
  const snapshot = JSON.stringify(defaults.DEFAULT_AGENT_PROFILES);
  const copy = defaults.cloneDefaults();
  assert.equal(Object.isFrozen(defaults.DEFAULT_AGENT_PROFILES), true);
  copy.agentProfiles[0].name = 'Mutated';
  assert.equal(defaults.DEFAULT_AGENT_PROFILES[0].name !== 'Mutated', true);
  assert.equal(JSON.stringify(defaults.DEFAULT_AGENT_PROFILES), snapshot);
  assert.equal(copy.workflows.length, 2);
  assert.equal(copy.globalWorkflows.length, 1);
  assert.equal(copy.globalWorkflows[0].id, 'full-lifecycle');
  copy.globalWorkflows[0].name = 'Mutated';
  assert.equal(defaults.DEFAULT_FULL_LIFECYCLE_WORKFLOW.name, 'Full lifecycle - Ideation to Deploy');
  assert.equal(copy.tenant.defaultPersona, 'builder');
  assert.equal(copy.kagentCrTemplates.group, 'api.kagent.dev');
});

test('role grants mirror the shared persona table', () => {
  for (const grant of defaults.DEFAULT_ROLE_GRANTS) {
    assert.deepEqual(grant.allowedCategories, model.DEFAULT_PERSONA_GRANTS[grant.persona]);
  }
  assert.equal(defaults.DEFAULT_ROLE_GRANTS.length, model.PERSONAS.length);
});
