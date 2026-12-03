import { ensureOrgById } from '../../db/orgs.ts';
import type { StepExecutor } from '../machine.ts';

// Diagram 1: mint/adopt the canonical org UUID (the DB is its source). LiteLLM
// organizations are Enterprise-only on this OSS proxy, so the org carries no
// LiteLLM entity — its UUID is adopted by Flexprice (customer), baggage and k8s
// labels, and org-level spend control is the Flexprice wallet. Project/key budgets
// (steps 2b/8/9) provide native LiteLLM enforcement.
//
// The row is created by POST /api/orgs, so this adopts it; upserting by id keeps a
// resumed run of a legacy org (slug != id) from re-deriving the slug as the uuid.
export const orgStep: StepExecutor = async (ctx) => {
  const org = await ensureOrgById(ctx.orgId, ctx.orgName);
  return { orgId: org.id, slug: org.slug, dedicatedPool: org.dedicated_pool };
};