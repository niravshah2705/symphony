import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  A2UI_TOOLS_MCP,
  DEFAULT_MODEL_CATALOG,
  QODER_CATALOG_ENTRY,
  WEBFETCH_MCP,
  deriveCatalogSelection,
  type ByoRuntime,
  type ModelCatalogEntry,
} from '@fleet-local/shared';
import { buildTenantValues, type ByoRuntimeSpec, type TenantValuesConfig } from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';
import { manifestPreamble, renderTenantManifests } from '../src/onboarding/render-manifests.ts';

// Same fixture shape as onboard-config.test.ts: a qoder row and its a2ui twin, so the
// derivation has the twins to collapse between.
const digest = `ghcr.io/niravshah2705/symphony/qoder-runtime@sha256:${'a'.repeat(64)}`;
const byo = Object.fromEntries(
  (['qoder', 'deepagent', 'deepseek', 'opencode', 'gemini'] as ByoRuntime[]).map((runtime) => [
    runtime,
    {
      image: runtime === 'qoder' ? digest : '',
      command: `/usr/local/bin/${runtime}-runtime`,
      modelKeyEnv: runtime === 'qoder' ? '' : 'OPENAI_API_KEY',
      modelBaseUrlEnv: runtime === 'qoder' ? '' : 'OPENAI_BASE_URL',
    } satisfies ByoRuntimeSpec,
  ]),
) as Record<ByoRuntime, ByoRuntimeSpec>;

const cfg = (): TenantValuesConfig => ({
  snapshotRoot: 's3://ate-snapshots',
  litellmUrl: 'http://litellm.litellm.svc.cluster.local:4000',
  byo,
  qoderApiKeyEnv: 'QODER_API_KEY',
  qoderBearerOrigins: ['https://openapi.qoder.sh'],
  qoderGrantOrigins: ['https://*.qoder.sh'],
  npmGrantOrigins: ['https://registry.npmjs.org'],
  qoderModelBaseUrl: 'https://api.qoder.sh',
  openRouterByok: false,
  customClaudeImage: '',
  claudeMemUrl: '',
});

const catalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { id: 'qoder-a2ui', label: 'Qoder A2UI', model: 'qwen3.8-flash', runtime: 'qoder', surfaces: 'a2ui' },
  { id: 'qoder-a2ui-mcp', label: 'Qoder A2UI over MCP', model: 'qwen3.8-flash', runtime: 'qoder', surfaces: 'a2ui' },
];

const ORG = '11112222-3333-4444-5555-666677778888';
const dedicated = resolveNaming({ orgId: ORG, orgSlug: ORG, dedicatedPool: true });
const shared = resolveNaming({ orgId: ORG, orgSlug: ORG });

const rowsFor = (ids: readonly string[]) => catalog.filter((m) => ids.includes(m.id));
const valuesFor = (naming: typeof dedicated, ids: readonly string[]) =>
  buildTenantValues({ orgId: ORG, naming, projectId: 'proj-uuid', catalog: rowsFor(ids), cfg: cfg() });

// ---------------------------------------------------------------------------
// The pure half: the preamble every hand-apply path reads first.

test('dedicated preamble carries the raw objects onboarding applies outside the chart', () => {
  const doc = manifestPreamble({ naming: dedicated, orgId: ORG, orgSlug: ORG, catalog: rowsFor(['qoder-a2ui']) });
  for (const name of ['kind: Namespace', 'kind: ServiceAccount', 'kind: WorkerPool', `name: ${dedicated.namespace}`, `name: ${dedicated.workerPool}`, `name: ${dedicated.serviceAccount}`]) {
    assert.ok(doc.includes(name), `missing ${name}`);
  }
  assert.ok(doc.includes(`fleet.local/org-id: ${ORG}`));
  assert.ok(doc.includes('workerImage:'));
});

test('shared preamble provisions nothing and says who owns the namespace', () => {
  const doc = manifestPreamble({ naming: shared, orgId: ORG, orgSlug: ORG, catalog: rowsFor(['qoder']) });
  assert.ok(!doc.includes('kind: Namespace'));
  assert.ok(doc.includes('cluster infrastructure'));
});

