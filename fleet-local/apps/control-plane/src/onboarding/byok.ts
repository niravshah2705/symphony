// Per-tenant OpenRouter BYOK, resolved INSIDE LiteLLM.
//
// The org's own key becomes one row in the proxy's credential store plus one deployment per
// catalog model, every one of them named `<orgToken>/openrouter/<author>/<model>` and every one
// pointing at `byok-<orgToken>`. A tenant whose key is wired asks LiteLLM for that prefixed name
// (tenant-values.ts `byokRow`), the router resolves it to this org's row, and the row's
// `litellm_params.model` is the bare catalog alias — so the vendor sees `openrouter/<author>/<model>`
// and nothing knows the org exists. Isolation is by exact name plus the token segment:
// `PatternMatchRouter.route()` matches with `re.match`, so the platform's `openrouter/*` cannot see
// a request that starts with `<token>/`, and an org's row cannot be reached by an unprefixed
// request.
//
// The rows are per model rather than one wildcard because the proxy does not offer the choice:
// probed live on 2026-12-06 against 1.108.14, `POST /model/new` EXPANDS a `*` in `model_name` into
// one concrete row per catalogued upstream model and drops the provider segment on the way
// (`<token>/openrouter/*` produced 21 rows named `<token>/<author>/<model>`). None of them is the
// name the agent dials, so the wiring resolved to nothing. That is what the read-back below caught.
// The shapes that were probed and rejected on their own merits stay on the record:
//
//   team-scoped deployments   refused at the auth layer ("You must be a LiteLLM Enterprise
//                             user"), before the store check was even reached;
//   shared alias + access     `get_model_list` consults wildcards only when the literal list is
//   groups                    empty, and the group filter passes candidates through when no
//                             group intersects — so one org's literal row answered for them all;
//   the Actor dials the       no raw vendor key enters an Actor, which is the whole egress
//   vendor directly           rule, but it also removes the proxy from the path: no Langfuse
//                             trace, no budget, no Flexprice `ai.usage` row. Tracing and
//                             billing are why this runs through LiteLLM.
//
// So the credential's blast radius is N DB rows naming one key for one org prefix, and the
// rotation path is the same one place: re-PUT the credential and every deployment reference
// follows. The teardown quirk worth knowing (same probe): one `/model/delete` has been seen to
// clear every sibling row of the prefix, and the router reload takes tens of seconds — so
// `unwireOpenRouter` re-lists instead of trusting a 400, and a re-run of any step here is free.
import { config } from '../config.ts';
import {
  CACHE_CONTROL_INJECTION_POINTS,
  cacheInjectionPointsSignature,
  isCacheableUpstream,
  litellm,
  type ByokDeployment,
} from '../clients/litellm.ts';
import { openrouter, type KeyProvenance } from '../clients/openrouter.ts';
import { secretValue } from '../clients/k8s.ts';
import { helmGetValues, helmUpgradeInstall } from '../clients/k8s.ts';
import { tenantNaming } from '../tenant-naming.ts';
import { buildTenantValues, byokPrefixedModels, type TenantValuesConfig } from './tenant-values.ts';
import { byokCredentialName, byokKeyGrants, byokModelDir, byokModelName, byokWorkspaceSlug, keyAlias } from './names.ts';
import { litellmKeyedRuntimes, selectCatalog, type ModelCatalogEntry } from '@fleet-local/shared';

export interface ByokProject {
  projectId: string;
  projectSlug: string;
  /** projects.agent_namespace — the belt that keeps a legacy tenant on its existing names. */
  agentNamespace?: string | null;
}

/** The deployment facts wiring reads. A parameter rather than `config` so a test can drive the
 *  feature on and off without mutating a module another test is using. */
export interface ByokSettings {
  chart: string;
  modelCatalog: readonly ModelCatalogEntry[];
  cfg: Omit<TenantValuesConfig, 'openRouterByok'>;
}

