import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { GATEWAY_MCP_SERVERS, parseModelCatalog, type ModelCatalogEntry } from '@fleet-local/shared';
import { litellm } from '../src/clients/litellm.ts';
import { litellmMcpGrant } from '../src/onboarding/names.ts';
import { ensureHarnessKeys } from '../src/onboarding/steps/key.ts';
import { withFakeCluster } from './fake-cluster.ts';

// ARC-74 D: which MCP servers an agent reaches THROUGH the gateway, and how that reaches the proxy.
//
// The whole design rests on three facts that deploy/litellm/scripts/arc74-probe.py verified live
// against the pinned build, and that no unit test can re-establish — so each is asserted here as a
// PAYLOAD shape, exactly as the probe saw it accepted:
//
//   1. a key grant alone is refused. `validate_key_mcp_servers_against_team` 403s a key naming a
//      server its team does not allow, and every tenant key is minted with `team_id`. So the team
//      write is a precondition of the key write, in this order, always (steps/project.ts then
//      steps/key.ts).
//   2. an unresolvable server name in a grant is DROPPED with a log line, not rejected. A typo is
//      therefore a key that quietly has no tools, which is why the legal name set is a constant
//      (GATEWAY_MCP_SERVERS) pinned against values-base.yaml by test_litellm_values.py, and why a
//      catalog row naming anything else is a parse error rather than a warning.
//   3. `mcp_tool_search_enabled: true` is what collapses the merged catalog to the four virtual
//      tools; without it the gateway is a plain extra hop that re-sends every schema byte.
//
// What is deliberately NOT here: a credential. These servers are the credential-free in-cluster
// set, and the grant references them by NAME — adding a key anywhere would be a fifth place for a
// secret (AGENTS.md §3) and the values-level guard in test_litellm_values.py refuses that too.

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

/** Records every proxy call and answers with `responses[path]` (or `{}`), so a test sees the body. */
function stubProxy(t: TestContext, responses: Record<string, unknown> = {}): Call[] {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
    const u = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ method: init?.method ?? (body ? 'POST' : 'GET'), path: u.pathname, body });
    const answer = responses[u.pathname];
    if (answer instanceof Response) return answer;
    return new Response(JSON.stringify(answer ?? {}), { status: 200 });
  }) as typeof fetch;
  return calls;
}

const row = (over: Partial<ModelCatalogEntry>): ModelCatalogEntry => ({
  id: 'deepagent',
  model: 'openrouter/z-ai/glm-5.3:free',
  label: 'GLM',
  runtime: 'claude',
  ...over,
});

test('litellmMcpGrant is the team union of the opt-in rows, sorted', () => {
  const grant = litellmMcpGrant([
    row({ mcpViaGateway: ['markitdown', 'webfetch'] }),
    row({ id: 'other', mcpViaGateway: ['webfetch'] }),
    row({ id: 'plain' }),
  ]);
  assert.deepEqual(grant, ['markitdown', 'webfetch'], 'deduped and sorted, so a re-mint is idempotent');
});

test('litellmMcpGrant narrows to one runtime for the key, and stays wide for the team', () => {
  const catalog = [
    row({ runtime: 'claude', mcpViaGateway: ['webfetch'] }),
    row({ id: 'codex-row', runtime: 'codex', mcpViaGateway: ['a2ui'] }),
    row({ id: 'app-row', runtime: undefined, mcpViaGateway: ['decision'] }),
  ];
  assert.deepEqual(litellmMcpGrant(catalog, 'claude'), ['webfetch']);
  assert.deepEqual(litellmMcpGrant(catalog, 'codex'), ['a2ui']);
  // A row with no runtime is the kagent leg, and that is what its key is named for.
  assert.deepEqual(litellmMcpGrant(catalog, 'kagent'), ['decision']);
  // The team grant is the union: a key may only name servers its team allows, so a team that got
  // the per-runtime slice would 403 every other runtime in the same tenant.
  assert.deepEqual(litellmMcpGrant(catalog), ['a2ui', 'decision', 'webfetch']);
});

