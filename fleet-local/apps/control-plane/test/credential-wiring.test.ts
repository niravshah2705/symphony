import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  OPENCODE_CATALOG_ENTRY,
  QODER_CATALOG_ENTRY,
  byoDialsTenantLitellm,
  type ByoRuntime,
  type ByoRuntimeSpec,
  type ModelCatalogEntry,
} from '@fleet-local/shared';
import { buildTenantValues, type TenantValuesConfig } from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';
import { rewireTenantOpenRouter, type RewireSettings } from '../src/onboarding/rewire.ts';
import { withFakeCluster } from './fake-cluster.ts';

// A pasted key is only useful once something READS it, and the reader is the EgressPolicy the
// render creates. These drive the mid-life rewire against a fake cluster so the assertion is
// the document the upgrade carries: what moved, and — the half that matters more — what did not.
const OR_URL = 'https://openrouter.ai/api/v1';
const image = (r: string) => `ghcr.io/niravshah2705/symphony/${r}-runtime@sha256:${'a'.repeat(64)}`;
const byo = (over: Partial<Record<ByoRuntime, string>> = {}): Record<ByoRuntime, ByoRuntimeSpec> =>
  Object.fromEntries(
    (['qoder', 'deepagent', 'deepseek', 'opencode', 'gemini'] as const).map((runtime) => [
      runtime,
      {
        image: over[runtime] ?? (runtime === 'qoder' || runtime === 'deepagent' || runtime === 'opencode' ? image(runtime) : ''),
        command: `/usr/local/bin/${runtime}-runtime`,
        modelKeyEnv: byoDialsTenantLitellm(runtime) ? 'OPENAI_API_KEY' : '',
        modelBaseUrlEnv: byoDialsTenantLitellm(runtime) ? 'OPENAI_BASE_URL' : '',
      },
    ]),
  ) as Record<ByoRuntime, ByoRuntimeSpec>;

const baseCfg = {
  snapshotRoot: 's3://ate-snapshots',
  litellmUrl: 'http://litellm.litellm.svc.cluster.local:4000',
  byo: byo(),
  qoderApiKeyEnv: 'QODER_API_KEY',
  qoderBearerOrigins: ['https://openapi.qoder.sh', 'https://center.qoder.sh'],
  qoderGrantOrigins: ['https://*.qoder.sh'],
  qoderModelBaseUrl: 'https://api.qoder.sh',
  openRouterModelBaseUrl: OR_URL,
  openRouterApiKeyEnv: 'OPENROUTER_API_KEY',
  customClaudeImage: '',
  claudeMemUrl: '',
} satisfies Omit<TenantValuesConfig, 'tenantOpenRouterKey'>;

const catalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { ...DEEPAGENT_CATALOG_ENTRY },
  { ...OPENCODE_CATALOG_ENTRY },
];
const naming = resolveNaming({ orgId: 'org-uuid', orgSlug: 'demo', sharedNamespace: 'tenant-common' });
const project = { projectId: 'proj-uuid', projectSlug: 'default' };
const keySecret = { [`secret-${naming.secret}`]: JSON.stringify({ data: { OPENROUTER_API_KEY: Buffer.from('sk-or-v1-test').toString('base64') } }) };

/** The release as onboarding left it: pre-BYOK, dialing the tenant LiteLLM. */
const installed = (over: Record<string, unknown> = {}) => {
  const values = buildTenantValues({
    orgId: 'org-uuid',
    naming,
    projectId: 'proj-uuid',
    catalog,
    // The switch off, so the document is the one a tenant that pasted nothing runs today.
    cfg: { ...baseCfg, openRouterModelBaseUrl: '' },
  }) as unknown as Record<string, unknown>;
  return { ...values, ...over };
};

const settings = (over: Partial<RewireSettings> = {}): RewireSettings => ({
  chart: '/charts/kagent-tenant',
  modelCatalog: catalog,
  cfg: baseCfg,
  ...over,
});

const run = async (
  t: { after: (fn: () => void) => void },
  world: { values?: unknown; resources?: Record<string, string> },
  over: RewireSettings,
  input: Partial<Parameters<typeof rewireTenantOpenRouter>[0]> = {},
) => {
  let out: Awaited<ReturnType<typeof rewireTenantOpenRouter>> | undefined;
  const cluster = await withFakeCluster(t, { values: world.values ?? {}, resources: world.resources ?? {} }, async () => {
    out = await rewireTenantOpenRouter({
      orgId: 'org-uuid',
      orgSlug: 'demo',
      dedicatedPool: false,
      projects: [project],
      settings: over,
      ...input,
    });
  });
  return { out: out!, cluster };
};

