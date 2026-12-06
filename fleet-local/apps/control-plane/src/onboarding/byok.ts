// Per-tenant OpenRouter BYOK, resolved INSIDE LiteLLM.
//
// The org's own key becomes one row in the proxy's credential store plus one wildcard
// deployment named `<orgToken>/openrouter/*`. A tenant whose key is wired asks LiteLLM for that
// prefixed model name (tenant-values.ts `byokRow`), and `PatternMatchRouter.route()` — anchored
// with `re.match` — guarantees the platform's `openrouter/*` never sees the request and no other
// org's deployment can either. `set_deployment_model_name` strips the prefix before the upstream
// call, so the vendor sees `openrouter/<author>/<model>` and nothing knows the org exists.
//
// Every shape that could have done this was probed live on 2026-12-06 against 1.108.14
// (deploy/litellm/scripts/byok-probe.py); the ones that are not here failed for a reason worth
// keeping:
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
// So the credential's blast radius is one DB row naming one key for one org prefix, and the
// rotation path is the same one place: re-PUT the credential and every deployment reference
// follows.
import { config } from '../config.ts';
import { litellm } from '../clients/litellm.ts';
import { openrouter, type KeyProvenance } from '../clients/openrouter.ts';
import { secretValue } from '../clients/k8s.ts';
import { helmGetValues, helmUpgradeInstall } from '../clients/k8s.ts';
import { tenantNaming } from '../tenant-naming.ts';
import { buildTenantValues, type TenantValuesConfig } from './tenant-values.ts';
import { byokCredentialName, byokKeyGrants, byokModelPrefix, byokWorkspaceSlug, keyAlias } from './names.ts';
import { isLiteLlmOpenRouterAlias, litellmKeyedRuntimes, selectCatalog, type ModelCatalogEntry } from '@fleet-local/shared';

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
      qoderBearerOrigins: config.qoderBearerOrigins,
      qoderGrantOrigins: config.qoderGrantOrigins,
      qoderModelBaseUrl: config.qoderModelBaseUrl,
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

const hasOpenRouterRow = (catalog: readonly { model: string }[]) =>
  catalog.some((m) => isLiteLlmOpenRouterAlias(m.model));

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

// Both halves are required: a deployment naming a deleted credential resolves to a route that
// cannot authenticate, and a credential with no deployment leaves the prefixed model name
// unmatched. Neither is "wired", and neither is worth a tenant discovering mid-turn.
export async function isOpenRouterWired(orgId: string): Promise<boolean> {
  const deployment = await litellm.byokDeployment(byokModelPrefix(orgId)).catch(() => undefined);
  if (!deployment?.credential) return false;
  return litellm.credentialExists(deployment.credential).catch(() => false);
}

// Read back from the proxy rather than from anything this app remembers: the credential store is
// the only place the fact lives. `credential_info` is returned verbatim on the read path (only
// the value is masked) and is admin-only, which is what makes it a legal home for provenance.
export async function byokStatus(input: {
  orgId: string;
  catalog?: readonly { model: string }[];
}): Promise<ByokStatus> {
  const mintable = await hasManagementKey();
  const prefix = byokModelPrefix(input.orgId);
  const deployment = await litellm.byokDeployment(prefix).catch(() => undefined);
  if (!deployment?.credential) {
    return {
      source: 'none',
      wired: false,
      mintable,
      detail: mintable
        ? 'no key is wired: the org can paste its own or have a workspace key minted for it'
        : 'no key is wired, and this deployment cannot mint one (no OpenRouter management key)',
    };
  }
  const info = await litellm.credentialInfo(deployment.credential).catch(() => undefined);
  const exists = await litellm.credentialExists(deployment.credential).catch(() => false);
  if (!exists) {
    return { source: 'none', wired: false, mintable, detail: `deployment "${prefix}" names a credential that no longer exists` };
  }
  return {
    source: info?.openrouter_workspace_id ? 'workspace' : 'pasted',
    wired: true,
    mintable,
    detail: `routed through "${prefix}" (credential "${deployment.credential}")`,
  };
}

