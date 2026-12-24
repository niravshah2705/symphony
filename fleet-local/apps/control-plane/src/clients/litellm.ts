import { config } from '../config.ts';
import { fetchJson, HttpError } from './http.ts';

function headers(): Record<string, string> {
  return { Authorization: `Bearer ${config.litellmMasterKey}` };
}

const url = (path: string) => `${config.litellmUrl}${path}`;

// NOTE: LiteLLM *organizations* are an Enterprise-only feature on this OSS proxy
// (/organization/* returns a license error). The canonical org UUID still lives in
// the BFF DB, Flexprice customer, baggage and k8s labels; native budget enforcement
// here is at the TEAM (project) and KEY level, plus the Flexprice wallet at org level.

export function isAlreadyExists(err: unknown): boolean {
  if (!(err instanceof HttpError)) return false;
  if (err.status !== 400 && err.status !== 409) return false;
  return /already exists|duplicate|exists/i.test(err.body);
}

async function infoOrUndefined<T>(path: string): Promise<T | undefined> {
  try {
    return await fetchJson<T>(url(path), { headers: headers() });
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return undefined;
    throw err;
  }
}

// LiteLLM's own field names, unchanged on the wire. Its units are ours now: the proxy
// accrues `spend` AFTER `litellm_settings.cost_margin_config` and compares it to
// `max_budget` numerically, so both are credits (1 credit = ₹1) — see config.ts.
export interface Budget {
  max_budget?: number;
  budget_duration?: string;
}

export interface TeamInfo {
  team_id: string;
  team_info?: { spend?: number; max_budget?: number; budget_duration?: string; model_spend?: Record<string, number> };
}

/**
 * The MCP half of a team's or key's `object_permission` (ARC-74 D).
 *
 * Two fields, and both are load-bearing in opposite directions:
 *  - `mcp_servers` is what makes a server reachable at all. Names, ids and aliases all resolve
 *    (`_resolve_mcp_server_identifiers_to_ids` consults the DB rows and then the config registry),
 *    but an entry that resolves to nothing is DROPPED with a log line, not rejected — so a
 *    misspelled server is a key that quietly has no tools. Hence the name set living in
 *    GATEWAY_MCP_SERVERS and being pinned against the values file by test_litellm_values.py.
 *  - `mcp_tool_search_enabled` is what replaces the merged catalog with the four virtual tools
 *    (probed live: tools/list through /mcp returns exactly
 *    mcp_tool_search / mcp_tool_call / agent_search / skill_search with it on).
 *
 * A TEAM grant is a precondition for a KEY grant here, not a convenience: every tenant key is minted
 * with `team_id`, and validate_key_mcp_servers_against_team answers a key naming a server its team
 * does not allow with a 403 (a team with no MCP config allows only `allow_all_keys` servers, which
 * these deliberately are not). So the order is team, then key — the same dependency that makes
 * `ensureOpenRouterCredential` write the credential before the deployments that name it.
 */
export interface McpObjectPermission {
  mcp_servers: readonly string[];
  mcp_tool_search_enabled?: boolean;
}

// One row of the proxy's deployment store, as far as BYOK wiring reads it. `id` is what
// /model/delete takes (a `model_name` in that body is a 422), and it is absent on a row the
// store has not assigned one to — which is a row nothing can retire.
//
// `injectionPoints` is the read-back of the same field written below, and it is load-bearing rather
// than informational: `ensureOpenRouterCredential` decides what to re-mint by diffing these rows
// against what it wants, so a row this function does not report is a row the next pass will not
// notice is missing its breakpoints. Confirmed present on 1.108.14 by arc74-probe.py gate A4.
export interface ByokDeployment {
  name: string;
  id?: string;
  model?: string;
  credential?: string;
  injectionPoints?: unknown;
}

