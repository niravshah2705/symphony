import { config } from '../../config.ts';
import { litellm } from '../../clients/litellm.ts';
import { applyManifest, getJson } from '../../clients/k8s.ts';
import { byokKeyGrants, keyAlias, litellmSecretKey } from '../names.ts';
import { tenantNaming } from '../../tenant-naming.ts';
import type { StepExecutor } from '../machine.ts';

// Diagram 8: a team-scoped LiteLLM virtual key, persisted ONLY as a k8s Secret in
// the org namespace (never in the DB result). Idempotent: an existing Secret is
// reused verbatim, so a retry never mints a second key.
//
// This Secret is also the Qoder credential store, under two keys with two
// lifetimes: the operator seeds the org's long-lived personal access token under
// config.qoderPatSecretKey (scripts/fixes/t32-qoder-harness.sh, with QODER_TOKEN),
// and the control plane mints the derived 24h job token into config.qoderApiKeyEnv,
// which is the key the qoder EgressPolicy substitutes. Onboarding holds no Qoder
// credential of its own, so a fresh tenant's qoder agent boots and fails its first
// turn until the PAT is seeded. Never write a LiteLLM value under either name: the
// qoder agent does not dial LiteLLM.
export const keyStep: StepExecutor = async (ctx) => {
  const projectId = ctx.results.project?.projectId as string | undefined;
  const projectSlug = (ctx.results.project?.slug as string | undefined) ?? 'default';
  if (!projectId) throw new Error('key step: project result missing');

  const n = tenantNaming({ orgId: ctx.orgId, orgSlug: ctx.orgSlug, dedicatedPool: ctx.dedicatedPool, projectSlug });
  const manifest = (valueB64: string) =>
    `apiVersion: v1\nkind: Secret\nmetadata:\n  name: ${n.secret}\n  namespace: ${n.namespace}\n` +
    // The org-id label is the credential inventory: credentials/qoderTokens.ts discovers
    // which tenants to rotate through it, by label rather than by name. Renaming the
    // Secret must not drop it, or PAT rotation silently skips every org.
    `  labels:\n    fleet.local/org-id: ${ctx.orgId}\n    fleet.local/project-id: ${projectId}\n` +
    `type: Opaque\ndata:\n  ${litellmSecretKey}: ${valueB64}\n`;

  const existing = await getJson<{ data?: Record<string, string> }>('secret', n.secret, n.namespace);
  if (!existing?.data?.[litellmSecretKey]) {
    const generated = await litellm.generateKey({
      key_alias: keyAlias(ctx.orgId, projectId),
      team_id: projectId,
      // The catalog plus the org's own OpenRouter pattern: a key minted for a wired tenant
      // that only grants the bare wildcard cannot call its own prefixed deployment, so the
      // first turn after onboarding would fail as a model error. byokKeyGrants adds the
      // pattern only when the catalog actually carries an openrouter row, so an org on a
      // vendor-alias catalog gets exactly the list it got before BYOK existed.
      models: byokKeyGrants(ctx.orgId, config.modelCatalog),
      metadata: { fleet_org: ctx.orgId, fleet_project: projectId },
      max_budget: config.defaultProjectBudgetCredits,
      budget_duration: config.budgetDuration,
    });
    // No namespace is created here: the preceding namespace step either provisioned it
    // (legacy/dedicated) or verified the cluster-owned one (shared). Applying a bare
    // `{metadata:{name}}` Namespace over an existing one drops its labels through the
    // three-way merge, which in shared mode would strip ate.dev/api-access from a
    // namespace this org does not own.
    await applyManifest(manifest(Buffer.from(generated.key).toString('base64')));
  }

  return {
    secretName: n.secret,
    secretKey: litellmSecretKey,
    namespace: n.namespace,
    projectId,
    keyAlias: keyAlias(ctx.orgId, projectId),
  };
};