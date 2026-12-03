import type { OnboardingStepId } from '@fleet-local/shared';
import { loadStates, resetStaleOnboardStates, saveState } from '../db/onboarding.ts';
import { runOnboarding, type MachineDeps, type StepContext } from './machine.ts';
import { executors } from './steps/index.ts';

// One onboarding run per organisation per process, for the same reason the teardown runner
// keeps one (offboarding/run.ts): 'running' in the table means "an executor is writing it",
// and a running step is never re-selected. The claim is what makes it safe to treat a
// leftover 'running' row as dead rather than as another request's in-flight work.
const activeOnboards = new Set<string>();

export function isOnboarding(orgId: string): boolean {
  return activeOnboards.has(orgId);
}

// Wire the generic machine to durable DB state and the concrete step executors.
// Resuming is this same call: durable state decides which steps actually run.
export async function runOrgOnboarding(
  ctx: Omit<StepContext, 'results'>,
  onEvent?: MachineDeps<OnboardingStepId>['onEvent'],
): Promise<Awaited<ReturnType<typeof runOnboarding>>> {
  if (activeOnboards.has(ctx.orgId)) {
    throw new Error('an onboarding run is already in progress for this organisation');
  }
  activeOnboards.add(ctx.orgId);
  try {
    await resetStaleOnboardStates(ctx.orgId);
    return await runOnboarding({ ctx, executors, loadStates, saveState, onEvent });
  } finally {
    activeOnboards.delete(ctx.orgId);
  }
}
