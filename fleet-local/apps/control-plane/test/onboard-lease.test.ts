import test from 'node:test';
import assert from 'node:assert/strict';
import { ONBOARDING_STEPS, type OnboardingStepId, type StepState } from '@fleet-local/shared';
import {
  OnboardBusyError,
  isOnboardBusy,
  onboardLeaseName,
  withOnboardLease,
  type OnboardLease,
} from '../src/queue/onboard-lease.ts';
import { isOnboarding, runOrgOnboarding } from '../src/onboarding/run.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

const ctx = {
  orgId: ORG,
  orgSlug: 'demo',
  orgName: 'Demo',
  userId: 'user-uuid',
  userEmail: 'nirav@example.com',
  dedicatedPool: false,
  agentIds: [],
};

type States = Partial<Record<OnboardingStepId, StepState<OnboardingStepId>>>;

// Every step already done: the machine selects nothing, so a test of the lease cannot reach an
// executor (and therefore kubectl) no matter how the claim goes.
function allDone(): States {
  return Object.fromEntries(
    ONBOARDING_STEPS.map((def) => [
      def.id,
      { step: def.id, status: 'done', attempt: 1, idempotencyKey: `${ORG}:${def.id}`, result: {} },
    ]),
  ) as States;
}

// The advisory layer as one shared Set of held names: two callers of the same name contend
// exactly the way two edge instances contend on one Postgres.
function sharedLease(): { lease: OnboardLease; events: string[] } {
  const held = new Set<string>();
  const events: string[] = [];
  const lease: OnboardLease = async <T>(orgId: string, fn: () => Promise<T>) => {
    const name = onboardLeaseName(orgId);
    if (held.has(name)) return { acquired: false };
    held.add(name);
    events.push(`acquire:${name}`);
    try {
      return { acquired: true, value: await fn() };
    } finally {
      held.delete(name);
      events.push(`release:${name}`);
    }
  };
  return { lease, events };
}

function dbCalls() {
  const calls: string[] = [];
  return {
    calls,
    resetStale: async (orgId: string) => {
      calls.push(`reset:${orgId}`);
      return 0;
    },
    loadStates: async (orgId: string) => {
      calls.push(`load:${orgId}`);
      return allDone();
    },
    saveState: async () => undefined,
  };
}

test('the lease name is per organisation and lives in the fleet lock namespace', () => {
  const name = onboardLeaseName(ORG);
  assert.ok(name.startsWith('fleet:'), 'fleet_control is shared with the flexprice schema, so a bare name can collide');
  assert.equal(name, onboardLeaseName(ORG), 'the same org must hash to the same lock in every process');
  assert.notEqual(onboardLeaseName(ORG), onboardLeaseName(OTHER), 'two orgs must not block each other');
});

test('withOnboardLease runs the body under the org-scoped name, and not at all when the lock is held', async () => {
  const seen: string[] = [];
  const lock = async <T>(name: string, fn: () => Promise<T>) => {
    seen.push(name);
    return { acquired: true, value: await fn() };
  };
  assert.deepEqual(await withOnboardLease(ORG, async () => 'ran', lock), { acquired: true, value: 'ran' });
  assert.deepEqual(seen, [onboardLeaseName(ORG)], 'the name is what makes it one lease per org');

  let bodyRan = false;
  const refused = await withOnboardLease(ORG, async () => { bodyRan = true; return 'ran'; }, async () => ({ acquired: false }));
  assert.deepEqual(refused, { acquired: false });
  assert.equal(bodyRan, false, 'a refused claim must not touch the database, let alone provision a tenant');
});

// The cross-instance case, which is the reason the lease exists: another edge instance holds the
// org, so this one must refuse without reading or writing a row. A second instance flipping the
// winner's 'running' rows to pending would make two machines provision the same tenant twice.
test('a lease held by another instance is refused before the database is touched', async () => {
  const db = dbCalls();
  await assert.rejects(
    () => runOrgOnboarding({ ...ctx }, undefined, {
      lease: async () => ({ acquired: false }),
      ...db,
    }),
    (err: unknown) => err instanceof OnboardBusyError && isOnboardBusy(err),
  );
  assert.deepEqual(db.calls, [], 'the loser must issue zero queries: no reset, no state load');
  assert.equal(isOnboarding(ORG), false, 'a refused claim must not take the local mirror, or the org reads as busy forever');
});

