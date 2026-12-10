'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  validateCatalog,
  publicCatalog,
  getPreset,
  presetForRole,
  presetForModel,
  modelMatchesPreset,
  settingsPatchForPreset,
  settingsPatchForTier,
  settingsPatchForReasoning,
  customPresetForSettings,
  runtimePresetForProfile,
  MODEL_ROLES,
  COMPLEXITY_TIERS,
  COMPLEXITY_TIER_IDS,
} = require('./model-presets');
const { createChatModel } = require('./llm');
const {
  DEFAULT_STORE,
  settingsForConfiguredModel,
  applyLegacyHostedReasoningDefaults,
} = require('../store');

test('LLM preset catalog has valid, unique byom and hosted defaults', () => {
  const catalog = publicCatalog();
  assert.equal(validateCatalog(catalog), catalog);
  assert.equal(new Set(catalog.presets.map((preset) => preset.id)).size, catalog.presets.length);
  assert.equal(getPreset(catalog.defaults.byom).deployment, 'byom');
  assert.equal(getPreset(catalog.defaults.hosted).deployment, 'hosted');
});

test('catalog validation rejects an effective-context fraction on surviving presets', () => {
  const invalid = JSON.parse(JSON.stringify(publicCatalog()));
  const preset = invalid.presets.find((p) => p.id === 'huggingface-llama-3-3-70b');
  preset.requestLimits.maxOutputContextFraction = 0.5;
  assert.throws(() => validateCatalog(invalid), /output\/context fraction must be null/);
});