/**
 * Where the proxy inserts an Anthropic `cache_control` breakpoint on a deployment's requests.
 *
 * This is the mechanism that works on THIS fleet's paid leg, and the one the LiteLLM tutorial's
 * `litellm_settings.enable_anthropic_prompt_caching` is not: that flag's default points come from
 * `supports_anthropic_cache_control`, which returns early unless the provider is
 * anthropic|bedrock|vertex_ai|azure_ai — and every BYOK route here is `openrouter/...`. An explicit
 * list on the deployment is read by `AnthropicCacheControlHook.get_chat_completion_prompt` with no
 * provider gate at all (probed in-process by arc74-probe.py gate A2: two markers with the list, zero
 * without).
 *
 * The two points mirror the hook's own defaults (`_default_injection_points`, litellm
 * integrations/anthropic_cache_control_hook.py:1034) because they mirror the shape of an agent turn:
 * a stable system/tools prefix, then a tail that moves. `index` is deliberately OMITTED on the first
 * point rather than sent as `null` — `/model/new` stringifies a JSON null into the literal `"None"`,
 * and the hook partitions its points on `point.get("index") is None`, so the null spelling quietly
 * relocates the system breakpoint into the indexed branch. Verified both ways against 1.108.14.
 */
export const CACHE_CONTROL_INJECTION_POINTS: readonly Record<string, unknown>[] = [
  { location: 'message', role: 'system', control: { type: 'ephemeral' } },
  { location: 'message', index: -1, control: { type: 'ephemeral' } },
];

// The upstream model families that keep a message-level breakpoint. Mirrors
// `CacheControlSupportedModels` in litellm/llms/openrouter/chat/transformation.py — a substring test
// on the lowercased name, which is exactly what that enum's membership check compiles to. OpenRouter's
// transform RELOCATES a message-level marker into the last content block for these models and strips
// it for the rest, so writing points on a non-listed upstream costs a dead field, not a failure —
// but not writing them is what keeps a `mock-gpt` row byte-identical to before this existed.
const CACHEABLE_UPSTREAM_MARKERS = ['claude', 'gemini', 'minimax', 'glm', 'z-ai'];

export function isCacheableUpstream(model: string | undefined): boolean {
  const lower = (model ?? '').toLowerCase();
  return CACHEABLE_UPSTREAM_MARKERS.some((marker) => lower.includes(marker));
}