test('a catalog with no opt-in grants nothing, so the fleet ships dark', () => {
  assert.deepEqual(litellmMcpGrant([row({}), row({ id: 'b' })]), []);
  assert.deepEqual(litellmMcpGrant([]), []);
});

// The plugin gate outranks the catalog opt-in on the KEY too, not only in the render. The reason is
// specific to a BYO runtime: its EgressPolicy authenticates the whole LiteLLM origin, so an agent with
// no RemoteMCPServer for webfetch can still POST /mcp with its own `key-<runtime>` and get webfetch
// back through mcp_tool_call. Declining a plugin is supposed to take the tool away.
test('litellmMcpGrant drops a server whose plugin the org declined', () => {
  const catalog = [row({ runtime: 'deepagent', mcpViaGateway: ['webfetch', 'a2ui', 'markitdown'] })];
  assert.deepEqual(litellmMcpGrant(catalog, 'deepagent', ['a2ui-tools']), ['a2ui'],
    'only the plugin that is on survives; webfetch and markitdown were declined');
  assert.deepEqual(litellmMcpGrant(catalog, 'deepagent', []), [],
    'a tenant with no plugins selected grants no gateway server at all');
  assert.deepEqual(
    litellmMcpGrant(catalog, 'deepagent', ['webfetch', 'a2ui-tools', 'markitdown-mcp']),
    ['a2ui', 'markitdown', 'webfetch'],
    'the plugin ids are the CR names, not the gateway names — a2ui-tools is what the checkbox holds',
  );
  assert.deepEqual(litellmMcpGrant(catalog, 'deepagent'), ['a2ui', 'markitdown', 'webfetch'],
    'pluginIds absent means the deployment decides, so nothing is filtered out');
});

test('parseModelCatalog accepts a gateway name and refuses anything else', () => {
  // A BYO runtime that dials the tenant's LiteLLM: the only kind whose Actor has an EgressPolicy
  // destination on that origin, which is what makes the gateway-fronted server reachable at all.
  const ok = parseModelCatalog(JSON.stringify([row({ runtime: 'deepagent', mcpViaGateway: ['a2ui'] })]));
  assert.deepEqual(ok[0].mcpViaGateway, ['a2ui']);

  for (const bad of [['webfetch-mcp'], ['litellm'], ['Webfetch'], ['a2ui', 'nope']]) {
    assert.throws(
      () => parseModelCatalog(JSON.stringify([row({ runtime: 'deepagent', mcpViaGateway: bad })])),
      /mcpViaGateway/,
      `${JSON.stringify(bad)} is not in GATEWAY_MCP_SERVERS and must not parse`,
    );
  }
  // The names the CRD uses are NOT the names the proxy config takes (a config key is a tool
  // prefix and cannot hold a hyphen), so a row that spells the CR name is caught here.
  assert.throws(() => parseModelCatalog(JSON.stringify([row({ runtime: 'deepagent', mcpViaGateway: ['a2ui-tools'] })])), /mcpViaGateway/);
  assert.equal(GATEWAY_MCP_SERVERS.some((n) => n.includes('-')), false, 'a hyphen in a gateway name fails the proxy at boot');
});

test('parseModelCatalog refuses the front on a runtime with no LiteLLM grant', () => {
  // `headersFrom` with a Secret source is injected by the egress gateway, which needs an
  // EgressPolicy destination on that origin. BYO-on-LiteLLM runtimes have `litellm-<runtime>`;
  // kagent/claude/codex reach the proxy through a ModelConfig and qoder does not dial it at all,
  // so for those rows the front is an authenticated origin with no route — a server that answers
  // nothing, which is what the refusal is worth.
  for (const runtime of ['kagent', 'claude', 'codex', 'qoder', undefined]) {
    assert.throws(
      () => parseModelCatalog(JSON.stringify([row({ runtime, mcpViaGateway: ['webfetch'] })])),
      /mcpViaGateway requires a runtime that already dials/,
      `runtime ${runtime} must not be able to opt into a hop it cannot authenticate`,
    );
  }
  for (const runtime of ['deepagent', 'deepseek', 'opencode', 'gemini']) {
    assert.doesNotThrow(
      () => parseModelCatalog(JSON.stringify([row({ runtime, mcpViaGateway: ['webfetch'] })])),
      `${runtime} dials the tenant LiteLLM through an EgressPolicy, so it may front its MCP`,
    );
  }
});

