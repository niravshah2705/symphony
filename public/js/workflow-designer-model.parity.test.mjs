import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import * as browser from './workflow-designer-model.mjs';

const require = createRequire(import.meta.url);
const server = require('../../packages/shared-core/src/workflow/model.js');

const here = path.dirname(fileURLToPath(import.meta.url));

// The browser canvas cannot `require` a CommonJS module, so the v2 contract is
// deliberately duplicated in public/js/workflow-designer-model.mjs. This test is
// the seam: anything the two agree on must stay agreed, and anything one side
// starts enforcing that the other does not fails here rather than in production.
test('v2 model is loaded from both sides of the seam', () => {
  assert.ok(here.endsWith('public/js'));
  assert.equal(typeof browser.normalizeKagentSpec, 'function');
  assert.equal(typeof server.normalizeKagentSpec, 'function');
});

test('v2 vocabulary constants match the shared-core model', () => {
  for (const name of [
    'WORKFLOW_SCHEMA_VERSION_V2',
    'WORKFLOW_SCHEMA_VERSION_V3',
    'WORKFLOW_NODE_KINDS_V2',
    'NODE_KINDS_WITHOUT_REF',
    'NODE_KIND_DEFAULT_NAMES',
    'WORKFLOW_NODE_BACKENDS',
    'TASK_TIERS',
    'HARNESS_OPTIONS',
    'GATE_CARD_MAX',
    'GATE_ITEM_MAX',
    'PERSONAS',
    'PERSONA_LABELS',
    'DEFAULT_PERSONA_GRANTS',
  ]) {
    assert.deepEqual(browser[name], server[name], `${name} drifted between browser and server`);
  }
});

/**
 * Model families are served data (agent/registry/model-families.json), so a
 * duplicated vocabulary is the failure this pins against: neither module may
 * carry a list again, and the two `normalizeModelFamily` implementations must
 * agree on every shape a saved graph can hold.
 */
test('model families are no longer a constant in either model', () => {
  assert.equal(browser.MODEL_FAMILIES, undefined);
  assert.equal(server.MODEL_FAMILIES, undefined);
  for (const value of ['anthropic', 'Anthropic ', ' mistral', 'byok', 'Not a family!', 'a'.repeat(70), '', null, undefined, 42]) {
    assert.equal(browser.normalizeModelFamily(value), server.normalizeModelFamily(value), `normalizeModelFamily(${JSON.stringify(value)}) drifted`);
  }
  assert.equal(server.normalizeModelFamily('mistral'), 'mistral', 'an unlisted family must survive a save on both sides');
  assert.equal(browser.normalizeModelFamily('Not a family!'), '');
});

/**
 * The designer's harness list and the shipped template registry are one vocabulary seen
 * twice: an option with no template is a card the Harness page cannot render, and a
 * template for an option neither model accepts cannot be selected. `deepseek` is the
 * known asymmetry — it exists in the platform catalog (runtime-images.csv,
 * harness_bindings.json) with no template and therefore no designer option, and the
 * Harness page lists it under "Harnesses without a template" instead of implying that
 * every platform harness is authorable. Adding it is a change on three sides at once, so
 * it fails here first.
 */
test('every selectable harness has a template, and deepseek stays a declared gap', () => {
  const { harnessTemplates } = require('../../packages/shared-core/src/agent/harness-templates.js');
  const configured = new Set(harnessTemplates().map((template) => template.harness));
  for (const harness of server.HARNESS_OPTIONS) {
    assert.ok(configured.has(harness), `${harness} is selectable in the designer but no template configures it`);
  }
  assert.equal(server.HARNESS_OPTIONS.includes('deepseek'), false,
    'the gap is deliberate: promoting deepseek to an option means shipping its template in the same change');
});

/**
 * The canvas refuses an agent node whose refId is not in its catalog, and it
 * refuses silently — so a platform profile the gateway merged into the tenant
 * but the browser never mirrored is a node that vanishes from the graph with
 * no error anywhere. The two lists must stay the same list.
 */
