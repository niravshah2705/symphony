import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import {
  BYO_RUNTIMES,
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  OPENCODE_CATALOG_ENTRY,
  QODER_CATALOG_ENTRY,
  byoDialsTenantLitellm,
  isLiteLlmOpenRouterAlias,
  litellmKeyedRuntimes,
  type ByoRuntime,
  type ModelCatalogEntry,
} from '@fleet-local/shared';
import { config } from '../src/config.ts';
import { buildTenantValues, type ByoRuntimeSpec, type TenantValuesConfig } from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';
import {
  byokStatus,
  ensureOpenRouterCredential,
  grantOpenRouterPrefix,
  hasManagementKey,
  mergeByokModels,
  unwireOpenRouter,
  wireOpenRouter,
  type ByokSettings,
} from '../src/onboarding/byok.ts';
import { byokCredentialName, byokKeyGrants, byokModelName, byokModelPrefix, byokWorkspaceSlug, keyAlias } from '../src/onboarding/names.ts';
import { withFakeCluster } from './fake-cluster.ts';

// The contract these tests hold is the one deploy/litellm/scripts/byok-probe.py verified live
// against the proxy on 2026-12-06, because a unit test cannot: an org's key reaches a model call
// ONLY through the pair (<orgToken>/openrouter/* deployment, byok-<orgToken> credential), the
// router's match is anchored so no other org's row can answer an unprefixed request, and a
// credential write without `credential_info` is a 422 rather than a rotation. The fake proxy
// below enforces those shapes, so a regression here reads like the proxy refused it.
//
// What is deliberately NOT here: the vendor. Nothing may put openrouter.ai in a rendered
// document or a request body, since the whole point of the alias scheme is that a BYOK turn
// still crosses the tenant's LiteLLM and stays traced, budgeted and metered.

const ORG = '60c90971-1a2b-4c3d-8e9f-0000000000aa';
const TOKEN = '60c90971';
const PROJECT = { projectId: 'proj-uuid', projectSlug: 'default' };
const MGMT = 'sk-or-v1-management-key-never-leaves-the-process';
const PASTED = 'sk-or-v1-the-tenant-owns-this-one';

const digest = (r: string) => `ghcr.io/niravshah2705/symphony/${r}-runtime@sha256:${'a'.repeat(64)}`;
const byo = (over: Partial<Record<ByoRuntime, string>> = {}): Record<ByoRuntime, ByoRuntimeSpec> =>
  Object.fromEntries(
    BYO_RUNTIMES.map((runtime) => [
      runtime,
      {
        image: over[runtime] ?? (runtime === 'qoder' || runtime === 'deepagent' || runtime === 'opencode' ? digest(runtime) : ''),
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
  customClaudeImage: '',
  claudeMemUrl: '',
} satisfies Omit<TenantValuesConfig, 'openRouterByok'>;

// A catalog with the three shapes that must not be confused: an alias row on a LiteLLM-dialing
// runtime (gets prefixed), an alias row on a kagent-bound runtime (must not), and a plain model
// on a BYO runtime (must not).
const catalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { ...DEEPAGENT_CATALOG_ENTRY },
  { ...OPENCODE_CATALOG_ENTRY },
  { id: 'plain-opencode', label: 'GPT-4o (OpenCode runtime)', model: 'gpt-4o', runtime: 'opencode' },
];

const naming = resolveNaming({ orgId: ORG, orgSlug: ORG, sharedNamespace: 'tenant-common' });
const settings = (over: Partial<ByokSettings> = {}): ByokSettings => ({
  chart: '/charts/kagent-tenant',
  modelCatalog: catalog,
  cfg: baseCfg,
  ...over,
});

/** The release as onboarding left it: no BYOK, every row dialing the tenant LiteLLM. */
// Every alias a project's keys are addressed by since the per-runtime family: the bare legacy
// key plus one per LiteLLM-dialing runtime. wireOpenRouter has to reach all of them.
const grantAliases = (projectId: string) => [
  keyAlias(ORG, projectId),
  ...litellmKeyedRuntimes(catalog).map((runtime) => keyAlias(ORG, projectId, runtime)),
];

const installed = (): Record<string, unknown> =>
  buildTenantValues({ orgId: ORG, naming, projectId: PROJECT.projectId, catalog, cfg: { ...baseCfg, openRouterByok: false } }) as unknown as Record<string, unknown>;

// --- the fake proxy and the fake vendor, both behind one fetch stub ---

interface World {
  credentials: Map<string, { info: Record<string, unknown>; value: string }>;
  deployments: Map<string, { id: string; credential: string }>;
  /** Models are stored but /model/info does not list them: the shape of a proxy that never
   *  reloaded its router, which is what `store_model_in_db` is there to prevent. */
  deploymentsInvisible?: boolean;
  keys: Map<string, { alias: string; models: string[] }>;
  workspaces: { id: string; slug: string; name: string }[];
  minted: Record<string, unknown>[];
  revoked: string[];
  vendorCalls: string[];
  nextId: number;
}

const newWorld = (over: Partial<World> = {}): World => ({
  credentials: new Map(),
  deployments: new Map(),
  keys: new Map([
    [`token-${keyAlias(ORG, PROJECT.projectId)}`, { alias: keyAlias(ORG, PROJECT.projectId), models: ['gpt-4o', 'openrouter/*'] }],
  ]),
  workspaces: [],
  minted: [],
  revoked: [],
  vendorCalls: [],
  nextId: 1,
  ...over,
});

interface Call {
  url: string;
  method: string;
  body: string;
}
type Reply = { status: number; body: unknown };

const reply = (status: number, body: unknown): Reply => ({ status, body });

function stubNetwork(t: TestContext, world: World): Call[] {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? (init?.body !== undefined ? 'POST' : 'GET'),
      body: typeof init?.body === 'string' ? init.body : '',
    };
    calls.push(call);
    const res = route(world, call);
    return new Response(JSON.stringify(res.body), { status: res.status });
  }) as typeof fetch;
  return calls;
}

