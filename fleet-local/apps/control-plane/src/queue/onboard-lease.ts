import { withAdvisoryLock, type LockOutcome } from '../db/advisory.ts';

// The per-organisation lease that lets more than one edge instance exist.
//
// `onboarding/run.ts` guarded a run with a Set for as long as the control plane was one
// in-cluster replica: 'running' in onboarding_runs meant "this process is writing it". On
// Cloud Run that reading is simply false — two instances answer two POSTs, each with its own
// empty Set, and both run the DAG. That is not a duplicate row in a status table: the steps
// create namespaces, helm releases, LiteLLM virtual keys and flexprice entitlements, so two
// machines mean two of those, and the one that loses the race resets the winner's in-flight
// rows to pending on its way in (see `runOrgOnboarding`).
//
// A pg advisory lock is the right shape here because it is owned by a SESSION and therefore
// dies with the connection: an instance that is torn down mid-run — every scale-in, every
// rollout — releases the lease by vanishing. A claimed row would need a heartbeat column and
// a stale-claim sweeper, and until that sweeper ran a crashed edge would block the org's next
// attempt. Onboarding takes minutes, so one pooled connection per run (pool max is 10) is the
// cost of not needing any of that.
//
// One name per org, so two organisations onboard in parallel; the name goes through the same
// hash as the sweep locks, and two different org ids colliding costs one delayed run, never a
// double-provision.

// The `fleet:` prefix is this database's namespace convention (see db/advisory.ts): fleet_control
// is shared with the flexprice app's tables, and a bare name could collide with a billing lock.
export const ONBOARD_LEASE_NAME = 'fleet:onboard:';

export function onboardLeaseName(orgId: string): string {
  return `${ONBOARD_LEASE_NAME}${orgId}`;
}

export type AdvisoryLock = <T>(name: string, fn: () => Promise<T>) => Promise<LockOutcome<T>>;

// Runs `fn` with the org's lease held, or reports `acquired: false` without running it.
// `lock` is a parameter rather than a direct call for the same reason the machine takes
// loadStates/saveState: the contention behaviour below is the point of the test, and it cannot
// be exercised against a pool that has no server behind it.
export function withOnboardLease<T>(
  orgId: string,
  fn: () => Promise<T>,
  lock: AdvisoryLock = withAdvisoryLock,
): Promise<LockOutcome<T>> {
  return lock(onboardLeaseName(orgId), fn);
}

export type OnboardLease = <T>(orgId: string, fn: () => Promise<T>) => Promise<LockOutcome<T>>;

// The result an HTTP caller needs to distinguish "you clicked twice" from "kubectl failed":
// the first is a 409 or a quiet tail, the second is a failure the operator has to read.
export class OnboardBusyError extends Error {
  readonly busy = true;
  constructor(orgId: string) {
    super(`an onboarding run is already in progress for this organisation (${orgId})`);
    this.name = 'OnboardBusyError';
  }
}

export function isOnboardBusy(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { busy?: unknown }).busy === true;
}
