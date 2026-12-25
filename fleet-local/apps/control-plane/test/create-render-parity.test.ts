import test from 'node:test';
import assert from 'node:assert/strict';
import {
  A2UI_TOOLS_MCP,
  CLAUDE_MEM_MCP_NAME,
  DECISION_MCP,
  DECISION_SUBAGENT_NAME,
  DEFAULT_MODEL_CATALOG,
  MARKITDOWN_MCP,
  PLUGIN_CATALOG,
  QODER_CATALOG_ENTRY,
  SYSTEM_MESSAGE_PRESETS,
  WEBFETCH_MCP,
  defaultSetupPluginIds,
  deriveCatalogSelection,
  normalizeAgentSelection,
  resolveOnboardConfig,
  selectCatalog,
  type ByoRuntime,
  type ModelCatalogEntry,
  type OrgOnboardConfig,
} from '@fleet-local/shared';
import { buildTenantValues, type ByoRuntimeSpec, type TenantValuesConfig } from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';

// The claim the New-org form is allowed to make: what it creates is what the Harness tab
// would have saved. Both forms write the same OrgOnboardConfig, but they reach it by
// different code — the create answer goes through deriveCatalogSelection, the tab through
// its three controlled pickers. If those two spell the same user intent differently, the
// tab opens showing "unsaved changes" on a freshly created org, the YAML preview disagrees
// with the form, and the next resume renders a document nobody selected. So the two paths
// are compared as bytes here, per field and per rendered document.
//
// This file is a contract test between two implementations on purpose. A shared helper
// would make it pass by construction and prove nothing about the tab's own rules.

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
  claudeMemUrl: 'http://claude-mem.kagent.svc.cluster.local:8790/mcp',
});

const catalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { id: 'qoder-a2ui', label: 'Qoder A2UI', model: 'qwen3.8-flash', runtime: 'qoder', surfaces: 'a2ui' },
  { id: 'qoder-a2ui-mcp', label: 'Qoder A2UI over MCP', model: 'qwen3.8-flash', runtime: 'qoder', surfaces: 'a2ui' },
  { id: 'qoder-decision', label: 'Qoder decision', model: 'qwen3.8-flash', runtime: 'qoder', decisionHook: true },
];

const ORG = '11112222-3333-4444-5555-666677778888';
const naming = resolveNaming({ orgId: ORG, orgSlug: ORG, dedicatedPool: true });
const ALL_PLUGIN_IDS = PLUGIN_CATALOG.map((p) => p.id);

/** What POST /api/orgs persists for a create answer: the derived document, through the same
 *  validator the PUT route holds every saved config to (routes/orgs.ts). */
function viaCreateForm(plugins: string[], over: { hitl?: boolean; systemMessage?: string } = {}): OrgOnboardConfig {
  const derived = deriveCatalogSelection(catalog, {
    runtime: 'qoder',
    model: 'qwen3.8-flash',
    pluginIds: plugins,
    ...(over.hitl === undefined ? {} : { hitl: over.hitl }),
    ...(over.systemMessage === undefined ? {} : { systemMessage: over.systemMessage }),
  });
  return resolveOnboardConfig(derived.config);
}

/** What the Harness tab persists for the same selections, assembled from the tab's own
 *  three controls (HarnessConfigForm.toggleRow, Pickers.PluginPicker, Pickers.SystemMessagePicker).
 *  `rows` is what got ticked in the harness/model chip list. */
function viaHarnessTab(rows: string[], plugins: string[] | undefined, systemMessage?: string): OrgOnboardConfig {
  const agentIds = rows.length === catalog.length ? [] : rows;
  // PluginPicker emits catalog order (it maps over the catalog), so a test that handed the
  // list in click order would fail on a difference the real tab cannot produce.
  const inCatalogOrder = plugins === undefined ? undefined : ALL_PLUGIN_IDS.filter((id) => plugins.includes(id));
  const pluginIds = inCatalogOrder === undefined || inCatalogOrder.length === ALL_PLUGIN_IDS.length ? undefined : inCatalogOrder;
  const text = systemMessage !== undefined && systemMessage !== SYSTEM_MESSAGE_PRESETS[0]?.text ? systemMessage : undefined;
  return resolveOnboardConfig({ ...(agentIds.length ? { agentIds } : {}), ...(pluginIds ? { pluginIds } : {}), ...(text !== undefined ? { systemMessage: text } : {}) });
}

/** The document the next onboarding run applies: steps/workflow.ts:37,53 — the org row's
 *  agent_ids narrows the catalog, the saved config rides in as overrides. */
function render(config: OrgOnboardConfig): string {
  const agentIds = normalizeAgentSelection(config.agentIds ?? [], catalog).ids;
  return JSON.stringify(
    buildTenantValues({
      orgId: ORG,
      projectId: 'proj-uuid',
      naming,
      catalog: selectCatalog(catalog, agentIds),
      cfg: cfg(),
      overrides: config,
    }),
  );
}

interface RenderedTemplate {
  name: string;
  mcp?: string[];
  subAgents?: { name: string }[];
}

/** One template out of the render, so a parity case can say what the document actually binds
 *  rather than trusting that two identical blobs must be right. */
function templateOf(doc: string, name: string): RenderedTemplate {
  const parsed = JSON.parse(doc) as { templates: RenderedTemplate[] };
  const found = parsed.templates.find((t) => t.name === name);
  assert.ok(found, `no ${name} template in the render`);
  return found;
}

