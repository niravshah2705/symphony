import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  DEEPSEEK_CATALOG_ENTRY,
  QODER_CATALOG_ENTRY,
  type ModelCatalogEntry,
} from '@fleet-local/shared';
import {
  ACTOR_OTLP,
  buildTenantValues,
  EGRESS_KEY_PLACEHOLDER,
  harnessName,
  mergeTenantBundles,
  qoderJobTokenPlaceholder,
  QODER_TOKEN_PLACEHOLDER,
  QODER_TOKEN_PLACEHOLDER_ENV,
  type BundleHarnessValue,
  type TenantValuesConfig,
} from '../src/onboarding/tenant-values.ts';

const digest = `ghcr.io/niravshah2705/symphony/qoder-runtime@sha256:${'a'.repeat(64)}`;
const claudeDigest = `ghcr.io/niravshah2705/symphony/claude-runtime@sha256:${'b'.repeat(64)}`;
const deepagentDigest = `ghcr.io/niravshah2705/symphony/deepagent-runtime@sha256:${'c'.repeat(64)}`;
const deepseekDigest = `ghcr.io/niravshah2705/symphony/deepseek-runtime@sha256:${'d'.repeat(64)}`;
const cfg = (over: Partial<TenantValuesConfig> = {}): TenantValuesConfig => ({
  snapshotRoot: 's3://ate-snapshots',
  litellmUrl: 'http://litellm.litellm.svc.cluster.local:4000',
  qoderRuntimeImage: digest,
  qoderAdapterCommand: '/usr/local/bin/qoder-runtime',
  qoderApiKeyEnv: 'QODER_API_KEY',
  qoderBearerOrigins: ['https://openapi.qoder.sh', 'https://center.qoder.sh'],
  qoderGrantOrigins: ['https://*.qoder.sh'],
  qoderModelBaseUrl: 'https://api.qoder.sh',
  customClaudeImage: claudeDigest,
  deepagentRuntimeImage: deepagentDigest,
  deepagentAdapterCommand: '/usr/local/bin/deepagent-runtime',
  deepagentModelKeyEnv: 'OPENAI_API_KEY',
  deepagentModelBaseUrlEnv: 'OPENAI_BASE_URL',
  deepseekRuntimeImage: deepseekDigest,
  deepseekAdapterCommand: '/usr/local/bin/deepseek-runtime',
  deepseekModelKeyEnv: 'DEEPSEEK_API_KEY',
  deepseekModelBaseUrlEnv: 'DEEPSEEK_BASE_URL',
  ...over,
});
const catalog: ModelCatalogEntry[] = [...DEFAULT_MODEL_CATALOG, { ...QODER_CATALOG_ENTRY }];
const byoCatalog: ModelCatalogEntry[] = [
  ...catalog,
  { ...DEEPAGENT_CATALOG_ENTRY },
  { ...DEEPSEEK_CATALOG_ENTRY },
];
const input = (over: Partial<Parameters<typeof buildTenantValues>[0]> = {}) =>
  buildTenantValues({
    orgId: 'org-uuid',
    orgSlug: 'demo',
    projectId: 'proj-uuid',
    secretName: 'litellm-demo-default',
    catalog,
    cfg: cfg(),
    ...over,
  });

test('the qoder agent binds a byo harness carrying the pinned image and command', () => {
  const v = input();
  const harness = v.harnesses.find((h) => h.name === 'qoder');
  assert.ok(harness, 'qoder harness missing');
  assert.equal(harness.type, 'byo');
  assert.match(harness.image ?? '', /@sha256:[a-f0-9]{64}$/);
  assert.deepEqual(harness.command, ['/usr/local/bin/qoder-runtime']);
  assert.equal(v.agents.find((a) => a.name === 'qoder-worker')?.harness, 'qoder');
  assert.equal(harnessName('qoder'), 'qoder');
});

