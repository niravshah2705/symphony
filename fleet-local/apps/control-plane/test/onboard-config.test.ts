import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyModelConfig,
  byokProvidersForRows,
  CLAUDE_HITL_CATALOG_ENTRY,
  DEFAULT_MODEL_CATALOG,
  DEFAULT_CODING_SYSTEM_PROMPT,
  QODER_CATALOG_ENTRY,
  resolveOnboardConfig,
  type ByoRuntime,
  type ModelCatalogEntry,
} from '@fleet-local/shared';
import {
  buildTenantValues,
  type ByoRuntimeSpec,
  type TenantValuesConfig,
} from '../src/onboarding/tenant-values.ts';
import { toYaml } from '../src/onboarding/to-yaml.ts';
import { runMachine } from '../src/onboarding/machine.ts';
import { resolveNaming } from '../src/onboarding/names.ts';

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
  claudeMemUrl: 'http://claude-mem.kagent.svc.cluster.local:37777/mcp',
});

const catalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { ...CLAUDE_HITL_CATALOG_ENTRY },
  { id: 'decider', label: 'Decision row', model: 'mock-gpt', decisionHook: true },
];
const naming = resolveNaming({ orgId: 'org-uuid', orgSlug: 'demo' });
const render = (overrides?: Parameters<typeof buildTenantValues>[0]['overrides']) =>
  buildTenantValues({
    orgId: 'org-uuid',
    naming,
    projectId: 'proj-uuid',
    catalog,
    cfg: cfg(),
    overrides,
  });

// ---------------------------------------------------------------------------
// resolveOnboardConfig — the strict allowlist the routes run every write through.

test('resolveOnboardConfig accepts only the catalogs the renderer gates on', () => {
  assert.deepEqual(resolveOnboardConfig(undefined), {});
  assert.deepEqual(resolveOnboardConfig({}), {});
  const full = resolveOnboardConfig({
    agentIds: ['qoder', 'qoder'],
    pluginIds: ['webfetch', 'decision'],
    egressProfile: 'restricted',
    modelConfigId: 'free',
    systemMessage: 'Do the thing.\n',
    systemMessagePreset: 'planner',
    byokProviders: ['openrouter'],
  });
  assert.deepEqual(full.agentIds, ['qoder']);
  assert.deepEqual(full.pluginIds, ['webfetch', 'decision']);
  assert.equal(full.egressProfile, 'restricted');
  assert.equal(full.modelConfigId, 'free');
  assert.equal(full.systemMessage, 'Do the thing.\n');
  // 'custom' is not a preset id; the empty string is the UI's marker for it.
  assert.throws(() => resolveOnboardConfig({ systemMessagePreset: 'custom' }));
  assert.equal(resolveOnboardConfig({ systemMessagePreset: '' }).systemMessagePreset, '');
});

test('resolveOnboardConfig refuses what the renderer would silently ignore', () => {
  assert.throws(() => resolveOnboardConfig([]), /must be an object/);
  assert.throws(() => resolveOnboardConfig('nope'), /must be an object/);
  assert.throws(() => resolveOnboardConfig({ pluginIds: ['nope'] }), /not one of/);
  assert.throws(() => resolveOnboardConfig({ pluginIds: 'webfetch' }), /list of ids/);
  assert.throws(() => resolveOnboardConfig({ egressProfile: 'yolo' }), /egressProfile/);
  assert.throws(() => resolveOnboardConfig({ modelConfigId: 'cheapest' }), /modelConfigId/);
  assert.throws(() => resolveOnboardConfig({ agentIds: ['Bad Id'] }), /not a catalog id/);
  assert.throws(() => resolveOnboardConfig({ byokProviders: ['anthropic'] }), /not one of/);
  // Whitespace-only is "no override", not an empty prompt on every template.
  assert.equal(resolveOnboardConfig({ systemMessage: '   ' }).systemMessage, undefined);
  assert.throws(() => resolveOnboardConfig({ systemMessage: 'x'.repeat(4001) }), /too long/);
  assert.throws(() => resolveOnboardConfig({ systemMessage: 'a\x00b' }), /control characters/);
});

