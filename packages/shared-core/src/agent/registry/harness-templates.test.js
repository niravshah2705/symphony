'use strict';

/**
 * Harness-template registry drift gate.
 *
 * harness-templates.js validates the rows it can check on its own, but three
 * invariants only a test can hold: that the store covers every harness the
 * designer can actually select, that `engine.mapped` tells the truth about what
 * materialize.js will really emit, and that the two template-only rules the
 * chart enforces (the apiFormat enum, and no substituted credential on a
 * wildcard origin) reject a bad row rather than quietly passing it through.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  load,
  normalize,
  harnessTemplates,
  harnessTemplate,
  harnessTemplateProblems,
  harnessTemplateGaps,
} = require('../harness-templates.js');
const { HARNESS_OPTIONS } = require('../../workflow/model.js');
const { HARNESS_ENGINES } = require('../../workflow/materialize.js');
const { modelFamilies } = require('../model-families.js');
const { DEFAULT_AGENT_PROFILES } = require('../../workflow-defaults.js');

test('the shipped template registry parses clean', () => {
  assert.deepEqual(harnessTemplateProblems(), [], 'registry/harness-templates.json has parse or record problems');
  assert.ok(harnessTemplates().length >= 10, 'the Harness page would render almost no cards');
});

test('every harness the designer can select has a template', () => {
  const covered = new Set(harnessTemplates().map((template) => template.harness));
  const gaps = new Set(harnessTemplateGaps().map((gap) => gap.harness));
  for (const harness of HARNESS_OPTIONS) {
    assert.ok(
      covered.has(harness) || gaps.has(harness),
      `"${harness}" is selectable in the designer but has neither a template nor a recorded gap — the page would imply a completeness it does not have`,
    );
  }
});

test('engine.mapped tells the truth about what the renderer emits', () => {
  for (const template of harnessTemplates()) {
    const engine = HARNESS_ENGINES[template.harness];
    assert.equal(
      template.engine.mapped,
      Boolean(engine),
      `${template.id}: mapped is ${template.engine.mapped} but HARNESS_ENGINES has ${JSON.stringify(engine)} for "${template.harness}"`,
    );
    if (template.engine.mapped) {
      assert.equal(template.engine.expected, engine, `${template.id}: expected engine disagrees with the mapping`);
    }
    // A byo engine is only valid with a pinned spec.workload.image, and no
    // renderer here emits a workload block — so it may be named as intent but
    // must never be claimed as mapped.
    assert.notEqual(template.engine.expected === 'byo' && template.engine.mapped, true, `${template.id} claims a byo engine it cannot render`);
  }
});

test('sovereign is the model family\'s own origin, never a template\'s opinion', () => {
  const families = modelFamilies();
  for (const template of harnessTemplates()) {
    const family = families.find((entry) => entry.id === template.modelFamily);
    assert.equal(
      template.sovereign,
      family ? family.sovereign || null : null,
      `${template.id}: sovereign ${JSON.stringify(template.sovereign)} disagrees with family ${JSON.stringify(template.modelFamily)}`,
    );
  }
  assert.equal(harnessTemplate('deepagent').sovereign, null, 'byok decides residency by endpoint, so it must claim none');
  assert.equal(harnessTemplate('codex-sarvam').sovereign, 'india');
  assert.equal(harnessTemplate('qoder').sovereign, 'china');
});

test('a template with no CR composes a substrate node and names no objects', () => {
  for (const id of ['openspec', 'github-actions', 'otel']) {
    const template = harnessTemplate(id);
    assert.ok(template, `${id} is missing`);
    assert.equal(template.materializable, false);
    assert.deepEqual(template.crKinds, []);
    assert.equal(template.node.backend, 'substrate', `${id} would be picked up by renderWorkflowCrs and fabricated into an Agent`);
    assert.equal(template.modelConfig, null);
    assert.ok(template.notes.length, `${id} must say why it has no CR`);
  }
});

test('a materializable template names the objects it renders and a real agent profile', () => {
  const profileIds = new Set(DEFAULT_AGENT_PROFILES.map((profile) => profile.id));
  for (const template of harnessTemplates().filter((entry) => entry.materializable)) {
    // The renderer emits the prompt ConfigMap only for a non-empty `systemPrompt`, and
    // every template ships an empty one — so claiming a ConfigMap here would be the
    // store asserting an object a finalise would never write.
    assert.deepEqual(template.crKinds, ['Harness', 'ModelConfig', 'Agent'], `${template.id} crKinds`);
    assert.ok(profileIds.has(template.node.refId), `${template.id} refId ${template.node.refId} is not a platform profile`);
    assert.equal(template.node.backend, 'kagent');
    assert.equal(template.node.harness, template.harness);
    assert.ok(template.node.kagentSpec, `${template.id} composed no kagentSpec`);
  }
});

test('the codex templates carry the apiFormat the codex harness mandates', () => {
  for (const id of ['codex', 'codex-sarvam']) {
    const template = harnessTemplate(id);
    assert.equal(template.modelConfig.provider, 'OpenAI');
    assert.equal(template.modelConfig.apiFormat, 'responses', `${id}: codex rejects every other openAI setting beyond baseUrl`);
  }
  // The chart renders apiFormat inside the openAI block only.
  assert.equal(harnessTemplate('claude-code').modelConfig.apiFormat, undefined);
});

test('a substituted credential may not ride a wildcard origin', () => {
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, 'harness-templates.json'), 'utf8')).templates[0];
  const wildcard = normalize({
    templates: [{
      ...base,
      id: 'wildcarded',
      egress: [{
        name: 'litellm',
        destinations: [{
          origin: 'https://*.example.com',
          authentication: { secretKeyRef: { name: 'secrets-litellm', key: 'LITELLM_MASTER_KEY' } },
        }],
      }],
    }],
  });
  assert.match(wildcard.problems.join(' '), /exact origin/);

  // The same destination granted without a credential is fine.
  const granted = normalize({
    templates: [{
      ...base,
      id: 'granted',
      egress: [{ name: 'litellm', destinations: [{ origin: 'https://*.example.com' }] }],
    }],
  });
  assert.deepEqual(granted.problems, []);
});

test('an apiFormat outside the CRD enum is a problem, not a passthrough', () => {
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, 'harness-templates.json'), 'utf8')).templates[0];
  const bad = normalize({
    templates: [{
      ...base,
      id: 'snake-cased',
      modelConfig: { ...base.modelConfig, provider: 'OpenAI', apiFormat: 'chat_completions' },
    }],
  });
  assert.match(bad.problems.join(' '), /apiFormat/);
});

test('a template may not claim a sovereign its family does not have', () => {
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, 'harness-templates.json'), 'utf8')).templates[0];
  const lying = normalize({ templates: [{ ...base, id: 'lying', sovereign: 'china' }] });
  assert.match(lying.problems.join(' '), /contradicts/);
});

test('a context budget that contradicts the preset is caught', () => {
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, 'harness-templates.json'), 'utf8')).templates[0];
  const wrong = normalize({
    templates: [{ ...base, id: 'wrong-budget', context: { contextWindow: 4096, maxOutputTokens: 128 } }],
  });
  assert.match(wrong.problems.join(' '), /contradicts the claude-sonnet-5 preset/);
});

test('a malformed registry degrades to an empty list instead of throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-templates-'));
  const write = (name, payload) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload));
    return file;
  };

  const broken = load(write('broken.json', '{ not json'));
  assert.deepEqual(broken.templates, []);
  assert.match(broken.problems.join(' '), /not valid JSON/);

  const missing = load(path.join(dir, 'does-not-exist.json'));
  assert.deepEqual(missing.templates, []);
  assert.match(missing.problems.join(' '), /could not be read/);

  const shapeless = load(write('shapeless.json', { schemaVersion: 1 }));
  assert.deepEqual(shapeless.templates, []);
  assert.match(shapeless.problems.join(' '), /no "templates" array/);

  const messy = load(write('messy.json', {
    templates: [
      { id: 'Not An Id' },
      { id: 'dupe', harness: 'codex' },
      { id: 'dupe', harness: 'codex' },
      { harness: 'codex' },
    ],
  }));
  // The surviving-looking "dupe" still dies: a node whose refId is not a
  // platform profile is one the canvas drops silently, so it is not a template.
  assert.deepEqual(messy.templates, []);
  assert.equal(messy.problems.length, 7, messy.problems.join(' | '));
  assert.match(messy.problems.join(' '), /refId null is not a platform agent profile/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the recorded gap names a harness the designer cannot select', () => {
  const gaps = harnessTemplateGaps();
  assert.deepEqual(gaps.map((gap) => gap.harness), ['deepseek']);
  assert.ok(!HARNESS_OPTIONS.includes('deepseek'), 'deepseek is in HARNESS_OPTIONS now — the gap note is stale, give it a template');
  assert.ok(gaps[0].reason.length > 40, 'a gap has to say why, not just that it exists');
});

test('the store\'s whole require closure ships inside packages/shared-core', () => {
  // The gateway image copies packages/shared-core and nothing else from the
  // repo root — docs/ and data/ are not in it — so a template store that
  // reached for a source file outside the package would load fine in CI and
  // serve an empty list in production. Walk what node actually resolved
  // rather than what the file appears to require.
  const root = path.resolve(__dirname, '..', '..', '..') + path.sep;
  const seen = new Set();
  const outside = [];
  const walk = (module_) => {
    if (!module_ || seen.has(module_.filename)) return;
    seen.add(module_.filename);
    for (const child of module_.children || []) walk(child);
    if (!module_.filename.startsWith(root) && !module_.filename.includes(`${path.sep}node_modules${path.sep}`)) {
      outside.push(module_.filename);
    }
  };
  walk(require.cache[require.resolve('../harness-templates.js')]);
  assert.ok(seen.size > 1, 'the walk found nothing — module.children is not what this test assumes');
  assert.deepEqual(outside, [], 'the template store reaches outside the packaged package');
});