test('hosted catalog exposes current models and shared reasoning labels', () => {
  const catalog = publicCatalog();
  assert.equal(catalog.reasoningEfforts.xhigh.label, 'Extra high');
  assert.match(catalog.reasoningEfforts.ultra.description, /delegation/i);

  const sol = getPreset('codex-gpt-5-6-sol');
  assert.equal(sol.model, 'gpt-5.6-sol');
  assert.equal(sol.limits.contextWindow, 372000);
  assert.deepEqual(sol.capabilities.reasoningEfforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal(sol.parameters.reasoning.effort, 'xhigh');
  assert.equal(getPreset('codex-gpt-5-6-terra').model, 'gpt-5.6-terra');
  assert.equal(getPreset('codex-gpt-5-6-luna').parameters.reasoning.effort, 'xhigh');
  assert.equal(getPreset('codex-gpt-5-5').parameters.reasoning.effort, 'xhigh');
  assert.equal(getPreset('codex-gpt-5-4').parameters.reasoning.effort, 'medium');
  assert.equal(getPreset('codex-gpt-5-4-mini').parameters.reasoning.effort, 'medium');

  assert.equal(getPreset('claude-fable-5').parameters.reasoning.effort, 'high');
  assert.equal(getPreset('claude-opus-4-8').parameters.reasoning.effort, 'high');
  assert.equal(getPreset('claude-sonnet-5').parameters.reasoning.effort, 'high');
  assert.deepEqual(getPreset('claude-haiku-4-5').capabilities.reasoningEfforts, ['none']);
});

test('fresh-store active settings come from the exact catalog defaults', () => {
  const catalog = publicCatalog();
  const local = getPreset(catalog.defaults.byom);
  const expectedLocal = settingsPatchForPreset(local);
  assert.equal(DEFAULT_STORE.settings.byomPresetId, local.id);
  assert.equal(DEFAULT_STORE.settings.byomProvider, local.provider);
  for (const [key, value] of Object.entries(expectedLocal)) {
    assert.deepEqual(DEFAULT_STORE.settings[key], value, key);
  }

  const hosted = getPreset(catalog.defaults.hosted);
  assert.equal(DEFAULT_STORE.settings.llmProvider, hosted.provider);
  if (DEFAULT_STORE.settings.hostedLlmPresetId === hosted.id) {
    const expectedHosted = settingsPatchForPreset(hosted);
    for (const [key, value] of Object.entries(expectedHosted)) {
      assert.deepEqual(DEFAULT_STORE.settings[key], value, key);
    }
  }
});

test('an environment model outside a hosted preset family gets neutral custom parameters', () => {
  const claude = settingsForConfiguredModel(getPreset('claude-opus-4-8'), 'claude-sonnet-custom');
  assert.equal(claude.claudeModel, 'claude-sonnet-custom');
  assert.equal(claude.claudeMaxTokens, 4096);
  assert.equal(claude.claudeReasoningEffort, 'none');
  assert.equal(claude.claudeReasoningAdapter, 'none');

  const codex = settingsForConfiguredModel(getPreset('codex-gpt-5-5'), 'custom-chat-model');
  assert.equal(codex.codexModel, 'custom-chat-model');
  assert.equal(codex.codexTemperature, null);
  assert.equal(codex.codexReasoningEffort, 'none');
  assert.equal(codex.codexReasoningAdapter, 'none');
});

test('legacy known hosted models receive their real reasoning default but explicit Off is preserved', () => {
  const migrated = applyLegacyHostedReasoningDefaults(
    { codexReasoningEffort: null, codexReasoningAdapter: 'none' },
    { codexModel: 'gpt-5.6-sol' }
  );
  assert.equal(migrated.codexReasoningEffort, 'xhigh');
  assert.equal(migrated.codexReasoningAdapter, 'openai');

  const explicit = applyLegacyHostedReasoningDefaults(
    { codexReasoningEffort: 'none', codexReasoningAdapter: 'none' },
    { codexModel: 'gpt-5.6-sol', codexReasoningEffort: 'none', codexReasoningAdapter: 'none' }
  );
  assert.equal(explicit.codexReasoningEffort, 'none');
  assert.equal(explicit.codexReasoningAdapter, 'none');
});

test('presetForRole prevents a byom preset from entering the hosted slot and vice versa', () => {
  assert.equal(presetForRole('huggingface-llama-3-3-70b', 'byom').provider, 'huggingface');
  assert.equal(presetForRole('huggingface-llama-3-3-70b', 'global'), null);
  assert.equal(presetForRole('claude-opus-4-8', 'global').provider, 'claude');
  assert.equal(presetForRole('claude-opus-4-8', 'byom'), null);
  assert.equal(presetForRole('does-not-exist', 'byom'), null);
});

test('presetForRole lets purpose roles select any deployment (byom or hosted)', () => {
  for (const role of MODEL_ROLES) {
    assert.equal(presetForRole('huggingface-llama-3-3-70b', role).provider, 'huggingface');
    assert.equal(presetForRole('claude-opus-4-8', role).provider, 'claude');
    assert.equal(presetForRole('does-not-exist', role), null);
  }
});

test('fresh store seeds every purpose model role from the hosted slot', () => {
  const { settings } = DEFAULT_STORE;
  for (const role of MODEL_ROLES) {
    assert.equal(settings[`${role}LlmProvider`], settings.llmProvider, `${role} provider`);
    assert.equal(settings[`${role}LlmPresetId`], settings.hostedLlmPresetId, `${role} preset`);
  }
});

test('named presets accept canonical aliases but reject cross-model overrides', () => {
  const byom = getPreset('huggingface-qwen2-5-coder-32b');
  const hosted = getPreset('claude-opus-4-8');
  assert.equal(modelMatchesPreset(byom, 'Qwen/Qwen2.5-Coder-32B-Instruct'), true);
  assert.equal(modelMatchesPreset(byom, 'meta-llama/Llama-3.3-70B-Instruct'), false);
  assert.equal(modelMatchesPreset(hosted, 'claude-opus-4-8'), true);
  assert.equal(modelMatchesPreset(hosted, 'claude-opus-4-8-custom'), false);
  assert.equal(presetForModel('huggingface', 'qwen/qwen2.5-coder-32b-instruct').id, 'huggingface-qwen2-5-coder-32b');
  assert.equal(presetForModel('claude', 'some-custom-model'), null);
});

test('Hugging Face preset materializes model, token, and temperature fields', () => {
  const patch = settingsPatchForPreset(getPreset('huggingface-llama-3-3-70b'));
  assert.deepEqual(patch, {
    huggingfaceModel: 'meta-llama/Llama-3.3-70B-Instruct',
    huggingfaceContextWindow: 32768,
    huggingfaceMaxTokens: 8192,
    huggingfaceTemperature: 0.7,
    huggingfaceReasoningEffort: 'none',
    huggingfaceReasoningAdapter: 'none',
  });
});

test('Hugging Face coder preset carries conservative sampling defaults', () => {
  const patch = settingsPatchForPreset(getPreset('huggingface-qwen2-5-coder-32b'));
  assert.equal(patch.huggingfaceContextWindow, 32768);
  assert.equal(patch.huggingfaceMaxTokens, 8192);
  assert.equal(patch.huggingfaceTemperature, 0.2);
  assert.equal(patch.huggingfaceReasoningAdapter, 'none');
});

test('Hugging Face output overrides cannot exceed the preset limits', () => {
  const patch = settingsPatchForPreset(getPreset('huggingface-qwen2-5-coder-32b'), {
    contextWindow: 999999,
    maxOutputTokens: 999999,
  });
  assert.equal(patch.huggingfaceContextWindow, 32768, 'context is not request-configurable');
  assert.equal(patch.huggingfaceMaxTokens, 32768, 'output clamps to the model limit');
});

test('preset overrides are allowlisted and clamped to model capabilities', () => {
  const patch = settingsPatchForPreset(getPreset('claude-opus-4-8'), {
    model: 'claude-opus-4-8-custom',
    contextWindow: 512,
    maxOutputTokens: 999999,
    temperature: 1,
    reasoningEffort: 'invalid',
    arbitraryRequestField: 'must not escape',
  });
  assert.equal(patch.claudeModel, 'claude-opus-4-8', 'named presets reject incompatible model-specific adapters');
  assert.equal(patch.claudeContextWindow, 1000000, 'hosted context is informational, not request-configurable');
  assert.equal(patch.claudeMaxTokens, 128000);
  assert.equal(patch.claudeTemperature, null, 'unsupported sampling parameters are omitted');
  assert.equal(patch.claudeReasoningEffort, 'high');
  assert.ok(!Object.values(patch).includes('must not escape'));
});

test('discovered hosted profiles are converted to a closed, safe runtime preset', () => {
  const codex = runtimePresetForProfile('codex', {
    id: 'gpt-future-safe',
    label: 'Future model',
    description: 'Discovered at runtime',
    contextWindow: 500000,
    maxOutputTokens: 128000,
    reasoningAdapter: 'openai',
    reasoningEfforts: [
      { value: 'low' },
      { value: 'high' },
      { value: 'ultra' },
      { value: 'not-an-api-parameter' },
    ],
    defaultReasoningEffort: 'ultra',
  });
  assert.equal(codex.model, 'gpt-future-safe');
  assert.deepEqual(codex.capabilities.reasoningEfforts, ['low', 'high', 'ultra']);
  assert.equal(codex.parameters.reasoning.effort, 'ultra');
  assert.equal(settingsPatchForPreset(codex).codexContextWindow, 500000);

  const claude = runtimePresetForProfile('claude', {
    id: 'claude-future-safe',
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    reasoningAdapter: 'anthropic-adaptive',
    reasoningEfforts: [{ value: 'high' }, { value: 'max' }, { value: 'ultra' }],
    defaultReasoningEffort: 'ultra',
  });
  assert.deepEqual(claude.capabilities.reasoningEfforts, ['high', 'max']);
  assert.equal(claude.parameters.reasoning.effort, 'high');

  const effortOnly = runtimePresetForProfile('claude', {
    id: 'claude-manual-thinking',
    reasoningAdapter: 'anthropic-effort',
    reasoningEfforts: [{ value: 'low' }, { value: 'high' }],
    defaultReasoningEffort: 'high',
  });
  assert.equal(effortOnly.capabilities.reasoningAdapter, 'anthropic-effort');
  assert.equal(effortOnly.parameters.reasoning.parameter, 'output_config.effort');

  const untrusted = runtimePresetForProfile('codex', {
    id: 'bad id with spaces',
    reasoningAdapter: 'openai',
    reasoningEfforts: [{ value: 'high' }],
  });
  assert.equal(untrusted, null);
});

test('reasoning-only patches stay inside the advertised efforts of a preset', () => {
  // Hugging Face presets advertise no reasoning efforts: a reasoning-only patch cannot apply.
  assert.equal(settingsPatchForReasoning(getPreset('huggingface-llama-3-3-70b'), 'high'), null);

  const reasoning = settingsPatchForReasoning(getPreset('codex-gpt-5-6-sol'), 'ultra');
  assert.deepEqual(reasoning, {
    codexModel: 'gpt-5.6-sol',
    codexReasoningEffort: 'ultra',
    codexReasoningAdapter: 'openai',
  });
  assert.equal(settingsPatchForReasoning(getPreset('codex-gpt-5-5'), 'ultra'), null);
});

test('legacy custom settings remain editable without selecting a preset first', () => {
  const custom = customPresetForSettings('huggingface', {
    huggingfaceModel: 'my-custom-model',
    huggingfaceContextWindow: 32768,
    huggingfaceMaxTokens: 8000,
    huggingfaceTemperature: 0.2,
    huggingfaceReasoningEffort: null,
    huggingfaceReasoningAdapter: 'none',
  });
  const patch = settingsPatchForPreset(custom, { model: 'my-custom-model-v2', maxOutputTokens: 9000 });
  assert.equal(custom.id, 'custom');
  assert.equal(patch.huggingfaceModel, 'my-custom-model-v2');
  assert.equal(patch.huggingfaceContextWindow, 32768);
  assert.equal(patch.huggingfaceMaxTokens, 9000);
  assert.equal(patch.huggingfaceReasoningAdapter, 'none');
});

test('provider clients receive native reasoning parameters and safe temperatures', () => {
  const huggingface = createChatModel({
    provider: 'huggingface', baseUrl: 'http://localhost/v1', model: 'meta-llama/Llama-3.3-70B-Instruct',
    apiKey: 'hf_test', numTokens: 8192, temperature: 0.2, reasoningEffort: 'none', reasoningAdapter: 'none',
  });
  assert.equal(huggingface.temperature, 0.2);
  assert.equal(huggingface.streaming, true);

  const codex = createChatModel({
    provider: 'codex', backend: 'api', baseUrl: 'http://localhost/v1', model: 'gpt-5.5',
    accessToken: 'test', numTokens: 65536, temperature: null, reasoningEffort: 'high', reasoningAdapter: 'openai',
  });
  assert.deepEqual(codex.reasoning, { effort: 'high' });
  assert.equal(codex.temperature, undefined);

  const claude = createChatModel({
    provider: 'claude', baseUrl: 'http://localhost', model: 'claude-opus-4-8',
    accessToken: 'test', numTokens: 65536, temperature: null, reasoningEffort: 'xhigh', reasoningAdapter: 'anthropic-adaptive',
  });
  assert.deepEqual(claude.thinking, { type: 'adaptive' });
  assert.deepEqual(claude.outputConfig, { effort: 'xhigh' });
  assert.equal(claude.temperature, undefined);

  const claudeEffortOnly = createChatModel({
    provider: 'claude', baseUrl: 'http://localhost', model: 'claude-opus-4-5',
    accessToken: 'test', numTokens: 65536, temperature: null,
    reasoningEffort: 'high', reasoningAdapter: 'anthropic-effort',
  });
  assert.notDeepEqual(claudeEffortOnly.thinking, { type: 'adaptive' });
  assert.deepEqual(claudeEffortOnly.outputConfig, { effort: 'high' });
});

test('every preset carries an indicative cost with a valid shape', () => {
  const catalog = publicCatalog();
  for (const preset of catalog.presets) {
    assert.ok(preset.cost, `${preset.id} should define cost`);
    for (const field of ['inputPer1M', 'outputPer1M']) {
      const value = preset.cost[field];
      assert.ok(value === null || (Number.isFinite(value) && value >= 0), `${preset.id}.cost.${field}`);
    }
    // USD is the catalog's currency, but a sovereign provider bills in its own (Sarvam is INR).
    // A non-USD rate would be unsafe to relax into: every renderer prefixes a "$" and sums the
    // numbers without FX (public/js/views/settings.js), so a foreign currency may only ever carry
    // null rates — the tag is provenance, not a comparable price.
    assert.ok(['USD', 'INR'].includes(preset.cost.currency), `${preset.id}.cost.currency`);
    if (preset.cost.currency !== 'USD') {
      assert.equal(preset.cost.inputPer1M, null, `${preset.id}.cost.inputPer1M`);
      assert.equal(preset.cost.outputPer1M, null, `${preset.id}.cost.outputPer1M`);
    }
    assert.match(preset.cost.asOf, /^\d{4}-\d{2}-\d{2}$/);
  }
  // BYoM Hugging Face usage is billed to the customer's own HF account.
  assert.equal(getPreset('huggingface-llama-3-3-70b').cost.inputPer1M, null);
  assert.equal(getPreset('claude-opus-4-8').cost.outputPer1M, 75);
});

test('catalog validation is backward compatible when cost is absent', () => {
  const stripped = JSON.parse(JSON.stringify(publicCatalog()));
  for (const preset of stripped.presets) delete preset.cost;
  delete stripped.complexityTiers;
  assert.equal(validateCatalog(stripped), stripped);
});

test('catalog validation rejects a negative cost', () => {
  const invalid = JSON.parse(JSON.stringify(publicCatalog()));
  invalid.presets[0].cost.inputPer1M = -1;
  assert.throws(() => validateCatalog(invalid), /cost\.inputPer1M/);
});

test('catalog validation rejects a tier that references an unknown preset', () => {
  const invalid = JSON.parse(JSON.stringify(publicCatalog()));
  invalid.complexityTiers[0].picks.execution = 'no-such-preset';
  assert.throws(() => validateCatalog(invalid), /unknown preset/);
});

test('catalog validation rejects a tier reasoning effort the preset does not support', () => {
  const invalid = JSON.parse(JSON.stringify(publicCatalog()));
  // Haiku only supports 'none'; asking for 'max' must be rejected.
  const quick = invalid.complexityTiers.find((tier) => tier.id === 'quick');
  quick.reasoningEffort.thinking = 'max';
  assert.throws(() => validateCatalog(invalid), /unsupported by/);
});

test('complexity tiers are ordered and exposed as ids', () => {
  assert.ok(COMPLEXITY_TIERS.length >= 2);
  assert.deepEqual(COMPLEXITY_TIER_IDS, COMPLEXITY_TIERS.map((tier) => tier.id));
  assert.ok(COMPLEXITY_TIER_IDS.includes('balanced'));
});

test('settingsPatchForTier maps a preset to every purpose role', () => {
  const patch = settingsPatchForTier('balanced');
  assert.ok(patch, 'balanced tier should resolve');
  assert.equal(patch.complexityTier, 'balanced');
  for (const role of MODEL_ROLES) {
    assert.equal(patch[`${role}LlmProvider`], 'claude');
    assert.equal(patch[`${role}LlmPresetId`], 'claude-sonnet-5');
  }
  // The shared per-provider block reflects the tier's model + reasoning effort.
  assert.equal(patch.claudeModel, 'claude-sonnet-5');
  assert.equal(patch.claudeReasoningEffort, 'medium');
});

test('settingsPatchForTier returns null for an unknown tier', () => {
  assert.equal(settingsPatchForTier('does-not-exist'), null);
  assert.equal(settingsPatchForTier(''), null);
  assert.equal(settingsPatchForTier(undefined), null);
});