function assertSameIntent(label: string, created: OrgOnboardConfig, tab: OrgOnboardConfig): void {
  assert.deepEqual(created, tab, `${label}: the create form stored a different document than the tab would`);
  assert.equal(render(created), render(tab), `${label}: the two documents render differently`);
}

test('the untouched create form equals the tab left alone', () => {
  const created = viaCreateForm(defaultSetupPluginIds());
  // The base qoder row: no tick may pull the org onto qoder-a2ui, whose objects a
  // hand-applied example may already own.
  assert.deepEqual(created.agentIds, ['qoder']);
  assertSameIntent('default answer', created, viaHarnessTab(['qoder'], created.pluginIds));
});

test('ticking A2UI surfaces on create equals ticking the row and the plugin on the tab', () => {
  const plugins = [...defaultSetupPluginIds(), A2UI_TOOLS_MCP.name];
  const created = viaCreateForm(plugins);
  assert.deepEqual(created.agentIds, ['qoder-a2ui']);
  assertSameIntent('a2ui tick', created, viaHarnessTab(['qoder-a2ui'], plugins));
});

test('every plugin ticked stores the field absent on both paths, so a later plugin still lands', () => {
  const created = viaCreateForm(ALL_PLUGIN_IDS);
  assert.equal(created.pluginIds, undefined, 'an explicit full list would strand a plugin added to the catalog later');
  assertSameIntent('all plugins', created, viaHarnessTab(['qoder-a2ui'], ALL_PLUGIN_IDS));
});

test('a claude-mem decline is a stored list, not the absent field', () => {
  const plugins = ALL_PLUGIN_IDS.filter((id) => id !== CLAUDE_MEM_MCP_NAME);
  const created = viaCreateForm(plugins);
  assert.ok(created.pluginIds);
  assert.ok(!created.pluginIds?.includes(CLAUDE_MEM_MCP_NAME));
  const tab = viaHarnessTab(['qoder-a2ui'], plugins);
  assertSameIntent('claude-mem declined', created, tab);
  // And the render actually drops it — the decline is not a UI-only answer.
  const doc = JSON.parse(render(created)) as { templates: { mcp?: string[] }[] };
  assert.ok(!JSON.stringify(doc.templates).includes(CLAUDE_MEM_MCP_NAME));
});

test('a typed system prompt survives identically on both paths', () => {
  const text = SYSTEM_MESSAGE_PRESETS[2]!.text;
  const created = viaCreateForm(defaultSetupPluginIds(), { systemMessage: text });
  const tab = viaHarnessTab(['qoder'], defaultSetupPluginIds(), text);
  assertSameIntent('planner preset', created, tab);
  assert.ok(render(created).includes('methodical coding agent'), 'the prompt must reach the rendered document');
});

test('the default prompt is stored absent by both paths', () => {
  const created = viaCreateForm(defaultSetupPluginIds(), { systemMessage: SYSTEM_MESSAGE_PRESETS[0]!.text });
  assert.equal(created.systemMessage, undefined);
  assertSameIntent('default prompt', created, viaHarnessTab(['qoder'], defaultSetupPluginIds(), SYSTEM_MESSAGE_PRESETS[0]!.text));
});

test('a decision tick answers with the hook row, and both paths render the specialist', () => {
  const plugins = [WEBFETCH_MCP.name, DECISION_MCP.name, MARKITDOWN_MCP.name];
  const created = viaCreateForm(plugins);
  assert.deepEqual(created.agentIds, ['qoder-decision'], 'a plugin tick is a row requirement too: the hook row is the answer');
  assertSameIntent('decision tick', created, viaHarnessTab(['qoder-decision'], plugins));
  // The row the form picked is what makes the binding real — a stored tick alone binds nothing.
  const coding = templateOf(render(created), 'qoder-decision-coding');
  assert.ok(coding.mcp?.includes(DECISION_MCP.name), 'the decision MCP must be bound for the hook row');
  assert.deepEqual(coding.subAgents?.map((s) => s.name), [DECISION_SUBAGENT_NAME]);
});

test('two ticks, one row: a2ui is kept, the unmet tick is stored but binds nothing — on both paths', () => {
  const plugins = [...defaultSetupPluginIds(), A2UI_TOOLS_MCP.name, DECISION_MCP.name];
  const created = viaCreateForm(plugins);
  assert.deepEqual(created.agentIds, ['qoder-a2ui'], 'no qoder row is both a2ui and decisionHook, so the tail drops');
  // The answer keeps the ask (the tab must not silently un-tick it) while the render obeys the
  // row: decisionOn needs a hook row in the org catalog, so nothing is bound and the create
  // response says so. Same shape on both paths is the parity claim.
  assert.ok(created.pluginIds?.includes(DECISION_MCP.name));
  assertSameIntent('a2ui over decision', created, viaHarnessTab(['qoder-a2ui'], plugins));
  const coding = templateOf(render(created), 'qoder-a2ui-coding');
  assert.ok(coding.mcp?.includes(A2UI_TOOLS_MCP.name), 'the kept tick binds its server');
  assert.ok(!coding.mcp?.includes(DECISION_MCP.name), 'the dropped tick must not leave a server with no hook row');
  assert.equal(coding.subAgents, undefined);
});