test('browser agent catalog mirrors every platform default agent profile', () => {
  const defaults = require('../../packages/shared-core/src/workflow-defaults.js').DEFAULT_AGENT_PROFILES;
  const browserById = new Map(browser.CURATED_AGENT_CATALOG.map((profile) => [profile.id, profile]));
  const serverById = new Map(defaults.map((profile) => [profile.id, profile]));

  for (const profile of defaults) {
    const mirrored = browserById.get(profile.id);
    assert.ok(mirrored, `${profile.id} is a platform profile the canvas would drop`);
    assert.equal(mirrored.name, profile.name, `${profile.id} name drifted`);
    assert.equal(mirrored.category, profile.category, `${profile.id} category drifted`);
    assert.equal(mirrored.description, profile.purpose, `${profile.id} purpose drifted`);
    // A category no persona allows would hide the profile from the palette.
    if (profile.persona) {
      assert.equal(browser.personaAllowsCategory(profile.persona, profile.category), true,
        `${profile.id} (${profile.category}) is not grantable to its own ${profile.persona} persona`);
    }
  }
  for (const profile of browser.CURATED_AGENT_CATALOG) {
    assert.ok(serverById.has(profile.id), `${profile.id} exists in the browser catalog but not on the server`);
  }
});

const OCI = 'ghcr.io/acme/skills/review@sha256:' + 'a'.repeat(64);
const GIT_REF = { git: { repo: 'https://github.com/acme/skills', commit: 'b'.repeat(40) } };

const KAGENT_CASES = [
  ['non-object', null],
  ['empty', {}],
  ['valid full spec', {
    modelConfig: { name: 'openrouter-model-config', namespace: 'kagent' },
    skills: [{ name: 'code-review', source: { oci: OCI }, promptAppend: 'Review for injection.' }],
    plugins: [{ source: { oci: 'ghcr.io/acme/plugin@sha256:' + 'c'.repeat(64) }, skills: ['ship'], promptAppend: 'Sign off.' }],
    tools: [
      { kind: 'mcp', server: 'kagent-tool-server', tools: ['search'], requireApproval: true, promptAppend: 'Cite sources.' },
      { kind: 'subAgent', name: 'planner', templateRef: 'agent-template-planner', description: 'Plans work' },
    ],
    env: [{ name: 'LOG_LEVEL', value: 'debug' }],
    egressPolicyRefs: ['allow-openrouter'],
  }],
  ['modelConfig without namespace', { modelConfig: { name: 'default-model-config' } }],
  ['modelConfig bad name', { modelConfig: { name: 'Not A Name' } }],
  ['git skill source (upstream-broken)', { skills: [{ name: 'git-skill', source: GIT_REF }] }],
  ['unpinned oci skill source', { skills: [{ name: 'loose', source: { oci: 'ghcr.io/acme/skills:latest' } }] }],
  ['duplicate skill names', { skills: [{ name: 'dup', source: { oci: OCI } }, { name: 'dup', source: { oci: 'x@sha256:' + 'd'.repeat(64) } }] }],
  ['skill list over the cap', { skills: Array.from({ length: 60 }, (_, i) => ({ name: `s${i}`, source: { oci: `r@sha256:${String(i).padStart(64, '0')}` } })) }],
  ['reserved plugin env names', { env: [{ name: 'PLUGIN_ROOT', value: '/tmp' }, { name: 'ok_key', value: 'v' }] }],
  ['credential-shaped env value', { env: [{ name: 'OPENAI_KEY', value: 'sk-' + 'a'.repeat(30) }] }],
  ['tool with both mcp and subAgent', { tools: [{ kind: 'mcp', server: 'x', subAgent: { name: 'y' } }] }],
  ['tool naming an unknown kind', { tools: [{ kind: 'weird' }] }],
];

test('normalizeKagentSpec accepts and rejects identically on both sides', () => {
  for (const [label, input] of KAGENT_CASES) {
    const a = browser.normalizeKagentSpec(structuredClone(input));
    const b = server.normalizeKagentSpec(structuredClone(input));
    assert.deepEqual(a, b, `normalizeKagentSpec diverged for case "${label}"`);
    assert.deepEqual(browser.kagentSpecWarnings(a), server.kagentSpecWarnings(b),
      `kagentSpecWarnings diverged for case "${label}"`);
  }
});

