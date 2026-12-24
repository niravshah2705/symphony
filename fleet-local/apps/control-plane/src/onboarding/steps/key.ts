import { config } from '../../config.ts';
import { litellm } from '../../clients/litellm.ts';
import { applyManifest, getJson, patchSecret } from '../../clients/k8s.ts';
import { byokKeyGrants, keyAlias, litellmMcpGrant, litellmSecretKey, litellmHarnessKey } from '../names.ts';
import { tenantNaming } from '../../tenant-naming.ts';
import { litellmKeyedRuntimes } from '@fleet-local/shared';
import type { StepExecutor } from '../machine.ts';

// Diagram 8: team-scoped LiteLLM virtual keys, persisted ONLY as k8s Secret keys in
// the org namespace (never in the DB result). One key per (project, harness runtime),
// each minted with metadata.fleet_harness so the billing callback can attribute every
// ai.usage row to the runtime that spent it — the key metadata outranks request
// headers in fleet_identity.py, which is what makes attribution work on legs that
// cannot stamp headers (upstream claude/codex images, BYO egress substitution).
// The bare `key` stays minted for back-compat (t26/t32 and hand-written values
// reference it) but carries no fleet_harness. Idempotent: an existing Secret key is
// reused verbatim, so a retry never mints a second key.
//
// This Secret is also the Qoder credential store, under two keys with two
// lifetimes: the operator seeds the org's long-lived personal access token under
// config.qoderPatSecretKey (scripts/fixes/t32-qoder-harness.sh, with QODER_TOKEN),
// and the control plane mints the derived 24h job token into config.qoderApiKeyEnv,
// which is the key the qoder EgressPolicy substitutes. A tenant with no PAT of its own
// is not stranded: credentials/qoderTokens.ts exchanges the platform-wide default
// (config.qoderDefaultPatSecretName in config.platformSecretNamespace) into this Secret's
// job-token key and records `fleet.local/qoder-pat-source: platform` beside it — the
// default itself never lands here, so it keeps one home and one rotation path. Only when
// neither PAT exists does the mint skip, and the qoder agent then boots and fails its
// first turn until someone seeds one. Never write a LiteLLM value under either name: the
// qoder agent does not dial LiteLLM.

export interface HarnessKeysInput {
  orgId: string;
  projectId: string;
  namespace: string;
  secretName: string;
  runtimes: readonly string[];
  budget: { max_budget: number; budget_duration: string };
  models: string[];
  /**
   * The gateway MCP grant per runtime (ARC-74 D), from names.ts
   * `litellmMcpGrant(catalog, runtime, ctx.config?.pluginIds)` — narrowed by the plugin selection as well as
   * by the rows, so a declined server is unreachable through the key and not only absent from the
   * render. A runtime absent from the record — or a record absent entirely — mints exactly the key it
   * minted before this field existed, which is what makes this mergeable before any tenant opts in.
   *
   * It is per RUNTIME because that is the granularity keys exist at, while the opt-in is per agent:
   * two claude rows in one catalog share `key-claude`, so the grant is their union. That is not a
   * wider capability than the agents have — the grant decides what the proxy will enumerate for that
   * key, and an agent can only call tools of the servers its own AgentTemplate binds. Narrowing
   * further would mean one key per agent, i.e. a new Secret-key family and every harness env that
   * reads it.
   */
  mcpGrants?: Record<string, readonly string[]>;
  existingData?: Record<string, string>;
  secretExists: boolean;
}

export interface HarnessKeysResult {
  created: string[];
  secretKeys: Record<string, string>;
}

