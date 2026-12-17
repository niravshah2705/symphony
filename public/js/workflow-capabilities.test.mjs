import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createCapabilitiesReader,
  createCatalogReader,
  harnessChoices,
  modelConfigChoices,
  mcpChoices,
  modelConfigEmptyLabel,
  modelFamilyChoices,
  familyProviders,
  modelChoices,
  capabilitiesSummary,
  clusterReadProblem,
  EMPTY_CAPABILITIES,
} from './workflow-capabilities.mjs';

function reader(responses) {
  const calls = [];
  const capabilities = createCapabilitiesReader({
    read: async () => {
      calls.push(1);
      const next = responses.shift() ?? responses[0];
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { capabilities, calls };
}

const ENABLED = Object.freeze({
  enabled: true,
  namespace: 'fleet-agents',
  harnesses: ['my-first-harness', 'codex', 'my-first-harness', '  '],
  modelConfigs: ['openrouter-model-config', 'default-model-config'],
  remoteMcpServers: ['kagent-tool-server'],
  agentTemplates: [],
  // The other two kinds the render path can name, plus the group discovery. An
  // agent list the reader dropped would leave the preflight panel unable to say
  // an Agent name is already taken.
  agents: ['full-lifecycle-plan'],
  egressPolicies: ['deny-cluster-egress'],
  api: { ok: true, group: 'api.kagent.dev', expected: 'v1alpha3', served: ['v1alpha2', 'v1alpha3'], storage: 'v1alpha3' },
});

test('the reader carries every kind the render path can name', async () => {
  const { capabilities } = reader([ENABLED]);
  const caps = await capabilities.load('org-a');
  assert.deepEqual(caps.agents, ['full-lifecycle-plan']);
  assert.deepEqual(caps.egressPolicies, ['deny-cluster-egress']);
  assert.equal(caps.api.ok, true, 'the group discovery survives the read');
  assert.deepEqual(caps.api.served, ['v1alpha2', 'v1alpha3']);
  assert.match(capabilitiesSummary(caps), /1 EgressPolicy/);
  assert.match(capabilitiesSummary(caps), /1 Agent/, 'the Agents already in the namespace are counted too');
});

test('a cluster that does not serve the pinned version is said out loud', () => {
  const withApi = (api) => ({ ...EMPTY_CAPABILITIES, enabled: true, api });
  assert.equal(clusterReadProblem(null), '', 'nothing read is not a version problem');
  assert.equal(clusterReadProblem(EMPTY_CAPABILITIES), '', 'an unread group is not a reason to withhold the canvas');
  assert.equal(clusterReadProblem(withApi({ ok: true })), '');
  assert.match(clusterReadProblem(withApi({ ok: false, missing: true, group: 'api.kagent.dev' })), /No api\.kagent\.dev objects are installed/);
  assert.match(
    clusterReadProblem(withApi({ ok: false, mismatch: true, expected: 'v1alpha3', served: ['v1alpha1'] })),
    /does not serve v1alpha3: it has v1alpha1/,
  );
  assert.match(
    clusterReadProblem(withApi({ ok: false, error: 'socket hang up' })),
    /socket hang up/,
    'an unreadable group still reports the lists that did answer',
  );
});

test('the reader, not the card, turns a discovery code into its two failure shapes', async () => {
  const { capabilities } = reader([{
    ...ENABLED,
    api: { ok: false, code: 'kagent_version_mismatch', group: 'api.kagent.dev', expected: 'v1alpha3', served: ['v1alpha1'], storage: 'v1alpha1' },
  }]);
  const caps = await capabilities.load('org-a');
  assert.equal(caps.api.mismatch, true);
  assert.equal(caps.api.missing, false);
  assert.match(clusterReadProblem(caps), /Publish renders v1alpha3/);
});

test('the reader dedupes concurrent opens and caches only a real answer', async () => {
  const { capabilities, calls } = reader([ENABLED]);
  const [first, second] = await Promise.all([capabilities.load('org-a'), capabilities.load('org-a')]);
  assert.equal(calls.length, 1, 'two node inspectors opened at once are one cluster read');
  assert.deepEqual(first, second);
  assert.equal(first.namespace, 'fleet-agents');
  assert.deepEqual(first.harnesses, ['my-first-harness', 'codex'], 'a duplicated or blank name is not a second choice');

  await capabilities.load('org-a');
  assert.equal(calls.length, 1, 'an enabled read is cached for the next inspector');

  capabilities.forget('org-a');
  await capabilities.load('org-a');
  assert.equal(calls.length, 2, 'forget is the seam a re-read after an operator changes the cluster uses');

  await capabilities.load('org-b');
  assert.equal(calls.length, 3, 'the cache is keyed per organization, not global');
});

test('a refused or failed read is remembered, and only an explicit re-read asks again', async () => {
  const { capabilities, calls } = reader([
    { enabled: false, reason: 'kagent_not_configured' },
    new Error('gateway unavailable'),
    ENABLED,
  ]);
  const off = await capabilities.load('org-a');
  assert.equal(off.enabled, false);
  assert.equal(off.reason, 'kagent_not_configured');
  assert.deepEqual(off.modelConfigs, []);

  await capabilities.load('org-a');
  await capabilities.load('org-a');
  assert.equal(calls.length, 1, 'the inspector redraws on every edit; a refusal must not turn that into a request per redraw');
  assert.deepEqual(capabilities.peek('org-a'), off, 'a refusal is what the field shows, so the summary can name the reason');

  const failed = await capabilities.load('org-a', { force: true });
  assert.equal(failed.enabled, false, 'a thrown read degrades to no cluster names rather than rejecting the inspector');
  assert.equal(failed.reason, 'read_failed');
  assert.match(failed.error, /gateway unavailable/);

  const on = await capabilities.load('org-a', { force: true });
  assert.equal(on.enabled, true, 'force is how a designer picks up a cluster the operator just turned on');
  assert.equal(calls.length, 3);
  assert.equal(capabilities.peek('org-a').namespace, 'fleet-agents');
});

test('choices put what the namespace holds above what the platform ships', () => {
  const { capabilities } = reader([ENABLED]);
  return capabilities.load('org-a').then((caps) => {
    const harnesses = harnessChoices(caps, ['claude-code', 'codex', 'otel']);
    assert.deepEqual(harnesses.map((item) => item.value), ['my-first-harness', 'codex', 'claude-code', 'otel']);
    assert.equal(harnesses[0].source, 'cluster');
    assert.equal(harnesses[1].source, 'cluster');
    assert.equal(harnesses[2].source, 'platform', 'a platform harness is offered but marked as not yet deployed');

    assert.deepEqual(modelConfigChoices(caps).map((item) => item.value), ['openrouter-model-config', 'default-model-config']);
    assert.deepEqual(mcpChoices(caps).map((item) => item.value), ['kagent-tool-server']);
    assert.equal(modelConfigEmptyLabel(caps), 'Cluster default (from the Harness)');
    assert.match(capabilitiesSummary(caps), /fleet-agents/);
  });
});

test('an empty namespace and an unread one are described differently', () => {
  const bare = { enabled: true, namespace: '', harnesses: [], modelConfigs: [], remoteMcpServers: [], agentTemplates: [] };
  assert.equal(modelConfigEmptyLabel(null), 'Reading the cluster…');
  assert.equal(modelConfigEmptyLabel(bare), 'No ModelConfig in this namespace');
  assert.equal(modelConfigEmptyLabel({ enabled: false }), 'No ModelConfig names available (kagent not configured)');
  assert.match(capabilitiesSummary(null), /Reading the cluster/);
  assert.match(capabilitiesSummary({ enabled: false, reason: 'kagent_not_configured' }), /503/);
  assert.deepEqual(harnessChoices(null, ['codex']), [{ value: 'codex', label: 'codex', source: 'platform' }]);
});

test('global runtime images slot between cluster names and the static list', () => {
  const caps = { harnesses: ['my-first-harness'] };
  const globalImages = [{ runtime: 'claude', image: 'ghcr.io/x/claude-runtime', version: '2.1.326' }, { runtime: 'codex', image: '', version: '' }];
  const choices = harnessChoices(caps, ['claude-code', 'codex', 'openspec'], globalImages);
  assert.deepEqual(choices.map((item) => [item.value, item.source]), [
    ['my-first-harness', 'cluster'],
    ['claude', 'global'],
    ['codex', 'global'],
    ['claude-code', 'platform'],
    ['openspec', 'platform'],
  ]);
});

test('model families come from the served registry, models from the preset providers it claims', () => {
  const presets = [
    { id: 'claude-opus-4-8', provider: 'claude', model: 'claude-opus-4-8', label: 'Claude Opus' },
    { id: 'gpt-5-codex', provider: 'codex', model: 'gpt-5-codex', label: 'GPT-5 Codex' },
    { id: 'huggingface-deepseek-v3', provider: 'huggingface', model: 'deepseek-ai/DeepSeek-V3-0324', label: 'DeepSeek V3' },
  ];
  const families = [
    { id: 'anthropic', label: 'Anthropic Claude', icon: 'anthropic', providers: ['claude'], order: 10, enabled: true, sovereign: 'usa' },
    { id: 'openai', label: 'OpenAI', icon: 'openai', providers: ['codex'], order: 20, enabled: true },
    { id: 'bedrock', label: 'AWS Bedrock', icon: 'graph', providers: [], order: 30, enabled: true },
    { id: 'byok', label: 'Bring your own model', icon: 'byom', providers: ['huggingface'], order: 40, enabled: true, sovereign: null },
    { id: 'vertexai', label: 'Google Vertex AI', icon: 'chart', providers: [], order: 50, enabled: false },
  ];
  assert.deepEqual(modelFamilyChoices(families).map((item) => [item.value, item.label, item.source]), [
    ['anthropic', 'Anthropic Claude', 'global'],
    ['openai', 'OpenAI', 'global'],
    ['bedrock', 'AWS Bedrock', 'global'],
    ['byok', 'Bring your own model', 'global'],
  ], 'a disabled family leaves the new-selection list, and the label is the registry\'s');

  // A graph saved on a family that has since been hidden or deleted still shows
  // what it holds: the field must not silently rewrite the value. A hidden
  // family keeps its registry label on that node; only a family the file no
  // longer lists at all falls back to the bare saved id.
  assert.deepEqual(modelFamilyChoices(families, 'vertexai').map((item) => [item.value, item.label, item.source]), [
    ['anthropic', 'Anthropic Claude', 'global'],
    ['openai', 'OpenAI', 'global'],
    ['bedrock', 'AWS Bedrock', 'global'],
    ['byok', 'Bring your own model', 'global'],
    ['vertexai', 'Google Vertex AI', 'global'],
  ]);
  assert.deepEqual(modelFamilyChoices(families, 'mistral').map((item) => item.value).slice(-1), ['mistral']);
  assert.deepEqual(modelFamilyChoices([], 'mistral'), [{ value: 'mistral', label: 'mistral', icon: '', sovereign: '', source: 'saved' }]);
  assert.deepEqual(modelFamilyChoices([]), [], 'an unread catalog offers no families rather than an invented list');
  // The sovereign filter is the registry's own origin, carried through rather
  // than re-derived: a family with none reads as '' exactly like a family whose
  // models have no single origin.
  assert.deepEqual(modelFamilyChoices(families).map((item) => [item.value, item.sovereign]), [
    ['anthropic', 'usa'],
    ['openai', ''],
    ['bedrock', ''],
    ['byok', ''],
  ], 'a family\'s origin must survive the projection to the browser');

  assert.deepEqual(modelChoices(presets, 'anthropic', families), [{ value: 'claude-opus-4-8', label: 'Claude Opus · claude-opus-4-8', source: 'global' }]);
  assert.deepEqual(modelChoices(presets, 'byok', families).map((item) => item.value), ['huggingface-deepseek-v3']);
  assert.deepEqual(modelChoices(presets, 'bedrock', families), [], 'a family that claims no provider has no preset models');
  assert.deepEqual(modelChoices(presets, 'anthropic', []), [], 'without the registry there is no provider mapping to filter by');
  assert.deepEqual(modelChoices(presets, '', families), []);
  assert.deepEqual(familyProviders(families, 'byok'), ['huggingface']);
  assert.deepEqual(familyProviders(families, 'nope'), []);
});

test('the catalog reader reads once and retries only on demand', async () => {
  let calls = 0;
  const catalog = createCatalogReader({
    read: async () => {
      calls += 1;
      if (calls === 1) throw new Error('offline');
      return {
        harnesses: [{ runtime: 'claude' }],
        modelFamilies: [{ id: 'anthropic', label: 'Anthropic Claude', providers: ['claude'] }],
        modelFamilyProblems: [],
        plugins: [{ id: 'ecc' }],
        skills: [],
        harnessTemplates: [{ id: 'codex-sarvam', harness: 'codex', sovereign: 'india' }],
        harnessTemplateProblems: [],
        harnessTemplateGaps: [{ harness: 'deepseek', reason: 'not selectable in the designer' }],
        sovereignProviders: { sarvam: { sovereign_region: 'INDIA' } },
      };
    },
  });
  const refused = await catalog.load();
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.modelFamilies, [], 'a refused read carries an empty family list, not undefined');
  assert.deepEqual(refused.harnessTemplates, [], 'a refused read carries an empty template list, not undefined');
  assert.deepEqual(refused.harnessTemplateGaps, [], 'a refused read carries an empty gap list, not undefined');
  assert.deepEqual(refused.sovereignProviders, {}, 'a refused read carries an empty origin map, not undefined');
  assert.equal(catalog.peek().ok, false);
  await catalog.load();
  assert.equal(calls, 1, 'a refused read is remembered, not re-issued');
  const settled = await catalog.load({ force: true });
  assert.equal(settled.ok, true);
  assert.equal(settled.plugins.length, 1);
  assert.deepEqual(settled.modelFamilies.map((family) => family.id), ['anthropic'], 'the reader must not drop the family registry');
  assert.deepEqual(settled.harnessTemplates.map((template) => template.id), ['codex-sarvam'], 'the reader must not drop the template store');
  assert.deepEqual(settled.harnessTemplateGaps.map((gap) => gap.harness), ['deepseek'], 'a page rendering templates must be able to render the gaps');
  assert.deepEqual(settled.sovereignProviders, { sarvam: { sovereign_region: 'INDIA' } }, 'the reader must not drop the origin projection');
  assert.equal(calls, 2);
});