// ---------------------------------------------------------------------------
// applyModelConfig — the free/paid axis.

test('applyModelConfig splits on the :free suffix and never empties the catalog', () => {
  const free = applyModelConfig(catalog, 'free');
  assert.ok(free.some((m) => m.id === 'mock'));
  assert.ok(free.some((m) => m.id === 'nemotron'));
  assert.ok(!free.some((m) => m.id === 'claude'));
  // qoder's model id is a vendor name, not a :free alias, so it is a paid row.
  const paid = applyModelConfig(catalog, 'paid');
  assert.deepEqual(paid.map((m) => m.id), ['claude', 'qoder']);
  // 'all' and unknown ids are the whole catalog, exactly like the pre-feature render.
  assert.deepEqual(applyModelConfig(catalog, 'all'), catalog);
  assert.deepEqual(applyModelConfig(catalog, undefined), catalog);
  // A paid-only org whose catalog has no paid row falls back rather than rendering none.
  const onlyFree = [catalog.find((m) => m.id === 'mock')!];
  assert.deepEqual(applyModelConfig(onlyFree, 'paid'), onlyFree);
});

test('byokProvidersForRows names the providers a selection can actually use', () => {
  assert.deepEqual(byokProvidersForRows([{ ...QODER_CATALOG_ENTRY }]), ['qoder']);
  // A BYO row on an openrouter alias wants the org key; the same alias on a kagent row
  // is out of scope (per-tenant BYOK is not wired there).
  assert.deepEqual(byokProvidersForRows([{ id: 'x', label: 'x', model: 'openrouter/a/b', runtime: 'opencode' }]), ['openrouter']);
  assert.deepEqual(byokProvidersForRows([{ id: 'x', label: 'x', model: 'openrouter/a/b', runtime: 'claude' }]), []);
  assert.deepEqual(byokProvidersForRows([{ id: 'x', label: 'x', model: 'mock-gpt' }]), []);
});

// ---------------------------------------------------------------------------
// buildTenantValues overrides — each undefined-guarded, each inert when absent.

test('an absent or empty config renders the pre-feature document byte-identical', () => {
  const base = JSON.stringify(render());
  assert.equal(JSON.stringify(render({})), base);
  assert.equal(JSON.stringify(render({ agentIds: [], pluginIds: undefined })), base);
});

test('declining plugins drops the servers AND every template binding', () => {
  const v = render({ pluginIds: [] });
  assert.deepEqual(v.mcp.map((m: { name: string }) => m.name), []);
  // The decision subagent disappears with its plugin, bindings and all.
  assert.deepEqual(v.templates.map((t: { name: string }) => t.name), catalog.map((m) => `${m.id}-coding`));
  for (const t of v.templates) {
    assert.deepEqual(t.mcp, [], `template ${t.name} still binds a declined plugin`);
  }
  // webfetch kept, a2ui-tools dropped: the durable row keeps its requireApproval entry.
  const kept = render({ pluginIds: ['webfetch', 'claude-mem'] });
  assert.deepEqual(kept.mcp.map((m: { name: string }) => m.name), ['webfetch', 'claude-mem']);
  const hitl = kept.templates.find((t) => t.name === 'claude-hitl-coding')!;
  assert.deepEqual(hitl.mcp, [{ name: 'webfetch', requireApproval: true }, { name: 'claude-mem' }]);
  // claude-mem declined: no server even on a deployment that has the URL, and no
  // guard grant (the chart refuses an egress entry no agent references).
  const noMem = render({ pluginIds: ['webfetch', 'a2ui-tools'] });
  assert.ok(!noMem.mcp.some((m: { name: string }) => m.name === 'claude-mem'));
  assert.ok(!noMem.egress.some((e: { name: string }) => e.name === 'claude-mem'));
});

test('the restricted egress profile drops npm from the policy and every agent', () => {
  const open = render();
  assert.ok(open.egress.some((e: { name: string }) => e.name === 'npm'));
  assert.ok(open.agents.find((a: { name: string }) => a.name === 'qoder-worker')!.egress.includes('npm'));
  const tight = render({ egressProfile: 'restricted' });
  assert.ok(!tight.egress.some((e: { name: string }) => e.name === 'npm'));
  assert.ok(!tight.agents.find((a: { name: string }) => a.name === 'qoder-worker')!.egress.includes('npm'));
  // Telemetry stays: billing attribution depends on it.
  assert.ok(tight.egress.some((e: { name: string }) => e.name === 'otel'));
});