// The Qoder agent dials Qoder itself. LiteLLM is out of the path, and the tenant's
// credential never enters the release: it is named as a Secret reference the egress
// gateway substitutes per call.
test('the qoder model config points at the Qoder endpoint with a Secret reference', () => {
  const v = input();
  const model = v.models.find((m) => m.name === 'qoder');
  assert.equal(model?.baseUrl, 'https://api.qoder.sh');
  assert.equal(model?.provider, 'OpenAI');
  assert.equal(model?.apiFormat, 'chatCompletions');
  assert.equal(model?.model, 'qwen3.8-flash');
  assert.equal(model?.apiKeySecret, 'litellm-demo-default');
  assert.equal(model?.apiKeySecretKey, 'QODER_API_KEY');
  assert.equal(model?.defaultHeaders?.['x-fleet-org-id'], 'org-uuid');
});

test('the credential is substituted at the gateway, never written into the release', () => {
  const v = input();
  assert.equal(v.egress.map((e) => e.name).join(','), 'qoder,otel');
  const policy = v.egress[0];
  assert.equal(policy.name, 'qoder');
  // kagent requires an exact origin for authentication, so only the hosts that send
  // `Bearer <job token>` carry the credential. The model hosts send a locally-derived
  // `Bearer COSY.<envelope>` instead, so they are granted without authentication —
  // substituting over a signature is what breaks the turn.
  const auth = (key: string) => ({
    header: 'authorization',
    prefix: 'Bearer ',
    secretRef: { name: 'litellm-demo-default', key },
  });
  assert.deepEqual(policy.destinations, [
    { origin: 'https://openapi.qoder.sh', authentication: auth('QODER_API_KEY') },
    { origin: 'https://center.qoder.sh', authentication: auth('QODER_API_KEY') },
    { origin: 'https://*.qoder.sh' },
  ]);
  assert.equal(v.agents.find((a) => a.name === 'qoder-worker')?.egress?.join(','), 'qoder,otel');

  // The runtime needs *a* token to put in its header; the gateway swaps the
  // placeholder for the Secret's value outside the sandbox.
  const harness = v.harnesses.find((h) => h.name === 'qoder');
  assert.deepEqual(
    (harness?.env ?? []).find((e) => e.name === QODER_TOKEN_PLACEHOLDER_ENV),
    { name: QODER_TOKEN_PLACEHOLDER_ENV, value: qoderJobTokenPlaceholder() },
  );
  assert.equal(QODER_TOKEN_PLACEHOLDER, 'kagent-egress-placeholder');
  for (const name of ['QODER_API_KEY', 'QODER_PAT', 'QODER_REFRESH_TOKEN']) {
    assert.equal(
      (harness?.env ?? []).some((e) => e.name === name),
      false,
      `Harness spec.env has no valueFrom: ${name} there is plaintext in the release`,
    );
  }
});

test('a bearer origin that is also in the grant list is authenticated once', () => {
  const v = input({
    cfg: cfg({
      qoderBearerOrigins: ['https://openapi.qoder.sh', 'https://openapi.qoder.sh'],
      qoderGrantOrigins: ['https://openapi.qoder.sh', 'https://*.qoder.sh'],
    }),
  });
  assert.deepEqual(
    v.egress[0].destinations.map((d) => d.origin),
    ['https://openapi.qoder.sh', 'https://*.qoder.sh'],
  );
});

// The gateway matches a granted origin against the Host the exporter sends, so the env
// value and the policy entry must be the same string — a port or a trailing label
// drifting apart reads as NXDOMAIN inside the Actor, not as a denial. One policy covers
// every BYO runtime, because each harness env advertises the endpoint through orgEnv.
test('the OTLP endpoint the Actor is given is the origin the policy grants', () => {
  const v = input();
  const env = v.harnesses.find((h) => h.name === 'qoder')?.env ?? [];
  assert.equal(env.find((e) => e.name === 'OTEL_EXPORTER_OTLP_ENDPOINT')?.value, ACTOR_OTLP);
  assert.deepEqual(v.egress.find((e) => e.name === 'otel')?.destinations, [{ origin: ACTOR_OTLP }]);
  assert.equal(v.agents.find((a) => a.name === 'qoder-worker')?.egress?.includes('otel'), true);
});