// Mints every missing per-runtime key and merge-patches them into the Secret. Exported
// so scripts/fixes/t36-harness-keys.sh runs the same code in-pod for live tenants
// (mirroring t26's ensureTenantGuardToken), and keyed on Secret-key absence so a
// partially-failed run converges on re-run.
export async function ensureHarnessKeys(input: HarnessKeysInput): Promise<HarnessKeysResult> {
  const data: Record<string, string> = {};
  const created: string[] = [];
  const secretKeys: Record<string, string> = {};

  for (const runtime of input.runtimes) {
    const keyName = litellmHarnessKey(runtime);
    secretKeys[runtime] = keyName;
    if (input.existingData?.[keyName]) continue;
    const servers = input.mcpGrants?.[runtime] ?? [];
    const generated = await litellm.generateKey({
      key_alias: keyAlias(input.orgId, input.projectId, runtime),
      team_id: input.projectId,
      models: input.models,
      max_budget: input.budget.max_budget,
      budget_duration: input.budget.budget_duration,
      metadata: { fleet_org: input.orgId, fleet_project: input.projectId, fleet_harness: runtime },
      // Omitted entirely when the runtime has no opted-in row, so the mint body is byte-identical to
      // the one this step sent before the gateway fronted MCP.
      ...(servers.length > 0
        ? { object_permission: { mcp_servers: [...servers], mcp_tool_search_enabled: true } }
        : {}),
    });
    // A mint that returns no key, or a Secret whose data key later renders into a
    // secretRef, would break the agent at boot instead of at billing time — so both
    // are enforced here. (The metadata payload itself is what fleet_identity reads;
    // it is passed above and LiteLLM echoes it back on /key/info for the read-back.)
    if (!generated.key) throw new Error(`key step: /key/generate returned no key for ${keyName}`);
    // When LiteLLM echoes the metadata back, a dropped fleet_harness is the whole point
    // of this mint failing — surface it here, not months later in a billing gap. (Older
    // LiteLLM versions omit the field from the response; t36's read-back covers those.)
    if (generated.metadata && generated.metadata.fleet_harness !== runtime) {
      throw new Error(`key step: minted ${keyName} echoes metadata without fleet_harness=${runtime} — attribution would silently fail`);
    }
    data[keyName] = Buffer.from(generated.key).toString('base64');
    created.push(keyName);
  }

  // patchSecret merge-patches: applyManifest would silently delete every data key the
  // manifest does not list (MEMORY_GUARD_TOKEN, QODER_*), which is why the create and
  // the update paths are separate here.
  if (created.length > 0) {
    if (input.secretExists) {
      await patchSecret(input.secretName, input.namespace, { data });
    } else {
      await applyManifest(secretManifest(input.secretName, input.namespace, input.orgId, input.projectId, data));
    }
  }
  return { created, secretKeys };
}

export function secretManifest(name: string, namespace: string, orgId: string, projectId: string, data: Record<string, string>): string {
  return (
    `apiVersion: v1\nkind: Secret\nmetadata:\n  name: ${name}\n  namespace: ${namespace}\n` +
    // The org-id label is the credential inventory: credentials/qoderTokens.ts discovers
    // which tenants to rotate through it, by label rather than by name. Renaming the
    // Secret must not drop it, or PAT rotation silently skips every org.
    `  labels:\n    fleet.local/org-id: ${orgId}\n    fleet.local/project-id: ${projectId}\n` +
    `type: Opaque\ndata:\n` +
    Object.entries(data)
      .map(([k, v]) => `  ${k}: ${v}\n`)
      .join('')
  );
}

