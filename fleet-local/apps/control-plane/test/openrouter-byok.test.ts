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
import { buildTenantValues, byokPrefixedModels, type ByoRuntimeSpec, type TenantValuesConfig } from '../src/onboarding/tenant-values.ts';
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
import { byokCredentialName, byokKeyGrants, byokModelDir, byokModelName, byokModelPrefix, byokWorkspaceSlug, keyAlias } from '../src/onboarding/names.ts';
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

// A catalog with the shapes that must not be confused: two alias rows on LiteLLM-dialing BYO
// runtimes (each needs its own deployment, which is the whole point of the per-model rows), an
// alias row on a kagent-bound runtime (must not be prefixed), and a plain model on a BYO runtime
// (must not be prefixed).
const NEMOTRON = 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free';
const LLAMA = 'openrouter/meta-llama/llama-4/x';
// The name an agent dials and the row it must resolve to: the token over the bare alias.
const NEMOTRON_ROW = `${TOKEN}/${NEMOTRON}`;
const LLAMA_ROW = `${TOKEN}/${LLAMA}`;
const catalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { ...DEEPAGENT_CATALOG_ENTRY },
  { ...OPENCODE_CATALOG_ENTRY },
  { id: 'opencode-llama', label: 'Llama (OpenCode runtime)', model: LLAMA, runtime: 'opencode' },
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
  deployments: Map<string, { id: string; model: string; credential: string }>;
  /** Models are stored but /model/info does not list them: the shape of a proxy that never
   *  reloaded its router, which is what `store_model_in_db` is there to prevent. */
  deploymentsInvisible?: boolean;
  /** What 1.108.14 did when the rows shared an org prefix: the first delete by id took the
   *  siblings with it and every later call answered 400. Teardown has to read that as done. */
  cascadeDeletes?: boolean;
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
        litellm_params: { model: d.model, litellm_credential_name: d.credential },
      })),
    });
  }
  if (u.pathname === '/model/new' && call.method === 'POST') {
    const params = body.litellm_params as { model?: string; litellm_credential_name?: string } | undefined;
    const name = String(body.model_name);
    // The live 1.108.14 behaviour this client is written around: a `*` in `model_name` is EXPANDED
    // into one row per catalogued upstream model with the provider segment dropped, so the name the
    // tenant dials never exists. The fake refuses a wildcard outright — a regression that reintroduces
    // one fails here instead of half-working against a real proxy.
    if (name.includes('*')) return reply(400, { error: 'model_name may not contain a wildcard: /model/new expands it' });
    if (!name.startsWith(`${TOKEN}/openrouter/`)) return reply(400, { error: 'model_name must be this org’s prefixed alias' });
    // The upstream half stays bare: prefixed in both places and LiteLLM dials openrouter.ai/<token>/… .
    if (!params?.model || params.model.startsWith(`${TOKEN}/`) || !isLiteLlmOpenRouterAlias(params.model)) {
      return reply(400, { error: 'litellm_params.model must be the bare openrouter alias' });
    }
    if (!params.litellm_credential_name) return reply(400, { error: 'litellm_params.litellm_credential_name is required' });
    // The order the code is required to keep: a row naming a credential the store does not have is
    // a route every call fails on, and nothing but a delete can repoint it.
    if (!world.credentials.has(params.litellm_credential_name)) return reply(400, { error: 'unknown credential' });
    world.deployments.set(name, {
      id: `dep-${world.nextId++}`,
      model: params.model,
      credential: params.litellm_credential_name,
    });
    return reply(200, { added: true });
  }
  if (u.pathname === '/model/delete' && call.method === 'POST') {
    const hit = [...world.deployments.entries()].find(([, d]) => d.id === body.id);
    if (hit === undefined) return reply(400, { error: 'model not found' });
    if (world.cascadeDeletes) world.deployments.clear();
    else world.deployments.delete(hit[0]);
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
  assert.equal(byokModelDir(ORG), `${TOKEN}/openrouter/`);
  assert.equal(byokModelPrefix(ORG), `${TOKEN}/openrouter/*`);
  assert.equal(byokCredentialName(ORG), `byok-${TOKEN}`);
  assert.equal(byokWorkspaceSlug(ORG), `fleet-${TOKEN}`);
  assert.match(byokWorkspaceSlug(ORG), /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  // The same token a shared-mode tenant names its objects with: one identity per org.
  assert.equal(TOKEN, resolveNaming({ orgId: ORG, orgSlug: ORG }).token);
});

