// Mid-life credential rewire: put a key the owner just pasted onto the model call path.
//
// Storing an OpenRouter key in the tenant Secret routes nothing by itself — the only reader
// is the EgressPolicy that substitutes it at the gateway, and that object exists only after a
// render with the flip on. steps/workflow.ts reads the Secret before it renders, so a tenant
// onboarded after the paste is wired; a tenant that already exists needs one more render,
// which is what this module performs without asking the owner to run a script.
//
// The blast radius is the flip and nothing else. The release's own values are read back and
// only the objects whose model endpoint actually moves are rewritten, plus the one
// EgressPolicy the rewritten Agents bind: a BYOK paste must not revert a destination an
// operator added by hand, re-stamp a Harness image an operator re-pinned to canary a new
// runtime build (the lesson scripts/fixes/t26-tenant-model-catalog.sh records), or provision a
// catalog row the tenant has never run. Everything else in the document survives verbatim.
import { config } from '../config.ts';
import { helmGetValues, helmUpgradeInstall, secretHasKey } from '../clients/k8s.ts';
import { tenantNaming } from '../tenant-naming.ts';
import { buildTenantValues, OPENROUTER_EGRESS, type TenantValuesConfig } from './tenant-values.ts';
import { selectCatalog, type ModelCatalogEntry } from '@fleet-local/shared';

export interface RewireProject {
  projectId: string;
  projectSlug: string;
  /** projects.agent_namespace — the belt that keeps a legacy tenant on its existing names. */
  agentNamespace?: string | null;
}

/** The deployment facts a rewire reads. A parameter rather than `config` so a test can drive
 *  the flip on and off without mutating a module another test is using. */
export interface RewireSettings {
  chart: string;
  modelCatalog: readonly ModelCatalogEntry[];
  cfg: Omit<TenantValuesConfig, 'tenantOpenRouterKey'>;
}

export type RewireOutcome =
  | { status: 'wired' }
  | { status: 'skipped'; reason: string }
  | { status: 'unowned'; reason: string }
  | { status: 'failed'; reason: string };

interface ValuesEntry {
  name: string;
  [key: string]: unknown;
}

const list = (values: Record<string, unknown>, key: string): ValuesEntry[] =>
  Array.isArray(values[key]) ? (values[key] as ValuesEntry[]) : [];
const envOf = (entry: ValuesEntry): ValuesEntry[] => (Array.isArray(entry.env) ? (entry.env as ValuesEntry[]) : []);
const egressOf = (entry: ValuesEntry): string[] => (Array.isArray(entry.egress) ? (entry.egress as string[]) : []);