const NODE_CASES = [
  ['no prompt or appends', {}],
  ['node prompt only', { systemPrompt: 'You are a reviewer.' }],
  ['appends without node prompt', {
    systemPrompt: '',
    kagentSpec: { skills: [{ name: 'a', source: { oci: OCI }, promptAppend: 'Append A.' }], plugins: [{ source: { oci: 'r@sha256:' + 'e'.repeat(64) }, promptAppend: 'Append B.' }] },
  }],
  ['prompt plus ordered appends', {
    systemPrompt: 'Base.',
    kagentSpec: {
      skills: [{ name: 'a', source: { oci: OCI }, promptAppend: 'Append A.' }],
      tools: [{ kind: 'mcp', server: 'svc', promptAppend: 'Append C.' }],
    },
  }],
];

test('composeKagentSystemPrompt orders appends the same on both sides', () => {
  for (const [label, node] of NODE_CASES) {
    assert.equal(browser.composeKagentSystemPrompt(structuredClone(node)),
      server.composeKagentSystemPrompt(structuredClone(node)),
      `composeKagentSystemPrompt diverged for case "${label}"`);
  }
});

const GATE_CASES = [
  ['non-object', null],
  ['empty', {}],
  ['well-formed two cards', {
    cards: [
      { id: 'quality', title: 'Quality', items: ['unit', 'e2e', 'lint'], threshold: 90, passRate: 95 },
      { id: 'security', title: 'Security', items: ['sca'], threshold: 100, passRate: 100 },
    ],
    summaryRules: 'Any red card blocks.',
  }],
  ['more cards than allowed', { cards: Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, title: `C${i}`, items: ['x'] })) }],
  ['card with too many items', { cards: [{ id: 'c', title: 'C', items: ['a', 'b', 'c', 'd'] }] }],
  ['threshold out of range', { cards: [{ id: 'c', title: 'C', items: ['a'], threshold: 140 }] }],
];

/**
 * The verdict is what unlocks an agent in the chat picker, so the two
 * implementations must agree on every input the review dialog can produce —
 * including the malformed ones a stored graph can already contain.
 */
const VERDICT_CASES = [
  ['no cards', []],
  ['not a list', null],
  ['a card nobody assessed', [{ id: 'c', title: 'C', threshold: 80, passRate: null }]],
  ['pass rate exactly at the threshold', [{ id: 'c', title: 'C', threshold: 90, passRate: 90 }]],
  ['pass rate a hair below', [{ id: 'c', title: 'C', threshold: 90, passRate: 89.9 }]],
  ['zero threshold and zero pass rate', [{ id: 'c', title: 'C', threshold: 0, passRate: 0 }]],
  ['full pass rate', [{ id: 'c', title: 'C', threshold: 100, passRate: 100 }]],
  ['non-numeric pass rate', [{ id: 'c', title: 'C', threshold: 80, passRate: 'eighty' }]],
  ['missing threshold', [{ id: 'c', title: 'C', passRate: 95 }]],
  ['out-of-range values', [{ id: 'c', title: 'C', threshold: 140, passRate: -20 }]],
  ['a null card in the list', [null, { id: 'c', title: 'C', threshold: 80, passRate: 90 }]],
  ['mixed assessed and failing', [
    { id: 'a', title: 'A', threshold: 80, passRate: 95 },
    { id: 'b', title: 'B', threshold: 90, passRate: 70 },
    { id: 'c', title: 'C', threshold: 100, passRate: null },
  ]],
];

test('gate config normalizes and validates the same on both sides', () => {
  for (const [label, input] of GATE_CASES) {
    assert.deepEqual(browser.normalizeGateConfig(structuredClone(input)), server.normalizeGateConfig(structuredClone(input)),
      `normalizeGateConfig diverged for case "${label}"`);
    assert.deepEqual(browser.validateGateConfig(structuredClone(input)), server.validateGateConfig(structuredClone(input)),
      `validateGateConfig diverged for case "${label}"`);
  }
});

test('gateVerdict computes the same verdict on both sides', () => {
  for (const [label, cards] of VERDICT_CASES) {
    assert.deepEqual(browser.gateVerdict(structuredClone(cards)), server.gateVerdict(structuredClone(cards)),
      `gateVerdict diverged for case "${label}"`);
  }
});

/**
 * Two boundary cases the whole chat gate rests on. The canvas unlocks its
 * approve button and the store decides which agents appear in chat from this
 * one number, so an off-by-one on the threshold or a blank read as 100% is a
 * security difference, not a cosmetic one.
 */