// The render and the router are two halves of one name. `byokPrefixedModels` is the seam both
// read, so what a wired release dials is exactly what wiring created a deployment for — a model in
// one list and not the other is a turn that silently bills the platform key.
test('byokPrefixedModels is the BYO alias set, deduped, with no kagent or plain row', () => {
  assert.deepEqual(byokPrefixedModels(catalog), [NEMOTRON, LLAMA]);
  // Two BYO rows on the same alias collapse: one name, one deployment, one row to retire.
  assert.deepEqual(byokPrefixedModels([{ id: 'a', model: NEMOTRON, runtime: 'deepagent' }, { id: 'b', model: NEMOTRON, runtime: 'opencode' }]), [NEMOTRON]);
  // A kagent row dials the bare alias on purpose (metering label), and a qoder row dials Qoder.
  assert.deepEqual(byokPrefixedModels([{ id: 'c', model: NEMOTRON, runtime: 'kagent' }]), []);
  assert.deepEqual(byokPrefixedModels([{ id: 'd', model: NEMOTRON, runtime: undefined }]), []);
  assert.deepEqual(byokPrefixedModels([{ id: 'e', model: 'gpt-4o', runtime: 'opencode' }]), []);
  assert.deepEqual(byokPrefixedModels([]), []);
});

test('only an OpenRouter alias is renamed, and only onto the org prefix', () => {
  assert.equal(byokModelName(ORG, NEMOTRON), NEMOTRON_ROW);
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

test('a pasted key is stored before the rows that name it, one per model, and nothing dials the vendor', async (t) => {
  const world = newWorld();
  const calls = stubNetwork(t, world);
  const out = await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', models: byokPrefixedModels(catalog), pastedKey: PASTED });

  assert.deepEqual(out, {
    credential: `byok-${TOKEN}`,
    dir: `${TOKEN}/openrouter/`,
    source: 'pasted',
    rows: [LLAMA_ROW, NEMOTRON_ROW].sort(),
  });
  assert.equal(world.credentials.get(`byok-${TOKEN}`)?.value, PASTED);
  assert.deepEqual([...world.deployments.keys()].sort(), [LLAMA_ROW, NEMOTRON_ROW].sort());
  // Order is the design: a row with a dangling credential reference is a deployment every call
  // fails on, and the proxy offers no way to repoint one.
  assert.ok(
    calls.findIndex((c) => c.url.endsWith('/credentials')) < calls.findIndex((c) => c.url.endsWith('/model/new')),
    'credential first, deployment second',
  );
  assert.deepEqual(world.vendorCalls, [], 'a pasted key never touches the management API');
  const bodies = calls.filter((c) => c.url.endsWith('/model/new')).map((c) => JSON.parse(c.body));
  assert.equal(bodies.length, 2, 'one explicit row per catalog model — a wildcard row is what /model/new expands into nothing usable');
  assert.deepEqual(
    bodies.map((b) => [b.model_name, b.litellm_params.model]).sort(),
    [
      [LLAMA_ROW, LLAMA],
      [NEMOTRON_ROW, NEMOTRON],
    ].sort(),
  );
  for (const b of bodies) {
    assert.equal(b.litellm_params.litellm_credential_name, `byok-${TOKEN}`);
    // The token is a routing name only: it must not reach the upstream id, or openrouter.ai is
    // asked for a model nobody published.
    assert.equal(b.litellm_params.model.startsWith(`${TOKEN}/`), false);
  }
});

// The other half of the one-predicate claim: a catalog row that the render does NOT prefix must
// not get a deployment, and one it does must not be missing.
test('wiring creates a row for exactly the names a wired release dials', async (t) => {
  const world = newWorld();
  stubNetwork(t, world);
  await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', models: byokPrefixedModels(catalog), pastedKey: PASTED });
  const values = buildTenantValues({
    orgId: ORG,
    naming,
    projectId: PROJECT.projectId,
    catalog,
    cfg: { ...baseCfg, openRouterByok: true },
  }) as unknown as { models: { model: string }[] };
  const dialed = new Set(values.models.map((m) => m.model).filter((model) => model.startsWith(`${TOKEN}/`)));
  assert.deepEqual([...dialed].sort(), [...world.deployments.keys()].sort(), 'the proxy resolves every name the release asks for, and no others');
});

// A catalog that gains a model after the first paste: re-running wiring adds the row without
// re-creating or re-deleting the ones already correct, which is what makes a retry cheap.
test('a re-run adds only the row the catalog gained', async (t) => {
  const world = newWorld();
  const calls = stubNetwork(t, world);
  await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', models: [NEMOTRON], pastedKey: PASTED });
  assert.equal(calls.filter((c) => c.url.endsWith('/model/delete') || c.url.endsWith('/model/new')).length, 1);

  const mark = calls.length;
  await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', models: [NEMOTRON, LLAMA], pastedKey: PASTED });
  const writes = calls.slice(mark).filter((c) => c.url.endsWith('/model/new') || c.url.endsWith('/model/delete'));
  assert.equal(writes.length, 1, 'the gained model is the only write: a row that is already right is not churned');
  assert.equal(writes[0].url.endsWith('/model/new'), true);
  assert.equal(JSON.parse(writes[0].body).model_name, LLAMA_ROW);
  assert.deepEqual([...world.deployments.keys()].sort(), [LLAMA_ROW, NEMOTRON_ROW].sort());
});

test('a second paste rotates the credential in place rather than failing the rewire', async (t) => {
  const world = newWorld({ credentials: new Map([[`byok-${TOKEN}`, { info: {}, value: 'sk-or-v1-old' }]]) });
  const calls = stubNetwork(t, world);
  await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', models: byokPrefixedModels(catalog), pastedKey: PASTED });
  const patch = calls.find((c) => c.method === 'PATCH');
  assert.ok(patch, 'a 409 on create must become a PATCH /credentials/{name}');
  // The 422 trap: a rotation body without credential_info is refused, and reads as a bad key.
  assert.notEqual(JSON.parse(patch!.body).credential_info, undefined);
  assert.equal(world.credentials.get(`byok-${TOKEN}`)?.value, PASTED);
});

test('a row that names another credential or no longer has a catalog model is replaced', async (t) => {
  const world = newWorld({
    credentials: new Map([[`byok-${TOKEN}`, { info: {}, value: '' }]]),
    deployments: new Map([
      [NEMOTRON_ROW, { id: 'dep-9', model: NEMOTRON, credential: 'byok-stale' }],
      [`${TOKEN}/openrouter/retired/model`, { id: 'dep-10', model: 'openrouter/retired/model', credential: `byok-${TOKEN}` }],
    ]),
  });
  const calls = stubNetwork(t, world);
  await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', models: [NEMOTRON], pastedKey: PASTED });
  const dels = calls.filter((c) => c.url.endsWith('/model/delete')).map((c) => JSON.parse(c.body).id);
  // Both are removed: one repoints at this org's credential, the other belongs to no catalog row
  // and would otherwise stay as a route to this org's key under a name nothing derives.
  assert.deepEqual(dels.sort(), ['dep-10', 'dep-9']);
  assert.equal(world.deployments.get(`${TOKEN}/openrouter/retired/model`), undefined);
  assert.deepEqual([...world.deployments.keys()], [NEMOTRON_ROW]);
  assert.equal(world.deployments.get(NEMOTRON_ROW)?.credential, `byok-${TOKEN}`);
});

test('the mint path keeps provenance with the credential and the plaintext with nothing else', async (t) => {
  const world = newWorld();
  const calls = stubNetwork(t, world);
  let out: Awaited<ReturnType<typeof ensureOpenRouterCredential>> | undefined;
  const cluster = await withFakeCluster(t, { resources: secretWorld() }, async () => {
    out = await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo Ventures', models: byokPrefixedModels(catalog) });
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
    out = await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', models: byokPrefixedModels(catalog), pastedKey: '' });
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

    await ensureOpenRouterCredential({ orgId: ORG, orgName: 'Demo', models: byokPrefixedModels(catalog), pastedKey: PASTED });
    const pasted = await byokStatus({ orgId: ORG, catalog });
    assert.equal(pasted.source, 'pasted');
    assert.equal(pasted.wired, true);
    // The answer names the row set, not a wildcard that was never created.
    assert.match(pasted.detail, new RegExp(`${TOKEN}/openrouter/`));
    assert.match(pasted.detail, /2 deployment row\(s\)/);
  });
  // One presence probe per status read, and the argv never carries a value: `mintable` is the
  // only thing this app learns from the Secret.
  assert.deepEqual([...new Set(commands)], ['kubectl get secret litellm-fleet-admin -o json -n litellm']);
  assert.equal(commands.length, 2);

  const withWs = newWorld();
  stubNetwork(t, withWs);
  withWs.credentials.set(`byok-${TOKEN}`, { info: { openrouter_workspace_id: 'ws-1' }, value: 'x' });
  withWs.deployments.set(NEMOTRON_ROW, { id: 'dep-1', model: NEMOTRON, credential: `byok-${TOKEN}` });
  await withFakeCluster(t, { resources: secretWorld() }, async () => {
    const status = await byokStatus({ orgId: ORG, catalog });
    assert.equal(status.source, 'workspace');
    assert.equal(status.mintable, true);
  });
});

// Two states that are both "the proxy has rows, and none of them are this org's key": a credential
// that was deleted (every turn 401s) and a row left pointing at someone else's credential. `wired`
// requires both halves to agree, because the release cannot tell the difference from a failure.
test('rows whose credential is gone or is not this org’s are not wired', async (t) => {
  const gone = newWorld({ deployments: new Map([[NEMOTRON_ROW, { id: 'dep-1', model: NEMOTRON, credential: `byok-${TOKEN}` }]]) });
  stubNetwork(t, gone);
  const status = await byokStatus({ orgId: ORG, catalog });
  assert.equal(status.wired, false);
  assert.equal(status.source, 'none');
  assert.match(status.detail, /no longer exists/);

  const foreign = newWorld({
    credentials: new Map([['byok-other', { info: {}, value: 'x' }]]),
    deployments: new Map([[NEMOTRON_ROW, { id: 'dep-1', model: NEMOTRON, credential: 'byok-other' }]]),
  });
  stubNetwork(t, foreign);
  const other = await byokStatus({ orgId: ORG, catalog });
  assert.equal(other.wired, false);
  assert.match(other.detail, /name byok-other rather than/);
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
  // p1 reports all its aliases (each has a key); p2 reports ONLY the bare one, because a
  // mid-migration org has runtime aliases with no key behind them yet and counting those as
  // granted is what made a live wire claim seven grants where the proxy held one key.
  assert.deepEqual(done.sort(), [...grantAliases('p1'), keyAlias(ORG, 'p2')].sort());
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
  // The fixture holds only the legacy bare key, so that is the only alias reported: an alias with
  // no key behind it is skipped, not counted (see the grants test for multi-key coverage).
  assert.deepEqual(result.grants, [keyAlias(ORG, PROJECT.projectId)]);

  // One row per dialed model, every one of them this org’s credential — and no wildcard row, which
  // is the shape /model/new silently expands into names nothing asks for.
  assert.deepEqual([...world.deployments.keys()].sort(), [LLAMA_ROW, NEMOTRON_ROW].sort());
  for (const [, d] of world.deployments) assert.equal(d.credential, `byok-${TOKEN}`);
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

  // A kagent-only alias catalog is the same answer for a different reason: those rows dial the
  // bare name on purpose (the sidecar returns it as the metering label), so a credential here
  // would be a vendor key stored for a name no agent ever asks for.
  const kagentOnly = await wireOpenRouter({
    orgId: ORG,
    orgName: 'Demo',
    orgSlug: ORG,
    dedicatedPool: false,
    projects: [PROJECT],
    pastedKey: PASTED,
    settings: settings({ modelCatalog: [{ id: 'claude', label: 'Claude', model: NEMOTRON, runtime: 'kagent' }] }),
  });
  assert.equal(kagentOnly.outcome, 'skipped');
  assert.match(kagentOnly.detail, /prefixed name/);
  assert.equal(calls.length, 0, 'and it writes nothing either');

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

// The proxy stores any string as a credential, so a value pasted from the wrong console used to be
// accepted here and fail hundreds of turns later as an upstream auth error — which is how two live
// tenants came to hold a `pt-…` string in this field. Refusing on shape costs nothing and says
// what to paste instead. The family is reported, never the value.
test('a pasted value that is not an OpenRouter key is refused before anything is stored', async (t) => {
  const { world, calls } = wiredProxy(t);
  const wrong = await wireOpenRouter({
    orgId: ORG,
    orgName: 'Demo',
    orgSlug: ORG,
    dedicatedPool: false,
    projects: [PROJECT],
    pastedKey: 'pt-0123456789abcdef0123456789abcdef',
    settings: settings(),
  });
  assert.equal(wrong.outcome, 'skipped');
  assert.match(wrong.detail, /is not an OpenRouter key \(pt-…\)/);
  assert.equal(wrong.detail.includes('0123456789'), false, 'the detail names the family, never the value');
  assert.equal(calls.length, 0, 'a refused paste writes no credential and no row');
  assert.equal(world.credentials.size, 0);

  // Too short to be one either: a truncated paste is the other way this field gets poisoned.
  const short = await wireOpenRouter({
    orgId: ORG,
    orgName: 'Demo',
    orgSlug: ORG,
    dedicatedPool: false,
    projects: [PROJECT],
    pastedKey: 'sk-or-v1-short',
    settings: settings(),
  });
  assert.equal(short.outcome, 'skipped');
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
  assert.ok(world.deployments.has(NEMOTRON_ROW));
  assert.deepEqual([...world.deployments.keys()].sort(), [LLAMA_ROW, NEMOTRON_ROW].sort());
  assert.deepEqual(out!.grants, [keyAlias(ORG, PROJECT.projectId)]);
});

// The state a proxy whose model store did not reload would leave: the writes were accepted, the
// read path resolves the org's names to nothing. Reported as failed rather than wired, because a
// tenant that was told "your key is live" and then authenticates against the platform key is the
// failure this whole feature exists to remove. This is exactly what the wildcard deployment did
// against the real 1.108.14 proxy, caught here rather than in a billing gap months later.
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
  assert.match(out.detail, new RegExp(`no deployment under "${TOKEN}/openrouter/" resolves to it`));
  // Nothing downstream of the read-back ran, so a re-run after the operator fixes the proxy
  // starts from the same clean slate: no grants, no release touched.
  assert.equal(out.grants, undefined);
  assert.equal(world.keys.get(`token-${keyAlias(ORG, PROJECT.projectId)}`)!.models.includes(`${TOKEN}/openrouter/*`), false);
});

// --- teardown ---

test('offboarding revokes the minted key by the hash stored beside the credential', async (t) => {
  const world = newWorld({
    credentials: new Map([[`byok-${TOKEN}`, { info: { openrouter_workspace_id: 'ws-9', openrouter_key_hash: 'hash-9' }, value: 'x' }]]),
    deployments: new Map([
      [NEMOTRON_ROW, { id: 'dep-1', model: NEMOTRON, credential: `byok-${TOKEN}` }],
      [LLAMA_ROW, { id: 'dep-2', model: LLAMA, credential: `byok-${TOKEN}` }],
    ]),
  });
  stubNetwork(t, world);
  // Revocation is a management-key call, so it needs the Secret the mint needed.
  let out: Awaited<ReturnType<typeof unwireOpenRouter>> | undefined;
  await withFakeCluster(t, { resources: secretWorld() }, async () => {
    out = await unwireOpenRouter(ORG);
  });
  assert.deepEqual(out!.removed, [
    `deployment ${NEMOTRON_ROW}`,
    `deployment ${LLAMA_ROW}`,
    'openrouter key',
    'openrouter workspace',
    `credential byok-${TOKEN}`,
  ]);
  assert.deepEqual(world.revoked, ['hash-9']);
  assert.deepEqual(world.vendorCalls, ['DELETE /keys/hash-9', 'DELETE /workspaces/ws-9']);
  assert.equal(world.credentials.has(`byok-${TOKEN}`), false);
  assert.deepEqual(world.deployments.size, 0);
  assert.deepEqual(out!.notes, []);
});

// Observed live on 1.108.14: the first `/model/delete` under a prefix took its sibling rows with
// it and every later call answered 400. A teardown that read those 400s as failures would park an
// offboarding run on a step that had in fact finished, so the re-list is the only judge.
test('a delete that clears the whole prefix family is success, not four failures', async (t) => {
  const world = newWorld({
    cascadeDeletes: true,
    credentials: new Map([[`byok-${TOKEN}`, { info: {}, value: 'x' }]]),
    deployments: new Map([
      [NEMOTRON_ROW, { id: 'dep-1', model: NEMOTRON, credential: `byok-${TOKEN}` }],
      [LLAMA_ROW, { id: 'dep-2', model: LLAMA, credential: `byok-${TOKEN}` }],
    ]),
  });
  const calls = stubNetwork(t, world);
  const out = await unwireOpenRouter(ORG);
  assert.deepEqual(world.deployments.size, 0);
  assert.equal(out.notes.length, 0, 'a row that went with a sibling is not a note');
  assert.deepEqual(out.removed, [`deployment ${NEMOTRON_ROW}`, `deployment ${LLAMA_ROW}`, `credential byok-${TOKEN}`]);
  // Reported once per row even though the second delete was refused, and no third pass at ids that
  // are gone: the listing is what says the prefix is empty.
  assert.equal(calls.filter((c) => c.url.endsWith('/model/delete')).length, 2);
});

// A pasted key has no workspace and no hash: there is nothing to revoke at the vendor, and the
// org owns the credential anyway.
test('teardown of a pasted key removes only the proxy rows', async (t) => {
  const world = newWorld({
    credentials: new Map([[`byok-${TOKEN}`, { info: {}, value: 'x' }]]),
    deployments: new Map([[NEMOTRON_ROW, { id: 'dep-1', model: NEMOTRON, credential: `byok-${TOKEN}` }]]),
  });
  stubNetwork(t, world);
  const out = await unwireOpenRouter(ORG);
  assert.deepEqual(out.removed, [`deployment ${NEMOTRON_ROW}`, `credential byok-${TOKEN}`]);
  assert.deepEqual(world.vendorCalls, []);
});

test('teardown of an org that was never wired removes nothing and reports nothing', async (t) => {
  const world = newWorld();
  stubNetwork(t, world);
  const out = await unwireOpenRouter(ORG);
  assert.deepEqual(out.removed, []);
  assert.deepEqual(out.notes, []);
});