/**
 * Put the org's key in the proxy's credential store and make its prefix resolve to it.
 *
 * Credential first, then the deployment that names it. Reversed, a row the router holds with a
 * dangling credential reference is a deployment every call fails on, and the proxy offers no way
 * to repoint a deployment's credential other than deleting and re-adding it.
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
  pastedKey?: string;
}): Promise<{ source: ByokSource; credential: string; prefix: string }> {
  const credential = byokCredentialName(input.orgId);
  const prefix = byokModelPrefix(input.orgId);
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

  const existing = await litellm.byokDeployment(prefix);
  if (!existing) {
    await litellm.newByokDeployment(prefix, credential);
  } else if (existing.credential !== credential) {
    // The proxy has no endpoint that repoints a deployment's credential, so a row that names
    // another one is replaced rather than left to route somewhere else.
    if (existing.id) await litellm.deleteModel(existing.id);
    await litellm.newByokDeployment(prefix, credential);
  }
  return { credential, prefix, source };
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
      for (const key of await litellm.listKeysByAlias(alias)) await litellm.updateKeyModels(key, models);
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

/**
 * Wire one org end to end: key into the store, prefix routed, project keys granted, releases
 * renamed. Best-effort by construction — it returns a reason rather than throwing, because the
 * caller has already accepted a key the owner legitimately owns and a step that cannot run must
 * not read as a rejected credential.
 *
 * `skipped` is this deployment having nothing to wire (no `openrouter/*` row in the catalog, or
 * nobody pasted a key and no management key exists to mint one). `unowned` is the proxy state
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
  if (!hasOpenRouterRow(catalog)) {
    return { outcome: 'skipped', detail: 'no openrouter/* row in this org catalog, so there is nothing to route' };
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
  try {
    ({ source, credential } = await ensureOpenRouterCredential({
      orgId: input.orgId,
      orgName: input.orgName,
      pastedKey: input.pastedKey,
    }));
  } catch (err) {
    return { outcome: 'failed', detail: `the proxy refused the credential: ${firstLine(err)}` };
  }
  // Read the proxy back before claiming anything; every step here is idempotent, so an operator
  // can re-run an org whose last attempt died between two calls.
  if (!(await isOpenRouterWired(input.orgId))) {
    return { outcome: 'failed', detail: `credential "${credential}" was accepted but the org prefix does not resolve to it` };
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
  return { outcome: 'wired', detail: `${source} credential "${credential}" routed as "${byokModelPrefix(input.orgId)}"`, source, releases, grants };
}

/**
 * Retire one org's wiring, in the reverse order of `ensureOpenRouterCredential`.
 *
 * Each half is independently tolerant of being already gone, because offboarding resumes at the
 * first step that did not report done. Revocation is by key hash and workspace id, which is what
 * the credential's `credential_info` carries: without them the only way to retire an org's access
 * is the OpenRouter dashboard.
 */
export async function unwireOpenRouter(orgId: string): Promise<{ removed: string[]; notes: string[] }> {
  const removed: string[] = [];
  const notes: string[] = [];
  const prefix = byokModelPrefix(orgId);
  const deployment = await litellm.byokDeployment(prefix).catch(() => undefined);
  if (deployment?.id) {
    await litellm.deleteModel(deployment.id).then(() => removed.push(`deployment ${prefix}`)).catch((err) => notes.push(firstLine(err)));
  }
  const name = byokCredentialName(orgId);
  const info = (await litellm.credentialInfo(name).catch(() => undefined)) as KeyProvenance | undefined;
  if (info?.openrouter_key_hash) {
    await openrouter.revokeKey(info.openrouter_key_hash).then(() => removed.push('openrouter key')).catch((err) => notes.push(firstLine(err)));
  }
  if (info?.openrouter_workspace_id) {
    await openrouter.deleteWorkspace(info.openrouter_workspace_id).then(() => removed.push('openrouter workspace')).catch((err) => notes.push(firstLine(err)));
  }
  if (info !== undefined || deployment?.credential) {
    await litellm.credentialDelete(name).then(() => removed.push(`credential ${name}`)).catch((err) => notes.push(firstLine(err)));
  }
  return { removed, notes };
}