export function rewireSettings(): RewireSettings {
  return {
    chart: config.tenantChartPath,
    modelCatalog: config.modelCatalog,
    cfg: {
      snapshotRoot: config.snapshotRoot,
      litellmUrl: config.litellmUrl,
      openRouterModelBaseUrl: config.openRouterModelBaseUrl,
      openRouterApiKeyEnv: config.openrouterCredentialSecretKey,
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

// Which entries the render moved, read out of the rendered document rather than re-derived
// here: tenant-values.ts owns the flip rule, and a second copy of it in this file is how a
// rewire and an onboarding come to disagree about who dials what.
const isRewired = (key: string, entry: ValuesEntry, modelBaseUrl: string) =>
  key === 'agents'
    ? egressOf(entry).includes(OPENROUTER_EGRESS)
    : key === 'models'
      ? entry.baseUrl === modelBaseUrl
      : envOf(entry).some((e) => e.value === modelBaseUrl);

/**
 * Re-render one org's tenant release with its own OpenRouter credential on the call path.
 * Best-effort by construction: every failure returns a reason rather than throwing, because
 * the caller has already stored a key the owner legitimately owns, and a render that cannot
 * run must not read as a rejected credential.
 */
export async function rewireTenantOpenRouter(input: {
  orgId: string;
  orgSlug: string;
  dedicatedPool: boolean;
  /** orgs.agent_ids — a restriction on the deployment catalog, exactly as onboarding reads it. */
  agentIds?: readonly string[];
  projects: readonly RewireProject[];
  settings?: RewireSettings;
}): Promise<RewireOutcome> {
  const settings = input.settings ?? rewireSettings();
  const { openRouterModelBaseUrl: modelBaseUrl, openRouterApiKeyEnv: apiKeyEnv } = settings.cfg;
  if (modelBaseUrl === '') {
    return { status: 'skipped', reason: 'OPENROUTER_MODEL_BASE_URL is unset, so this deployment dials every openrouter/* row through the tenant LiteLLM' };
  }
  if (input.projects.length === 0) {
    return { status: 'unowned', reason: 'this org has no project, so it has no tenant release to rewire' };
  }
  const catalog = selectCatalog(settings.modelCatalog, input.agentIds ?? []);
  let last: RewireOutcome = { status: 'unowned', reason: 'no helm release of this org matches the names its org and project rows derive' };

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
    // The Secret the RELEASE references is the one a policy will read, which is not
    // necessarily the one this iteration derives (a legacy org has one Secret per project).
    const litellm = (current.litellm ?? {}) as Record<string, unknown>;
    const secretName = typeof litellm.apiKeySecret === 'string' ? litellm.apiKeySecret : '';
    if (secretName === '') {
      last = { status: 'unowned', reason: `release "${naming.release}" names no LiteLLM Secret` };
      continue;
    }
    if (!(await secretHasKey(secretName, naming.namespace, apiKeyEnv))) {
      last = { status: 'skipped', reason: `Secret "${secretName}" in "${naming.namespace}" does not hold ${apiKeyEnv}` };
      continue;
    }
    const rendered = buildTenantValues({
      orgId: input.orgId,
      naming,
      projectId: project.projectId,
      catalog,
      cfg: { ...settings.cfg, tenantOpenRouterKey: true },
    }) as unknown as Record<string, unknown>;
    // Names must agree with the release before anything mutates: a disagreement means this
    // org's rows now derive a different tenant than the installed one, and upgrading with
    // these values would write one org's objects under another's decorations.
    if (rendered.namespace !== current.namespace || (rendered.litellm as Record<string, unknown>)?.apiKeySecret !== secretName) {
      last = {
        status: 'unowned',
        reason: `release "${naming.release}" is namespace "${String(current.namespace)}" / Secret "${secretName}", not "${String(rendered.namespace)}" / "${String((rendered.litellm as Record<string, unknown>)?.apiKeySecret)}" as this org derives`,
      };
      continue;
    }
    const merged = mergeRewired(current, rendered, modelBaseUrl);
    const bound = new Set(list(merged, 'agents').flatMap(egressOf));
    if (!bound.has(OPENROUTER_EGRESS)) {
      last = {
        status: 'unowned',
        reason: `release "${naming.release}" runs no BYO agent that can dial openrouter.ai, so nothing in this tenant can read the key yet`,
      };
      continue;
    }
    try {
      await helmUpgradeInstall({
        release: naming.release,
        chart: settings.chart,
        namespace: naming.namespace,
        values: merged,
      });
    } catch (err) {
      // helm renders before it applies, so a chart-referential refusal ends here with the
      // release exactly as it was — the document never reaches the cluster half-built.
      return { status: 'failed', reason: `the chart refused the rewired document: ${message(err)}` };
    }
    return { status: 'wired' };
  }
  return last;
}

/** The release's document with the flipped objects replaced in place and everything else kept. */
function mergeRewired(current: Record<string, unknown>, rendered: Record<string, unknown>, modelBaseUrl: string): Record<string, unknown> {
  const rewrite = (key: string): ValuesEntry[] =>
    list(current, key).map((entry) => {
      const next = list(rendered, key).find((e) => e.name === entry.name);
      if (!next || !isRewired(key, next, modelBaseUrl)) return entry;
      // Rewire the env, never the digest: a canary re-pin lives in this document's image.
      return key === 'harnesses' && typeof entry.image === 'string' ? { ...next, image: entry.image } : next;
    });
  const agents = rewrite('agents');
  const bound = new Set(agents.flatMap(egressOf));
  const egress = rewrite('egress');
  // A policy the rewritten Agents bind but the release never had is added; one no Agent binds
  // any longer is dropped. Both halves are the chart's own referential rule, and the second is
  // the point: a credential grant with no caller is surface, not capability.
  const added = list(rendered, 'egress').filter((e) => bound.has(e.name) && !egress.some((p) => p.name === e.name));
  return {
    ...current,
    models: rewrite('models'),
    harnesses: rewrite('harnesses'),
    agents,
    egress: [...egress, ...added].filter((e) => bound.has(e.name)),
  };
}

const message = (err: unknown) => {
  const text = err instanceof Error ? err.message : String(err);
  return (text.split('\n')[0] ?? text).slice(0, 300);
};