function route(world: World, call: Call): Reply {
  const u = new URL(call.url);
  const body = (call.body ? JSON.parse(call.body) : {}) as Record<string, unknown>;
  const isProxy = call.url.startsWith(config.litellmUrl);
  const isVendor = call.url.startsWith(config.openRouterApiBaseUrl);
  if (!isProxy && !isVendor) return reply(400, { error: `unrouted host ${u.host}` });

  if (isVendor) {
    const path = u.pathname.slice('/api/v1'.length);
    world.vendorCalls.push(`${call.method} ${path}`);
    if (path === '/workspaces' && call.method === 'POST') {
      // OpenRouter's real refusal, which the client recovers from by finding the workspace.
      if (world.workspaces.some((w) => w.slug === body.slug)) return reply(400, { error: 'slug already in use' });
      const ws = { id: `ws-${world.nextId++}`, slug: String(body.slug), name: String(body.name) };
      world.workspaces.push(ws);
      return reply(200, { data: ws });
    }
    if (path === '/workspaces' && call.method === 'GET') return reply(200, { data: world.workspaces });
    if (path === '/keys' && call.method === 'POST') {
      world.minted.push(body);
      return reply(200, { data: { key: 'sk-or-v1-minted-inference-key', hash: 'hash-minted-1' } });
    }
    const key = path.match(/^\/keys\/(.+)$/);
    if (key && call.method === 'DELETE') {
      world.revoked.push(decodeURIComponent(key[1]));
      return reply(200, { data: { deleted: true } });
    }
    const ws = path.match(/^\/workspaces\/(.+)$/);
    if (ws && call.method === 'DELETE') return reply(200, { data: { deleted: true } });
    return reply(404, { error: `no vendor route ${path}` });
  }

  // --- LiteLLM ---
  if (u.pathname === '/credentials' && call.method === 'POST') {
    // Probe-verified: credential_info is required on create, and its absence is a 422 that
    // reads exactly like a rejected key. A client that drops it must fail loudly here.
    if (typeof body.credential_name !== 'string' || body.credential_info === undefined) {
      return reply(422, { error: "credential_info: Field required" });
    }
    if (world.credentials.has(String(body.credential_name))) return reply(409, { error: 'credential already exists' });
    world.credentials.set(String(body.credential_name), {
      info: body.credential_info as Record<string, unknown>,
      value: (body.credential_values as { api_key?: string })?.api_key ?? '',
    });
    return reply(200, { created: true });
  }
  const byName = u.pathname.match(/^\/credentials\/by_name\/(.+)$/);
  if (byName && call.method === 'GET') {
    const cred = world.credentials.get(decodeURIComponent(byName[1]));
    // Only the value is masked on the read path; credential_info travels verbatim, which is what
    // makes it a legal home for the workspace id and key hash a teardown needs.
    if (!cred) return reply(404, { error: 'not found' });
    return reply(200, { credential_name: byName[1], source: 'db', credential_info: cred.info, credential_values: { api_key: 'sk****00' } });
  }
  const credPath = u.pathname.match(/^\/credentials\/(.+)$/);
  if (credPath && (call.method === 'PATCH' || call.method === 'DELETE')) {
    const name = decodeURIComponent(credPath[1]);
    if (!world.credentials.has(name)) return reply(404, { error: 'not found' });
    if (call.method === 'DELETE') {
      world.credentials.delete(name);
      return reply(200, { deleted: true });
    }
    if (body.credential_info === undefined) return reply(422, { error: 'credential_info: Field required' });
    world.credentials.set(name, {
      info: body.credential_info as Record<string, unknown>,
      value: (body.credential_values as { api_key?: string })?.api_key ?? '',
    });
    return reply(200, { updated: true });
  }
  if (u.pathname === '/model/info' && call.method === 'GET') {
    if (world.deploymentsInvisible) return reply(200, { data: [] });
    return reply(200, {
      data: [...world.deployments.entries()].map(([model_name, d]) => ({
        model_name,
        model_info: { id: d.id },
        litellm_params: { model: 'openrouter/*', litellm_credential_name: d.credential },
      })),
    });
  }
  if (u.pathname === '/model/new' && call.method === 'POST') {
    const params = body.litellm_params as { model?: string; litellm_credential_name?: string } | undefined;
    // The router strips the prefix because the DEPLOYMENT's model is the bare wildcard; a row
    // that carried the prefix in both places would dial openrouter.ai/<token>/openrouter/... .
    if (params?.model !== 'openrouter/' + '*' || !params.litellm_credential_name) {
      return reply(400, { error: 'litellm_params.model must be openrouter/* with a credential name' });
    }
    world.deployments.set(String(body.model_name), {
      id: `dep-${world.nextId++}`,
      credential: params.litellm_credential_name,
    });
    return reply(200, { added: true });
  }
  if (u.pathname === '/model/delete' && call.method === 'POST') {
    for (const [name, d] of world.deployments) if (d.id === body.id) world.deployments.delete(name);
    return reply(200, { deleted: true });
  }
  if (u.pathname === '/key/list' && call.method === 'GET') {
    const alias = u.searchParams.get('key_alias') ?? '';
    return reply(200, { keys: [...world.keys.entries()].filter(([, k]) => k.alias === alias).map(([token]) => ({ token })) });
  }
  if (u.pathname === '/key/update' && call.method === 'POST') {
    const entry = world.keys.get(String(body.key));
    if (!entry) return reply(404, { error: 'no such key' });
    entry.models = body.models as string[];
    return reply(200, { updated: true });
  }
  return reply(404, { error: `no proxy route ${u.pathname}` });
}