test('every byo runtime is granted the collector, and only the byo ones', () => {
  const v = input({ catalog: byoCatalog });
  for (const name of ['qoder-worker', 'deepagent-worker', 'deepseek-worker']) {
    assert.equal(v.agents.find((a) => a.name === name)?.egress?.includes('otel'), true, `${name} lost the telemetry grant`);
  }
  for (const name of ['claude-worker', 'codex-worker']) {
    assert.equal(
      (v.agents.find((a) => a.name === name)?.egress ?? []).includes('otel'),
      false,
      `${name} reaches the collector through the substrate pod-network route, not a policy`,
    );
  }
});

test('a qoder catalog entry with no image renders no qoder objects', () => {
  const v = input({ cfg: cfg({ qoderRuntimeImage: '' }) });
  for (const list of ['harnesses', 'models', 'templates', 'agents', 'egress'] as const) {
    assert.equal(
      v[list].some((e) => JSON.stringify(e).includes('qoder')),
      false,
      `${list} still mentions qoder`,
    );
  }
  // The rest of the tenant is untouched by the switch.
  assert.equal(v.agents.length, DEFAULT_MODEL_CATALOG.length);
  assert.equal(v.harnesses.map((h) => h.name).join(','), 'app,claude,codex,custom-claude');
});

// The custom-claude harness arrives from main (#361), where it was rendered
// inline in the workflow step. It lives here now, so onboarding and a sync run
// still render it: an org that loses it cannot start its existing custom agents.
test('custom-claude is always rendered, on the digest-pinned fleet image', () => {
  const v = input();
  const harness = v.harnesses.find((h) => h.name === 'custom-claude');
  assert.equal(harness?.type, 'claude');
  assert.equal(harness?.image, claudeDigest);
  assert.deepEqual(harness?.env, v.harnesses.find((h) => h.name === 'app')?.env);
});

test('an empty CUSTOM_CLAUDE_IMAGE renders no custom-claude harness', () => {
  const v = input({ cfg: cfg({ customClaudeImage: '' }) });
  assert.equal(v.harnesses.some((h) => h.name === 'custom-claude'), false);
  assert.equal(v.harnesses.map((h) => h.name).join(','), 'app,claude,codex,qoder');
});

