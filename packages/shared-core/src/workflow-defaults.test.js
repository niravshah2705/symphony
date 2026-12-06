'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const defaults = require('./workflow-defaults.js');
const model = require('./workflow/model.js');

test('every default workflow is a valid v2 graph', () => {
  for (const workflow of [defaults.DEFAULT_ADLC_WORKFLOW, defaults.DEFAULT_QUICKSTART_WORKFLOW, defaults.DEFAULT_FULL_LIFECYCLE_WORKFLOW, defaults.DEFAULT_DEMO_WORKFLOW]) {
    const result = model.validateWorkflowGraphV2(workflow);
    assert.equal(result.ok, true, `${workflow.id}: ${result.errors.join('; ')}`);
    assert.equal(result.errors.length, 0);
    const dropped = workflow.nodes.length - result.workflow.nodes.length;
    assert.equal(dropped, 0, `${workflow.id} lost nodes during normalization`);
    const droppedEdges = workflow.edges.length - result.workflow.edges.length;
    assert.equal(droppedEdges, 0, `${workflow.id} lost edges during normalization`);
  }
});

test('the global full-lifecycle lane is the bounded locked canonical workflow', () => {
  const wf = defaults.DEFAULT_FULL_LIFECYCLE_WORKFLOW;
  assert.equal(wf.id, 'full-lifecycle');
  assert.equal(wf.name, 'Full lifecycle - Ideation to Deploy');
  assert.equal(wf.scope, 'global');
  assert.equal(wf.locked, true);
  assert.deepEqual(wf.nodes.map((node) => node.id), ['start', 'analyze', 'plan', 'code', 'deploy', 'observe', 'end']);
  assert.deepEqual(wf.nodes.map((node) => node.name), ['Start', 'Analyze', 'Plan', 'Code', 'Deploy', 'Observe', 'End']);
  // Strictly linear: one edge per hop, so the lane has no branch a tenant
  // could mistake for an optional stage.
  assert.deepEqual(wf.edges.map((edge) => `${edge.source}->${edge.target}`), [
    'start->analyze', 'analyze->plan', 'plan->code', 'code->deploy', 'deploy->observe', 'observe->end',
  ]);
  const profileIds = new Set(defaults.DEFAULT_AGENT_PROFILES.map((profile) => profile.id));
  for (const node of wf.nodes) {
    if (node.kind === 'start' || node.kind === 'end') {
      // A lane bound carries no component and no runtime binding — which is
      // precisely why renderWorkflowCrs never renders a CR for it.
      assert.equal(node.refId, null, `${node.id} must not reference a component`);
      assert.equal(node.backend, undefined, `${node.id} must not carry a backend`);
      assert.equal(node.kagentSpec, undefined, `${node.id} must not carry a kagent spec`);
      continue;
    }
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
  assert.equal(copy.workflows.length, 3);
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

test('the beep demo profile is a deepagent carrying its fixed rules', () => {
  const beep = defaults.DEFAULT_AGENT_PROFILES.find((profile) => profile.id === 'beep');
  assert.ok(beep, 'the beep template must ship as a platform default');
  assert.equal(beep.name, 'Beep Agent');
  assert.equal(beep.harness, 'deepagent');
  assert.equal(beep.backend, 'substrate');
  assert.deepEqual(beep.connectors, ['github']);
  assert.ok(model.personaAllowsCategory(beep.persona, beep.category), 'Demo must be grantable to its own persona');
  // The rules are the point of the demo: an empty prompt would leave the agent
  // with no instruction to ask for a game, title, and theme before editing.
  assert.equal(beep.systemPrompt, defaults.BEEP_SYSTEM_PROMPT);
  assert.ok(beep.systemPrompt.length > 100);
  for (const phrase of ['theme.css', 'set-title.mjs', 'demo/', 'egress proxy']) {
    assert.ok(beep.systemPrompt.includes(phrase), `the fixed rules must mention ${phrase}`);
  }
});

test('the demo workflow is a marked example wired to the beep template', () => {
  const demo = defaults.DEFAULT_DEMO_WORKFLOW;
  assert.equal(demo.name, 'Demo Workflow');
  // model.js drops isExample unless exampleId is present.
  assert.equal(demo.exampleId, 'beep');
  assert.equal(demo.isExample, true);
  const agentNodes = demo.nodes.filter((node) => node.kind === 'agent');
  assert.ok(agentNodes.length >= 1);
  for (const node of agentNodes) {
    assert.equal(node.refId, 'beep', `agent node ${node.id} must reference the beep template`);
  }
  assert.ok(demo.nodes.some((node) => node.kind === 'approval'), 'the theme change needs a user confirmation step');
});

// workflow/model.js plainText() deletes every "<" and ">" on write (model.js:50), so
// a placeholder like `games/slug` survives but `games/<slug>` is silently stored as
// `games/slug` — a path the agent cannot use. The sanitizer is the store's injection
// defence and stays; the fixtures have to be written inside it.
test('no default fixture text is altered by the store sanitizer', () => {
  for (const profile of defaults.DEFAULT_AGENT_PROFILES) {
    const fields = [profile.name, profile.purpose, profile.systemPrompt,
      ...profile.inputs, ...profile.outputs, ...profile.guardrails].filter(Boolean);
    for (const text of fields) {
      assert.equal(model.plainText(text, 100000), text.trim(), `profile "${profile.id}" is not sanitizer-stable: ${text.slice(0, 60)}`);
    }
  }
});

// bootstrap-demo compares a stored graph against `validate()`-ing the default, so
// validation must be a fixed point — otherwise a second run reports false drift.
test('graph defaults are stable under a second validation', () => {
  for (const graph of [defaults.DEFAULT_ADLC_WORKFLOW, defaults.DEFAULT_QUICKSTART_WORKFLOW, defaults.DEFAULT_DEMO_WORKFLOW]) {
    const once = model.validateWorkflowGraphV2(graph).workflow;
    const twice = model.validateWorkflowGraphV2(once).workflow;
    assert.deepEqual(twice.nodes, once.nodes, `graph "${graph.id}" nodes are not validation-stable`);
    assert.deepEqual(twice.edges, once.edges, `graph "${graph.id}" edges are not validation-stable`);
  }
});