const secretWorld = (value = MGMT) => ({
  [`secret-${config.openRouterManagementSecretName}`]: JSON.stringify({
    data: { [config.openRouterManagementSecretKey]: Buffer.from(value).toString('base64') },
  }),
});

const modelRow = (values: Record<string, unknown>, name: string) =>
  (values.models as { name: string }[]).find((m) => m.name === name)! as Record<string, unknown>;

// --- names ---

test('every BYOK name derives from the org uuid, so a rename cannot orphan a row', () => {
  assert.equal(byokModelPrefix(ORG), `${TOKEN}/openrouter/*`);
  assert.equal(byokCredentialName(ORG), `byok-${TOKEN}`);
  assert.equal(byokWorkspaceSlug(ORG), `fleet-${TOKEN}`);
  assert.match(byokWorkspaceSlug(ORG), /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  // The same token a shared-mode tenant names its objects with: one identity per org.
  assert.equal(TOKEN, resolveNaming({ orgId: ORG, orgSlug: ORG }).token);
});

test('only an OpenRouter alias is renamed, and only onto the org prefix', () => {
  assert.equal(byokModelName(ORG, 'openrouter/nvidia/x:free'), `${TOKEN}/openrouter/nvidia/x:free`);
  assert.equal(byokModelName(ORG, 'gpt-4o'), 'gpt-4o');
  assert.equal(byokModelName(ORG, 'openrouter/'), 'openrouter/');
});

test('a key grant list names the org prefix only when the catalog has an alias row', () => {
  const withAlias = byokKeyGrants(ORG, catalog);
  assert.ok(withAlias.includes(`${TOKEN}/openrouter/*`), 'the bare wildcard cannot answer a prefixed request');
  assert.ok(withAlias.includes('openrouter/*'), 'the passthrough stays for a catalog model not in the release');
  assert.equal(new Set(withAlias).size, withAlias.length, 'onboarding and a rewire both call this, so it must be deduped');
  const without = byokKeyGrants(ORG, [{ id: 'gpt', model: 'gpt-4o', label: 'gpt-4o' }]);
  assert.equal(without.includes(`${TOKEN}/openrouter/*`), false);
});

// --- the proxy writes ---

test('a pasted key is stored before the deployment that names it, and nothing dials the vendor', async (t) => {
  const world = newWorld();
  const calls = stubNetwork(t, world);
  const out = await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', pastedKey: PASTED });

  assert.deepEqual(out, { credential: `byok-${TOKEN}`, prefix: `${TOKEN}/openrouter/*`, source: 'pasted' });
  assert.equal(world.credentials.get(`byok-${TOKEN}`)?.value, PASTED);
  assert.deepEqual([...world.deployments.keys()], [`${TOKEN}/openrouter/*`]);
  // Order is the design: a deployment with a dangling credential reference is a row every call
  // fails on, and the proxy offers no way to repoint one.
  assert.ok(
    calls.findIndex((c) => c.url.endsWith('/credentials')) < calls.findIndex((c) => c.url.endsWith('/model/new')),
    'credential first, deployment second',
  );
  assert.deepEqual(world.vendorCalls, [], 'a pasted key never touches the management API');
  const modelNew = calls.find((c) => c.url.endsWith('/model/new'))!;
  assert.deepEqual(JSON.parse(modelNew.body), {
    model_name: `${TOKEN}/openrouter/*`,
    litellm_params: { model: 'openrouter/*', litellm_credential_name: `byok-${TOKEN}` },
  });
});

test('a second paste rotates the credential in place rather than failing the rewire', async (t) => {
  const world = newWorld({ credentials: new Map([[`byok-${TOKEN}`, { info: {}, value: 'sk-or-v1-old' }]]) });
  const calls = stubNetwork(t, world);
  await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', pastedKey: PASTED });
  const patch = calls.find((c) => c.method === 'PATCH');
  assert.ok(patch, 'a 409 on create must become a PATCH /credentials/{name}');
  // The 422 trap: a rotation body without credential_info is refused, and reads as a bad key.
  assert.notEqual(JSON.parse(patch!.body).credential_info, undefined);
  assert.equal(world.credentials.get(`byok-${TOKEN}`)?.value, PASTED);
});

test('a deployment that names another credential is replaced, not left to route elsewhere', async (t) => {
  const world = newWorld({
    credentials: new Map([[`byok-${TOKEN}`, { info: {}, value: '' }]]),
    deployments: new Map([[`${TOKEN}/openrouter/*`, { id: 'dep-9', credential: 'byok-stale' }]]),
  });
  const calls = stubNetwork(t, world);
  await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', pastedKey: PASTED });
  const del = calls.find((c) => c.url.endsWith('/model/delete'));
  assert.deepEqual(JSON.parse(del!.body), { id: 'dep-9' });
  assert.equal(world.deployments.get(`${TOKEN}/openrouter/*`)?.credential, `byok-${TOKEN}`);
});

test('the mint path keeps provenance with the credential and the plaintext with nothing else', async (t) => {
  const world = newWorld();
  const calls = stubNetwork(t, world);
  let out: Awaited<ReturnType<typeof ensureOpenRouterCredential>> | undefined;
  const cluster = await withFakeCluster(t, { resources: secretWorld() }, async () => {
    out = await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo Ventures' });
  });
  assert.equal(out!.source, 'workspace');
  // Flat workspace body, slug from the uuid token so a rename cannot strand it.
  const wsCall = calls.find((c) => c.url.endsWith('/api/v1/workspaces') && c.method === 'POST')!;
  assert.deepEqual(JSON.parse(wsCall.body).slug, `fleet-${TOKEN}`);
  assert.equal(JSON.parse(wsCall.body).name, 'Demo Ventures');
  // limit stays off unless the operator sets it: the platform budget lives on the key and the
  // Flexprice wallet, and a third ledger that can disagree is a support ticket.
  const keyCall = calls.find((c) => c.url.endsWith('/api/v1/keys') && c.method === 'POST')!;
  assert.deepEqual(Object.keys(JSON.parse(keyCall.body)).sort(), ['name', 'workspace_id']);
  // The two non-secret identifiers that must outlive the response ride on the credential row.
  const info = world.credentials.get(`byok-${TOKEN}`)!.info;
  assert.equal(info.openrouter_key_hash, 'hash-minted-1');
  assert.equal(typeof info.openrouter_workspace_id, 'string');
  assert.equal(typeof info.minted_at, 'string');
  // The management key is a header the stub never records, and the minted plaintext reaches
  // exactly one body. Neither may appear in a cluster command.
  const everything = [...calls.map((c) => c.body), ...cluster.commands].join('\n');
  assert.equal(everything.includes(MGMT), false, 'the management key never rides in a body or an argv');
  const withKey = calls.filter((c) => c.body.includes('sk-or-v1-minted-inference-key'));
  assert.equal(withKey.length, 1);
  assert.ok(withKey[0].url.endsWith('/credentials'));
});

test('a re-run for an org that already has a workspace converges on it', async (t) => {
  const world = newWorld({ workspaces: [{ id: 'ws-existing', slug: `fleet-${TOKEN}`, name: 'Demo' }] });
  stubNetwork(t, world);
  let out: Awaited<ReturnType<typeof ensureOpenRouterCredential>> | undefined;
  await withFakeCluster(t, { resources: secretWorld() }, async () => {
    out = await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', pastedKey: '' });
  });
  assert.equal(out!.source, 'workspace');
  // The conflict handler found it by slug, so the mint went to the workspace that already exists
  // rather than to a second one or to a thrown error that reads as a rejected org.
  assert.equal(world.minted[0].workspace_id, 'ws-existing');
});

// --- reads ---

test('hasManagementKey reports presence and never returns or logs the value', async (t) => {
  const read = async (resources: Record<string, string>) => {
    let out = false;
    const cluster = await withFakeCluster(t, { resources }, async () => {
      out = await hasManagementKey();
    });
    return { out, cluster };
  };
  assert.equal((await read(secretWorld())).out, true);
  // An empty Secret — the state s03-litellm.sh leaves behind for an operator to fill — is not a
  // key, and a deployment that reads it as one offers a mint that cannot succeed.
  assert.equal((await read(secretWorld('   '))).out, false);
  assert.equal((await read({})).out, false);
  // Presence is the whole ask: the value travels no further than the returned string, and it is
  // never a kubectl argument, where a failed exec would echo it into a log line.
  const { cluster } = await read(secretWorld());
  assert.equal(cluster.commands.join('\n').includes(MGMT), false);
});

test('byokStatus answers from the proxy, not from anything this app remembers', async (t) => {
  const minted = newWorld();
  stubNetwork(t, minted);
  // The management-key probe is a cluster read, so it runs against the fake cluster too: an
  // absent Secret is the deployment's real "cannot mint" state, not a test artifact.
  const { commands } = await withFakeCluster(t, { resources: {} }, async () => {
    const none = await byokStatus({ orgId: ORG, catalog });
    assert.equal(none.source, 'none');
    assert.equal(none.wired, false);
    assert.equal(none.mintable, false);
    assert.match(none.detail, /cannot mint one/);

    await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', pastedKey: PASTED });
    const pasted = await byokStatus({ orgId: ORG, catalog });
    assert.equal(pasted.source, 'pasted');
    assert.equal(pasted.wired, true);
    assert.match(pasted.detail, new RegExp(`${TOKEN}/openrouter/\\*`));
  });
  // One presence probe per status read, and the argv never carries a value: `mintable` is the
  // only thing this app learns from the Secret.
  assert.deepEqual([...new Set(commands)], ['kubectl get secret litellm-fleet-admin -o json -n litellm']);
  assert.equal(commands.length, 2);

  const withWs = newWorld();
  stubNetwork(t, withWs);
  withWs.credentials.set(`byok-${TOKEN}`, { info: { openrouter_workspace_id: 'ws-1' }, value: 'x' });
  withWs.deployments.set(`${TOKEN}/openrouter/*`, { id: 'dep-1', credential: `byok-${TOKEN}` });
  await withFakeCluster(t, { resources: secretWorld() }, async () => {
    const status = await byokStatus({ orgId: ORG, catalog });
    assert.equal(status.source, 'workspace');
    assert.equal(status.mintable, true);
  });
});

// A deployment naming a credential that was deleted is the state that silently 401s every turn,
// so `wired` requires both halves.
test('a deployment whose credential is gone is not wired', async (t) => {
  const world = newWorld({ deployments: new Map([[`${TOKEN}/openrouter/*`, { id: 'dep-1', credential: `byok-${TOKEN}` }]]) });
  stubNetwork(t, world);
  const status = await byokStatus({ orgId: ORG, catalog });
  assert.equal(status.wired, false);
  assert.equal(status.source, 'none');
  assert.match(status.detail, /no longer exists/);
});

test('grants go to every project key the org minted', async (t) => {
  // steps/key.ts mints the bare legacy key AND one per runtime (`key-<runtime>`, alias
  // `fleet:<org>:<project>:<runtime>`), and a real turn authenticates with one of THOSE. Granting
  // only the bare alias would leave an org whose prefix the proxy resolves holding an agent that
  // cannot ask for it — wired on paper, unbilled in practice.
  const keys = new Map<string, { alias: string; models: string[] }>([
    ['token-a', { alias: keyAlias(ORG, 'p1'), models: ['openrouter/*'] }],
    // p2 has only the legacy bare key: an org mid-migration is the normal state, and a grant pass
    // must not fail because a per-runtime alias has no key behind it yet.
    ['token-c', { alias: keyAlias(ORG, 'p2'), models: ['openrouter/*'] }],
    ...litellmKeyedRuntimes(catalog).map(
      (r) => [`rt-p1-${r}`, { alias: keyAlias(ORG, 'p1', r), models: ['openrouter/*'] }] as const,
    ),
  ]);
  const world = newWorld({ keys });
  stubNetwork(t, world);
  const done = await grantOpenRouterPrefix({
    orgId: ORG,
    projects: [{ projectId: 'p1' }, { projectId: 'p2' }],
    catalog,
  });
  assert.deepEqual(done.sort(), [...grantAliases('p1'), ...grantAliases('p2')].sort());
  const expected = byokKeyGrants(ORG, catalog);
  for (const [, key] of world.keys) assert.deepEqual(key.models, expected, 'the grant list is recomputed from the catalog, not merged');
  assert.ok(expected.includes(byokModelPrefix(ORG)), 'every one of them carries the org prefix');
});

// --- the render merge ---

test('mergeByokModels moves only model names', () => {
  const current = {
    namespace: 'tenant-common',
    models: [
      { name: 'deepagent', model: 'openrouter/nvidia/x:free' },
      { name: 'qoder', model: 'qwen', baseUrl: 'https://api.qoder.sh' },
    ],
    harnesses: [{ name: 'deepagent', image: digest('canary') }],
  };
  const rendered = {
    namespace: 'tenant-common',
    models: [
      { name: 'deepagent', model: `${TOKEN}/openrouter/nvidia/x:free` },
      { name: 'qoder', model: 'qwen', baseUrl: 'https://api.qoder.sh' },
    ],
  };
  const merged = mergeByokModels(current, rendered) as typeof current;
  assert.equal(merged.models[0].model, `${TOKEN}/openrouter/nvidia/x:free`);
  assert.equal(merged.models[1], current.models[1], 'an unchanged row is the same object, not a re-stamp');
  assert.equal(merged.harnesses[0].image, digest('canary'), 'a canary image an operator pinned is the release’s own');
  // A row the render does not know about — a destination or model the tenant added by hand —
  // survives because the merge selects from `current`, never from `rendered`.
  const withExtra = mergeByokModels(
    { ...current, models: [...current.models, { name: 'hand-added', model: 'openrouter/meta-llama/x' }] },
    rendered,
  ) as { models: { name: string; model: string }[] };
  assert.equal(withExtra.models.find((m) => m.name === 'hand-added')!.model, 'openrouter/meta-llama/x');
});

// --- the end-to-end wiring, against the fake proxy and the fake cluster ---

const wiredProxy = (t: TestContext, over: Partial<World> = {}) => {
  const world = newWorld(over);
  const calls = stubNetwork(t, world);
  return { world, calls };
};

test('wiring an org renames its alias rows and leaves every other fact of the release alone', async (t) => {
  const values = installed();
  // Facts a credential paste has no claim on.
  (values.harnesses as Record<string, unknown>[]).find((h) => h.name === 'deepagent')!.image = digest('canary');
  (values.egress as { name: string; destinations: { origin: string }[] }[]).find((e) => e.name === 'qoder')!.destinations.push({ origin: 'https://plugin.example.com' });
  (values.models as Record<string, unknown>[]).push({ name: 'hand-added', model: 'openrouter/meta-llama/llama-3/x' });

  const { world, calls } = wiredProxy(t);
  let out: Awaited<ReturnType<typeof wireOpenRouter>> | undefined;
  const cluster = await withFakeCluster(t, { values, resources: {} }, async () => {
    out = await wireOpenRouter({
      orgId: ORG,
      orgName: 'Demo',
      orgSlug: ORG,
      dedicatedPool: false,
      projects: [PROJECT],
      pastedKey: PASTED,
      settings: settings(),
    });
  });
  const result = out!;
  assert.equal(result.outcome, 'wired');
  assert.equal(result.source, 'pasted');
  assert.deepEqual(result.releases, [naming.release]);
  assert.deepEqual([...result.grants!].sort(), [...grantAliases(PROJECT.projectId)].sort());

  assert.equal(world.deployments.get(`${TOKEN}/openrouter/*`)?.credential, `byok-${TOKEN}`);
  // The bare legacy key is the only one this world minted, and it is granted; the per-runtime
  // aliases are addressed too, so a tenant running on `key-<runtime>` reaches its own prefix.
  assert.deepEqual(world.keys.get(`token-${keyAlias(ORG, PROJECT.projectId)}`)!.models, byokKeyGrants(ORG, catalog));

  assert.equal(cluster.upgrades.length, 1, 'one release per project');
  const upgraded = cluster.upgrades[0] as Record<string, unknown>;
  // Every alias row on a runtime that dials the tenant LiteLLM moves, and nothing else does.
  // kagent-bound rows (claude, codex, app) stay bare on purpose: the sidecar returns the
  // ModelConfig id as the metering label, so prefixing them would rename the row Flexprice bills.
  const prefixed = new Set(
    catalog
      .filter((m) => isLiteLlmOpenRouterAlias(m.model) && (BYO_RUNTIMES as readonly string[]).includes(m.runtime ?? ''))
      .map((m) => m.id),
  );
  assert.ok(prefixed.has('deepagent') && prefixed.has('opencode'));
  const before = Object.fromEntries((values.models as { name: string; model: string }[]).map((m) => [m.name, m.model]));
  for (const m of upgraded.models as { name: string; model: string }[]) {
    if (prefixed.has(m.name)) assert.equal(m.model, `${TOKEN}/${before[m.name]}`, `${m.name} routes through the org prefix`);
    else assert.equal(m.model, before[m.name], `${m.name} is byte-identical to the installed release`);
  }
  assert.equal(modelRow(upgraded, 'qoder').baseUrl, 'https://api.qoder.sh');
  assert.equal(modelRow(upgraded, 'hand-added').model, 'openrouter/meta-llama/llama-3/x');
  assert.equal((upgraded.harnesses as Record<string, unknown>[]).find((h) => h.name === 'deepagent')!.image, digest('canary'));
  assert.ok(
    (upgraded.egress as { name: string; destinations: { origin: string }[] }[]).find((e) => e.name === 'qoder')!.destinations.some((d) => d.origin === 'https://plugin.example.com'),
  );
  // The half that keeps tracing, budgets and metering: the tenant still dials its own LiteLLM
  // and the vendor origin appears nowhere in what was handed to helm.
  assert.equal(JSON.stringify(upgraded).includes('openrouter.ai'), false);
  assert.equal(JSON.stringify(upgraded).includes(PASTED), false);
  assert.equal(calls.some((c) => c.body.includes(PASTED) && !c.url.endsWith('/credentials') && !c.url.endsWith(`byok-${TOKEN}`)), false);
});

test('an org with nothing to route is skipped before any write, and a mismatched release is unowned', async (t) => {
  const noAlias = [{ id: 'gpt', label: 'GPT-4o', model: 'gpt-4o' }];
  const { world, calls } = wiredProxy(t);
  const skipped = await wireOpenRouter({
    orgId: ORG,
    orgName: 'Demo',
    orgSlug: ORG,
    dedicatedPool: false,
    projects: [PROJECT],
    pastedKey: PASTED,
    settings: settings({ modelCatalog: noAlias }),
  });
  assert.equal(skipped.outcome, 'skipped');
  assert.deepEqual(world.vendorCalls, []);
  assert.equal(calls.length, 0, 'a catalog with no openrouter row writes nothing');

  const empty = await wireOpenRouter({
    orgId: ORG,
    orgName: 'Demo',
    orgSlug: ORG,
    dedicatedPool: false,
    projects: [],
    pastedKey: PASTED,
    settings: settings(),
  });
  assert.equal(empty.outcome, 'unowned');
  assert.equal(empty.detail.includes('no project'), true);
});

// The proxy state being right while the cluster objects are not this org's derivation is the
// failure that would write one tenant's rows under another's names.
test('a release in a namespace this org does not derive is never upgraded', async (t) => {
  const { world } = wiredProxy(t);
  let out: Awaited<ReturnType<typeof wireOpenRouter>> | undefined;
  const cluster = await withFakeCluster(t, { values: { ...installed(), namespace: 'org-someone-else' }, resources: {} }, async () => {
    out = await wireOpenRouter({
      orgId: ORG,
      orgName: 'Demo',
      orgSlug: ORG,
      dedicatedPool: false,
      projects: [PROJECT],
      pastedKey: PASTED,
      settings: settings(),
    });
  });
  assert.equal(out!.outcome, 'unowned');
  assert.equal(cluster.upgrades.length, 0);
  // The credential is still wired: the org's key is stored and routed, so the operator's fix is
  // the release names, not a new key.
  assert.ok(world.deployments.has(`${TOKEN}/openrouter/*`));
  assert.deepEqual([...out!.grants!].sort(), [...grantAliases(PROJECT.projectId)].sort());
});

// The state a proxy whose model store did not reload would leave: the write was accepted, the
// read path says the prefix resolves to nothing. Reported as failed rather than wired, because a
// tenant that was told "your key is live" and then authenticates against the platform key is the
// failure this whole feature exists to remove.
test('a credential the proxy accepts but cannot resolve reports failed with the half that broke', async (t) => {
  const world = newWorld({ deploymentsInvisible: true });
  stubNetwork(t, world);
  const out = await wireOpenRouter({
    orgId: ORG,
    orgName: 'Demo',
    orgSlug: ORG,
    dedicatedPool: false,
    projects: [PROJECT],
    pastedKey: PASTED,
    settings: settings(),
  });
  assert.equal(out.outcome, 'failed');
  assert.match(out.detail, /does not resolve/);
  // Nothing downstream of the read-back ran, so a re-run after the operator fixes the proxy
  // starts from the same clean slate: no grants, no release touched.
  assert.equal(out.grants, undefined);
  assert.equal(world.keys.get(`token-${keyAlias(ORG, PROJECT.projectId)}`)!.models.includes(`${TOKEN}/openrouter/*`), false);
});

// --- teardown ---

test('offboarding revokes the minted key by the hash stored beside the credential', async (t) => {
  const world = newWorld({
    credentials: new Map([[`byok-${TOKEN}`, { info: { openrouter_workspace_id: 'ws-9', openrouter_key_hash: 'hash-9' }, value: 'x' }]]),
    deployments: new Map([[`${TOKEN}/openrouter/*`, { id: 'dep-1', credential: `byok-${TOKEN}` }]]),
  });
  stubNetwork(t, world);
  // Revocation is a management-key call, so it needs the Secret the mint needed.
  let out: Awaited<ReturnType<typeof unwireOpenRouter>> | undefined;
  await withFakeCluster(t, { resources: secretWorld() }, async () => {
    out = await unwireOpenRouter(ORG);
  });
  assert.deepEqual(out!.removed, ['deployment 60c90971/openrouter/*', 'openrouter key', 'openrouter workspace', `credential byok-${TOKEN}`]);
  assert.deepEqual(world.revoked, ['hash-9']);
  assert.deepEqual(world.vendorCalls, ['DELETE /keys/hash-9', 'DELETE /workspaces/ws-9']);
  assert.equal(world.credentials.has(`byok-${TOKEN}`), false);
  assert.deepEqual(out!.notes, []);
});

// A pasted key has no workspace and no hash: there is nothing to revoke at the vendor, and the
// org owns the credential anyway.
test('teardown of a pasted key removes only the proxy rows', async (t) => {
  const world = newWorld({
    credentials: new Map([[`byok-${TOKEN}`, { info: {}, value: 'x' }]]),
    deployments: new Map([[`${TOKEN}/openrouter/*`, { id: 'dep-1', credential: `byok-${TOKEN}` }]]),
  });
  stubNetwork(t, world);
  const out = await unwireOpenRouter(ORG);
  assert.deepEqual(out.removed, ['deployment 60c90971/openrouter/*', `credential byok-${TOKEN}`]);
  assert.deepEqual(world.vendorCalls, []);
});

test('teardown of an org that was never wired removes nothing and reports nothing', async (t) => {
  const world = newWorld();
  stubNetwork(t, world);
  const out = await unwireOpenRouter(ORG);
  assert.deepEqual(out.removed, []);
  assert.deepEqual(out.notes, []);
});