export const keyStep: StepExecutor = async (ctx) => {
  const projectId = ctx.results.project?.projectId as string | undefined;
  const projectSlug = (ctx.results.project?.slug as string | undefined) ?? 'default';
  if (!projectId) throw new Error('key step: project result missing');

  const n = tenantNaming({ orgId: ctx.orgId, orgSlug: ctx.orgSlug, dedicatedPool: ctx.dedicatedPool, projectSlug });
  // The deployment catalog, not the org catalog: enabling a row later must not need a
  // re-mint, and a runtime the org never dials just leaves an unused key in the Secret.
  const runtimes = litellmKeyedRuntimes(config.modelCatalog);

  const existing = await getJson<{ data?: Record<string, string> }>('secret', n.secret, n.namespace);
  const data: Record<string, string> = { ...(existing?.data ?? {}) };

  // Legacy back-compat: keep minting the bare `key` when absent (t26 step 1, t32's
  // $TOKENKEY check, hand-written values). No fleet_harness metadata — it belongs to
  // no single runtime.
  if (!data[litellmSecretKey]) {
    // No runtime to scope the MCP grant by, so this key gets the catalog's whole set — the same
    // reasoning as its unscoped `fleet_harness`-less metadata above.
    const servers = litellmMcpGrant(config.modelCatalog, undefined, ctx.config?.pluginIds);
    const generated = await litellm.generateKey({
      key_alias: keyAlias(ctx.orgId, projectId),
      team_id: projectId,
      // The catalog plus the org's own OpenRouter pattern (see ensureHarnessKeys below):
      // byokKeyGrants adds the pattern only when the catalog carries an openrouter row, so
      // an org on a vendor-alias catalog gets exactly the list it got before BYOK existed.
      models: byokKeyGrants(ctx.orgId, config.modelCatalog),
      max_budget: config.defaultProjectBudgetCredits,
      budget_duration: config.budgetDuration,
      metadata: { fleet_org: ctx.orgId, fleet_project: projectId },
      ...(servers.length > 0 ? { object_permission: { mcp_servers: [...servers], mcp_tool_search_enabled: true } } : {}),
    });
    data[litellmSecretKey] = Buffer.from(generated.key).toString('base64');
    // Create only when absent: applyManifest over an existing Secret drops every
    // data key the manifest omits (MEMORY_GUARD_TOKEN, QODER_*), so the update goes
    // through the merge patch.
    if (existing) {
      await patchSecret(n.secret, n.namespace, { data: { [litellmSecretKey]: data[litellmSecretKey] } });
    } else {
      await applyManifest(secretManifest(n.secret, n.namespace, ctx.orgId, projectId, data));
    }
  }

  // No namespace is created here: the preceding namespace step either provisioned it
  // (legacy/dedicated) or verified the cluster-owned one (shared). Applying a bare
  // `{metadata:{name}}` Namespace over an existing one drops its labels through the
  // three-way merge, which in shared mode would strip ate.dev/api-access from a
  // namespace this org does not own.
  const { created, secretKeys } = await ensureHarnessKeys({
    orgId: ctx.orgId,
    projectId,
    namespace: n.namespace,
    secretName: n.secret,
    runtimes,
    budget: { max_budget: config.defaultProjectBudgetCredits, budget_duration: config.budgetDuration },
    // Every key this tenant authenticates with carries the org's own OpenRouter pattern, not
    // just the bare wildcard: grants are matched against the model a request ASKS FOR, so a
    // per-runtime key without `<orgToken>/openrouter/*` cannot reach the deployment holding the
    // org's key — onboarding would mint an agent that fails its first turn as a model error.
    models: byokKeyGrants(ctx.orgId, config.modelCatalog),
    // Per-agent opt-in, projected onto the runtime each key belongs to (see HarnessKeysInput.mcpGrants
    // for why the union is the honest granularity here).
    mcpGrants: Object.fromEntries(runtimes.map((runtime) => [runtime, litellmMcpGrant(config.modelCatalog, runtime, ctx.config?.pluginIds)])),
    existingData: data,
    secretExists: true, // the branch above guarantees it
  });
  for (const runtime of runtimes) {
    if (!data[litellmHarnessKey(runtime)] && !created.includes(litellmHarnessKey(runtime))) {
      throw new Error(`key step: ${litellmHarnessKey(runtime)} missing after mint — rendered secretRefs would strand the ${runtime} agent not-Ready`);
    }
  }

  return {
    secretName: n.secret,
    secretKey: litellmSecretKey,
    secretKeys,
    keyNames: Object.values(secretKeys),
    namespace: n.namespace,
    projectId,
    keyAlias: keyAlias(ctx.orgId, projectId),
  };
};