test('the stale-row reset happens inside the lease, after the claim', async () => {
  const { lease, events } = sharedLease();
  const db = dbCalls();
  const order: string[] = [];
  const tracing = async (label: string) => { order.push(label); };

  await runOrgOnboarding({ ...ctx }, undefined, {
    lease: async (orgId, fn) => {
      await tracing('claim');
      const outcome = await lease(orgId, async () => {
        await tracing('body');
        return fn();
      });
      return outcome;
    },
    resetStale: async (orgId) => { await tracing('reset'); return db.resetStale(orgId); },
    loadStates: async (orgId) => { await tracing('load'); return db.loadStates(orgId); },
    saveState: db.saveState,
  });

  assert.deepEqual(order, ['claim', 'body', 'reset', 'load'], 'reset must not run before the claim is ours');
  assert.deepEqual(events, [
    `acquire:${onboardLeaseName(ORG)}`,
    `release:${onboardLeaseName(ORG)}`,
  ], 'the lease is held for the whole body and released after it');
});

// A run that dies — mid-step, on the way in, whatever — must leave nothing behind on either
// guard. Otherwise the org is permanently un-onboardable from this instance without a restart.
test('a failed run releases both the lease and the local mirror', async () => {
  const { lease, events } = sharedLease();
  const boom = new Error('helm release apply failed');
  await assert.rejects(
    () => runOrgOnboarding({ ...ctx }, undefined, {
      lease,
      resetStale: async () => { throw boom; },
      loadStates: async () => allDone(),
      saveState: async () => undefined,
    }),
    (err: unknown) => err === boom,
  );
  assert.equal(isOnboarding(ORG), false);
  assert.deepEqual(events, [`acquire:${onboardLeaseName(ORG)}`, `release:${onboardLeaseName(ORG)}`]);

  // And the org is claimable again afterwards: the second attempt is a resume, not a deadlock.
  const retry = sharedLease();
  const db = dbCalls();
  const result = await runOrgOnboarding({ ...ctx }, undefined, { lease: retry.lease, ...db });
  assert.equal(result.complete, true, 'a resumed run over all-done state settles complete');
});

test('two organisations do not contend for one lease', async () => {
  const { lease } = sharedLease();
  const db = dbCalls();
  const [a, b] = await Promise.all([
    runOrgOnboarding({ ...ctx }, undefined, { lease, ...db }),
    runOrgOnboarding({ ...ctx, orgId: OTHER }, undefined, { lease, ...db }),
  ]);
  assert.equal(a.complete, true);
  assert.equal(b.complete, true);
  assert.ok(db.calls.includes(`reset:${ORG}`) && db.calls.includes(`reset:${OTHER}`));
});

// Same-process rivals never open a connection at all: the Set answers first, and the second
// caller must not be the one that resets rows the first is writing.
test('a second run in this process is refused locally, before the lease is claimed', async () => {
  const { lease, events } = sharedLease();
  const db = dbCalls();
  let insideMirror = false;
  const first = runOrgOnboarding({ ...ctx }, undefined, {
    lease,
    resetStale: async (orgId) => {
      insideMirror = isOnboarding(orgId);
      return db.resetStale(orgId);
    },
    loadStates: db.loadStates,
    saveState: db.saveState,
  });
  const second = runOrgOnboarding({ ...ctx }, undefined, { lease, ...db }).then(
    () => { throw new Error('the second run must not have started'); },
    (err: unknown) => err,
  );
  const [result, secondErr] = await Promise.all([first, second]);

  assert.equal(result.complete, true);
  assert.equal(insideMirror, true, 'the local mirror is set while the run is in flight, so resetStale is safe');
  assert.ok(isOnboardBusy(secondErr), `expected a busy refusal, got ${String(secondErr)}`);
  assert.equal(events.length, 2, 'the refused caller never reached the lease layer');
});

test('isOnboardBusy tells a refused claim from a failed step', () => {
  assert.equal(isOnboardBusy(new OnboardBusyError(ORG)), true);
  assert.equal(isOnboardBusy(new Error('kubectl timed out')), false);
  assert.equal(isOnboardBusy(undefined), false);
  assert.equal(isOnboardBusy(null), false);
  assert.equal(isOnboardBusy('busy'), false);
  // The message has to say what the caller should do differently: this text is what the wizard
  // shows, and "something went wrong" would send the user to Retry on a run that is succeeding.
  assert.match(new OnboardBusyError(ORG).message, /already in progress/);
});