test('the preamble names every secret key shape but never a secret value', () => {
  const doc = manifestPreamble({ naming: dedicated, orgId: ORG, orgSlug: ORG, catalog: rowsFor(['qoder-a2ui']) });
  assert.ok(doc.includes('secrets-litellm'));
  assert.ok(doc.includes('`key`'));
  assert.ok(doc.includes('QODER_PAT'));
  assert.ok(doc.includes('QODER_API_KEY'));
  // The one invariant a review artifact must keep: no material, only names.
  assert.ok(!/^ {0,4}data:/m.test(doc));
  assert.ok(!/[A-Za-z0-9+/]{40,}={0,2}/.test(doc.replace(/sha256:[a-f0-9]+/g, '')));
});

// ---------------------------------------------------------------------------
// The helm half: same vendored chart the BFF image ships. Skipped when the host has no
// helm binary (the route degrades the same way; the panel must not become a helm gate).

const helmAvailable = spawnSync('helm', ['version'], { encoding: 'utf8' }).status === 0;
const chartPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'deploy', 'charts', 'kagent-tenant');

test('helm template renders the kubectl-applyable object set for a derived row', { skip: !helmAvailable }, async () => {
  const derived = deriveCatalogSelection(catalog, {
    runtime: 'qoder',
    model: 'qwen3.8-flash',
    pluginIds: [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name],
  });
  assert.equal(derived.rowId, 'qoder-a2ui');
  const values = valuesFor(dedicated, [derived.rowId]);
  const out = await renderTenantManifests({
    values,
    naming: dedicated,
    orgId: ORG,
    orgSlug: ORG,
    catalog: rowsFor([derived.rowId]),
    chart: chartPath,
  });
  assert.equal(out.degraded, undefined);
  assert.ok(out.manifests);
  assert.ok(out.manifests.startsWith('# fleet-local tenant manifests'), 'preamble first');
  const kinds = [...out.manifests.matchAll(/^kind: (\S+)$/gm)].map((m) => m[1]);
  for (const kind of ['Namespace', 'WorkerPool', 'Agent', 'AgentTemplate', 'ModelConfig', 'Harness', 'EgressPolicy', 'RemoteMCPServer']) {
    assert.ok(kinds.includes(kind), `missing ${kind}`);
  }
  assert.ok(out.manifests.includes(`  name: ${dedicated.agent('qoder-a2ui')}`));
  assert.ok(out.manifests.includes(`  name: ${dedicated.template('qoder-a2ui')}`));
  assert.ok(out.manifests.includes(`  name: ${dedicated.model('qoder-a2ui')}`));
  // Exactly ONE agent triple: the simplified ask must not resurrect the row twins.
  assert.equal((out.manifests.match(/^kind: Agent$/gm) ?? []).length, 1);
  // Secrets are referenced by name only — no rendered material anywhere.
  assert.ok(!out.manifests.includes('stringData:'));
  assert.ok(!/data:\s*\{?\s*[A-Za-z0-9+/]{32,}/.test(out.manifests));
});

test('a derived single-row config renders exactly one model triple in the values document', () => {
  const derived = deriveCatalogSelection(catalog, {
    runtime: 'qoder',
    model: 'qwen3.8-flash',
    pluginIds: [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name],
  });
  const values = valuesFor(dedicated, [derived.rowId]) as unknown as Record<string, { name?: string }[]>;
  assert.equal(values.models.length, 1);
  assert.equal(values.agents.length, 1);
  assert.equal(values.templates.length, 1);
  // The twin rows are gone from the document — no agent-qoder-a2ui-mcp anywhere.
  assert.ok(!JSON.stringify(values).includes('qoder-a2ui-mcp'));
  // And the derivation's plugin answer drops claude-mem from the bindings.
  assert.ok(!JSON.stringify(values.templates).includes('claude-mem'));
});

test('a missing chart degrades with a reason instead of throwing', async () => {
  const out = await renderTenantManifests({
    values: valuesFor(dedicated, ['mock']),
    naming: dedicated,
    orgId: ORG,
    orgSlug: ORG,
    catalog: rowsFor(['mock']),
    chart: join(chartPath, 'no-such-chart'),
  });
  assert.match(out.degraded ?? '', /chart not found/);
  assert.ok(out.manifests?.includes('kind: Namespace'), 'namespace document still usable');
});
