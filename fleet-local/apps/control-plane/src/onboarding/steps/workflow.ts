import { config } from '../../config.ts';
import { helmUpgradeInstall, secretHasKey } from '../../clients/k8s.ts';
import { mintQoderToken } from '../../credentials/qoderTokens.ts';
import { ensureTenantGuardToken } from '../../memory/tenantToken.ts';
import { assertNamesFit } from '../names.ts';
import { tenantNaming } from '../../tenant-naming.ts';
import { buildTenantValues } from '../tenant-values.ts';
import { selectCatalog } from '@fleet-local/shared';
import type { StepExecutor } from '../machine.ts';

// Diagram 3 (+P6/P7/P8/P9): install the tenant's kagent execution surface from
// the vendored chart. The values document is built by tenant-values.ts (shared
// with scripts/fixes), so onboarding and a sync run render the same objects.
// --wait=false; the agent step polls.
export const workflowStep: StepExecutor = async (ctx) => {
  const projectId = ctx.results.project?.projectId as string | undefined;
  const secretName = ctx.results.key?.secretName as string | undefined;
  const projectSlug = (ctx.results.project?.slug as string | undefined) ?? 'default';
  if (!projectId || !secretName) throw new Error('workflow step: project/key results missing');

  const naming = tenantNaming({
    orgId: ctx.orgId,
    orgSlug: ctx.orgSlug,
    dedicatedPool: ctx.dedicatedPool,
    projectSlug,
  });
  // The key step wrote the Secret this release is going to reference by name, so the two
  // derivations must agree before anything is installed. A silent disagreement would
  // render a ModelConfig pointing at a Secret that does not exist: the Agent reports
  // not-Ready with no condition that names it.
  if (secretName !== naming.secret) {
    throw new Error(`workflow step: key step produced Secret "${secretName}", naming says "${naming.secret}"`);
  }
  // The org's own catalog: every object below is rendered from what it was given at
  // create, so no step can provision an agent another step waits on.
  const catalog = selectCatalog(config.modelCatalog, ctx.agentIds);
  // Names before mutation: an over-long catalog id must not be discovered after the
  // Secret is minted and the substrate release is patched, when unwinding it is a job
  // in its own right.
  assertNamesFit(naming, catalog);

  // Same ordering rule as the qoder mint below: the release must not name a Secret key
  // that is not already there. An owner's BYOK POST writes the key into this exact
  // Secret, so reading it here is what decides whether this tenant dials OpenRouter
  // with its own credential or stays on the platform path.
  const tenantOpenRouterKey = await secretHasKey(naming.secret, naming.namespace, config.openrouterCredentialSecretKey);
  const values = buildTenantValues({
    orgId: ctx.orgId,
    naming,
    projectId,
    catalog,
    cfg: {
      snapshotRoot: config.snapshotRoot,
      litellmUrl: config.litellmUrl,
      openRouterModelBaseUrl: config.openRouterModelBaseUrl,
      openRouterApiKeyEnv: config.openrouterCredentialSecretKey,
      tenantOpenRouterKey,
      qoderApiKeyEnv: config.qoderApiKeyEnv,
      qoderBearerOrigins: config.qoderBearerOrigins,
      qoderGrantOrigins: config.qoderGrantOrigins,
      qoderModelBaseUrl: config.qoderModelBaseUrl,
      customClaudeImage: config.customClaudeImage,
      byo: config.byo,
      claudeMemUrl: config.claudeMemUrl,
    },
  });

  // Mint before the policy applies: an EgressPolicy whose Secret key still holds the
  // operator-seeded PAT substitutes a `pt-...` where Qoder expects a `jt-...`, which
  // is the failure this whole path exists to avoid. A tenant with no PAT returns
  // 'skipped' rather than throwing, so onboarding never blocks on a credential the
  // platform does not hold.
  await mintQoderToken({ namespace: naming.namespace, secretName, orgId: ctx.orgId });
  // Same ordering rule for the memory guard: the RemoteMCPServer in the values document
  // references this Secret key as its `authorization` header, so the key must exist
  // before the release does.
  await ensureTenantGuardToken({ namespace: naming.namespace, secretName, orgId: ctx.orgId, projectId });

  await helmUpgradeInstall({
    release: naming.release,
    chart: config.tenantChartPath,
    namespace: naming.namespace,
    values,
  });

  return { release: naming.release, namespace: naming.namespace, tenantId: naming.tenantId, projectId };
};