export function byokSettings(): ByokSettings {
  return {
    chart: config.tenantChartPath,
    modelCatalog: config.modelCatalog,
    cfg: {
      snapshotRoot: config.snapshotRoot,
      litellmUrl: config.litellmUrl,
      qoderApiKeyEnv: config.qoderApiKeyEnv,
      qoderAskTools: config.qoderAskTools,
      qoderBearerOrigins: config.qoderBearerOrigins,
      qoderGrantOrigins: config.qoderGrantOrigins,
      qoderModelBaseUrl: config.qoderModelBaseUrl,
      npmGrantOrigins: config.npmGrantOrigins,
      customClaudeImage: config.customClaudeImage,
      byo: config.byo,
      claudeMemUrl: config.claudeMemUrl,
    },
  };
}

export type ByokSource = 'pasted' | 'workspace';

export interface ByokStatus {
  /** What the proxy resolves this org's prefix to — the only honest answer to "your key". */
  source: ByokSource | 'none';
  /** Credential AND deployment AND grants all present: a model call now dials this org's key. */
  wired: boolean;
  /** Whether this deployment can mint a workspace key at all. */
  mintable: boolean;
  detail: string;
}

// What wiring has to create and what a release has to dial are the same list, so the gate on
// "is there anything to wire" is that list being non-empty — not "the catalog mentions
// openrouter" in some broader sense. A kagent-only catalog means every row dials the bare alias
// and a credential here would be a key nothing ever asks for.
const hasOpenRouterRow = (catalog: readonly ModelCatalogEntry[]) => byokPrefixedModels(catalog).length > 0;

// The management key lives in its own Secret, absent from the proxy's environmentSecrets: the
// runtime provisioner clones every container, so a key mounted on the proxy is a key any
// model-generated code can read. Presence is all this asks; the value is read in-process by the
// mint and dropped.
export async function hasManagementKey(): Promise<boolean> {
  const value = await secretValue(
    config.openRouterManagementSecretName,
    config.platformSecretNamespace,
    config.openRouterManagementSecretKey,
  ).catch(() => undefined);
  return value !== undefined;
}

// Both halves are required: rows naming a deleted credential resolve to a route that cannot
// authenticate, and a credential with no rows leaves every prefixed name unmatched. Neither is
// "wired", and neither is worth a tenant discovering mid-turn.
async function orgRows(orgId: string): Promise<{ dir: string; credential: string; rows: ByokDeployment[] }> {
  const dir = byokModelDir(orgId);
  const credential = byokCredentialName(orgId);
  const rows = await litellm.byokDeployments(dir).catch(() => [] as ByokDeployment[]);
  return { dir, credential, rows };
}

export async function isOpenRouterWired(orgId: string): Promise<boolean> {
  const { credential, rows } = await orgRows(orgId);
  if (rows.length === 0 || !rows.every((r) => r.credential === credential)) return false;
  return litellm.credentialExists(credential).catch(() => false);
}

// Read back from the proxy rather than from anything this app remembers: the credential store is
// the only place the fact lives. `credential_info` is returned verbatim on the read path (only
// the value is masked) and is admin-only, which is what makes it a legal home for provenance.
export async function byokStatus(input: {
  orgId: string;
  catalog?: readonly ModelCatalogEntry[];
}): Promise<ByokStatus> {
  const mintable = await hasManagementKey();
  const { dir, credential, rows } = await orgRows(input.orgId);
  if (rows.length === 0) {
    const nothingToRoute = input.catalog !== undefined && !hasOpenRouterRow(input.catalog);
    return {
      source: 'none',
      wired: false,
      mintable,
      detail: nothingToRoute
        ? 'no model in this org catalog dials a prefixed OpenRouter row, so there is nothing to wire'
        : mintable
          ? 'no key is wired: the org can paste its own or have a workspace key minted for it'
          : 'no key is wired, and this deployment cannot mint one (no OpenRouter management key)',
    };
  }
  const named = [...new Set(rows.map((r) => r.credential).filter((n): n is string => n !== undefined))];
  if (named.length !== 1 || named[0] !== credential) {
    return {
      source: 'none',
      wired: false,
      mintable,
      detail: `the deployments under "${dir}" name ${named.join(', ') || 'no credential'} rather than "${credential}"`,
    };
  }
  const exists = await litellm.credentialExists(credential).catch(() => false);
  if (!exists) {
    return { source: 'none', wired: false, mintable, detail: `the deployments under "${dir}" name a credential that no longer exists` };
  }
  const info = await litellm.credentialInfo(credential).catch(() => undefined);
  return {
    source: info?.openrouter_workspace_id ? 'workspace' : 'pasted',
    wired: true,
    mintable,
    detail: `routed through ${rows.length} deployment row(s) under "${dir}" (credential "${credential}")`,
  };
}

