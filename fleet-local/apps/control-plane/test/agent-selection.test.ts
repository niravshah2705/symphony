import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BYO_RUNTIMES,
  byoDialsTenantLitellm,
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  DEEPSEEK_CATALOG_ENTRY,
  OPENCODE_CATALOG_ENTRY,
  QODER_CATALOG_ENTRY,
  selectCatalog,
  type ByoRuntime,
  type ModelCatalogEntry,
} from '@fleet-local/shared';
import { buildTenantValues, type ByoRuntimeSpec, type TenantValuesConfig } from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';
import { readyAgentNames, agentStep } from '../src/onboarding/steps/agent.ts';
import { defaultAgentName } from '../src/onboarding/steps/attach.ts';
import { chatModels } from '../src/routes/chat.ts';
import { defaultProjectAgent } from '../src/a2a/facade.ts';
import { config } from '../src/config.ts';
import type { OrgRow } from '../src/db/orgs.ts';
import type { ProjectRow } from '../src/db/projects.ts';
import type { StepContext } from '../src/onboarding/machine.ts';
import { withFakeCluster } from './fake-cluster.ts';

// orgs.agent_ids is a restriction on the deployment catalog, and one derived value — the
// org's provisioned catalog — has to agree across the renderer, the wait, the project
// binding, the picker and the A2A turn. Each test below is one of those five reading the
// same subset, because the failure mode of any one of them drifting is an Agent name with
// no object behind it (or an object nobody was asked for).
const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';
const digest = (c: string) => `ghcr.io/niravshah2705/symphony/x@sha256:${c.repeat(64)}`;

// The BYO table this deployment is configured with: the three proven runtimes have an
// image, the rest do not, which is the state a row is dropped on.
const byoConfig = (): Record<ByoRuntime, ByoRuntimeSpec> => {
  const images: Partial<Record<ByoRuntime, string>> = {
    qoder: digest('a'),
    deepagent: digest('c'),
    deepseek: digest('d'),
  };
  return Object.fromEntries(
    BYO_RUNTIMES.map((runtime) => {
      const litellm = byoDialsTenantLitellm(runtime);
      return [
        runtime,
        {
          image: images[runtime] ?? '',
          command: `/usr/local/bin/${runtime}-runtime`,
          modelKeyEnv: litellm ? (runtime === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY') : '',
          modelBaseUrlEnv: litellm ? (runtime === 'deepseek' ? 'DEEPSEEK_BASE_URL' : 'OPENAI_BASE_URL') : '',
        },
      ];
    }),
  ) as Record<ByoRuntime, ByoRuntimeSpec>;
};

const cfg: TenantValuesConfig = {
  snapshotRoot: 's3://ate-snapshots',
  litellmUrl: 'http://litellm.litellm.svc.cluster.local:4000',
  byo: byoConfig(),
  qoderApiKeyEnv: 'QODER_API_KEY',
  qoderBearerOrigins: ['https://openapi.qoder.sh'],
  qoderGrantOrigins: ['https://*.qoder.sh'],
  qoderModelBaseUrl: 'https://api.qoder.sh',
  npmGrantOrigins: ['https://registry.npmjs.org'],
  customClaudeImage: '',
};

const fullCatalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { ...DEEPAGENT_CATALOG_ENTRY },
  { ...DEEPSEEK_CATALOG_ENTRY },
  { ...OPENCODE_CATALOG_ENTRY },
];

test('a declined row loses its model, template, agent and egress grant together', () => {
  const v = buildTenantValues({
    orgId: UUID,
    naming: resolveNaming({ orgId: UUID, orgSlug: UUID }),
    projectId: 'proj-uuid',
    catalog: selectCatalog(fullCatalog, ['qoder']),
    cfg,
  });
  assert.deepEqual(v.models.map((m) => m.name), ['qoder']);
  assert.deepEqual(v.templates.map((t) => t.name), ['qoder-coding']);
  assert.deepEqual(v.agents.map((a) => a.name), ['qoder-worker']);
  // hasClaude/hasCodex come from the catalog passed in, so the codex and claude
  // adapters are not rendered for an org that never asked for them. `app` is the
  // shared kagent harness and stays: the chart's templates reference it by default.
  assert.deepEqual(v.harnesses.map((h) => h.name), ['app', 'qoder']);
  // `otel` accompanies every byo row: the harness advertises OTEL_EXPORTER_OTLP_ENDPOINT
  // unconditionally, so the telemetry hop is granted where the dependency is created.
  assert.deepEqual(v.egress.map((e) => e.name), ['qoder', 'otel', 'npm']);
  assert.equal(v.agents[0]?.egress?.join(','), 'qoder,otel,npm');
});

test('a byo row that is declined grants no litellm substitution', () => {
  const v = buildTenantValues({
    orgId: UUID,
    naming: resolveNaming({ orgId: UUID, orgSlug: UUID }),
    projectId: 'proj-uuid',
    catalog: selectCatalog(fullCatalog, ['qoder', 'deepagent']),
    cfg,
  });
  assert.deepEqual(v.agents.map((a) => a.name), ['qoder-worker', 'deepagent-worker']);
  assert.deepEqual(v.egress.map((e) => e.name), ['qoder', 'litellm-deepagent', 'otel', 'npm']);
  assert.equal(v.harnesses.some((h) => h.name === 'deepseek'), false);
});

