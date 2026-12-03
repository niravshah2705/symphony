import { attachAgent } from '../../db/projects.ts';
import { labelResource } from '../../clients/k8s.ts';
import { config } from '../../config.ts';
import { selectCatalog } from '@fleet-local/shared';
import type { ModelCatalogEntry } from '@fleet-local/shared';
import { tenantNaming } from '../../tenant-naming.ts';
import type { TenantNaming } from '../names.ts';
import type { StepExecutor } from '../machine.ts';

// The Agent the project binds to: the org's own default row, so an org that declined the
// catalog's `default` entry still points at an Agent that was rendered. The name comes from
// naming, which is what keeps the rule identical in all three modes.
export function defaultAgentName(naming: TenantNaming, catalog: readonly ModelCatalogEntry[]): string {
  const def = catalog.find((m) => m.default) ?? catalog[0]!;
  return naming.agent(def.id);
}

// Diagram 4 (+P6): bind the DEFAULT-model Agent to the project row (chat may
// override per session by picking another rendered agent) and stamp the project
// UUID onto every per-model CR so k8s queries join back to the canonical id.
//
// projects.agent_name / agent_namespace are what every later read resolves against,
// including a2a turns and offboarding — so they record the mode this org was actually
// installed under, not one inferred afterwards.
export const attachStep: StepExecutor = async (ctx) => {
  const projectId = ctx.results.project?.projectId as string | undefined;
  if (!projectId) throw new Error('attach step: project result missing');
  const naming = tenantNaming({ orgId: ctx.orgId, orgSlug: ctx.orgSlug, dedicatedPool: ctx.dedicatedPool });
  const ns = naming.namespace;
  // The subset, not the catalog: if the org declined the row flagged `default` (mock),
  // binding it would point projects.agent_name at an Agent that was never rendered and
  // every chat turn would fail at the controller. selectCatalog keeps catalog order, so
  // falling back to [0] means "the first agent this org actually has".
  const catalog = selectCatalog(config.modelCatalog, ctx.agentIds);
  const name = defaultAgentName(naming, catalog);
  await attachAgent(projectId, name, ns);
  for (const m of catalog) {
    const name = naming.agent(m.id);
    try {
      await labelResource('agents.api.kagent.dev', name, ns, { 'fleet.local/project-id': projectId });
    } catch (err) {
      // An experimental agent may legitimately be absent (its objects are skipped
      // when no runtime image is configured); the project binding above is what
      // chat needs, so a missing label here is not a failed onboarding.
      if (!/not found/i.test(String(err))) throw err;
    }
  }
  return { projectId, agentName: name, namespace: ns };
};