/**
 * The one staleness test, shared by the write path and by what `--status` reports.
 *
 * This has to be ONE predicate: a status mode that counts rows on a looser rule than the reconcile
 * replaces would tell an operator "nothing to do" about rows the next write pass deletes, and the
 * whole value of a read-only mode is that its numbers predict the write.
 *
 * `model` is compared only when the proxy reports it: an absent field is not a disagreement, and
 * treating it as one would delete and re-mint every row on each re-run — tens of seconds a pass.
 *
 * The breakpoints are compared unconditionally, and that asymmetry is deliberate. `model` is
 * informational here, so refusing to infer from a missing field is the cheap safety; a missing
 * `cache_control_injection_points` IS the state the caching workstream has to repair — every row
 * minted before it landed lacks the field, so treating absence as agreement would make the backfill
 * a permanent no-op that reports success. The cost of the opposite reading is bounded and one-time:
 * if a future proxy stopped echoing the field, each org's anthropic-shaped rows would be re-minted
 * once per pass, and t39's counts would show rows never converging rather than silently stale ones.
 */
function byokRowIsStale(input: { credential: string; want: ReadonlyMap<string, string> }, row: ByokDeployment): boolean {
  const wanted = input.want.get(row.name);
  return (
    !input.want.has(row.name) ||
    row.credential !== input.credential ||
    (row.model !== undefined && wanted !== row.model) ||
    cacheInjectionPointsSignature(isCacheableUpstream(wanted) ? CACHE_CONTROL_INJECTION_POINTS : null) !==
      cacheInjectionPointsSignature(row.injectionPoints)
  );
}

/**
 * Make the deployment rows under `dir` match `models`, against the credential `credential`.
 *
 * Extracted from `ensureOpenRouterCredential` because prompt caching needs this half on its own:
 * repairing a fleet's rows must NOT go near the credential, whose value this app cannot read back
 * (the proxy masks it) and which `ensureOpenRouterCredential` would therefore re-mint — overwriting
 * a tenant's own pasted key with a freshly minted workspace one. That is the whole reason this
 * function takes a credential NAME and never a value.
 *
 * Reconciliation, not creation: rows that already match are left alone, so a re-run after a partial
 * failure costs only the models actually missing. Rows naming another credential, a model no longer
 * in the catalog, or a stale breakpoint list are deleted — and because a single `/model/delete` has
 * been observed to clear the whole prefix family, the listing is taken again before anything is
 * created rather than assumed.
 */
async function reconcileByokDeployments(input: {
  orgId: string;
  credential: string;
  dir: string;
  models: readonly string[];
}): Promise<{ rows: string[]; replaced: string[]; created: string[] }> {
  const want = new Map(input.models.map((model) => [byokModelName(input.orgId, model), model]));
  const stale = (await litellm.byokDeployments(input.dir)).filter((row) => byokRowIsStale({ credential: input.credential, want }, row));
  for (const row of stale) {
    if (row.id === undefined) throw new Error(`deployment "${row.name}" carries no model_info.id, so it cannot be replaced`);
    await litellm.deleteModel(row.id);
  }
  // Re-list rather than subtract: the delete above may have taken its siblings with it.
  const held = new Set((await litellm.byokDeployments(input.dir)).map((row) => row.name));
  const created: string[] = [];
  for (const [name, model] of want) {
    if (held.has(name)) continue;
    await litellm.newByokDeployment(name, model, input.credential);
    created.push(name);
  }
  return { rows: [...held, ...created].sort(), replaced: stale.map((r) => r.name), created };
}