// The wait is what costs 300s per row, so a declined agent must not be in it — and the
// wizard's `skipped` column must still name it, since that is how an operator sees that
// the absence was their own selection rather than a failed install.
test('the agent step waits on the subset and reports the rest as skipped', async (t) => {
  const ready = config.modelCatalog.filter((m) => !m.experimental).map((m) => m.id);
  assert.ok(ready.length >= 2, 'the deployment catalog must offer at least two rows');
  const picked = ready.slice(0, 2);
  const ctx: StepContext = {
    orgId: 'org-uuid',
    orgSlug: 'demo',
    orgName: 'Demo',
    userId: 'user-uuid',
    userEmail: 'nirav@example.com',
    dedicatedPool: false,
    agentIds: picked,
    results: {},
  };
  let result: { agentNames: string[]; skipped: string[] } | undefined;
  const cluster = await withFakeCluster(t, {}, async () => {
    result = (await agentStep(ctx)) as { agentNames: string[]; skipped: string[] };
  });
  const expected = picked.map((id) => `demo-agent-${id}-worker`);
  assert.deepEqual(result?.agentNames, expected);
  const waits = cluster.commands.filter((line) => line.startsWith('kubectl wait'));
  assert.equal(waits.length, expected.length, `waits issued: ${waits.join(' | ')}`);
  for (const name of expected) {
    assert.ok(waits.some((line) => line.includes(`agents.api.kagent.dev/${name} `)), `no wait for ${name}`);
  }
  // `skipped` is the whole catalog minus the subset: the declined rows are listed there, so
  // the wizard distinguishes "you did not ask for it" from "it failed to become Ready".
  assert.deepEqual(
    result?.skipped,
    config.modelCatalog.map((m) => `demo-agent-${m.id}-worker`).filter((n) => !expected.includes(n)),
  );
});

test('readyAgentNames is the subset intersection, in catalog order', () => {
  const legacy = resolveNaming({ orgId: 'org-uuid', orgSlug: 'demo' });
  assert.deepEqual(readyAgentNames(legacy, selectCatalog(fullCatalog, ['claude', 'qoder'])), [
    'demo-agent-claude-worker',
    'demo-agent-qoder-worker',
  ]);
  // An experimental row survives selection: it is rendered, only never waited on.
  // deepseek is the exemplar because deepagent's turn settled and cleared the flag.
  assert.deepEqual(readyAgentNames(legacy, selectCatalog(fullCatalog, ['mock', 'deepseek'])), [
    'demo-agent-mock-worker',
  ]);
});

test('a subset that excludes the catalog default binds the first selected agent', () => {
  const legacy = resolveNaming({ orgId: 'org-uuid', orgSlug: 'demo' });
  const shared = resolveNaming({ orgId: UUID, orgSlug: UUID });
  assert.equal(defaultAgentName(legacy, selectCatalog(fullCatalog, ['claude', 'qoder'])), 'demo-agent-claude-worker');
  assert.equal(defaultAgentName(shared, selectCatalog(fullCatalog, ['qoder'])), `agent-qoder-worker-${UUID.slice(0, 8)}`);
  // Selections that match nothing fall back to the whole catalog, so the binding is
  // never a name nobody rendered.
  assert.equal(defaultAgentName(legacy, selectCatalog(fullCatalog, ['ghost'])), 'demo-agent-mock-worker');
});

test('the picker offers exactly the selected, proven rows', () => {
  assert.deepEqual(
    chatModels(selectCatalog(fullCatalog, ['mock', 'deepseek'])).map((m) => m.id),
    ['mock'],
  );
  assert.deepEqual(
    chatModels(selectCatalog(fullCatalog, ['mock', 'deepagent'])).map((m) => m.id),
    ['mock', 'deepagent'],
  );
  // Named, not counted. `fullCatalog.length - 1` held while exactly one row was gated, and
  // it would still "pass" if a second proven row went experimental while a gated one came
  // back — the assertion has to say which rows the picker hides and which it shows.
  assert.deepEqual(
    chatModels(selectCatalog(fullCatalog, [])).map((m) => m.id).sort(),
    [...DEFAULT_MODEL_CATALOG.map((m) => m.id), 'qoder', 'deepagent', 'opencode'].sort(),
  );
});

// The A2A card resolves the same default the attach step wrote. Both read org.agent_ids,
// so a subset org cannot get a card that points at an Agent it declined.
test('the facade default agent follows the org row restriction', () => {
  const org = (over: Partial<OrgRow> = {}): OrgRow => ({
    id: UUID,
    slug: UUID,
    name: 'Demo',
    status: 'active',
    dedicated_pool: false,
    agent_ids: [],
    onboard_config: {},
    ...over,
  });
  const project = (over: Partial<ProjectRow> = {}): ProjectRow => ({
    id: 'proj-uuid',
    org_id: UUID,
    slug: 'default',
    name: 'Default',
    agent_name: null,
    agent_namespace: null,
    ...over,
  });
  const ids = config.modelCatalog.filter((m) => !m.default && !m.experimental).map((m) => m.id);
  const first = ids[0]!;
  const got = defaultProjectAgent(org({ agent_ids: ids }), project({ agent_namespace: 'tenant-common' }));
  assert.deepEqual(got, { namespace: 'tenant-common', agent: `agent-${first}-worker-${UUID.slice(0, 8)}` });
  // No restriction means the whole catalog, default row and all.
  assert.equal(
    defaultProjectAgent(org(), project({ agent_namespace: 'tenant-common' })).agent,
    `agent-${config.modelCatalog.find((m) => m.default)?.id ?? config.modelCatalog[0]?.id}-worker-${UUID.slice(0, 8)}`,
  );
});