test('a gate verdict treats the threshold and a blank pass rate the same on both sides', () => {
  assert.equal(browser.gateVerdict([{ threshold: 90, passRate: 90 }]).passed,
    server.gateVerdict([{ threshold: 90, passRate: 90 }]).passed);
  assert.equal(server.gateVerdict([{ threshold: 90, passRate: 90 }]).passed, true);
  assert.equal(browser.gateVerdict([{ threshold: 90, passRate: 89.9 }]).passed, false);
  assert.equal(browser.gateVerdict([{ threshold: 90, passRate: null }]).passed, false);
  assert.equal(server.gateVerdict([{ threshold: 90, passRate: undefined }]).unassessed, 1);
});

test('categories normalize to the same string on both sides', () => {
  for (const value of ['Planning', 'Operations', 'Governance', 'Customer', 'Data', 'Commercial', 'Custom', '', null, '   ', 'x'.repeat(200)]) {
    assert.equal(browser.normalizeCategory(value), server.normalizeCategory(value),
      `normalizeCategory(${JSON.stringify(value)}) drifted`);
  }
  // The grant lists are written against the canonical spellings, so a synonym
  // must collapse to the same string the grants contain.
  assert.equal(server.normalizeCategory('Operations'), 'DevOps / deployment');
  assert.equal(browser.normalizeCategory('Governance'), 'Compliance');
});

test('a chat opt-in survives normalization on both sides', () => {
  const graph = {
    id: 'flow-3', name: 'Delivery',
    createdAt: '2026-08-12T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
    nodes: [
      { id: 'n1', kind: 'agent', refId: 'planning', name: 'Plan', x: 10, y: 20, chat: true },
      { id: 'n2', kind: 'agent', refId: 'build', name: 'Build', x: 40, y: 20, chat: 'yes' },
    ],
    edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
  };
  const migrated = browser.migrateV1ToV2(structuredClone(graph));
  assert.deepEqual(migrated, server.migrateV1ToV2(structuredClone(graph)),
    'migrateV1ToV2 drifted on a graph carrying chat');
  assert.equal(migrated.nodes[0].chat, true, 'a chat opt-in must survive canvas normalization');
  assert.equal(migrated.nodes[1].chat, undefined, 'a truthy string must not opt a node in');

  assert.deepEqual(browser.migrateV2ToV3(structuredClone(graph)),
    server.migrateV2ToV3(structuredClone(graph)), 'migrateV2ToV3 drifted');
  assert.deepEqual(browser.migrateV2ToV3(structuredClone(graph)).nodes, graph.nodes,
    'migrateV2ToV3 must be label-only: it never reshapes a node');

  const v3 = server.normalizeWorkflowV3(structuredClone(graph));
  assert.equal(v3.schemaVersion, server.WORKFLOW_SCHEMA_VERSION_V3);
  assert.equal(v3.nodes[0].chat, true, 'a save must not strip the opt-in');
});

test('v1 migration produces the same v2 graph on both sides', () => {
  const v1 = {
    id: 'flow-1', name: 'Intake', description: 'v1 graph',
    createdAt: '2026-08-12T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
    nodes: [
      { id: 'n1', kind: 'agent', refId: 'planning', name: 'Plan', x: 10, y: 20 },
      { id: 'n2', kind: 'approval', name: '', x: 40, y: 50 },
      { id: 'n3', kind: 'agent', refId: 'build', name: 'Build', x: 70, y: 20 },
    ],
    edges: [
      { id: 'e1', source: 'n1', target: 'n2' },
      { id: 'e2', source: 'n2', target: 'n3', outcome: 'approved' },
      { id: 'e3', source: 'n3', target: 'n1', outcome: 'approved' },
    ],
  };
  const migrated = browser.migrateV1ToV2(structuredClone(v1));
  const serverMigrated = server.migrateV1ToV2(structuredClone(v1));
  assert.deepEqual(migrated, serverMigrated, 'migrateV1ToV2 diverged');
  assert.equal(migrated.nodes[0].backend, 'substrate');
  assert.equal(migrated.nodes[0].taskTier, 'medium');
  // A nameless approval node must not be relabelled differently per side: the
  // server rewriting it would fight the canvas on every save.
  assert.equal(migrated.nodes[1].name, 'Human approval');
  assert.equal(migrated.createdAt, v1.createdAt);
  // e3 closes a cycle back to n1 and must be dropped by both sides.
  assert.deepEqual(migrated.edges.map((edge) => edge.id), ['e1', 'e2']);
  assert.equal(migrated.edges[1].outcome, 'approved');
});