test('parseModelCatalog requires one grant set per runtime, because the key is per runtime', () => {
  // Steps key.ts mints `key-<runtime>` once for every row of that runtime, and the MCP grant rides
  // on that key. Two rows disagreeing would silently grant the union to both agents.
  assert.throws(
    () =>
      parseModelCatalog(
        JSON.stringify([
          row({ id: 'a', runtime: 'deepagent', mcpViaGateway: ['webfetch'] }),
          row({ id: 'b', runtime: 'deepagent', mcpViaGateway: ['webfetch', 'a2ui'] }),
        ]),
      ),
    /disagree about mcpViaGateway/,
  );
  // Same set spelled in a different order is the same set: the check is on content, not syntax.
  assert.doesNotThrow(() =>
    parseModelCatalog(
      JSON.stringify([
        row({ id: 'a', runtime: 'deepagent', mcpViaGateway: ['webfetch', 'a2ui'] }),
        row({ id: 'b', runtime: 'deepagent', mcpViaGateway: ['a2ui', 'webfetch'] }),
      ]),
    ),
  );
  // Different runtimes may differ freely — each gets its own key and its own front.
  assert.doesNotThrow(() =>
    parseModelCatalog(
      JSON.stringify([
        row({ id: 'a', runtime: 'deepagent', mcpViaGateway: ['webfetch'] }),
        row({ id: 'b', runtime: 'opencode', mcpViaGateway: ['a2ui'] }),
      ]),
    ),
  );
});

test('newTeam carries the MCP grant only when there is one, and never a credential', async (t) => {
  const withGrant = stubProxy(t);
  await litellm.newTeam('proj-1', ['openrouter/x'], { max_budget: 100, budget_duration: '30d' }, ['a2ui', 'webfetch']);
  assert.deepEqual(withGrant[0], {
    method: 'POST',
    path: '/team/new',
    body: {
      team_id: 'proj-1',
      models: ['openrouter/x'],
      max_budget: 100,
      budget_duration: '30d',
      object_permission: { mcp_servers: ['a2ui', 'webfetch'] },
    },
  });

  const dark = stubProxy(t);
  await litellm.newTeam('proj-2', ['openrouter/x'], { max_budget: 100, budget_duration: '30d' });
  assert.equal('object_permission' in (dark[0].body ?? {}), false, 'a tenant that opted in nowhere mints the team it minted before D existed');
});

test('updateTeamMcp is the grant a team gets when an existing release opts in', async (t) => {
  const calls = stubProxy(t);
  await litellm.updateTeamMcp('proj-1', ['decision']);
  assert.deepEqual(calls[0], {
    method: 'POST',
    path: '/team/update',
    body: { team_id: 'proj-1', object_permission: { mcp_servers: ['decision'] } },
  });
});

test('generateKey sends both tool-search fields, and omits the block entirely when dark', async (t) => {
  const granted = stubProxy(t, { '/key/generate': { key: 'sk-granted' } });
  await litellm.generateKey({
    key_alias: 'fleet-tenant',
    team_id: 'proj-1',
    models: ['openrouter/x'],
    object_permission: { mcp_servers: ['webfetch'], mcp_tool_search_enabled: true },
  });
  assert.deepEqual((granted[0].body as Record<string, unknown>).object_permission, {
    mcp_servers: ['webfetch'],
    mcp_tool_search_enabled: true,
  });

  const dark = stubProxy(t, { '/key/generate': { key: 'sk-dark' } });
  await litellm.generateKey({ key_alias: 'fleet-tenant', team_id: 'proj-1', models: ['openrouter/x'] });
  assert.equal('object_permission' in (dark[0].body as Record<string, unknown>), false);
});

