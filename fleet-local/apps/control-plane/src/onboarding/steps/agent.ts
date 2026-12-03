import { waitForReady } from '../../clients/k8s.ts';
import { config } from '../../config.ts';
import { selectCatalog } from '@fleet-local/shared';
import { tenantNaming } from '../../tenant-naming.ts';
import type { TenantNaming } from '../names.ts';
import type { StepExecutor } from '../machine.ts';
import type { ModelCatalogEntry } from '@fleet-local/shared';

// The agents onboarding blocks for. Two reasons a rendered agent is not waited on, and
// both land in the wizard's `skipped` column: an `experimental` entry — a Qoder agent
// that does not turn Ready must not eat the 300s budget or fail the wizard for a tenant
// whose other agents are fine — and one this org declined at create (orgs.agent_ids).
export function readyAgentNames(naming: TenantNaming, catalog: readonly ModelCatalogEntry[] = config.modelCatalog): string[] {
  return catalog.filter((m) => !m.experimental).map((m) => naming.agent(m.id));
}

// Diagram 7 (+P6): the workflow release rendered one Agent per catalog model;
// block until every one is Ready (substrate auto-creates the atespace + golden
// snapshot per agent — first nemotron/claude build pulls its snapshot too).
export const agentStep: StepExecutor = async (ctx) => {
  const naming = tenantNaming({ orgId: ctx.orgId, orgSlug: ctx.orgSlug, dedicatedPool: ctx.dedicatedPool });
  const names = readyAgentNames(naming, selectCatalog(config.modelCatalog, ctx.agentIds));
  // `all` is the full catalog on purpose: `skipped` is what the operator reads to see
  // both kinds of absence, so a declined row shows up here rather than vanishing.
  const all = config.modelCatalog.map((m) => naming.agent(m.id));
  for (const name of names) {
    await waitForReady('agents.api.kagent.dev', name, naming.namespace, 300);
  }
  return { agentNames: names, skipped: all.filter((n) => !names.includes(n)), namespace: naming.namespace };
};