test('persona grants are enforced identically on both sides', () => {
  for (const persona of server.PERSONAS) {
    for (const category of ['Planning', 'Coding', 'Launch', 'Compliance', 'Custom', 'Ideation']) {
      assert.equal(browser.personaAllowsCategory(persona, category), server.personaAllowsCategory(persona, category),
        `personaAllowsCategory diverged for ${persona}/${category}`);
    }
    assert.deepEqual([...(browser.allowedCategoriesForPersona(persona) ?? [])],
      [...(server.allowedCategoriesForPersona(persona) ?? [])],
      `allowedCategoriesForPersona diverged for ${persona}`);
  }
});

/**
 * The node normalizer, node-for-node.
 *
 * Every other test in this file compares a whole graph, which hides a field one side
 * trims and the other keeps: the canvas normalizes on load and on each edit, the
 * gateway normalizes on each `putWorkflow`, so a disagreement is a stored graph that
 * silently changes shape the first time the two take turns at it. The lane-wide model
 * family write is the path that exercises this hardest — it stamps `modelFamily` and
 * clears `model` on every agent node in one save.
 */
const NODE_SHAPES = [
  ['agent, fully populated', {
    id: 'n1', kind: 'agent', refId: 'planning', name: 'Plan', description: 'Scopes the work.',
    x: 20, y: 40, backend: 'kagent', harness: 'codex', modelFamily: 'Sarvam-105B', model: 'sarvam-m',
    taskTier: 'complex', systemPrompt: 'Be brief.', connectors: ['linear'], chat: true,
    kagentSpec: { modelConfig: { name: 'openrouter-model-config' }, env: [{ name: 'LOG_LEVEL', value: 'debug' }] },
  }],
  ['agent, required fields only', { id: 'n2', kind: 'agent', refId: 'build' }],
  ['agent with a non-member backend, tier and family', {
    id: 'n3', kind: 'agent', refId: 'qa', backend: 'fly', taskTier: 'trivial', modelFamily: 'Not A Family!', model: '  ',
  }],
  ['agent naming a cluster Harness outside the list', {
    id: 'n4', kind: 'agent', refId: 'build', harness: 'My-Harness-Runner-Image',
  }],
  ['agent with a harness too long for a CR name', { id: 'n5', kind: 'agent', refId: 'build', harness: 'h'.repeat(90) }],
  ['agent carrying a kagentSpec the validator rejects', {
    id: 'n6', kind: 'agent', refId: 'build', kagentSpec: { modelConfig: { name: 'Not A Name' } },
  }],
  ['approval with a comma string of criteria', {
    id: 'n7', kind: 'approval', name: 'Sign off', reviewCriteria: 'security, speed, security', requiredRole: '   ',
  }],
  ['environment without a name', { id: 'n8', kind: 'environment', refId: 'ctx-runner' }],
  ['gate with one card and a template ref', {
    id: 'n9', kind: 'gate', gateRef: 'gate-template-v2',
    gateConfig: { cards: [{ title: 'Quality', items: ['unit', 'e2e', 'lint', 'sca'], threshold: 140, passRate: 91.4 }] },
  }],
  ['gate with no cards', { id: 'n10', kind: 'gate', name: 'Decision' }],
  ['start node with nothing but its kind', { id: 'n11', kind: 'start' }],
  ['end node carrying a ref it must not keep', { id: 'n12', kind: 'end', name: 'Done', refId: 'ignored' }],
  ['coordinates that are not numbers', { id: 'n13', kind: 'agent', refId: 'build', x: 'left', y: null }],
  ['unknown kind', { id: 'n14', kind: 'marker', name: 'Milestone' }],
  ['name carrying markup', { id: 'n15', kind: 'agent', refId: 'build', name: '<script>alert(1)</script>' }],
  ['non-object', null],
  ['array', []],
];