test('keyMcpPermission reads the grant back off the field the API actually returns it on', async (t) => {
  // /team/info does NOT echo object_permission and /team/list returns it null on 1.108.14; the key
  // is the only grant in this fleet that can be verified after it is written, which is what makes
  // a backfill script able to report a real status instead of a hope.
  const calls = stubProxy(t, { '/key/info': { info: { object_permission: { mcp_servers: ['a2ui'], mcp_tool_search_enabled: true } }, key: 'sk-x' } });
  const read = await litellm.keyMcpPermission('sk-x');
  assert.deepEqual(read, { mcp_servers: ['a2ui'], mcp_tool_search_enabled: true });
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].path, '/key/info');

  const absent = stubProxy(t, { '/key/info': { info: {} } });
  assert.equal(await litellm.keyMcpPermission('sk-none'), null, 'a key with no grant reads as none, not as a crash');
  assert.equal(absent.length, 1);
});

test('updateKeyMcp addresses the key by token and writes the pair, not a name', async (t) => {
  const calls = stubProxy(t, { '/key/update': {} });
  await litellm.updateKeyMcp('sk-live', { mcp_servers: ['markitdown'], mcp_tool_search_enabled: true });
  assert.deepEqual(calls[0], {
    method: 'POST',
    path: '/key/update',
    body: { key: 'sk-live', object_permission: { mcp_servers: ['markitdown'], mcp_tool_search_enabled: true } },
  });
});

// --- the step that joins them: keys are minted per runtime, so the grant arrives per runtime ----

test('ensureHarnessKeys grants exactly the runtimes that opted in', async (t) => {
  const mints: Record<string, unknown>[] = [];
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname !== '/key/generate') throw new Error(`unexpected fetch: ${u.pathname}`);
    mints.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ key: `sk-harness-${mints.length}` }), { status: 200 });
  }) as typeof fetch;

  await withFakeCluster(t, {}, async () => {
    await ensureHarnessKeys({
      orgId: '60c90971-1a2b-4c3d-8e7f-001122334455',
      projectId: 'proj-1',
      namespace: 'tenant-common',
      secretName: 'secrets-litellm',
      runtimes: ['claude', 'codex', 'kagent'],
      budget: { max_budget: 2000, budget_duration: '30d' },
      models: ['nemotron'],
      mcpGrants: { claude: ['a2ui', 'webfetch'], codex: [], kagent: ['decision'] },
      secretExists: true,
    });
  });

  const byRuntime = Object.fromEntries(mints.map((m) => [String((m.metadata as Record<string, string>).fleet_harness), m]));
  assert.deepEqual(byRuntime.claude.object_permission, { mcp_servers: ['a2ui', 'webfetch'], mcp_tool_search_enabled: true });
  assert.deepEqual(byRuntime.kagent.object_permission, { mcp_servers: ['decision'], mcp_tool_search_enabled: true });
  assert.equal('object_permission' in (byRuntime.codex as Record<string, unknown>), false, 'an empty grant mints the key it minted before D');
});

// --- the order, which a unit test CAN hold: the team write must precede the key write ------------

test('projectStep grants the team before any key can be minted, off the same catalog', () => {
  // Reading the step rather than running it: it needs the BFF DB for ensureProject, and the
  // ordering is a property of the source, not of a response. Same guard style as
  // test/catalog-scripts.test.ts holds for the scripts.
  const source = readFileSync(new URL('../src/onboarding/steps/project.ts', import.meta.url), 'utf8');
  assert.match(source, /litellmMcpGrant\(config\.modelCatalog, undefined, ctx\.config\?\.pluginIds\)/,
    'the team grant must come from the shared author, narrowed by the org plugin selection, not re-spelled');
  assert.match(source, /litellm\.newTeam\(project\.id, models, budget, mcpServers\)/);
  assert.match(source, /litellm\.updateTeamMcp\(project\.id, mcpServers\)/, 'an existing team must gain the grant on the next pass');
  assert.ok(
    source.indexOf('newTeam') < source.indexOf('updateTeamMcp'),
    'both branches must write the team before steps/key.ts can write a key that names it',
  );
});
