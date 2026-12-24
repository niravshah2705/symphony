import test from 'node:test';
import assert from 'node:assert/strict';
import {
  A2UI_SYSTEM_PROMPT,
  BYO_RUNTIMES,
  byoDialsTenantLitellm,
  CLAUDE_HITL_CATALOG_ENTRY,
  CLAUDE_MEM_MCP_NAME,
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  DEEPSEEK_CATALOG_ENTRY,
  OPENCODE_CATALOG_ENTRY,
  QODER_CATALOG_ENTRY,
  type ByoRuntime,
  type ModelCatalogEntry,
} from '@fleet-local/shared';
import {
  ACTOR_OTLP,
  buildTenantValues,
  EGRESS_KEY_PLACEHOLDER,
  harnessName,
  qoderJobTokenPlaceholder,
  QODER_ASK_TOOLS_ENV,
  QODER_TOKEN_PLACEHOLDER,
  QODER_TOKEN_PLACEHOLDER_ENV,
  type ByoRuntimeSpec,
  type TenantValues,
  type TenantValuesConfig,
} from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';

const digest = `ghcr.io/niravshah2705/symphony/qoder-runtime@sha256:${'a'.repeat(64)}`;
const claudeDigest = `ghcr.io/niravshah2705/symphony/claude-runtime@sha256:${'b'.repeat(64)}`;
const deepagentDigest = `ghcr.io/niravshah2705/symphony/deepagent-runtime@sha256:${'c'.repeat(64)}`;
const deepseekDigest = `ghcr.io/niravshah2705/symphony/deepseek-runtime@sha256:${'d'.repeat(64)}`;
const opencodeDigest = `ghcr.io/niravshah2705/symphony/opencode-runtime@sha256:${'e'.repeat(64)}`;

// The deployment's BYO table, in the same shape config.ts builds. An empty image is the
// unconfigured state the renderer filters on, and the runtimes with no image here are the
// ones whose rows a test opts into by overriding — so the byte-shape assertions below keep
// rendering the document they were written against.
const configuredByo: Partial<Record<ByoRuntime, string>> = {
  qoder: digest,
  deepagent: deepagentDigest,
  deepseek: deepseekDigest,
};
// A CLI that ignores the env name it is handed fails as a vendor auth error, not a render
// error, so one runtime here reads non-default names and asserts they reach spec.env.
const byoEnvNames: Partial<Record<ByoRuntime, readonly [string, string]>> = {
  deepseek: ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'],
};
const byo = (over: Partial<Record<ByoRuntime, string>> = {}): Record<ByoRuntime, ByoRuntimeSpec> =>
  Object.fromEntries(
    BYO_RUNTIMES.map((runtime) => {
      const [keyEnv = 'OPENAI_API_KEY', baseUrlEnv = 'OPENAI_BASE_URL'] = byoEnvNames[runtime] ?? [];
      // A runtime that dials a vendor cloud names no model env: config.ts leaves these
      // empty for exactly that reason.
      const litellm = byoDialsTenantLitellm(runtime);
      return [
        runtime,
        {
          image: over[runtime] ?? configuredByo[runtime] ?? '',
          command: `/usr/local/bin/${runtime}-runtime`,
          modelKeyEnv: litellm ? keyEnv : '',
          modelBaseUrlEnv: litellm ? baseUrlEnv : '',
        },
      ];
    }),
  ) as Record<ByoRuntime, ByoRuntimeSpec>;