/** The models a repair pass has to hold: the org's own catalog slice, exactly as wiring derives it.
 *  A backfill script is handed `orgs.agent_ids` from the DB rather than a model list, because the
 *  restriction is org data and a shell that re-spells the catalog would drift from it silently. */
function byokModelsFor(orgCatalog: readonly ModelCatalogEntry[], agentIds: readonly string[]): string[] {
  return byokPrefixedModels(selectCatalog(orgCatalog, agentIds));
}

/**
 * Repair an already-wired org's deployment rows so they carry the cache breakpoints, touching no
 * credential and no release.
 *
 * This is the migration for rows minted before prompt caching existed. It refuses an org that is not
 * wired — creating rows for a credential this function must not write is exactly the half-step that
 * would leave a tenant with deployments naming a credential that does not exist, which is a route
 * every call fails on and nothing but a delete can repoint.
 */
export async function refreshByokPromptCache(input: {
  orgId: string;
  /** orgs.agent_ids — ignored when `models` is supplied. */
  agentIds?: readonly string[];
  models?: readonly string[];
}): Promise<{ outcome: 'refreshed' | 'not-wired' | 'no-models'; detail: string; dir: string; rows: string[]; replaced: string[] }> {
  const credential = byokCredentialName(input.orgId);
  const dir = byokModelDir(input.orgId);
  const models = input.models ?? byokModelsFor(config.modelCatalog, input.agentIds ?? []);
  // An empty list is not "this org wants no rows" — it is the shape a missing catalog argument
  // takes, and running it through the reconciler would retire every row the org has. Wiring derives
  // its list from the org's own catalog; a repair pass refuses until it is handed one.
  if (models.length === 0) {
    return { outcome: 'no-models', detail: 'no catalog model dials a prefixed row for this org, so nothing was touched', dir, rows: [], replaced: [] };
  }
  const status = await byokStatus({ orgId: input.orgId });
  if (!status.wired) return { outcome: 'not-wired', detail: status.detail, dir, rows: [], replaced: [] };
  const out = await reconcileByokDeployments({ orgId: input.orgId, credential, dir, models });
  return {
    outcome: 'refreshed',
    detail: out.replaced.length
      ? `${out.replaced.length} row(s) re-minted with the breakpoints`
      : 'every row already carries the breakpoints it should — nothing written',
    dir,
    rows: out.rows,
    replaced: out.replaced,
  };
}

/**
 * What the reconciler would do, without doing it: counts taken through the same staleness predicate
 * the write path uses, so a pass that reports `needs_repair: 0` genuinely has nothing to replace.
 *
 * `rows_with_breakpoints` and `cacheable_rows` are reported separately because they answer different
 * questions. The first is the state of the store; the second is the state the feature CAN reach —
 * a fleet of `:free` nemotron rows is correctly breakpoint-free and a backfill that changes nothing
 * there is the right answer, not a failure. Only the difference between the two is work.
 */
export interface ByokCacheStatus {
  dir: string;
  wired: boolean;
  rows: number;
  rowsWithBreakpoints: number;
  cacheableRows: number;
  needsRepair: number;
  detail: string;
}