test('normalizeNode accepts, rejects and reshapes a node identically on both sides', () => {
  for (const kind of server.WORKFLOW_NODE_KINDS_V2) {
    assert.ok(NODE_SHAPES.some(([, input]) => input && input.kind === kind),
      `the fixture table must cover ${kind}, the kind the lane-wide model family write iterates over`);
  }
  for (const [label, input] of NODE_SHAPES) {
    const inCanvas = browser.normalizeNode(structuredClone(input));
    const inGateway = server.normalizeNode(structuredClone(input));
    assert.deepEqual(inCanvas, inGateway, `normalizeNode diverged for case "${label}"`);
  }
  // Written so a future reader knows the table is not vacuously equal: the reshape is
  // what is being pinned, not merely that both sides return an object.
  const agent = browser.normalizeNode(structuredClone(NODE_SHAPES[0][1]));
  assert.equal(agent.modelFamily, 'sarvam-105b', 'a family is stored as the id, lowercased');
  assert.deepEqual(agent.connectors, ['linear']);
  assert.equal(browser.normalizeNode(structuredClone(NODE_SHAPES[10][1])).name, server.NODE_KIND_DEFAULT_NAMES.start);
});

/**
 * Two places the canvas is deliberately stricter than the gateway, recorded rather than
 * harmonised. Both are drops with no error surfaced, so a "fix" that loosens the server,
 * or a future author who assumes the two are interchangeable, would change what every
 * graph the designer touches persists — not just what it displays.
 */
test('the stricter browser normalizer is intentional, in both directions it differs', () => {
  const noRef = { id: 'n1', kind: 'agent', name: 'Build', x: 20, y: 20 };
  assert.equal(browser.normalizeNode(structuredClone(noRef)), null,
    'the canvas drops an agent with no profile, because it cannot render a card for it');
  assert.equal(server.normalizeNode(structuredClone(noRef)).refId, null,
    'the gateway keeps the row with a null ref: a stored graph must survive a save the canvas never round-tripped');

  const secret = { id: 'n2', kind: 'agent', refId: 'build', name: 'runner sk-' + 'a'.repeat(30) };
  assert.equal(browser.normalizeNode(structuredClone(secret)), null,
    'the canvas refuses a credential-shaped name, since it is on its way to a CR');
  assert.ok(server.normalizeNode(structuredClone(secret)),
    'the model has no secret scanner — that check lives in services/proxy and the CRD publish step');
});

/**
 * The Harness page draws its failure loopback as a client-only overlay precisely because
 * neither side can store it: an edge that closes a cycle is dropped on normalize and
 * refused by `addEdge`. If that ever stops being true, the overlay becomes a duplicate of
 * a persisted edge.
 */
test('a cycle-closing edge is dropped by the v3 path on both sides', () => {
  const graph = {
    id: 'flow-v3', name: 'Loop', schemaVersion: 3,
    nodes: [
      { id: 'ideate', kind: 'agent', refId: 'discovery' },
      { id: 'build', kind: 'agent', refId: 'build' },
      { id: 'ship', kind: 'agent', refId: 'launch' },
    ],
    edges: [
      { id: 'e1', source: 'ideate', target: 'build' },
      { id: 'e2', source: 'build', target: 'ship' },
      { id: 'e3', source: 'ship', target: 'ideate' },
    ],
  };
  const inGateway = server.normalizeWorkflowV3(structuredClone(graph));
  const inCanvas = browser.normalizeWorkflow(structuredClone(graph));
  assert.deepEqual(inGateway.edges.map((edge) => edge.id), ['e1', 'e2'], 'the gateway drops the back edge');
  assert.deepEqual(inCanvas.edges.map((edge) => edge.id), ['e1', 'e2'], 'the canvas drops the same one');
  assert.equal(inGateway.schemaVersion, server.WORKFLOW_SCHEMA_VERSION_V3);
  // And the writer the canvas uses refuses it outright, rather than normalizing it away
  // on a later save: a lane edit should never look accepted and then vanish.
  const added = browser.addEdge(structuredClone(inCanvas), { id: 'e3', source: 'ship', target: 'ideate' });
  assert.equal(added.ok, false, 'addEdge must refuse the loopback instead of storing it');
  assert.deepEqual(added.workflow.edges.map((edge) => edge.id), ['e1', 'e2']);
});