/** Canonical form for comparing a stored point list against the one this module writes. */
export function cacheInjectionPointsSignature(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export const litellm = {
  teamInfo(teamId: string) {
    return infoOrUndefined<TeamInfo>(`/team/info?team_id=${encodeURIComponent(teamId)}`);
  },
  newTeam(teamId: string, models: string[], budget: Budget, mcpServers: readonly string[] = []) {
    // No `object_permission` key at all when the fleet grants nothing. Sending `{mcp_servers: []}`
    // would create an object-permission row for a team that has no MCP intent, which is a difference
    // in the proxy's state for every tenant on the day this merges.
    return fetchJson<{ team_id: string }>(url('/team/new'), {
      headers: headers(),
      body: { team_id: teamId, models, ...budget, ...(mcpServers.length ? { object_permission: { mcp_servers: [...mcpServers] } } : {}) },
    });
  },
  // The backfill half: a team that predates the grant cannot carry a key that names a server, so an
  // existing tenant's MCP opt-in starts here. /team/update takes the object_permission as a patch.
  updateTeamMcp(teamId: string, mcpServers: readonly string[]) {
    return fetchJson(url('/team/update'), {
      headers: headers(),
      body: { team_id: teamId, object_permission: { mcp_servers: [...mcpServers] } },
    });
  },
  updateTeam(teamId: string, budget: Budget) {
    return fetchJson(url('/team/update'), {
      headers: headers(),
      body: { team_id: teamId, ...budget },
    });
  },
  generateKey(params: {
    key_alias: string;
    team_id: string;
    models: string[];
    tags?: string[];
    metadata?: Record<string, unknown>;
    object_permission?: McpObjectPermission;
  } & Budget) {
    return fetchJson<{ key: string; token_id?: string; metadata?: Record<string, unknown> }>(url('/key/generate'), {
      headers: headers(),
      body: params,
    });
  },
  updateKey(key: string, budget: Budget) {
    return fetchJson(url('/key/update'), {
      headers: headers(),
      body: { key, ...budget },
    });
  },
  // --- per-tenant credentials, stored by the proxy (not in a Secret) ---
  //
  // Shapes verified live against 1.108.14 by deploy/litellm/scripts/byok-probe.py:
  // `credential_info` is a REQUIRED field on the create body (omitting it is a 422, which
  // reads like a rejection of the key), every read returns a partial mask (`sk****00`) rather
  // than the value or an omission, and rows carry `source: db` — so they survive a pod restart
  // and reload into the router without one. Nothing here can ever read a value back; the
  // existence check below is the only observable, and it is what `wired` is allowed to assert.
  async credentialPut(name: string, apiKey: string, info: Record<string, unknown> = {}): Promise<void> {
    try {
      await fetchJson(url('/credentials'), {
        headers: headers(),
        body: { credential_name: name, credential_info: info, credential_values: { api_key: apiKey } },
      });
    } catch (err) {
      // A second paste of the same provider must not fail the rewire: rotate it instead.
      if (isAlreadyExists(err)) {
        await litellm.credentialUpdate(name, apiKey, info);
        return;
      }
      throw err;
    }
  },
  // PATCH /credentials (no name) is a 405: the route is /credentials/{name}, the name is
  // immutable in the body, and UpdateCredentialItem requires credential_info exactly as the
  // create does — so a rotation that omits it would 422 and read as a rejected credential.
  credentialUpdate(name: string, apiKey: string, info: Record<string, unknown> = {}) {
    return fetchJson(url(`/credentials/${encodeURIComponent(name)}`), {
      headers: headers(),
      body: { credential_info: info, credential_values: { api_key: apiKey } },
      method: 'PATCH',
    });
  },
  async credentialInfo(name: string): Promise<Record<string, unknown> | undefined> {
    const res = await infoOrUndefined<{ credential_info?: Record<string, unknown> }>(
      `/credentials/by_name/${encodeURIComponent(name)}`,
    );
    return res?.credential_info;
  },
  async credentialExists(name: string): Promise<boolean> {
    const res = await infoOrUndefined<{ credential_name?: string }>(
      `/credentials/by_name/${encodeURIComponent(name)}`,
    );
    return res !== undefined;
  },
  credentialDelete(name: string) {
    return fetchJson(url(`/credentials/${encodeURIComponent(name)}`), { method: 'DELETE', headers: headers() });
  },
  // The org's own deployment rows, every one of them under `<orgToken>/openrouter/`. One row per
  // catalog model the release dials, never a wildcard: probed live on 2026-12-06, `POST /model/new`
  // EXPANDS a `*` in `model_name` into one row per catalogued upstream model with the provider
  // segment dropped (`<token>/openrouter/*` became 21 rows named `<token>/<author>/<model>`), so no
  // row carrying the name the agent actually asks for is ever created. A `*` confined to
  // `litellm_params.model` does not expand — it just isn't the name LiteLLM resolves on.
  //
  // page_size is deliberately large: a truncated listing reads as "this org has no rows", and the
  // caller's answer to that is to create them again, which strands a duplicate row per model.
  async byokDeployments(modelDir: string): Promise<ByokDeployment[]> {
    const res = await fetchJson<{
      data?: {
        model_name: string;
        model_info?: { id?: string };
        litellm_params?: { model?: string; litellm_credential_name?: string; cache_control_injection_points?: unknown };
      }[];
    }>(url('/model/info?page_size=500'), { headers: headers() });
    return (res.data ?? [])
      .filter((d) => d.model_name.startsWith(modelDir))
      .map((d) => ({
        name: d.model_name,
        id: d.model_info?.id,
        model: d.litellm_params?.model,
        credential: d.litellm_params?.litellm_credential_name,
        injectionPoints: d.litellm_params?.cache_control_injection_points,
      }));
  },
  // `upstreamModel` is the bare catalog alias (`openrouter/<author>/<model>`): LiteLLM dials the
  // vendor with the deployment's `litellm_params.model`, so the org token appears only in the
  // name the tenant resolves by and never reaches openrouter.ai.
  //
  // A row whose upstream cannot carry a breakpoint is sent the byte-identical body this function
  // sent before prompt caching existed — that is what makes this safe to merge before the t39
  // backfill has run, since a half-upgraded fleet mints exactly the rows it used to.
  newByokDeployment(modelName: string, upstreamModel: string, credentialName: string) {
    return fetchJson(url('/model/new'), {
      headers: headers(),
      body: {
        model_name: modelName,
        litellm_params: {
          model: upstreamModel,
          litellm_credential_name: credentialName,
          ...(isCacheableUpstream(upstreamModel)
            ? { cache_control_injection_points: CACHE_CONTROL_INJECTION_POINTS.map((point) => ({ ...point })) }
            : {}),
        },
      },
    });
  },
  deleteModel(id: string) {
    return fetchJson(url('/model/delete'), { headers: headers(), body: { id } });
  },
  // The prefix is anchored in the router's pattern match, so a key that only grants
  // `openrouter/*` cannot call `<org>/openrouter/...`: the grant has to name the org's own
  // pattern. This is the one key change a BYOK wiring needs.
  updateKeyModels(key: string, models: string[]) {
    return fetchJson(url('/key/update'), { headers: headers(), body: { key, models } });
  },
  // The MCP grant on a key that already exists — the backfill half, since a live tenant's key was
  // minted before the fleet fronted any MCP server. `/key/update` identifies the key by the raw
  // token or the alias, and object_permission is a patch rather than a replacement of the row.
  updateKeyMcp(key: string, permission: McpObjectPermission) {
    return fetchJson(url('/key/update'), {
      headers: headers(),
      body: { key, object_permission: { mcp_servers: [...permission.mcp_servers], mcp_tool_search_enabled: permission.mcp_tool_search_enabled === true } },
    });
  },
  // `key` here is the token hash /key/list returns, never the raw secret: it is what /key/info and
  // /key/update both address by, and it is the only spelling that can be logged without leaking a
  // credential. Returns null for a key with no object-permission row, which is every key in the
  // fleet until an opt-in creates one.
  async keyMcpPermission(token: string): Promise<{ mcp_servers?: string[]; mcp_tool_search_enabled?: boolean } | null> {
    const res = await infoOrUndefined<{ info?: { object_permission?: { mcp_servers?: string[]; mcp_tool_search_enabled?: boolean } | null } }>(
      `/key/info?key=${encodeURIComponent(token)}`,
    );
    return res?.info?.object_permission ?? null;
  },
  // --- teardown ---
  //
  // A virtual key whose Secret is gone has no other address: `key` is the raw
  // sk-... token, never stored in the BFF DB. deleteKey therefore takes the token
  // when the caller still has it and falls back to the alias lookup below, which is
  // the only way to find a key the namespace deletion orphaned.
  deleteKey(keys: string[]) {
    return fetchJson(url('/key/delete'), { headers: headers(), body: { keys } });
  },
  async listKeysByAlias(alias: string): Promise<string[]> {
    const res = await fetchJson<{ keys?: (string | { token?: string; key?: string })[] }>(
      url(`/key/list?key_alias=${encodeURIComponent(alias)}`),
      { headers: headers() },
    );
    return (res.keys ?? [])
      .map((entry) => (typeof entry === 'string' ? entry : (entry.token ?? entry.key ?? '')))
      .filter((value) => value !== '');
  },
  // Every key under a team, addressed by token hash (what deleteKey/updateKey take).
  // With one key per (project, harness) the alias fallback below can no longer find
  // them all — the team is the complete inventory.
  async listKeysByTeam(teamId: string): Promise<string[]> {
    const res = await fetchJson<{ keys?: (string | { token?: string; key?: string })[] }>(
      url(`/key/list?team_id=${encodeURIComponent(teamId)}`),
      { headers: headers() },
    );
    return (res.keys ?? [])
      .map((entry) => (typeof entry === 'string' ? entry : (entry.token ?? entry.key ?? '')))
      .filter((value) => value !== '');
  },
  // Deleting the team is the backstop for any key this org minted under it, and it
  // is the inverse of the project step's newTeam (not the key step's).
  deleteTeam(teamIds: string[]) {
    return fetchJson(url('/team/delete'), { headers: headers(), body: { team_ids: teamIds } });
  },
  // Global daily spend (GET). OSS does not break this down per org; it is a sanity
  // cross-check against Flexprice, which is the per-org/project/user source of truth.
  globalSpendLogs() {
    return fetchJson<{ date: string; spend: number }[]>(url('/global/spend/logs'), { headers: headers() });
  },
};