export async function promptCacheStatus(input: { orgId: string; agentIds?: readonly string[]; models?: readonly string[] }): Promise<ByokCacheStatus> {
  const dir = byokModelDir(input.orgId);
  const credential = byokCredentialName(input.orgId);
  const status = await byokStatus({ orgId: input.orgId });
  const models = input.models ?? byokModelsFor(config.modelCatalog, input.agentIds ?? []);
  const want = new Map(models.map((model) => [byokModelName(input.orgId, model), model]));
  const rows = await litellm.byokDeployments(dir).catch(() => [] as ByokDeployment[]);
  const withBreakpoints = rows.filter((row) => Array.isArray(row.injectionPoints) && row.injectionPoints.length > 0).length;
  // The stored upstream is a fine fallback for a row this pass was not asked about: what matters is
  // whether the model the row dials is one the provider caches, and the row already says that.
  const cacheableRows = rows.filter((row) => isCacheableUpstream(want.get(row.name) ?? row.model)).length;
  // Mirror the write path's refusal, or this number says "every row is wrong" about a pass that
  // would do nothing at all. An empty list means the catalog was not supplied to this process.
  const needsRepair = models.length === 0 ? 0 : rows.filter((row) => byokRowIsStale({ credential, want }, row)).length;
  return {
    dir,
    wired: status.wired,
    rows: rows.length,
    rowsWithBreakpoints: withBreakpoints,
    cacheableRows,
    needsRepair,
    detail: !status.wired
      ? `not wired: ${status.detail}`
      : models.length === 0
        ? `no catalog model dials a prefixed row for this org, and no rows under "${dir}" can be judged without one`
        : rows.length === 0
          ? `no rows under "${dir}"`
          : `${needsRepair} of ${rows.length} row(s) would be replaced`,
  };
}

/**
 * Put the org's key in the proxy's credential store and make every prefixed name its release
 * dials resolve to it.
 *
 * Credential first, then the rows that name it. Reversed, a row the router holds with a dangling
 * credential reference is a deployment every call fails on, and the proxy offers no way to
 * repoint a deployment's credential other than deleting and re-adding it.
 *
 * The rows themselves are `reconcileByokDeployments` — the same half `refreshByokPromptCache` runs
 * on its own when only the deployment shape has moved.
 *
 * `pastedKey` wins when supplied — the owner's own account pays and the platform never holds the
 * secret. Otherwise one workspace per org gets one scoped inference key, and the plaintext that
 * OpenRouter returns exactly once goes straight into the credential store: never a k8s Secret,
 * never the BFF DB, never a log line. The two non-secret identifiers that must outlive the call
 * (workspace id, key hash) ride in that row's `credential_info`, so a teardown can revoke the
 * key it minted without a fifth place to keep facts.
 */
export async function ensureOpenRouterCredential(input: {
  orgId: string;
  orgName: string;
  /** The catalog model ids to create rows for — `byokPrefixedModels` of the org's catalog. */
  models: readonly string[];
  pastedKey?: string;
}): Promise<{ source: ByokSource; credential: string; dir: string; rows: string[] }> {
  const credential = byokCredentialName(input.orgId);
  const dir = byokModelDir(input.orgId);
  const pasted = input.pastedKey?.trim() ?? '';

  let value = pasted;
  let info: Record<string, unknown> = {};
  let source: ByokSource = 'pasted';
  if (pasted === '') {
    source = 'workspace';
    const workspace = await openrouter.createWorkspace(input.orgName, byokWorkspaceSlug(input.orgId));
    const minted = await openrouter.createInferenceKey({ name: `fleet-local:${input.orgId}`, workspaceId: workspace.id });
    value = minted.key;
    info = {
      openrouter_workspace_id: workspace.id,
      openrouter_key_hash: minted.hash,
      minted_at: new Date().toISOString(),
    };
  }
  await litellm.credentialPut(credential, value, info);
  value = '';

  const out = await reconcileByokDeployments({ orgId: input.orgId, credential, dir, models: input.models });
  return { credential, dir, source, rows: out.rows };
}

/**
 * Grant the org's own pattern to every LiteLLM key its projects minted.
 *
 * The wildcard a key already carries does not cover the prefixed name: grants are matched against
 * the model the request asks for. This is the one key change wiring costs, and it is per project
 * key — `/key/list?key_alias=` is the only way to address a key whose raw token this app never
 * stores.
 *
 * The grant list is recomputed from the catalog rather than merged with what the key holds,
 * because a fleet key's models are the catalog and the org prefix and nothing else. Carrying over
 * a manually-granted extra model would make the key, not the catalog, the source of truth about
 * what an org may call.
 */
