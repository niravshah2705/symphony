'use strict';

/**
 * Sarvam preset gate.
 *
 * `validateCatalog` runs at require time (model-presets.js:173), so a malformed
 * preset breaks every gateway boot rather than one request. This file is the CI
 * guard for the two traps the Sarvam addition walked into:
 *
 *  - `settingsPatchForPreset` and `customPresetForSettings` branch per provider
 *    and fall through to the `claude` branch for anything they do not name. A
 *    `sarvam` preset reaching that fallthrough would silently write
 *    `claudeModel` / `claudeContextWindow` and the operator would see a Sarvam
 *    model selected while every wire field stayed Anthropic's.
 *  - the model id is the LiteLLM alias, not the vendor id: materialize.js writes
 *    `node.model` straight into ModelConfig `spec.model`, which never runs
 *    through LiteLLM's prefix resolver.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const presets = require('./model-presets.js');

test('the catalog boots with sarvam as a known hosted provider', () => {
  assert.equal(presets.PROVIDER_DEPLOYMENT.sarvam, 'hosted');
  const sarvam = presets.publicCatalog().presets.filter((preset) => preset.provider === 'sarvam');
  assert.equal(sarvam.length, 2, 'the two routes patch-litellm-sarvam.sh creates');
  assert.deepEqual(
    sarvam.filter((preset) => preset.recommended).map((preset) => preset.id),
    ['sarvam-105b'],
    'exactly one recommended preset, and it is the alias the script creates by default',
  );
});

test('the sarvam model id is the LiteLLM alias, not a vendor id', () => {
  assert.equal(presets.getPreset('sarvam-105b').model, 'sarvam-105b');
  // The open-weight route the script reaches with MODEL=deepseekv4.1-flash-1017.
  assert.equal(presets.getPreset('sarvam-deepseek-v4-flash').model, 'deepseekv4.1-flash-1017');
});

test('the operational route caps context, not the vendor headline', () => {
  for (const id of ['sarvam-105b', 'sarvam-deepseek-v4-flash']) {
    const preset = presets.getPreset(id);
    assert.equal(preset.limits.contextWindow, 131072, `${id}: CONTEXT_INPUT in patch-litellm-sarvam.sh`);
    assert.equal(preset.limits.maxOutputTokens, 16384, `${id}: CONTEXT_OUTPUT in patch-litellm-sarvam.sh`);
  }
});

test('settingsPatchForPreset writes sarvam fields and never falls through to claude', () => {
  const patch = presets.settingsPatchForPreset(presets.getPreset('sarvam-105b'));
  assert.deepEqual(Object.keys(patch).sort(), [
    'sarvamContextWindow',
    'sarvamMaxTokens',
    'sarvamModel',
    'sarvamReasoningAdapter',
    'sarvamReasoningEffort',
    'sarvamTemperature',
  ]);
  assert.equal(patch.sarvamModel, 'sarvam-105b');
  assert.equal(patch.sarvamTemperature, 0.2, 'the TEMPERATURE the route is configured with');
  assert.ok(!Object.keys(patch).some((key) => key.startsWith('claude')), 'a claude field leaked into a sarvam patch');
});

test('settingsPatchForReasoning addresses the sarvam prefix', () => {
  const patch = presets.settingsPatchForReasoning(presets.getPreset('sarvam-105b'), 'none');
  assert.deepEqual(patch, { sarvamModel: 'sarvam-105b', sarvamReasoningEffort: 'none', sarvamReasoningAdapter: 'openai' });
});

test('customPresetForSettings builds a sarvam profile instead of a claude one', () => {
  const custom = presets.customPresetForSettings('sarvam', { sarvamModel: 'deepseekv4.1-flash-1017' });
  assert.equal(custom.provider, 'sarvam');
  assert.equal(custom.deployment, 'hosted');
  assert.equal(custom.model, 'deepseekv4.1-flash-1017', 'the saved alias survives a settings round-trip');
  assert.equal(custom.parameters.temperature, 0.2, 'the default falls back to the route temperature');
  assert.equal(custom.capabilities.reasoningAdapter, 'openai');
  assert.deepEqual(custom.capabilities.reasoningEfforts, ['none'], 'only the effort level the probe verified');
});

test('sarvam is absent from the substrate runtime-profile allowlist', () => {
  // A LiteLLM alias is not a codex/claude model-discovery profile.
  assert.equal(presets.runtimePresetForProfile('sarvam', { id: 'sarvam-105b' }), null);
});
