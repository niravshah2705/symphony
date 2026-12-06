// OpenRouter management client: the only writer of the org-scoped management key's routes.
//
// One workspace per org, one inference key per workspace. The workspace gives the platform a
// per-org handle it can revoke without touching the account, and the key gives OpenRouter a
// per-org label in its own usage screen. It does NOT buy throughput: free-model capacity is
// account-level ("additional accounts or API keys will not affect your rate limits"), so an
// org that hits 20 rpm hits it whether it has its own workspace or not.
//
// The plaintext inference key appears only in the create response. It goes straight into
// LiteLLM's credential store (clients/litellm.ts `credentialPut`) and is held here for the
// duration of one call — never a k8s Secret, never the BFF DB, never a log line. The two
// non-secret identifiers that DO need to survive (workspace id, key hash) ride along in that
// credential's `credential_info`, which is admin-only on the read paths and travels with the
// row it describes: a teardown can revoke the exact key without a second place to keep facts.
import { config } from '../config.ts';
import { fetchJson, HttpError } from './http.ts';
import { secretValue } from './k8s.ts';

export interface MintedKey {
  key: string;
  hash: string;
}

// The non-secret bookkeeping stored beside a credential value. Read back by
// `GET /credentials/by_name/{name}`, which is the only way this app can see what it minted.
export interface KeyProvenance {
  openrouter_workspace_id?: string;
  openrouter_key_hash?: string;
  minted_at?: string;
}

async function managementKey(): Promise<string> {
  const value = await secretValue(
    config.openRouterManagementSecretName,
    config.platformSecretNamespace,
    config.openRouterManagementSecretKey,
  );
  if (!value) {
    throw new Error(
      `no OpenRouter management key at secret/${config.openRouterManagementSecretName} in "${config.platformSecretNamespace}" ` +
        `(key ${config.openRouterManagementSecretKey}) — create an organization-scoped one with an expiry and Workspaces + API keys access, ` +
        'or have the org paste its own key instead',
    );
  }
  return value;
}

// Workspaces are org-scoped resources; a workspace-scoped management key is refused here
// ("requires an organization-scoped management key"), which is the error an operator who
// picked the wrong scope will see.
async function mgmt<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const key = await managementKey();
  return fetchJson<T>(`${config.openRouterApiBaseUrl}${path}`, {
    method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
    headers: { Authorization: `Bearer ${key}` },
    body: init.body,
    timeoutMs: 20000,
  });
}

const isConflict = (err: unknown) =>
  err instanceof HttpError && err.status === 400 && /exist|taken|duplicate|in use/i.test(err.body);

export const openrouter = {
  // `slug` is required and must be lowercase-alphanumeric-hyphenated, so it is derived from
  // the org token (a uuid fragment), never from the org's display name: a rename must not be
  // able to strand a workspace under a slug nobody can predict.
  async createWorkspace(name: string, slug: string): Promise<{ id: string; slug: string }> {
    try {
      const res = await mgmt<{ data?: { id: string; slug: string } }>('/workspaces', {
        body: { name, slug, description: `fleet-local organisation "${name}"` },
      });
      if (!res.data?.id) throw new Error('OpenRouter returned no workspace id');
      return res.data;
    } catch (err) {
      // A re-run for an org that already has a workspace must converge on it, not create a
      // second one or fail: onboarding is resumable by design.
      if (!isConflict(err)) throw err;
      const found = await this.findWorkspaceBySlug(slug);
      if (!found) throw err;
      return found;
    }
  },
  async findWorkspaceBySlug(slug: string): Promise<{ id: string; slug: string } | undefined> {
    const res = await mgmt<{ data?: { id: string; slug: string }[] }>('/workspaces');
    return (res.data ?? []).find((w) => w.slug === slug);
  },
  // The plaintext `key` is returned by this call only. `limit` is USD and is OFF unless the
  // operator configured it: the platform's budget lives on the LiteLLM team/key and the
  // Flexprice wallet, and a third ledger that can disagree is a support ticket, not a guard.
  async createInferenceKey(input: { name: string; workspaceId: string }): Promise<MintedKey> {
    const body: Record<string, unknown> = { name: input.name, workspace_id: input.workspaceId };
    if (config.openRouterKeyLimitUsd !== '') {
      body.limit = Number(config.openRouterKeyLimitUsd);
      body.limit_reset = config.openRouterKeyLimitReset;
    }
    const res = await mgmt<{ data?: { key?: string; hash?: string } }>('/keys', { body });
    if (!res.data?.key || !res.data?.hash) throw new Error('OpenRouter returned no key/hash pair');
    return { key: res.data.key, hash: res.data.hash };
  },
  // Revocation is by hash, which is why the hash is stored with the credential: without it the
  // only way to retire an org's access is the dashboard.
  revokeKey(hash: string) {
    return mgmt(`/keys/${encodeURIComponent(hash)}`, { method: 'DELETE' });
  },
  deleteWorkspace(id: string) {
    return mgmt(`/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  // Not a management-key route: an inference key can ask what it is, which is how a 402/403
  // from a model call is explained to the user as "your cap" rather than "the platform is down".
  keyStatus(key: string) {
    return fetchJson<{ data?: { label?: string; limit?: number | null; usage?: number | null; is_active?: boolean } }>(
      `${config.openRouterApiBaseUrl}/key`,
      { headers: { Authorization: `Bearer ${key}` }, timeoutMs: 10000 },
    );
  },
};