export async function grantOpenRouterPrefix(input: {
  orgId: string;
  projects: readonly { projectId: string }[];
  catalog?: readonly ModelCatalogEntry[];
}): Promise<string[]> {
  const catalog = input.catalog ?? config.modelCatalog;
  const models = byokKeyGrants(input.orgId, catalog);
  // The bare alias is the legacy key; every per-runtime key from steps/key.ts mints its own
  // `…:<runtime>` alias, and a real turn authenticates with one of THOSE. Granting only the bare
  // alias would wire an org the proxy can route and leave the agent unable to ask for the name.
  const aliases = (projectId: string) => [
    keyAlias(input.orgId, projectId),
    ...litellmKeyedRuntimes(catalog).map((runtime) => keyAlias(input.orgId, projectId, runtime)),
  ];
  const done: string[] = [];
  for (const project of input.projects) {
    for (const alias of aliases(project.projectId)) {
      const keys = await litellm.listKeysByAlias(alias);
      // An alias with no key behind it is a runtime this org has never minted for: the backfill
      // (scripts/fixes/t36-harness-keys.sh) creates it, and this pass must not fail because it is
      // absent yet. It is also not a grant, so it is not counted — live on 2026-12-07 a wire
      // reported seven grants where the proxy held one key.
      if (keys.length === 0) continue;
      for (const key of keys) await litellm.updateKeyModels(key, models);
      done.push(alias);
    }
  }
  return done;
}

/** The release's document with only the model names moved, and nothing else.
 *
 * BYOK changes which name a ModelConfig asks LiteLLM for — the endpoint, the tenant virtual key
 * and every egress grant stay exactly as they are. Selecting the `model` field out of the
 * rendered document, instead of replacing entries or the whole document, is what guarantees a
 * canary image an operator re-pinned, a destination they added by hand, or a catalog row the
 * tenant never provisioned cannot be reverted by a credential paste.
 */
export function mergeByokModels(
  current: Record<string, unknown>,
  rendered: Record<string, unknown>,
): Record<string, unknown> {
  const entries = (values: Record<string, unknown>) =>
    Array.isArray(values.models) ? (values.models as { name: string; model?: unknown }[]) : [];
  const next = new Map(entries(rendered).map((e) => [e.name, e.model]));
  return {
    ...current,
    models: entries(current).map((entry) => {
      const model = next.get(entry.name);
      return model === undefined || model === entry.model ? entry : { ...entry, model };
    }),
  };
}

export type ByokOutcome = 'wired' | 'skipped' | 'unowned' | 'failed';

export interface ByokResult {
  outcome: ByokOutcome;
  detail: string;
  source?: ByokSource;
  releases?: string[];
  grants?: string[];
}

const firstLine = (err: unknown) => {
  const text = err instanceof Error ? err.message : String(err);
  return (text.split('\n')[0] ?? text).slice(0, 300);
};

// OpenRouter inference keys are `sk-or-v1-…`. The proxy stores any string as a credential, so a
// value pasted from the wrong console used to be accepted here and fail hundreds of turns later as
// an upstream authentication error; two tenants came to hold a `pt-…` string in this field that
// way. Shape is all this checks — the account behind a well-formed key is not verified until a
// turn dials it.
const isOpenRouterKeyValue = (value: string) => /^sk-or-[a-z0-9-]{16,}$/i.test(value);
// Only the first segment of the value is ever named: `pt-…` says "that is a LiteLLM proxy key"
// and `sk-…` says "an OpenRouter-shaped value", which is everything the operator needs. Nothing
// past the first hyphen is entropy-free, so nothing past it is printed.
const keyFamily = (value: string) => `${value.match(/^[a-z]+/i)?.[0] ?? 'unrecognized'}-…`;

