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
  qoderJobTokenPlaceholder,
  QODER_TOKEN_PLACEHOLDER,
  QODER_TOKEN_PLACEHOLDER_ENV,
  type TenantValuesConfig,
} from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';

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

// Every name in the document comes from naming, so each mode is one input away. These
// three are the fixtures: the rest of the suite renders legacy (byte-compatibility with
// the live orgs) and the mode test below renders the other two.
const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';
const namings = {
  legacy: resolveNaming({ orgId: 'org-uuid', orgSlug: 'demo' }),
  shared: resolveNaming({ orgId: UUID, orgSlug: UUID }),
  dedicated: resolveNaming({ orgId: UUID, orgSlug: UUID, dedicatedPool: true }),
};
const input = (over: Partial<Parameters<typeof buildTenantValues>[0]> = {}) =>
  buildTenantValues({
    orgId: 'org-uuid',
    naming: namings.legacy,
    projectId: 'proj-uuid',
    catalog,
    cfg: cfg(),
    ...over,
  });

// The chart composes object names from tenant.namePrefix/<kind>-<name>/nameSuffix, so the
// values document must carry the decorations and nothing else may re-derive them.
test('each mode contributes its own namespace, pool, secret and name decorations', () => {
  assert.deepEqual(
    Object.entries(namings).map(([mode, naming]) => {
      const v = input({ orgId: naming.orgId, naming });
      return {
        mode,
        namespace: v.namespace,
        pool: v.workerPool.name,
        secret: v.litellm.apiKeySecret,
        tenant: v.tenant,
        // The qoder ModelConfig is the only per-model Secret reference; it must name
        // this tenant's own Secret in every mode, since substitution reads it by name.
        model: v.models.find((m) => m.name === 'qoder')?.apiKeySecret,
      };
    }),
    [
      {
        mode: 'legacy',
        namespace: 'org-demo',
        pool: 'org-demo',
        secret: 'litellm-demo-default',
        // tenant.id stays the slug: it is the snapshot segment and the label value the
        // live releases already carry.
        tenant: {
          id: 'demo',
          namePrefix: 'demo-',
          nameSuffix: '',
          snapshotRoot: 's3://ate-snapshots/demo',
        },
        model: 'litellm-demo-default',
      },
      {
        mode: 'shared',
        namespace: 'tenant-common',
        pool: 'pool-common',
        secret: 'secrets-litellm-60c90971',
        tenant: {
          id: UUID,
          namePrefix: '',
          nameSuffix: '-60c90971',
          snapshotRoot: `s3://ate-snapshots/${UUID}`,
        },
        model: 'secrets-litellm-60c90971',
      },
      {
        mode: 'dedicated',
        namespace: `tenant-${UUID}`,
        pool: `pool-${UUID}`,
        secret: 'secrets-litellm',
        tenant: {
          id: UUID,
          namePrefix: '',
          nameSuffix: '',
          snapshotRoot: `s3://ate-snapshots/${UUID}`,
        },
        model: 'secrets-litellm',
      },
    ],
  );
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