test('the flip rewrites the BYO rows it moves and leaves the rest of the release alone', async (t) => {
  const cur = installed({
    // Facts of the release that no rewire has a claim on.
    harnesses: [...(installed().harnesses as { name: string }[]), { name: 'custom-claude', type: 'claude', image: image('claude') }],
    mcp: [{ name: 'webfetch', url: 'http://webfetch:8087/mcp' }, { name: 'operator-mcp', url: 'http://ops:1/mcp' }],
    egress: (installed().egress as { name: string; destinations: { origin: string }[] }[]).map((e) =>
      e.name === 'qoder' ? { ...e, destinations: [...e.destinations, { origin: 'https://plugin.example.com' }] } : e,
    ),
  });
  const { out, cluster } = await run(t, { values: cur, resources: keySecret }, settings());
  assert.equal(out.status, 'wired');
  const vals = cluster.upgrades[0] as Record<string, unknown[]>;
  const model = (vals.models as { name: string }[]).find((m) => m.name === 'deepagent')!;
  assert.equal((model as Record<string, unknown>).baseUrl, OR_URL);
  assert.equal((model as { model: string }).model, 'nvidia/nemotron-3-ultra-550b-a55b:free');
  assert.equal((model as { apiKeySecretKey: string }).apiKeySecretKey, 'OPENROUTER_API_KEY');
  const agent = (vals.agents as { name: string; egress?: string[] }[]).find((a) => a.name === 'deepagent-worker')!;
  assert.deepEqual(agent.egress, ['openrouter', 'otel']);
  const policies = vals.egress as { name: string; destinations?: { origin: string; authentication?: { secretRef?: { key?: string } } }[] }[];
  assert.deepEqual(policies.map((p) => p.name).sort(), ['openrouter', 'otel', 'qoder']);
  const or = policies.find((p) => p.name === 'openrouter')!;
  assert.deepEqual(or.destinations, [
    { origin: 'https://openrouter.ai', authentication: { header: 'authorization', prefix: 'Bearer ', secretRef: { name: naming.secret, key: 'OPENROUTER_API_KEY' } } },
  ]);
  // What the rewire must NOT do: clobber an object it has no claim on.
  assert.ok((vals.harnesses as { name: string }[]).some((h) => h.name === 'custom-claude'));
  assert.ok((vals.mcp as { name: string }[]).some((m) => m.name === 'operator-mcp'));
  const qoder = policies.find((p) => p.name === 'qoder')!;
  assert.ok(qoder.destinations?.some((d) => d.origin === 'https://plugin.example.com'), 'a hand-added destination survives');
  // Nothing else moves: the qoder row dials its own vendor before and after.
  assert.deepEqual(
    (vals.models as { name: string; baseUrl?: string }[]).find((m) => m.name === 'qoder')!.baseUrl,
    'https://api.qoder.sh',
  );
});

// t26's lesson: `kubectl patch harness … image` is how an operator canaries a runtime build,
// and a run that re-stamps the config digest silently reverts it. The env moves; the digest is
// the release's own.
test('a canary image the release carries survives the rewire', async (t) => {
  const cur = installed();
  const harnesses = (cur.harnesses as Record<string, unknown>[]).map((h) => (h.name === 'deepagent' ? { ...h, image: image('canary') } : h));
  const { out, cluster } = await run(t, { values: { ...cur, harnesses }, resources: keySecret }, settings());
  assert.equal(out.status, 'wired');
  const vals = cluster.upgrades[0] as Record<string, unknown[]>;
  const deepagent = (vals.harnesses as Record<string, unknown>[]).find((h) => h.name === 'deepagent')!;
  assert.equal(deepagent.image, image('canary'));
  assert.deepEqual(
    (deepagent.env as { name: string; value: string }[]).find((e) => e.name === 'OPENAI_BASE_URL'),
    { name: 'OPENAI_BASE_URL', value: OR_URL },
  );
});

// Every case below is a refusal, and a refusal must not write: the release is left exactly as
// it was rather than half-rewired.
test('a deployment without the switch off, a Secret without the key, or a release without BYO objects never upgrades', async (t) => {
  const cases: [string, unknown, RewireSettings, string][] = [
    ['switch off', installed(), settings({ cfg: { ...baseCfg, openRouterModelBaseUrl: '' } }), 'skipped'],
    ['no key in the Secret', installed(), settings(), 'skipped'],
    ['no BYO agent to rewire', installed({ agents: [], models: [], egress: [] }), settings(), 'unowned'],
    ['another tenant’s release', installed({ namespace: 'org-other' }), settings(), 'unowned'],
  ];
  for (const [label, values, cfg, expected] of cases) {
    const { out, cluster } = await run(t, { values, resources: label === 'no key in the Secret' ? {} : keySecret }, cfg);
    assert.equal(out.status, expected, `${label} must not be reported as wired`);
    assert.ok('reason' in out && out.reason !== '');
    assert.equal(cluster.upgrades.length, 0, `${label} must not upgrade anything`);
  }
});