const cfg = (over: Partial<TenantValuesConfig> = {}): TenantValuesConfig => ({
  snapshotRoot: 's3://ate-snapshots',
  litellmUrl: 'http://litellm.litellm.svc.cluster.local:4000',
  byo: byo(),
  qoderApiKeyEnv: 'QODER_API_KEY',
  qoderBearerOrigins: ['https://openapi.qoder.sh', 'https://center.qoder.sh'],
  qoderGrantOrigins: ['https://*.qoder.sh'],
  npmGrantOrigins: ['https://registry.npmjs.org', 'https://cdn.npmjs.org'],
  qoderModelBaseUrl: 'https://api.qoder.sh',
  // Off by default: every existing assertion renders the pre-BYOK document.
  openRouterByok: false,
  customClaudeImage: claudeDigest,
  claudeMemUrl: '',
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

// The ask list is the only knob that decides whether a qoder turn attends to a person, and
// the harness reads it from the environment — the ADK bundle has no field for it. Absent
// renders no entry, so the harness default stays in charge; an explicit empty list renders
// an empty value, which the harness reads as "unattended" rather than as "unset".
test('the qoder harness is told which tools park for a human', () => {
  const askEnv = (over: Partial<TenantValuesConfig> = {}) =>
    ((input({ cfg: cfg(over) }).harnesses.find((h) => h.name === 'qoder')?.env ?? []) as {
      name: string;
      value: string;
    }[]).find((e) => e.name === QODER_ASK_TOOLS_ENV);
  assert.equal(askEnv(), undefined, 'a deployment that names no list must not override the harness default');
  assert.deepEqual(askEnv({ qoderAskTools: ['AskUserQuestion'] }), { name: QODER_ASK_TOOLS_ENV, value: 'AskUserQuestion' });
  assert.deepEqual(askEnv({ qoderAskTools: ['Bash', 'AskUserQuestion'] }), { name: QODER_ASK_TOOLS_ENV, value: 'Bash,AskUserQuestion' });
  assert.deepEqual(askEnv({ qoderAskTools: [] }), { name: QODER_ASK_TOOLS_ENV, value: '' });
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
  assert.equal(v.egress.map((e) => e.name).join(','), 'qoder,otel,npm');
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
  assert.equal(v.agents.find((a) => a.name === 'qoder-worker')?.egress?.join(','), 'qoder,otel,npm');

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

// The npm sandbox grant is a plain allowlist: the registry is public and the CLI sends no
// credential on the plain fetch path, so the policy must carry no `authentication` (a header
// rewrite on an origin that sends none is a 400) and the actor must reference it whenever a
// BYO runtime is present — otherwise `npm install` has no route and the turn times out.
test('the npm policy grants the registry origins plainly to every byo agent', () => {
  const v = input();
  const npm = v.egress.find((e) => e.name === 'npm');
  assert.ok(npm, 'the npm egress policy is missing, so npm install would have no route');
  assert.deepEqual(npm?.destinations, [{ origin: 'https://registry.npmjs.org' }, { origin: 'https://cdn.npmjs.org' }]);
  assert.equal(npm?.destinations.some((d) => 'authentication' in d), false, 'npm must be a plain grant, not a substitution');
  assert.equal(v.agents.find((a) => a.name === 'qoder-worker')?.egress?.includes('npm'), true);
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
  const v = input({ cfg: cfg({ byo: byo({ qoder: '' }) }) });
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

// The approvals row is the only thing in the catalog that asks a human, and it is the
// document's one user of both new fields: `harness` decides which claude the Agent runs on,
// `hitl` decides whether its MCP binding gates. A render that quietly dropped either would
// still onboard green.
test('an approvals row gates its tool binding and rides the runtime claude harness', () => {
  const v = input({ catalog: [...catalog, { ...CLAUDE_HITL_CATALOG_ENTRY }] });
  assert.equal(v.agents.find((a) => a.name === 'claude-hitl-worker')?.harness, 'claude');
  assert.deepEqual(
    v.templates.find((t) => t.name === 'claude-hitl-coding')?.mcp,
    [{ name: 'webfetch', requireApproval: true }, 'a2ui-tools'],
  );
  // Every other row keeps the ungated spelling, so an existing tenant's document does not
  // move when the approvals row is added beside it.
  assert.deepEqual(v.templates.find((t) => t.name === 'mock-coding')?.mcp, ['webfetch', 'a2ui-tools']);
});

// `surfaces: 'a2ui'` is the one catalog field that reaches the template's systemPrompt. The
// a2ui-tools binding and the AGUI surface encoder are already generic, so the row's distinct
// behaviour at the chart level is purely the prompt telling the model to render a surface
// rather than ask in plain text. A plain row must keep the generic prompt byte-for-byte.
test('a surfaces:"a2ui" row renders the A2UI system prompt and a plain row keeps the generic one', () => {
  const v = input({
    catalog: [
      ...DEFAULT_MODEL_CATALOG,
      { id: 'qoder-a2ui', label: 'A2UI', model: 'qwen3.8-flash', runtime: 'qoder', surfaces: 'a2ui' },
    ],
  });
  assert.equal(v.templates.find((t) => t.name === 'qoder-a2ui-coding')?.systemPrompt, A2UI_SYSTEM_PROMPT);
  // Every untagged row, including the qoder row it borrows the runtime from, is untouched.
  assert.equal(v.templates.find((t) => t.name === 'mock-coding')?.systemPrompt, 'You are a concise coding agent. Plan, then act.\n');
  assert.ok(A2UI_SYSTEM_PROMPT.includes('render_choices') && A2UI_SYSTEM_PROMPT.includes('render_confirmation'));
});

// `harness` overrides what the runtime implies, so an operator can move the row onto the
// fleet-published claude-runtime. hasClaude/hasCodex are computed from the bound harness, not
// the runtime, so naming one claude does not render both.
test('a row naming custom-claude binds it and does not pull in the release claude harness', () => {
  const v = input({ catalog: [{ ...CLAUDE_HITL_CATALOG_ENTRY, harness: 'custom-claude' }] });
  assert.equal(v.agents.find((a) => a.name === 'claude-hitl-worker')?.harness, 'custom-claude');
  assert.deepEqual(v.harnesses.map((h) => h.name), ['app', 'custom-claude']);
  assert.equal(v.models.map((m) => m.name).join(','), 'claude-hitl');
});

test('a row naming an unpinned harness is dropped rather than left dangling', () => {
  const v = input({ catalog: [{ ...CLAUDE_HITL_CATALOG_ENTRY, harness: 'custom-claude' }], cfg: cfg({ customClaudeImage: '' }) });
  assert.equal(v.models.some((m) => m.name === 'claude-hitl'), false);
  assert.equal(v.agents.some((a) => a.name === 'claude-hitl-worker'), false);
  assert.equal(v.templates.some((t) => t.name === 'claude-hitl-coding'), false);
  assert.equal(v.harnesses.some((h) => h.name === 'custom-claude'), false);
  // The shipped row names no harness, so no image gates it: the release claude Harness is
  // rendered from the row's own runtime.
  const shipped = input({ catalog: [{ ...CLAUDE_HITL_CATALOG_ENTRY }], cfg: cfg({ customClaudeImage: '' }) });
  assert.equal(shipped.agents.find((a) => a.name === 'claude-hitl-worker')?.harness, 'claude');
  assert.deepEqual(shipped.harnesses.map((h) => h.name), ['app', 'claude']);
});

test('the other runtimes render exactly as before', () => {
  const v = input();
  assert.deepEqual(v.models.find((m) => m.name === 'nemotron-claude'), { name: 'nemotron-claude', provider: 'Anthropic', model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', apiKeySecretKey: 'key-claude' });
  assert.equal(v.models.find((m) => m.name === 'nemotron-codex')?.apiKeySecretKey, 'key-codex');
  assert.equal(v.models.find((m) => m.name === 'mock')?.apiKeySecretKey, 'key-kagent');
  assert.equal(v.models.find((m) => m.name === 'nemotron-codex')?.apiFormat, 'responses');
  assert.equal(v.models.find((m) => m.name === 'mock')?.defaultHeaders?.['x-fleet-org-id'], 'org-uuid');
  assert.equal(v.agents.find((m) => m.name === 'mock-worker')?.harness, 'app');
  assert.equal(v.tenant.snapshotRoot, 's3://ate-snapshots/demo');
  assert.equal(v.namespace, 'org-demo');
  assert.deepEqual(v.commonLabels, { 'fleet.local/org-id': 'org-uuid', 'fleet.local/project-id': 'proj-uuid' });
});

// ARC-74 D: the gateway front, and the opt-in that is the ONLY way it appears.
test('mcpViaGateway renders one front per opted runtime and rebinds only that row', () => {
  // The front is absent until a row opts in, so a tenant that never asked renders the document it
  // rendered before this feature existed.
  const plain = input();
  assert.equal(plain.mcp.some((s: { name: string }) => s.name.startsWith('gateway-')), false,
    'a catalog with no mcpViaGateway must not render a gateway server');

  const opted = [
    ...catalog.map((m) => (m.runtime === 'deepagent' ? { ...m, mcpViaGateway: ['webfetch', 'a2ui'] } : m)),
    { ...DEEPAGENT_CATALOG_ENTRY, runtime: 'deepagent' as const, mcpViaGateway: ['webfetch', 'a2ui'] },
  ];
  const v = input({ catalog: opted, cfg: cfg() });
  const front = v.mcp.filter((s: { name: string }) => s.name.startsWith('gateway-'));
  assert.deepEqual(front.map((s: { name: string }) => s.name), ['gateway-deepagent'],
    'one front per opted runtime, named for the runtime whose virtual key authenticates it');
  const [server] = front as { name: string; url: string; timeout: string; headersFrom: { name: string; valueFrom: { type: string; name: string; key: string } }[] }[];
  assert.equal(server.url, 'http://litellm.litellm.svc.cluster.local:4000/mcp',
    'the aggregate /mcp front, not a per-server path and not cfg.litellmUrl (which carries /v1)');
  assert.equal(server.timeout, '120s', 'the front is only as fast as the slowest server behind it');
  assert.deepEqual(server.headersFrom, [
    { name: 'authorization', valueFrom: { type: 'Secret', name: v.litellm.apiKeySecret, key: 'key-deepagent' } },
  ], 'the tenant Secret key onboarding already owns — no new home for a credential');

  const byName = Object.fromEntries(v.templates.map((t: { name: string; mcp: unknown[] }) => [t.name, t.mcp]));
  const optedRow = opted.find((m) => m.runtime === 'deepagent')!;
  assert.deepEqual(
    byName[`${optedRow.id}-coding`],
    [{ name: 'gateway-deepagent' }],
    'the opted row binds the front and nothing else: webfetch and a2ui-tools are behind it now, and ' +
      'markitdown was never bound directly (registered for an explicit opt-in only)',
  );
  for (const [name, binding] of Object.entries(byName)) {
    if (name === `${optedRow.id}-coding`) continue;
    assert.deepEqual(binding, ['webfetch', 'a2ui-tools'], `${name} must keep its direct bindings`);
  }

  // A `durable` row that opts in carries its approval mark onto the front. Behind the front the
  // model sees mcp_tool_call rather than per-server tool names, so the gate becomes coarser — it
  // covers every gateway call instead of only webfetch. Coarser never looser, which is the only
  // reason this is allowed to render at all; a row that LOST its approval would be silent.
  const gated = input({
    catalog: [{ id: 'claudish', label: 'Claude', model: 'claude-sonnet', runtime: 'claude', hitl: 'durable', mcpViaGateway: undefined } as ModelCatalogEntry],
    cfg: cfg(),
  });
  assert.deepEqual((gated.templates as { mcp: unknown[] }[])[0].mcp[0], { name: 'webfetch', requireApproval: true },
    'a durable row with no opt-in is unchanged: the direct approval is still the first binding');
});

// The plugin list outranks the catalog opt-in, and the front is the place that has to show it: a
// declined server gets no RemoteMCPServer, so binding it through the gateway would re-open a tool the
// org turned off — and for a BYO runtime the EgressPolicy authenticates the whole LiteLLM origin, so
// nothing downstream would refuse the call anyway.
test('a declined plugin removes that server from the gateway front', () => {
  const opted = (mcpViaGateway: string[]) => [
    ...catalog.map((m) => (m.runtime === 'deepagent' ? { ...m, mcpViaGateway } : m)),
    { ...DEEPAGENT_CATALOG_ENTRY, runtime: 'deepagent' as const, mcpViaGateway },
  ];
  const fronts = (v: { mcp: { name: string }[] }) =>
    v.mcp.filter((s) => s.name.startsWith('gateway-')).map((s) => s.name);

  const none = input({ catalog: opted(['webfetch', 'a2ui']), cfg: cfg(), overrides: { pluginIds: [] } });
  assert.deepEqual(fronts(none), [],
    'a tenant that declined every plugin has nothing to front, so no server appears');

  const partial = input({ catalog: opted(['webfetch', 'a2ui']), cfg: cfg(), overrides: { pluginIds: ['a2ui-tools'] } });
  assert.deepEqual(fronts(partial), ['gateway-deepagent'],
    'one registered server behind it is still worth a front');
  const bindings = Object.fromEntries(
    (partial.templates as { name: string; mcp: unknown[] }[]).map((t) => [t.name, t.mcp]),
  );
  const deepRow = opted(['webfetch', 'a2ui']).find((m) => m.runtime === 'deepagent')!;
  assert.deepEqual(bindings[`${deepRow.id}-coding`], [{ name: 'gateway-deepagent' }],
    'the row binds the front for the one server that survives; webfetch is neither registered nor bound');
});

// An unset CLAUDE_MEM_URL must leave every tenant release byte-identical, so the
// memory server is absent from both the RemoteMCPServer list and every template's
// binding. This is the disable-check the plan asks for on the render side.
test('no claude-mem server or binding renders when the URL is empty', () => {
  const v = input({ cfg: cfg({ claudeMemUrl: '' }) });
  // Names and addresses, not a whole-object deepEqual: this assertion has broken twice on a field
  // that had nothing to do with claude-mem (a description tweak, then gatewayName). What the
  // disable has to guarantee is that no memory server and no memory binding exist, and that the
  // three shared ones are the ones a tenant without memory already rendered.
  assert.deepEqual(
    v.mcp.map((s: { name: string; url: string }) => [s.name, s.url]),
    [
      ['webfetch', 'http://webfetch.kagent.svc.cluster.local:8087/mcp'],
      ['a2ui-tools', 'http://a2ui-tools.kagent.svc.cluster.local:8000/mcp'],
      // Registered with no binding to go with it: markitdown is opt-in, so it is the one entry
      // this list carries that no template below references.
      ['markitdown-mcp', 'http://markitdown-mcp.kagent.svc.cluster.local:8089/mcp'],
    ],
  );
  assert.equal(
    v.mcp.some((s: { name: string }) => s.name === CLAUDE_MEM_MCP_NAME),
    false,
    'a tenant with CLAUDE_MEM_URL unset must not gain a memory RemoteMCPServer',
  );
  for (const t of v.templates) {
    assert.deepEqual(t.mcp, ['webfetch', 'a2ui-tools'], `template ${t.name} must not bind claude-mem`);
  }
});

// The flag is the single switch shared with the BFF observer: when the URL is set,
// the operator's full MCP endpoint becomes the RemoteMCPServer url and claude-mem is
// bound on EVERY harness/template, exactly like webfetch.
test('a claude-mem URL binds the server on every template', () => {
  // The guard port, never supergateway's: the CR must not describe a route that
  // bypasses the thing enforcing the project.
  const url = 'http://claude-mem.claude-mem.svc.cluster.local:3124/mcp';
  const v = input({ cfg: cfg({ claudeMemUrl: url }) });
  const mem = v.mcp.find((m) => m.name === 'claude-mem');
  assert.ok(mem, 'claude-mem RemoteMCPServer missing');
  assert.equal(mem.url, url);
  assert.equal(v.mcp[0].name, 'webfetch', 'webfetch stays first');
  // The tenant's identity rides as a Secret-referenced header, so the guard pins this
  // org's project on every call: a literal value would put a credential in the release,
  // and no header at all would leave the harness free to name any project.
  const header = (mem.headersFrom ?? []).find((h) => h.name === 'authorization');
  assert.ok(header, 'claude-mem binding must present the guard token');
  assert.deepEqual(header.valueFrom, { type: 'Secret', name: namings.legacy.secret, key: 'MEMORY_GUARD_TOKEN' });
  assert.equal(header.value, undefined, 'no literal header value in a manifest');
  assert.ok(v.templates.length > 0, 'expected templates to assert against');
  for (const t of v.templates) {
    assert.deepEqual(t.mcp, ['webfetch', 'a2ui-tools', 'claude-mem'], `template ${t.name} must bind claude-mem`);
  }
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
    assert.equal(agent?.egress?.join(','), `litellm-${name},otel,npm`);
  }
});

// The renderer keeps no list of BYO names of its own: opencode reaches the cluster through
// the same loop, so a runtime added to the shared BYO_RUNTIMES gets its harness, its inert
// key, and both egress grants without an edit here. This is the case that fails if the loop
// ever regresses to per-runtime literals — the silent version is a picker row that renders
// an agent with no LiteLLM grant, which fails at the first turn instead of at the apply.
test('a byo runtime beyond the first three renders from the shared list alone', () => {
  const v = input({
    catalog: [...DEFAULT_MODEL_CATALOG, { ...OPENCODE_CATALOG_ENTRY }],
    cfg: cfg({ byo: byo({ opencode: opencodeDigest }) }),
  });
  const harness = v.harnesses.find((h) => h.name === 'opencode');
  assert.ok(harness, 'opencode harness missing');
  assert.equal(harness.type, 'byo');
  assert.equal(harness.image, opencodeDigest);
  assert.deepEqual(harness.command, ['/usr/local/bin/opencode-runtime']);
  assert.equal(harnessName('opencode'), 'opencode');
  const env = harness.env as { name: string; value: string }[];
  assert.deepEqual(
    env.filter((e) => e.name.startsWith('OPENAI_')),
    [
      { name: 'OPENAI_API_KEY', value: EGRESS_KEY_PLACEHOLDER },
      { name: 'OPENAI_BASE_URL', value: 'http://litellm.litellm.svc.cluster.local:4000/v1' },
    ],
  );
  assert.equal(
    env.some((e) => e.name === QODER_TOKEN_PLACEHOLDER_ENV),
    false,
    'the qoder job-token envelope belongs to qoder alone',
  );
  assert.deepEqual(v.agents.find((a) => a.name === 'opencode-worker')?.egress, ['litellm-opencode', 'otel', 'npm']);
  assert.ok(v.egress.some((e) => e.name === 'litellm-opencode'), 'the litellm grant must exist for a runtime this file never names');
  assert.ok(v.egress.some((e) => e.name === 'otel'));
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
  // The ask list is a qodercli knob: the harnesses that never read it must not be told one,
  // or the document would claim a gate behind a picker row that has none.
  assert.equal(
    env('deepagent').some((e) => e.name === QODER_ASK_TOOLS_ENV),
    false,
    'only the qoder harness is given an ask list',
  );
  assert.deepEqual(
    env('deepseek').filter((e) => e.name.startsWith('DEEPSEEK_')),
    [
      { name: 'DEEPSEEK_API_KEY', value: EGRESS_KEY_PLACEHOLDER },
      { name: 'DEEPSEEK_BASE_URL', value: 'http://litellm.litellm.svc.cluster.local:4000/v1' },
    ],
  );
});

test('the litellm policies substitute each runtime\'s own virtual key on the in-cluster origin only', () => {
  const v = input({ catalog: byoCatalog });
  for (const runtime of ['deepagent', 'deepseek']) {
    const policy = v.egress.find((e) => e.name === `litellm-${runtime}`);
    assert.ok(policy, `litellm-${runtime} grant missing`);
    assert.deepEqual(policy.destinations, [
      {
        origin: 'http://litellm.litellm.svc.cluster.local:4000',
        authentication: {
          header: 'authorization',
          prefix: 'Bearer ',
          secretRef: { name: 'litellm-demo-default', key: `key-${runtime}` },
        },
      },
    ]);
  }
  assert.equal(v.egress.some((e) => e.name === 'litellm'), false, 'the shared single-key grant is replaced by the per-runtime family');
});

test('a byo runtime with no image renders no harness, agent, or egress grant', () => {
  const v = input({ catalog: byoCatalog, cfg: cfg({ byo: byo({ deepagent: '', deepseek: '' }) }) });
  assert.equal(v.harnesses.map((h) => h.name).join(','), 'app,claude,codex,custom-claude,qoder');
  assert.equal(v.egress.map((e) => e.name).join(','), 'qoder,otel,npm');
  assert.equal(v.agents.some((a) => /deepagent|deepseek/.test(a.name)), false);
  assert.equal(v.models.some((m) => /deepagent|deepseek/.test(m.name)), false);
});

test('the byo models inherit the tenant LiteLLM endpoint', () => {
  const v = input({ catalog: byoCatalog });
  const model = v.models.find((m) => m.name === 'deepagent');
  assert.equal(model?.provider, 'OpenAI');
  assert.equal(model?.apiFormat, 'chatCompletions');
  assert.equal(model?.stream, true);
  // The endpoint inherits from litellm.baseUrl; the key NAME is per-runtime so the
  // billing identity resolves fleet_harness from the virtual key's metadata.
  assert.equal(model?.baseUrl, undefined);
  assert.equal(model?.apiKeySecret, undefined);
  assert.equal(model?.apiKeySecretKey, 'key-deepagent');
  assert.equal(model?.defaultHeaders?.['x-fleet-org-id'], 'org-uuid');
});

// Capture is the runtime image's own work (deploy/claude-mem/guard.mjs): the lifecycle
// hooks post session-init and spool-ingest at the guard, so a harness whose image carries
// the hook bundles needs the guard address plus one bearer the gateway can rewrite. The
// inert value here is the whole point — the tenant's token never enters a release.
const GUARD_URL = 'http://claude-mem.claude-mem.svc.cluster.local:3124/mcp';
const MEMORY_ENV = [
  'CLAUDE_MEM_WORKER_HOST',
  'CLAUDE_MEM_WORKER_PORT',
  'CLAUDE_MEM_WORKER_AUTOSTART',
  'CLAUDE_MEM_HOOK_SPOOL_TRANSPORT',
  'CLAUDE_MEM_WORKER_INGEST_TOKEN',
  'CLAUDE_MEM_DATA_DIR',
];
const envOf = (values: TenantValues, name: string): Record<string, string> =>
  Object.fromEntries((values.harnesses.find((h) => h.name === name)?.env ?? []).map((e) => [e.name, e.value]));

test('the hook-bearing harness is told where the guard is', () => {
  const v = input({ catalog: byoCatalog, cfg: cfg({ claudeMemUrl: GUARD_URL }) });
  for (const name of ['qoder']) {
    const env = envOf(v, name);
    for (const key of MEMORY_ENV) assert.ok(key in env, `${name} harness env is missing ${key}`);
    assert.equal(env.CLAUDE_MEM_WORKER_HOST, 'claude-mem.claude-mem.svc.cluster.local', `${name} must dial the guard service`);
    assert.equal(env.CLAUDE_MEM_WORKER_PORT, '3124', `${name} must dial the guard port, never supergateway's 3123`);
    // AUTOSTART=false is what keeps a hook process from spawning a second worker over the
    // same SQLite file; HOOK_SPOOL_TRANSPORT=http is what selects the remote ingest path
    // for a plain-http in-cluster host (usesRemoteHookSpool returns true on it unconditionally).
    assert.equal(env.CLAUDE_MEM_WORKER_AUTOSTART, 'false', name);
    assert.equal(env.CLAUDE_MEM_HOOK_SPOOL_TRANSPORT, 'http', name);
    assert.equal(env.CLAUDE_MEM_WORKER_INGEST_TOKEN, EGRESS_KEY_PLACEHOLDER, `${name} must hold the inert bearer only`);
    // The hook outbox holds captured prompt/tool content, so it must not sit under DurableDir:
    // whatever lands in /data enters the Actor snapshot and survives the tenant that wrote it.
    assert.ok(env.CLAUDE_MEM_DATA_DIR && !env.CLAUDE_MEM_DATA_DIR.startsWith('/data'), `${name} must keep the hook outbox out of the snapshot`);
  }
  // claude/codex run on a musl alpine CLI and deepagent on python-slim: no node runtime to
  // run hook-service.cjs, so they stay recall-only and get neither env nor a grant. deepseek
  // runs on node:22-slim and *could* carry the client, but `dsh` registers no hooks, so wiring
  // it would open a substituted-credential path with no caller — recall-only until the bridge
  // exists (docs/HARNESS_CAPABILITY_MATRIX.md §6).
  for (const name of ['app', 'claude', 'codex', 'custom-claude', 'deepagent', 'deepseek']) {
    const keys = MEMORY_ENV.filter((key) => key in envOf(v, name));
    assert.deepEqual(keys, [], `${name} must not be given memory capture wiring`);
  }
});

test('the memory egress policy substitutes the tenant guard token on the guard origin', () => {
  const v = input({ catalog: byoCatalog, cfg: cfg({ claudeMemUrl: GUARD_URL }) });
  const policy = v.egress.find((e) => e.name === 'claude-mem');
  assert.ok(policy, 'the claude-mem egress policy is missing, so every capture path would present a placeholder');
  // An origin, not the /mcp endpoint: the CRD pattern is ^https?://<host>(:port)?$.
  assert.deepEqual(policy.destinations, [
    {
      origin: 'http://claude-mem.claude-mem.svc.cluster.local:3124',
      authentication: {
        header: 'authorization',
        prefix: 'Bearer ',
        secretRef: { name: namings.legacy.secret, key: 'MEMORY_GUARD_TOKEN' },
      },
    },
  ]);
  // The credential is named as a Secret reference only, exactly like the MCP binding's
  // header, so `helm get values` shows a key name rather than a token.
  assert.equal(JSON.stringify(v).includes('eyJ'), false, 'no minted JWT anywhere in the render');
  assert.deepEqual(v.agents.find((a) => a.name === 'qoder-worker')?.egress, ['qoder', 'otel', 'npm', 'claude-mem']);
  assert.deepEqual(v.agents.find((a) => a.name === 'deepseek-worker')?.egress, ['litellm-deepseek', 'otel', 'npm']);
  assert.deepEqual(v.agents.find((a) => a.name === 'deepagent-worker')?.egress, ['litellm-deepagent', 'otel', 'npm']);
  assert.equal(v.agents.find((a) => a.name === 'mock-worker')?.egress, undefined);
});

// Shared-pool mode puts every tenant in ONE atespace. Per-tenant guard credentials on
// the same exact origin is an EgressGrantConflict there, and a conflict holds ALL new
// grants in that atespace — one tenant's substitution starves another's model egress
// (measured 2026-12-07). So the shared render keeps the origin as a plain allow.
test('shared mode grants the guard origin without a per-tenant credential', () => {
  const shared = namings.shared;
  const v = input({ orgId: shared.orgId, naming: shared, catalog: byoCatalog, cfg: cfg({ claudeMemUrl: GUARD_URL }) });
  const policy = v.egress.find((e) => e.name === 'claude-mem');
  assert.ok(policy, 'the grant must exist even in shared mode: removing it would also block the recall dial');
  assert.deepEqual(policy.destinations, [{ origin: 'http://claude-mem.claude-mem.svc.cluster.local:3124' }]);
  assert.deepEqual(v.agents.find((a) => a.name === 'qoder-worker')?.egress, ['qoder', 'otel', 'npm', 'claude-mem']);
  // Dedicated and legacy stay on the attributed path.
  for (const naming of [namings.legacy, namings.dedicated]) {
    const d = input({ orgId: naming.orgId, naming, catalog: byoCatalog, cfg: cfg({ claudeMemUrl: GUARD_URL }) })
      .egress.find((e) => e.name === 'claude-mem');
    assert.ok(d?.destinations[0]?.authentication, `${naming.mode} must still substitute the tenant guard token`);
  }
});

test('an empty or unparseable memory URL renders no capture wiring at all', () => {
  const empty = input({ catalog: byoCatalog, cfg: cfg({ claudeMemUrl: '' }) });
  assert.equal(empty.egress.find((e) => e.name === 'claude-mem'), undefined);
  assert.deepEqual(empty.agents.find((a) => a.name === 'qoder-worker'), {
    name: 'qoder-worker',
    template: 'qoder-coding',
    harness: 'qoder',
    egress: ['qoder', 'otel', 'npm'],
  });
  for (const h of empty.harnesses) {
    assert.equal((h.env ?? []).some((e) => e.name.startsWith('CLAUDE_MEM_')), false, `${h.name} leaked memory env`);
  }
  // A typo is a disabled feature, not a policy pointing at nothing. The MCP binding still
  // renders from the operator's string, because recall is unaffected by an unparseable host.
  const bad = input({ catalog: byoCatalog, cfg: cfg({ claudeMemUrl: 'claude-mem.local:3124/mcp' }) });
  assert.equal(bad.egress.find((e) => e.name === 'claude-mem'), undefined);
  assert.ok(bad.mcp.some((m) => m.name === 'claude-mem'), 'recall keeps binding the configured URL');
  assert.deepEqual(MEMORY_ENV.filter((key) => key in envOf(bad, 'qoder')), []);
});

// --- per-tenant OpenRouter BYOK: the org prefix rides on the MODEL NAME ---------------
//
// The credential lives in LiteLLM's own store, so the render's only job is to ask for the
// org's prefixed deployment. Everything else on the call path — the endpoint, the tenant
// virtual key, the `litellm` grant — is exactly the document an unwired tenant renders.
// These assertions are that claim, because losing it is how tracing and metering silently
// disappear from a tenant's billing.

// orgToken('org-uuid') is the uuid fragment naming this org's pattern.
const OR_PREFIX = 'orguuid/openrouter/*';
const orCfg = (over: Partial<TenantValuesConfig> = {}) => cfg({ openRouterByok: true, ...over });
const NEMOTRON = 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free';

// The claim these rows test is "the prefix is the ONLY delta", so the honest way to state it is a
// comparison against the same render with the flag off — not literals for fields another concern
// (the per-runtime key family) is free to rename.
const without = (o: Record<string, unknown> | undefined, key: string) =>
  Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => k !== key));

test('a wired tenant asks LiteLLM for its own prefixed deployment', () => {
  const off = input({ catalog: byoCatalog, cfg: cfg() });
  const v = input({ catalog: byoCatalog, cfg: orCfg() });
  const model = v.models.find((m) => m.name === 'deepagent');
  assert.equal(model?.model, `orguuid/${NEMOTRON}`);
  // And nothing else moves on the row: same endpoint, same tenant key reference.
  assert.deepEqual(without(model, 'model'), without(off.models.find((m) => m.name === 'deepagent'), 'model'));
  assert.equal(v.litellm.baseUrl, 'http://litellm.litellm.svc.cluster.local:4000/v1');
  assert.equal(JSON.stringify(v).includes('openrouter.ai'), false, 'the vendor origin must not enter the release');
  assert.equal(JSON.stringify(v).includes('sk-or-'), false);
});

test('no openrouter egress policy is ever rendered, and litellm keeps its caller', () => {
  const v = input({ catalog: byoCatalog, cfg: orCfg() });
  assert.equal(v.egress.find((e) => e.name === 'openrouter'), undefined);
  // The proxy grant is the per-runtime one: wired or not, the deepagent worker still dials the
  // tenant LiteLLM, which is what keeps the trace and the ai.usage row on the path.
  assert.equal(v.agents.find((a) => a.name === 'deepagent-worker')?.egress.join(','), 'litellm-deepagent,otel,npm');
  const env = v.harnesses.find((h) => h.name === 'deepagent')?.env ?? [];
  assert.deepEqual(env.filter((e) => e.name.startsWith('OPENAI_')), [
    { name: 'OPENAI_API_KEY', value: EGRESS_KEY_PLACEHOLDER },
    { name: 'OPENAI_BASE_URL', value: 'http://litellm.litellm.svc.cluster.local:4000/v1' },
  ]);
});

test('unwired renders byte-identical to the document that predates the feature', () => {
  const before = input({ catalog: byoCatalog, cfg: cfg() });
  assert.deepEqual(input({ catalog: byoCatalog, cfg: orCfg({ openRouterByok: false }) }), before);
  assert.equal(before.models.find((m) => m.name === 'deepagent')?.model, NEMOTRON);
});

test('a shared-mode tenant prefixes with its uuid token, not its slug', () => {
  const v = buildTenantValues({
    orgId: UUID,
    naming: namings.shared,
    projectId: 'proj-uuid',
    catalog: byoCatalog,
    cfg: orCfg(),
  });
  // The token is 8 hex of the immutable uuid: a rename must not be able to strand a
  // deployment that the release still asks for.
  assert.equal(v.models.find((m) => m.name === 'deepagent')?.model, `60c90971/${NEMOTRON}`);
  assert.equal(v.namespace, 'tenant-common');
  assert.notEqual(v.namespace, OR_PREFIX.split('/')[0]);
});

test('only byo rows prefix: a kagent-bound row keeps the alias the controller translates', () => {
  // claude/codex/app read the ModelConfig model through kagent's own translation, and the
  // sidecar returns that id as the metering label — prefixing it would rename the usage row
  // Flexprice bills against. Wiring those harnesses means translating in the sidecar.
  const v = input({ catalog: [...DEFAULT_MODEL_CATALOG, QODER_CATALOG_ENTRY], cfg: orCfg() });
  for (const id of ['nemotron', 'nemotron-claude', 'nemotron-codex']) {
    assert.equal(v.models.find((m) => m.name === id)?.model, NEMOTRON, `${id} was prefixed`);
  }
});

test('qoder keeps its own endpoint and its own model name, alias or not', () => {
  const v = input({
    catalog: [{ ...QODER_CATALOG_ENTRY, model: NEMOTRON }],
    cfg: orCfg(),
  });
  const model = v.models.find((m) => m.name === 'qoder');
  assert.equal(model?.model, NEMOTRON);
  assert.equal(model?.baseUrl, 'https://api.qoder.sh');
  assert.equal(model?.apiKeySecretKey, 'QODER_API_KEY');
});

test('one runtime can hold a prefixed row and a plain one: the endpoint is shared, the name is not', () => {
  // The direct-dial design could not express this (one Harness, one base URL), and it was the
  // reason a mixed runtime stayed entirely on the platform key.
  const v = input({
    catalog: [QODER_CATALOG_ENTRY, DEEPAGENT_CATALOG_ENTRY, { ...DEEPAGENT_CATALOG_ENTRY, id: 'deepagent-gpt', model: 'gpt-4o' }],
    cfg: orCfg(),
  });
  assert.equal(v.models.find((m) => m.name === 'deepagent')?.model, `orguuid/${NEMOTRON}`);
  assert.equal(v.models.find((m) => m.name === 'deepagent-gpt')?.model, 'gpt-4o');
  assert.equal(v.harnesses.find((h) => h.name === 'deepagent')?.env.find((e) => e.name === 'OPENAI_BASE_URL')?.value,
    'http://litellm.litellm.svc.cluster.local:4000/v1');
});