test('the other runtimes render exactly as before', () => {
  const v = input();
  assert.deepEqual(v.models.find((m) => m.name === 'nemotron-claude'), { name: 'nemotron-claude', provider: 'Anthropic', model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free' });
  assert.equal(v.models.find((m) => m.name === 'nemotron-codex')?.apiFormat, 'responses');
  assert.equal(v.models.find((m) => m.name === 'mock')?.defaultHeaders?.['x-fleet-org-id'], 'org-uuid');
  assert.equal(v.agents.find((m) => m.name === 'mock-worker')?.harness, 'app');
  assert.equal(v.tenant.snapshotRoot, 's3://ate-snapshots/demo');
  assert.equal(v.namespace, 'org-demo');
  assert.deepEqual(v.commonLabels, { 'fleet.local/org-id': 'org-uuid', 'fleet.local/project-id': 'proj-uuid' });
});

// deepagent and deepseek have no spec.<runtime> CRD key, so their published images
// mount exactly the way qoder's does: workload.image + workload.command on a byo
// Harness, with the adapter reading the ADK bundle.
test('deepagent and deepseek bind a byo harness on their pinned images', () => {
  const v = input({ catalog: byoCatalog });
  const cases = [
    ['deepagent', deepagentDigest, '/usr/local/bin/deepagent-runtime'],
    ['deepseek', deepseekDigest, '/usr/local/bin/deepseek-runtime'],
  ] as const;
  for (const [name, image, command] of cases) {
    const harness = v.harnesses.find((h) => h.name === name);
    assert.ok(harness, `${name} harness missing`);
    assert.equal(harness.type, 'byo');
    assert.equal(harness.image, image);
    assert.deepEqual(harness.command, [command]);
    assert.equal(harnessName(name), name);
    const agent = v.agents.find((a) => a.name === `${name}-worker`);
    assert.equal(agent?.harness, name);
    assert.equal(agent?.egress?.join(','), 'litellm,otel');
  }
});

// spec.env has no valueFrom, so what lands in the release is the inert placeholder
// plus a base URL that is not a secret. The live key is substituted at the gateway.
test('the byo harness env carries the inert key and the LiteLLM base url', () => {
  const v = input({ catalog: byoCatalog });
  const env = (name: string) =>
    ((v.harnesses.find((h) => h.name === name)?.env ?? []) as { name: string; value: string }[]);
  assert.deepEqual(
    env('deepagent').filter((e) => e.name.startsWith('OPENAI_')),
    [
      { name: 'OPENAI_API_KEY', value: EGRESS_KEY_PLACEHOLDER },
      { name: 'OPENAI_BASE_URL', value: 'http://litellm.litellm.svc.cluster.local:4000/v1' },
    ],
  );
  assert.deepEqual(
    env('deepseek').filter((e) => e.name.startsWith('DEEPSEEK_')),
    [
      { name: 'DEEPSEEK_API_KEY', value: EGRESS_KEY_PLACEHOLDER },
      { name: 'DEEPSEEK_BASE_URL', value: 'http://litellm.litellm.svc.cluster.local:4000/v1' },
    ],
  );
});

test('the litellm policy substitutes the tenant virtual key on the in-cluster origin only', () => {
  const v = input({ catalog: byoCatalog });
  const policy = v.egress.find((e) => e.name === 'litellm');
  assert.deepEqual(policy?.destinations, [
    {
      origin: 'http://litellm.litellm.svc.cluster.local:4000',
      authentication: {
        header: 'authorization',
        prefix: 'Bearer ',
        secretRef: { name: 'litellm-demo-default', key: 'key' },
      },
    },
  ]);
});

test('a byo runtime with no image renders no harness, agent, or egress grant', () => {
  const v = input({ catalog: byoCatalog, cfg: cfg({ deepagentRuntimeImage: '', deepseekRuntimeImage: '' }) });
  assert.equal(v.harnesses.map((h) => h.name).join(','), 'app,claude,codex,custom-claude,qoder');
  assert.equal(v.egress.map((e) => e.name).join(','), 'qoder,otel');
  assert.equal(v.agents.some((a) => /deepagent|deepseek/.test(a.name)), false);
  assert.equal(v.models.some((m) => /deepagent|deepseek/.test(m.name)), false);
});

test('the byo models inherit the tenant LiteLLM endpoint', () => {
  const v = input({ catalog: byoCatalog });
  const model = v.models.find((m) => m.name === 'deepagent');
  assert.equal(model?.provider, 'OpenAI');
  assert.equal(model?.apiFormat, 'chatCompletions');
  assert.equal(model?.stream, true);
  // No per-model overrides: litellm.baseUrl / apiKeySecret carry it.
  assert.equal(model?.baseUrl, undefined);
  assert.equal(model?.apiKeySecret, undefined);
  assert.equal(model?.defaultHeaders?.['x-fleet-org-id'], 'org-uuid');
});

const bundleImage = `us-central1-docker.pkg.dev/p/r/claude-bundle@sha256:${'e'.repeat(64)}`;
const bundle = (over: Partial<BundleHarnessValue> = {}): BundleHarnessValue => ({
  name: 'bundle-claude',
  type: 'claude',
  image: bundleImage,
  model: catalog[1]?.id ?? catalog[0].id,
  ...over,
});

test('a bundle appends a harness, a template and a worker without touching the catalog objects', () => {
  const before = input();
  const v = input({ bundles: [bundle()] });
  assert.deepEqual(
    v.harnesses.map((h) => h.name),
    [...before.harnesses.map((h) => h.name), 'bundle-claude'],
  );
  const h = v.harnesses.at(-1)!;
  assert.equal(h.type, 'claude');
  assert.ok(!('command' in h), 'a claude engine must carry no workload.command: the chart fails the release');
  assert.deepEqual(h.env?.map((e) => e.name), ['OTEL_PROPAGATORS', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_RESOURCE_ATTRIBUTES']);
  assert.equal(v.templates.at(-1)?.name, 'bundle-claude-coding');
  assert.equal(v.templates.at(-1)?.modelConfig, bundle().model, 'a bundle may name its own model');
  assert.equal(v.agents.at(-1)?.harness, 'bundle-claude');
});

test('a byo bundle carries its adapter command and an unpinned image carries nothing', () => {
  const v = input({ bundles: [bundle({ name: 'bundle-goose', type: 'byo', adapter: '/usr/local/bin/goose-runtime' })] });
  assert.deepEqual(v.harnesses.at(-1)?.command, ['/usr/local/bin/goose-runtime']);

  // The CRD rejects a tag, and it does so after helm has mutated the release, so an
  // unpinned bundle is dropped from every list rather than rendering a broken one.
  const tagged = input({ bundles: [bundle({ image: 'ghcr.io/x/y:1.2.3' })] });
  assert.deepEqual(tagged.harnesses.map((h) => h.name), input().harnesses.map((h) => h.name));
  assert.equal(tagged.templates.some((t) => t.name === 'bundle-claude-coding'), false);
  assert.equal(tagged.agents.some((a) => a.name === 'bundle-claude-worker'), false);

  assert.throws(() => mergeTenantBundles({}, [bundle({ type: 'byo' })], 'org-uuid'), /needs its adapter command/);
});

test('merging onto a live release replaces the bundle entries and nothing else', () => {
  const live = {
    models: [{ name: 'openai-gpt-4o-mini' }, { name: 'claude-sonnet-4-5' }],
    harnesses: [{ name: 'app', type: 'kagent' }, { name: 'bundle-claude', type: 'byo', image: 'old@sha256:' + '0'.repeat(64) }],
    templates: [{ name: 'assistant', modelConfig: 'openai-gpt-4o-mini' }, { name: 'bundle-claude-coding', modelConfig: 'claude-sonnet-4-5' }],
    agents: [{ name: 'assistant', template: 'assistant', harness: 'app' }, { name: 'bundle-claude-worker', template: 'bundle-claude-coding', harness: 'bundle-claude' }],
  };
  const merged = mergeTenantBundles(live, [bundle({ type: 'byo', adapter: '/usr/local/bin/claude-runtime' })], 'org-uuid') as typeof live;
  assert.deepEqual(merged.harnesses.map((h) => h.name), ['app', 'bundle-claude'], 'one entry per bundle, replaced not appended');
  assert.equal(merged.harnesses[1].image, bundleImage, 'the stale image is gone');
  assert.deepEqual(merged.templates.map((t) => t.name), ['assistant', 'bundle-claude-coding']);
  assert.deepEqual(merged.agents.map((a) => a.name), ['assistant', 'bundle-claude-worker']);
});

test('a merge falls back to a model the release has, and renders no template when it has none', () => {
  const live = {
    models: [{ name: 'openai-gpt-4o-mini' }],
    harnesses: [{ name: 'app', type: 'kagent' }],
    templates: [{ name: 'x-coding', modelConfig: 'openai-gpt-4o-mini' }],
    agents: [{ name: 'x-worker', template: 'x-coding', harness: 'app' }],
  };
  const merged = mergeTenantBundles(live, [bundle()], 'org-uuid') as unknown as { templates: { modelConfig: string }[] };
  assert.equal(merged.templates[1].modelConfig, 'openai-gpt-4o-mini', 'a bundle naming a model the release lacks falls back');

  const bare = mergeTenantBundles({ harnesses: [] }, [bundle()], 'org-uuid') as unknown as { harnesses: unknown[]; templates: unknown[]; agents: unknown[] };
  assert.equal(bare.harnesses.length, 1, 'the harness is still pullable infrastructure worth rendering');
  assert.deepEqual([bare.templates, bare.agents], [[], []], 'a template with no ModelConfig to name would fail the chart');
});
