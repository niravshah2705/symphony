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

// One row of the proxy's deployment store, as far as BYOK wiring reads it. `id` is what
// /model/delete takes (a `model_name` in that body is a 422), and it is absent on a row the
// store has not assigned one to — which is a row nothing can retire.
export interface ByokDeployment {
  name: string;
  id?: string;
  model?: string;
  credential?: string;
}

export const litellm = {
  teamInfo(teamId: string) {
    return infoOrUndefined<TeamInfo>(`/team/info?team_id=${encodeURIComponent(teamId)}`);
  },
  newTeam(teamId: string, models: string[], budget: Budget) {
    return fetchJson<{ team_id: string }>(url('/team/new'), {
      headers: headers(),
      body: { team_id: teamId, models, ...budget },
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
    const res = await fetchJson<{ data?: { model_name: string; model_info?: { id?: string }; litellm_params?: { model?: string; litellm_credential_name?: string } }[] }>(
      url('/model/info?page_size=500'),
      { headers: headers() },
    );
    return (res.data ?? [])
      .filter((d) => d.model_name.startsWith(modelDir))
      .map((d) => ({
        name: d.model_name,
        id: d.model_info?.id,
        model: d.litellm_params?.model,
        credential: d.litellm_params?.litellm_credential_name,
      }));
  },
  // `upstreamModel` is the bare catalog alias (`openrouter/<author>/<model>`): LiteLLM dials the
  // vendor with the deployment's `litellm_params.model`, so the org token appears only in the
  // name the tenant resolves by and never reaches openrouter.ai.
  newByokDeployment(modelName: string, upstreamModel: string, credentialName: string) {
    return fetchJson(url('/model/new'), {
      headers: headers(),
      body: {
        model_name: modelName,
        litellm_params: { model: upstreamModel, litellm_credential_name: credentialName },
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