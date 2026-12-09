import type { OnboardingStepId, StepState } from '@fleet-local/shared';
import { loadStates, resetStaleOnboardStates, saveState } from '../db/onboarding.ts';
import { runOnboarding, type MachineDeps, type StepContext } from './machine.ts';
import { executors } from './steps/index.ts';
import { OnboardBusyError, withOnboardLease, type OnboardLease } from '../queue/onboard-lease.ts';

// One run per organisation per process — the cheap local mirror of the database lease below.
// It is what makes a double-click on the same instance a refusal instead of a connection, and
// it is the staleness oracle `resetStaleOnboardStates` relies on: a 'running' row may only be
// rewritten by the process that believes it is writing it. One Deployment replica is the normal
// shape, but a rolling update overlaps two pods and a hand-run process is a second writer, so the
// Set alone is not the mutex — the database lease is what makes either case safe.
const activeOnboards = new Set<string>();

export function isOnboarding(orgId: string): boolean {
  return activeOnboards.has(orgId);
}

type OnboardStates = Partial<Record<OnboardingStepId, StepState<OnboardingStepId>>>;

export interface OnboardRunDeps {
  lease?: OnboardLease;
  resetStale?: (orgId: string) => Promise<unknown>;
  loadStates?: (orgId: string) => Promise<OnboardStates>;
  saveState?: (orgId: string, state: StepState<OnboardingStepId>) => Promise<void>;
}

// Wire the generic machine to durable DB state and the concrete step executors.
// Resuming is this same call: durable state decides which steps actually run.
//
// The lease wraps the whole body, including the stale-row reset: an instance that loses the
// claim must not touch the winner's rows, and an instance that wins a lease whose previous
// holder died mid-step is exactly the caller that may.
export async function runOrgOnboarding(
  ctx: Omit<StepContext, 'results'>,
  onEvent?: MachineDeps<OnboardingStepId>['onEvent'],
  deps: OnboardRunDeps = {},
): Promise<Awaited<ReturnType<typeof runOnboarding>>> {
  if (activeOnboards.has(ctx.orgId)) throw new OnboardBusyError(ctx.orgId);
  const lease = deps.lease ?? withOnboardLease;
  const outcome = await lease(ctx.orgId, async () => {
    activeOnboards.add(ctx.orgId);
    try {
      await (deps.resetStale ?? resetStaleOnboardStates)(ctx.orgId);
      return await runOnboarding({
        ctx,
        executors,
        loadStates: deps.loadStates ?? loadStates,
        saveState: deps.saveState ?? saveState,
        onEvent,
      });
    } finally {
      activeOnboards.delete(ctx.orgId);
    }
  });
  if (!outcome.acquired) throw new OnboardBusyError(ctx.orgId);
  return outcome.value;
}
