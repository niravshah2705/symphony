import test from 'node:test';
import assert from 'node:assert/strict';

// config.ts reads its catalog and BYO image pins from the environment at import, so the
// environment is written here and the module under test is imported afterwards. A static
// import would evaluate config before these lines ran.
const digest = (hex: string) => `ghcr.io/niravshah2705/symphony/x@sha256:${hex.repeat(64)}`;
process.env.FLEET_MODELS = JSON.stringify([
  { id: 'mock', label: 'Mock GPT', model: 'mock-gpt', default: true },
  { id: 'claudish', label: 'Claude runtime row', model: 'claude-sonnet', runtime: 'claude' },
  { id: 'codexish', label: 'Codex runtime row', model: 'gpt-5', runtime: 'codex' },
]);
process.env.QODER_RUNTIME_IMAGE = digest('a');
process.env.DEEPAGENT_RUNTIME_IMAGE = digest('c');
process.env.DEEPSEEK_RUNTIME_IMAGE = digest('d');

const { renderTenantValues } = await import('../src/tools/render-tenant-values.ts');

const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';
const shared = { orgId: UUID, orgSlug: UUID, projectId: 'proj-1' };
const names = (values: { models: { name: string }[] }) => values.models.map((m) => m.name);

test('excludeByo renders only the rows a sync script is allowed to build', () => {
  const values = renderTenantValues({ ...shared, excludeByo: true });
  // `claude-hitl` is not a BYO row: it binds the release claude Harness this render already
  // produces from its runtime, so excludeByo keeps it and no harness name stays unowned.
  assert.deepEqual(names(values), ['mock', 'claudish', 'codexish', 'claude-hitl']);
  // No byo row survives, so no byo harness and no egress grant: those names stay owned by
  // the release, which is what keeps a t26 run from replacing a working byo Harness.
  assert.deepEqual(values.harnesses.map((h: { name: string }) => h.name), ['app', 'claude', 'codex']);
  assert.deepEqual(values.egress, []);
  assert.deepEqual(values.agents.map((a: { name: string; harness: string; egress?: string[] }) => [a.name, a.harness, a.egress]), [
    ['mock-worker', 'app', undefined],
    ['claudish-worker', 'claude', undefined],
    ['codexish-worker', 'codex', undefined],
    ['claude-hitl-worker', 'claude', undefined],
  ]);
  // The approvals row is the only one whose MCP binding asks: `requireApproval` is what
  // reaches spec.tools[].mcp, and the claude adapter reads it as the server set to gate.
  const templates = values.templates as { name: string; mcp: unknown }[];
  assert.deepEqual(
    templates.map((t) => [t.name, t.mcp]),
    [
      ['mock-coding', ['webfetch', 'a2ui-tools']],
      ['claudish-coding', ['webfetch', 'a2ui-tools']],
      ['codexish-coding', ['webfetch', 'a2ui-tools']],
      ['claude-hitl-coding', [{ name: 'webfetch', requireApproval: true }, 'a2ui-tools']],
    ],
  );
  // The mirror this function replaces omitted the MCP description, so the release lost it
  // on every sync.
  assert.deepEqual(values.mcp, [
    {
      name: 'webfetch',
      gatewayName: 'webfetch',
      description: 'Web page fetch (public internet only)',
      url: 'http://webfetch.kagent.svc.cluster.local:8087/mcp',
    },
    {
      name: 'a2ui-tools',
      gatewayName: 'a2ui',
      description: 'A2UI v1.0 interactive choice and confirmation surfaces',
      url: 'http://a2ui-tools.kagent.svc.cluster.local:8000/mcp',
    },
    // Registered, never bound — see the templates assertion above: no row names it. The
    // timeout rides through to the CR because a 30s default cannot convert a large PDF.
    {
      name: 'markitdown-mcp',
      gatewayName: 'markitdown',
      description: 'Document to Markdown (public http(s) URLs only; refuses file:, data:, private hosts)',
      url: 'http://markitdown-mcp.kagent.svc.cluster.local:8089/mcp',
      timeout: '120s',
    },
  ]);
});

test('the byo rows arrive with their harness, substitution and agent grant', () => {
  const values = renderTenantValues({ ...shared });
  assert.deepEqual(names(values), ['mock', 'claudish', 'codexish', 'qoder', 'deepagent', 'deepseek', 'claude-hitl']);
  const byo = Object.fromEntries(values.harnesses.map((h: { name: string }) => [h.name, h]));
  assert.equal(byo.qoder.type, 'byo');
  assert.equal(byo.deepagent.image, digest('c'));
  assert.deepEqual(byo.deepagent.command, ['/usr/local/bin/deepagent-runtime']);
  assert.deepEqual(
    byo.deepagent.env.find((e: { name: string }) => e.name === 'OPENAI_BASE_URL').value,
    'http://litellm.litellm.svc.cluster.local:4000/v1',
  );
  // The inert key is the whole point: a real credential never enters Harness env.
  assert.equal(byo.deepagent.env.find((e: { name: string }) => e.name === 'OPENAI_API_KEY').value, 'kagent-egress-placeholder');
  // The default ask list reaches the render, not only the fixtures: unset in the environment,
  // the qoder harness is still told to park AskUserQuestion for a person.
  assert.deepEqual(byo.qoder.env.find((e: { name: string }) => e.name === 'QODER_ASK_TOOLS'), {
    name: 'QODER_ASK_TOOLS',
    value: 'AskUserQuestion',
  });
  // The other BYO harnesses compile an ask list from nowhere, so granting it would advertise a
  // gate their picker row does not have.
  assert.equal(
    byo.deepagent.env.some((e: { name: string }) => e.name === 'QODER_ASK_TOOLS'),
    false,
  );
  // `otel` is the fourth name: the byo harnesses advertise the OTLP endpoint, so the
  // telemetry hop is granted beside the credential substitutions.
  assert.deepEqual(values.egress.map((e: { name: string }) => e.name), ['qoder', 'litellm-deepagent', 'litellm-deepseek', 'otel', 'npm']);
  assert.equal(values.agents.find((a: { name: string }) => a.name === 'deepagent-worker').egress.join(), 'litellm-deepagent,otel,npm');
});