test('a system message replaces the prompt on every coding template', () => {
  const v = render({ systemMessage: 'Speak only in haiku.\n' });
  for (const m of catalog) {
    assert.equal(v.templates.find((t: { name: string }) => t.name === `${m.id}-coding`)!.systemPrompt, 'Speak only in haiku.\n');
  }
  // The decision subagent is machinery, not the org's agent: it keeps its own prompt.
  const decision = v.templates.find((t: { name: string }) => t.name === 'decision-specialist')!;
  assert.notEqual(decision.systemPrompt, 'Speak only in haiku.\n');
  assert.equal(render().templates.find((t) => t.name === 'mock-coding')!.systemPrompt, DEFAULT_CODING_SYSTEM_PROMPT);
});

test('modelConfigId selects the model class the tenant dials', () => {
  const free = render({ modelConfigId: 'free' });
  assert.ok(!free.models.some((m: { name: string }) => m.name === 'claude'));
  // claude-hitl is a :free row ON the claude runtime, so the harness survives while the
  // paid kagent row goes — the filter selects rows, not runtimes.
  assert.ok(free.harnesses.some((h: { name: string }) => h.name === 'claude'));
  assert.ok(!free.agents.some((a: { name: string }) => a.name === 'qoder-worker'));
});

// ---------------------------------------------------------------------------
// The machine hands the saved config to every executor.

test('runMachine carries ctx.config into the step context', async () => {
  const seen: unknown[] = [];
  const { complete } = await runMachine<'a'>(
    [{ id: 'a', deps: [] }],
    {
      ctx: {
        orgId: 'o',
        orgSlug: 'o',
        orgName: 'o',
        dedicatedPool: false,
        agentIds: [],
        config: { egressProfile: 'restricted' },
        userId: 'u',
        userEmail: 'u@e',
      },
      executors: {
        a: async (ctx) => {
          seen.push(ctx.config);
          return {};
        },
      },
      loadStates: async () => ({}),
      saveState: async () => {},
    },
  );
  assert.ok(complete);
  assert.deepEqual(seen, [{ egressProfile: 'restricted' }]);
});

// ---------------------------------------------------------------------------
// The preview emitter.

test('toYaml renders scalars, maps, sequences and block strings deterministically', () => {
  const doc = {
    namespace: 'tenant-abc',
    empty: {},
    arr: [],
    n: null,
    b: false,
    i: 5,
    quotedKeys: { 'fleet.local/org-id': 'x' },
    templates: [
      {
        name: 'mock-coding',
        systemPrompt: 'You are a concise coding agent. Plan, then act.\n',
        mcp: [{ name: 'webfetch', requireApproval: true }, 'a2ui-tools'],
      },
    ],
  };
  const once = toYaml(doc);
  assert.equal(toYaml(doc), once, 'two renders of one document must diff clean');
  assert.equal(
    once,
    [
      'namespace: tenant-abc',
      'empty: {}',
      'arr: []',
      '"n": null',
      'b: false',
      'i: 5',
      'quotedKeys:',
      '  fleet.local/org-id: x',
      'templates:',
      '  - name: mock-coding',
      '    systemPrompt: |',
      '      You are a concise coding agent. Plan, then act.',
      '    mcp:',
      '      - name: webfetch',
      '        requireApproval: true',
      '      - a2ui-tools',
      '',
    ].join('\n'),
  );
});

test('toYaml quotes strings a YAML parser would not read back as strings', () => {
  const yaml = toYaml({ a: 'true', b: '007', c: 'a: b', d: '- x', e: '' });
  assert.match(yaml, /a: "true"/);
  assert.match(yaml, /b: "007"/);
  assert.match(yaml, /c: "a: b"/);
  assert.match(yaml, /d: "- x"/);
  assert.match(yaml, /e: ""/);
});
