'use strict';

/**
 * Model-family registry drift gate. registry/model-families.json is now the only
 * copy of this vocabulary — the arrays that used to live in the server model,
 * its browser mirror, the preset→family map and the card icon map are gone — so
 * everything those four files used to guarantee by construction has to be
 * asserted here:
 *
 *  - ids are usable names and unique (they land in a CR label and a select value);
 *  - every family can be rendered (label + an icon the browser actually ships);
 *  - every LLM preset provider belongs to exactly one family, which is what the
 *    removed PRESET_FAMILIES map silently promised;
 *  - validation stays permissive about a family the file no longer lists, so
 *    deleting a row cannot rewrite `modelFamily` out of saved graphs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { load, modelFamilies, modelFamilyProblems, normalizeModelFamily, normalizeSovereign, familyForProvider, SOVEREIGN_REGIONS } = require('../model-families.js');
const presets = require('../llm-presets.json').presets;
const sovereignProviders = require('./sovereign-providers.json').providers;

// registry/sovereign-providers.json speaks the LiteLLM catalogue's uppercase
// regions; the registry's hand-edited `sovereign` is the lowercase filter an
// operator picks. The join between the two is this table, nothing else.
const REGION_TO_SOVEREIGN = { US: 'usa', EU: 'eu', CHINA: 'china', INDIA: 'india' };

// public/js/icons.js is the browser's icon set; a family naming anything else
// would render an empty pill on the card.
const SHIPPED_ICONS = fs.readFileSync(path.join(__dirname, '../../../../../public/js/icons.js'), 'utf8');

test('the shipped family registry parses clean and is sorted for display', () => {
  assert.deepEqual(modelFamilyProblems(), [], 'registry/model-families.json has parse or record problems');
  const families = modelFamilies();
  assert.ok(families.length >= 8, 'the designer would offer almost no families');
  assert.deepEqual(families.map((family) => family.order), [...families.map((f) => f.order)].sort((a, b) => a - b), 'families must arrive in display order');
});

test('every family is a usable id with a label and a shipped icon', () => {
  const seen = new Set();
  for (const family of modelFamilies()) {
    assert.match(family.id, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, `${family.id} is not a DNS-label id`);
    assert.ok(!seen.has(family.id), `${family.id} is declared twice`);
    seen.add(family.id);
    assert.ok(family.label.length, `${family.id} needs a label`);
    assert.ok(family.icon.length, `${family.id} needs an icon`);
    assert.match(SHIPPED_ICONS, new RegExp(`\\b${family.icon}\\b`), `${family.id} names an icon the browser does not ship: ${family.icon}`);
    assert.deepEqual(family.providers, [...new Set(family.providers)], `${family.id} lists a provider twice`);
    assert.equal(typeof family.enabled, 'boolean');
  }
});

test('a family\'s hand-edited sovereign still matches the generated provider catalogue', () => {
  for (const family of modelFamilies()) {
    assert.deepEqual(family.litellmProviders, [...new Set(family.litellmProviders)], `${family.id} lists a LiteLLM provider twice`);
    if (!family.litellmProviders.length) {
      assert.equal(family.sovereign, null, `${family.id} names no LiteLLM provider, so it cannot claim a data-residency origin`);
      continue;
    }
    assert.ok(family.sovereign, `${family.id} reaches models through ${family.litellmProviders.join(', ')} but declares no sovereign origin`);
    assert.ok(SOVEREIGN_REGIONS.includes(family.sovereign), `${family.id} declares an unknown sovereign origin: ${family.sovereign}`);
    for (const key of family.litellmProviders) {
      const provider = sovereignProviders[key];
      assert.ok(provider, `${family.id} reaches "${key}", which registry/sovereign-providers.json does not carry — re-run scripts/gen-sovereign-providers.js`);
      assert.equal(
        REGION_TO_SOVEREIGN[provider.sovereign_region],
        family.sovereign,
        `${family.id} claims ${family.sovereign} but "${key}" is catalogued as ${provider.sovereign_region}`,
      );
    }
  }
});

test('byok claims no origin, because its models have no single one', () => {
  const byok = modelFamilies().find((family) => family.id === 'byok');
  assert.equal(byok.sovereign, null);
  assert.deepEqual(byok.litellmProviders, []);
});

test('normalizeSovereign keeps a known region and drops anything else', () => {
  assert.equal(normalizeSovereign('usa'), 'usa');
  assert.equal(normalizeSovereign('  INDIA  '), 'india');
  assert.equal(normalizeSovereign('eu'), 'eu');
  assert.equal(normalizeSovereign('uk'), '');
  assert.equal(normalizeSovereign('united states of america'), '');
  assert.equal(normalizeSovereign(undefined), '');
  assert.equal(normalizeSovereign(''), '');
});

test('every LLM preset provider belongs to exactly one family', () => {  const claimed = new Map();
  for (const family of modelFamilies()) {
    for (const provider of family.providers) {
      assert.ok(!claimed.has(provider), `provider "${provider}" is claimed by both "${claimed.get(provider)}" and "${family.id}"`);
      claimed.set(provider, family.id);
    }
  }
  for (const preset of presets) {
    const provider = String(preset.provider || '');
    assert.ok(claimed.has(provider), `llm-presets.json ships provider "${provider}" with no model family — the Model dropdown could never list it`);
  }
  for (const provider of claimed.keys()) {
    assert.ok(presets.some((preset) => preset.provider === provider), `family providers name a provider no preset ships: ${provider}`);
  }
});

test('normalizeModelFamily keeps a listed family, an unlisted name, and drops garbage', () => {
  assert.equal(normalizeModelFamily('anthropic'), 'anthropic');
  assert.equal(normalizeModelFamily('  Anthropic  '), 'anthropic');
  // A row someone deleted while a graph still points at it: kept, not wiped.
  assert.equal(normalizeModelFamily('mistral'), 'mistral');
  assert.equal(normalizeModelFamily('Not a family!'), '');
  assert.equal(normalizeModelFamily('a'.repeat(70)), 'a'.repeat(63));
  assert.equal(normalizeModelFamily(undefined), '');
  assert.equal(normalizeModelFamily(''), '');
});

test('familyForProvider resolves the family a preset belongs to', () => {
  assert.equal(familyForProvider('huggingface').id, 'byok');
  assert.equal(familyForProvider('claude').id, 'anthropic');
  assert.equal(familyForProvider('nope'), null);
  assert.equal(familyForProvider(''), null);
});

test('a malformed registry degrades to an empty vocabulary instead of throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-families-'));
  const write = (name, payload) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload));
    return file;
  };

  const broken = load(write('broken.json', '{ not json'));
  assert.deepEqual(broken.families, []);
  assert.match(broken.problems.join(' '), /not valid JSON/);

  const missing = load(path.join(dir, 'does-not-exist.json'));
  assert.deepEqual(missing.families, []);
  assert.match(missing.problems.join(' '), /could not be read/);

  const shapeless = load(write('shapeless.json', { schemaVersion: 1 }));
  assert.deepEqual(shapeless.families, []);
  assert.match(shapeless.problems.join(' '), /no "families" array/);

  const messy = load(write('messy.json', {
    families: [
      { id: 'byok', label: 'BYOK', providers: ['huggingface', 'Bad Provider', 'huggingface'], order: 20 },
      { id: 'Not An Id' },
      { id: 'byok', label: 'dupe' },
      { providers: ['x'] },
      { id: 'mystery' },
    ],
  }));
  assert.deepEqual(messy.families.map((family) => family.id), ['byok', 'mystery']);
  assert.deepEqual(messy.families[0].providers, ['huggingface'], 'a bad provider is dropped, the record survives');
  assert.equal(messy.families[0].icon, 'byom', 'a record with no icon falls back to the generic one');
  assert.equal(messy.families[1].label, 'mystery', 'a record with no label shows its id');
  assert.equal(messy.families[1].enabled, true);
  assert.deepEqual(messy.families.map((family) => family.order), [20, 50], 'a missing order falls back to the row position');
  assert.equal(messy.problems.length, 4, messy.problems.join(' | '));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an unrecognised sovereign or LiteLLM key is a problem entry, never a throw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-families-'));
  const file = path.join(dir, 'wrong.json');
  fs.writeFileSync(file, JSON.stringify({
    families: [
      { id: 'a', label: 'A', litellmProviders: ['vertex_ai', 'Not A Key', 'vertex_ai'], sovereign: 'uk' },
      { id: 'b', label: 'B', litellmProviders: ['bedrock_mantle'], sovereign: 'usa' },
    ],
  }));
  const { families, problems } = load(file);
  assert.deepEqual(families.map((family) => family.id), ['a', 'b']);
  // vertex_ai and bedrock_mantle survive: LiteLLM keys may carry underscores.
  assert.deepEqual(families[0].litellmProviders, ['vertex_ai']);
  assert.equal(families[0].sovereign, null, 'an unknown region is dropped rather than stored');
  assert.deepEqual(families[1].litellmProviders, ['bedrock_mantle']);
  assert.equal(families[1].sovereign, 'usa');
  assert.equal(problems.length, 2, problems.join(' | '));
  assert.match(problems.join(' '), /Not A Key/);
  assert.match(problems.join(' '), /"uk"/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a disabled family is still carried, so a saved graph keeps its value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-families-'));
  const file = path.join(dir, 'disabled.json');
  fs.writeFileSync(file, JSON.stringify({ families: [{ id: 'gemini', label: 'Gemini', enabled: false }] }));
  const { families } = load(file);
  assert.equal(families[0].enabled, false);
  fs.rmSync(dir, { recursive: true, force: true });
});