test('agentIds restricts the document the way onboarding does', () => {
  const values = renderTenantValues({ ...shared, agentIds: ['codexish'], excludeByo: true });
  assert.deepEqual(names(values), ['codexish']);
  assert.deepEqual(values.harnesses.map((h: { name: string }) => h.name), ['app', 'codex']);
  // A declined claude row loses its harness too — that is the pruning path catalog_owned
  // hands to catalog_merge.
  assert.equal(values.templates.length, 1);
});

test('the names in the document come from the tenant mode', () => {
  const legacy = renderTenantValues({ orgId: UUID, orgSlug: 'aaa', projectId: 'proj-1', excludeByo: true });
  assert.equal(legacy.namespace, 'org-aaa');
  assert.deepEqual(legacy.tenant, {
    id: 'aaa',
    namePrefix: 'aaa-',
    nameSuffix: '',
    snapshotRoot: 's3://ate-snapshots/aaa',
  });

  const dedicated = renderTenantValues({ ...shared, dedicatedPool: true, excludeByo: true });
  assert.equal(dedicated.namespace, `tenant-${UUID}`);
  assert.equal(dedicated.tenant.namePrefix, '');
  assert.equal(dedicated.tenant.nameSuffix, '');
  assert.equal(dedicated.litellm.apiKeySecret, 'secrets-litellm');

  const sharedMode = renderTenantValues({ ...shared, excludeByo: true });
  assert.equal(sharedMode.namespace, 'tenant-common');
  assert.equal(sharedMode.tenant.nameSuffix, '-60c90971');
  assert.equal(sharedMode.workerPool.name, 'pool-common');
  assert.equal(sharedMode.litellm.apiKeySecret, 'secrets-litellm-60c90971');
});

test('the deployment catalog is what the BYO pins actually produce', async () => {
  // This is the list t26 reads for its ownership decisions, so the BYO rows must be in it:
  // FLEET_MODELS alone never carries them, and a script that polls only the configmap
  // cannot see a row a pinned digest brought in.
  const { config } = await import('../src/config.ts');
  assert.deepEqual(config.modelCatalog.map((m) => m.id), [
    'mock',
    'claudish',
    'codexish',
    'qoder',
    'deepagent',
    'deepseek',
    // The approvals row last: withClaudeHitlCatalog appends it unconditionally — no image
    // gates it, because `runtime: 'claude'` binds the Harness the release itself renders.
    'claude-hitl',
  ]);
});

// The tool boundary a sync script drives. `openRouterByok` moves exactly one field — the model
// name an alias row asks LiteLLM for — so a tenant that never wired a key renders byte-identical
// to the document from before the feature, and retiring a key lets the next sync restore it.
test('the OpenRouter flag renames the alias row at the tool boundary and nothing else', () => {
  const plain = renderTenantValues({ ...shared });
  assert.deepEqual(renderTenantValues({ ...shared, openRouterByok: false }), plain);
  const wired = renderTenantValues({ ...shared, openRouterByok: true });
  const row = (v: { models: { name: string; model: string; baseUrl?: string }[] }, name: string) =>
    v.models.find((m) => m.name === name)!;
  assert.equal(row(wired, 'deepagent').model, `60c90971/${row(plain, 'deepagent').model}`);
  // The endpoint is the proof the run is still metered: still the tenant LiteLLM, so the same
  // Langfuse trace, the same team budget, and the same Flexprice `ai.usage` row.
  assert.equal(row(wired, 'deepagent').baseUrl, row(plain, 'deepagent').baseUrl);
  assert.equal(row(wired, 'mock').model, row(plain, 'mock').model, 'a row that is not an alias stays put');
  assert.equal(JSON.stringify(wired).includes('openrouter.ai'), false, 'no tenant may dial the vendor');
  assert.deepEqual(
    (wired.egress as { name: string }[]).map((e) => e.name),
    (plain.egress as { name: string }[]).map((e) => e.name),
    'a wiring adds no egress policy',
  );
});

test('a request without an identity field is refused, not rendered', () => {
  assert.throws(() => renderTenantValues({ orgSlug: UUID, projectId: 'p' } as never), /orgId is required/);
  assert.throws(() => renderTenantValues({ ...shared, orgId: '  ' }), /orgId is required/);
});