/**
 * Wire one org end to end: key into the store, prefix routed, project keys granted, releases
 * renamed. Best-effort by construction — it returns a reason rather than throwing, because the
 * caller has already accepted a key the owner legitimately owns and a step that cannot run must
 * not read as a rejected credential.
 *
 * `skipped` is this deployment having nothing to wire (no catalog row this org dials by a
 * prefixed name, nobody pasted a key and no management key exists to mint one, or a pasted value
 * that is not an OpenRouter key at all). `unowned` is the proxy state
 * being right while the cluster objects are not this org's derivation. `failed` carries which
 * half did not happen, because a credential that is stored but ungranted needs a different fix
 * than one that was never accepted.
 */
export async function wireOpenRouter(input: {
  orgId: string;
  orgName: string;
  orgSlug: string;
  dedicatedPool: boolean;
  /** orgs.agent_ids — a restriction on the deployment catalog, exactly as onboarding reads it. */
  agentIds?: readonly string[];
  projects: readonly ByokProject[];
  pastedKey?: string;
  settings?: ByokSettings;
}): Promise<ByokResult> {
  const settings = input.settings ?? byokSettings();
  const catalog = selectCatalog(settings.modelCatalog, input.agentIds ?? []);
  const models = byokPrefixedModels(catalog);
  if (models.length === 0) {
    return { outcome: 'skipped', detail: 'no catalog row this org dials by a prefixed name, so there is nothing to route' };
  }
  if (input.pastedKey && !isOpenRouterKeyValue(input.pastedKey)) {
    return {
      outcome: 'skipped',
      detail: `the pasted value is not an OpenRouter key (${keyFamily(input.pastedKey)}): paste the vendor key from openrouter.ai/settings/keys, not a LiteLLM or platform value`,
    };
  }
  if (input.projects.length === 0) {
    return { outcome: 'unowned', detail: 'this org has no project, so it has no tenant release or virtual key to wire' };
  }
  if (!input.pastedKey && !(await hasManagementKey())) {
    return {
      outcome: 'skipped',
      detail:
        `no key was pasted and secret/${config.openRouterManagementSecretName} in "${config.platformSecretNamespace}" ` +
        `holds no ${config.openRouterManagementSecretKey}, so a workspace key cannot be minted`,
    };
  }

  let source: ByokSource;
  let credential: string;
  let dir: string;
  try {
    ({ source, credential, dir } = await ensureOpenRouterCredential({
      orgId: input.orgId,
      orgName: input.orgName,
      models,
      pastedKey: input.pastedKey,
    }));
  } catch (err) {
    return { outcome: 'failed', detail: `the proxy refused the credential or its rows: ${firstLine(err)}` };
  }
  // Read the proxy back before claiming anything; every step here is idempotent, so an operator
  // can re-run an org whose last attempt died between two calls.
  if (!(await isOpenRouterWired(input.orgId))) {
    return { outcome: 'failed', detail: `credential "${credential}" was accepted but no deployment under "${dir}" resolves to it` };
  }

  let grants: string[];
  try {
    grants = await grantOpenRouterPrefix({ orgId: input.orgId, projects: input.projects, catalog });
  } catch (err) {
    return { outcome: 'failed', detail: `credential "${credential}" is stored but the org keys were not granted: ${firstLine(err)}` };
  }

  const releases: string[] = [];
  for (const project of input.projects) {
    const naming = tenantNaming({
      orgId: input.orgId,
      orgSlug: input.orgSlug,
      dedicatedPool: input.dedicatedPool,
      projectSlug: project.projectSlug,
      agentNamespace: project.agentNamespace,
    });
    let current: Record<string, unknown>;
    try {
      current = await helmGetValues(naming.release, naming.namespace);
    } catch {
      continue;
    }
    const rendered = buildTenantValues({
      orgId: input.orgId,
      naming,
      projectId: project.projectId,
      catalog,
      cfg: { ...settings.cfg, openRouterByok: true },
    }) as unknown as Record<string, unknown>;
    // Names must agree with the release before anything mutates: a disagreement means this org's
    // rows now derive a different tenant than the installed one, and upgrading with these values
    // would write one org's objects under another's decorations.
    if (rendered.namespace !== current.namespace) continue;
    const merged = mergeByokModels(current, rendered);
    if (JSON.stringify(merged.models) !== JSON.stringify(current.models ?? [])) {
      try {
        await helmUpgradeInstall({ release: naming.release, chart: settings.chart, namespace: naming.namespace, values: merged });
      } catch (err) {
        // helm renders before it applies, so a refusal ends here with the release exactly as it
        // was: the document never reaches the cluster half-built.
        return {
          outcome: 'failed',
          detail: `credential "${credential}" is wired but release "${naming.release}" refused the renamed document: ${firstLine(err)}`,
          source,
          grants,
        };
      }
    }
    releases.push(naming.release);
  }
  if (releases.length === 0) {
    return {
      outcome: 'unowned',
      detail: `credential "${credential}" is wired, but no helm release of this org matches the names its org and project rows derive`,
      source,
      grants,
    };
  }
  return {
    outcome: 'wired',
    detail: `${source} credential "${credential}" routed through ${models.length} deployment row(s) under "${dir}"`,
    source,
    releases,
    grants,
  };
}

/**
 * Retire one org's wiring, in the reverse order of `ensureOpenRouterCredential`.
 *
 * Each half is independently tolerant of being already gone, because offboarding resumes at the
 * first step that did not report done. Revocation is by key hash and workspace id, which is what
 * the credential's `credential_info` carries: without them the only way to retire an org's access
 * is the OpenRouter dashboard.
 *
 * The deployment half deletes by id and then looks again rather than deleting once per row: live
 * on 1.108.14 a single `/model/delete` cleared every sibling row under the prefix and answered 400
 * for the rest, and the router reload behind each call takes tens of seconds. A second pass runs
 * only if rows survived the first, and its failures are what become notes.
 */
export async function unwireOpenRouter(orgId: string): Promise<{ removed: string[]; notes: string[] }> {
  const notes: string[] = [];
  const dir = byokModelDir(orgId);
  const name = byokCredentialName(orgId);
  // `seen` is the org's row set on entry, `left` the rows this run could not get rid of. What
  // `removed` reports is the difference between them — not the calls that returned 200 — because
  // live on 1.108.14 one delete clears the whole prefix family and the calls that raced it answer
  // 400 for rows that are already gone. The listing is the only honest witness.
  const seen = await litellm.byokDeployments(dir).catch(() => [] as ByokDeployment[]);
  let left = new Map(seen.map((row) => [row.name, row]));

  for (let pass = 0; pass < 2 && left.size > 0; pass++) {
    for (const [rowName, row] of left) {
      if (row.id === undefined) {
        notes.push(`deployment "${rowName}" carries no model_info.id, so it cannot be deleted by id`);
        continue;
      }
      await litellm.deleteModel(row.id).catch(() => undefined);
    }
    const again = await litellm.byokDeployments(dir).catch(() => [] as ByokDeployment[]);
    left = new Map(again.filter((row) => left.has(row.name)).map((row) => [row.name, row]));
  }
  for (const rowName of left.keys()) notes.push(`deployment "${rowName}" is still routed after two delete passes`);
  const removed = seen.filter((row) => !left.has(row.name)).map((row) => `deployment ${row.name}`);

  const info = (await litellm.credentialInfo(name).catch(() => undefined)) as KeyProvenance | undefined;
  if (info?.openrouter_key_hash) {
    await openrouter.revokeKey(info.openrouter_key_hash).then(() => removed.push('openrouter key')).catch((err) => notes.push(firstLine(err)));
  }
  if (info?.openrouter_workspace_id) {
    await openrouter.deleteWorkspace(info.openrouter_workspace_id).then(() => removed.push('openrouter workspace')).catch((err) => notes.push(firstLine(err)));
  }
  // The credential row is deleted when this org provably had one: provenance on it, a row this run
  // removed, or the store still answering for the name. Absence is not a failure to report.
  if (info !== undefined || removed.length > 0 || (await litellm.credentialExists(name).catch(() => false))) {
    await litellm.credentialDelete(name).then(() => removed.push(`credential ${name}`)).catch((err) => notes.push(firstLine(err)));
  }
  return { removed, notes };
}
