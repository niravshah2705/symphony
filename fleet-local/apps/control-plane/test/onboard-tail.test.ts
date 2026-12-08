import test from 'node:test';
import assert from 'node:assert/strict';
import { ONBOARDING_STEPS, type OnboardingStepId, type StepState } from '@fleet-local/shared';
import { parseLastEventId, tailOnboarding, type StoredOnboardStates, type TailEvent } from '../src/onboarding/tail.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const T0 = 1_765_000_000_000;

type Row = Partial<StepState<OnboardingStepId>> & { at: number };

function rows(entries: Partial<Record<OnboardingStepId, Row>>): StoredOnboardStates {
  const out: StoredOnboardStates = {};
  for (const def of ONBOARDING_STEPS) {
    const row = entries[def.id];
    if (!row) continue;
    out[def.id] = {
      step: def.id,
      status: row.status ?? 'pending',
      attempt: row.attempt ?? 1,
      idempotencyKey: `${ORG}:${def.id}`,
      result: row.result,
      error: row.error,
      updatedAtMs: row.at,
    };
  }
  return out;
}

// Virtual time: `sleep` advances the clock and resolves at once, so the retry/grace arithmetic is
// observed rather than waited for. A test that hung on a real 700 ms interval would prove nothing
// about the settle rule anyway.
function harness(snapshots: StoredOnboardStates[], opts: { now?: number } = {}) {
  const queue = [...snapshots];
  let nowMs = opts.now ?? T0;
  const events: TailEvent[] = [];
  let loads = 0;
  return {
    events,
    loads: () => loads,
    run: (extra: { cursorMs?: number; clientGone?: () => boolean; graceMs?: number; limitMs?: number; ownerHeld?: boolean } = {}) =>
      tailOnboarding({
        orgId: ORG,
        onEvent: (e) => events.push(e),
        load: async () => {
          loads += 1;
          // The last snapshot repeats forever: that is what a holder that stopped writing looks
          // like from the outside.
          const next = queue.length > 1 ? queue.shift() : queue[0];
          nowMs = (next ? Math.max(...Object.values(next).map((s) => s?.updatedAtMs ?? 0), nowMs) : nowMs);
          return next ?? {};
        },
        now: () => nowMs,
        sleep: async (ms: number) => { nowMs += ms; },
        intervalMs: 100,
        ...extra,
      }),
  };
}

test('every transition is emitted once, with the row write time as its event id', async () => {
  const h = harness([
    rows({ org: { status: 'done', at: T0 + 10 }, project: { status: 'running', at: T0 + 20 } }),
    rows({ org: { status: 'done', at: T0 + 10 }, project: { status: 'done', at: T0 + 90 } }),
  ], { now: T0 + 5_000 });

  assert.equal(await h.run(), 'settled');
  assert.deepEqual(
    h.events.map((e) => [e.event, (e.data as StepState<OnboardingStepId>)?.step ?? '', e.id]),
    [
      ['step', 'org', String(T0 + 10)],
      ['step', 'project', String(T0 + 20)],
      ['step', 'project', String(T0 + 90)],
      ['done', '', undefined],
    ],
    'a row that did not move is not re-sent, and the terminal event carries no id',
  );
});

test('an all-done record settles complete on the first read', async () => {
  const done = rows(Object.fromEntries(ONBOARDING_STEPS.map((d) => [d.id, { status: 'done', at: T0 - 60_000 }])));
  const h = harness([done]);
  assert.equal(await h.run(), 'settled');
  const last = h.events.at(-1) as TailEvent;
  assert.equal(last.event, 'done');
  assert.equal((last.data as { complete: boolean }).complete, true);
  assert.equal(h.loads(), 1, 'a run whose last write is older than the grace window needs one read');
});

// The settle rule has to survive the gap between two steps of one wave, where nothing is running
// and a pending step has not been touched yet. Settling there would stop the wizard one step early.
test('a wave gap does not read as finished', async () => {
  const h = harness([
    rows({ org: { status: 'done', at: T0 } }),
    rows({ org: { status: 'done', at: T0 }, project: { status: 'running', at: T0 + 50 } }),
    rows({
      org: { status: 'done', at: T0 },
      project: { status: 'done', at: T0 + 50 },
      key: { status: 'done', at: T0 + 50 },
    }),
  ], { now: T0 + 10 });

  assert.equal(await h.run({ graceMs: 300 }), 'settled');
  const firstDone = h.events.findIndex((e) => e.event === 'done');
  assert.ok(h.events.slice(0, firstDone).some((e) => e.event === 'step' && (e.data as Row & { step: string }).step === 'key'),
    'the tail must still be attached when the next step starts');
  assert.equal((h.events[firstDone].data as { complete: boolean }).complete, false, 'steps remain, so this is not complete');
});

test('a failed step settles with the failure visible, not as a stall', async () => {
  const h = harness([
    rows({ key: { status: 'failed', at: T0 - 10_000, error: 'virtual key mint refused' } }),
  ], { now: T0 });
  assert.equal(await h.run(), 'settled');
  const last = h.events.at(-1) as TailEvent;
  assert.equal(last.event, 'done');
  assert.equal((last.data as { complete: boolean }).complete, false);
  assert.match(String((last.data as { states: StoredOnboardStates }).states.key?.error), /virtual key mint refused/);
});

// Last-Event-ID is the whole point of the ids: a reconnect must not replay history the client is
// holding, and must not skip the row that moved while it was away.
test('a reconnecting client gets only what moved since its cursor', async () => {
  const h = harness([
    rows({ org: { status: 'done', at: T0 }, project: { status: 'running', at: T0 + 5_000 } }),
    rows({ org: { status: 'done', at: T0 }, project: { status: 'done', at: T0 + 5_000 } }),
  ], { now: T0 + 5_100 });
  assert.equal(await h.run({ cursorMs: T0 + 5_000, graceMs: 300 }), 'settled');
  assert.deepEqual(
    h.events.filter((e) => e.event === 'step').map((e) => [(e.data as Row & { step: string }).step, (e.data as Row).status]),
    [['project', 'running'], ['project', 'done']],
    'the row at exactly the cursor is re-sent (same-millisecond writes are indistinguishable), older ones are not',
  );
});

test('a junk cursor is no cursor', async () => {
  for (const value of [undefined, '', 'not-a-number', '0', '-5', 'Infinity', NaN as unknown as string]) {
    assert.equal(parseLastEventId(value), undefined, `${String(value)} must not become a watermark`);
  }
  assert.equal(parseLastEventId(String(T0)), T0);
  assert.equal(parseLastEventId(['123', String(T0)]), T0, 'a repeated header arrives as an array');
});

// The dead-holder case: a `running` row that never moves. The tail must stop, and it must say so
// rather than reporting a completion the cluster does not have.
test('a run that stopped writing ends in stalled, never in done', async () => {
  const h = harness([rows({ org: { status: 'done', at: T0 }, project: { status: 'running', at: T0 + 10 } })], { now: T0 + 20 });
  assert.equal(await h.run({ limitMs: 500 }), 'stalled');
  assert.deepEqual(h.events.map((e) => e.event), ['step', 'step', 'stalled']);
});

test('a closed browser stops the watcher without a terminal event', async () => {
  const h = harness([
    rows({ org: { status: 'running', at: T0 } }),
    rows({ org: { status: 'running', at: T0 } }),
  ], { now: T0 + 5 });
  let polls = 0;
  assert.equal(await h.run({ clientGone: () => (polls += 1) > 1, limitMs: 10_000 }), 'client-gone');
  assert.deepEqual(h.events.map((e) => e.event), ['step'], 'no done, no stalled: nobody is listening');
});

test('an org that was never onboarded settles on the grace window, not on sight', async () => {
  const h = harness([{}], { now: T0 });
  assert.equal(await h.run({ graceMs: 300 }), 'settled');
  assert.deepEqual(h.events.map((e) => e.event), ['done']);
  assert.equal((h.events[0].data as { complete: boolean }).complete, false);
});

// The case a browser caught: a POST refused by the lease has no rows to show on its first read,
// because the winner is milliseconds from writing its first `running` row. Settling on an empty
// table made the refusal stream `watching` and then `done` in the same tick — the operator saw the
// watch flash past and the button offer itself again, which is the retry the lease forbids.
test('a refusal with no rows yet stays attached and catches the winner', async () => {
  const h = harness([
    {},
    rows({ org: { status: 'running', at: T0 + 200 } }),
    rows({ org: { status: 'done', at: T0 + 400 } }),
  ], { now: T0 });
  assert.equal(await h.run({ graceMs: 300, ownerHeld: true }), 'settled');
  assert.deepEqual(
    h.events.map((e) => [e.event, (e.data as Row & { step: string }).step ?? '', (e.data as Row).status ?? '']),
    [['step', 'org', 'running'], ['step', 'org', 'done'], ['done', '', '']],
    'the first read must not be the last one',
  );
  assert.equal((h.events.at(-1)!.data as { complete: boolean }).complete, false);
});

// …and a holder that never writes is a stall, not a completion: the watcher says so instead of
// reporting an org that was never provisioned.
test('a refusal whose holder never writes ends in stalled, not done', async () => {
  const h = harness([{}], { now: T0 });
  assert.equal(await h.run({ graceMs: 300, limitMs: 1_000, ownerHeld: true }), 'stalled');
  assert.deepEqual(h.events.map((e) => e.event), ['stalled']);
});

// The tail is a reader only: it must not be able to start, reset or advance anything.
test('watching touches no state but the read', async () => {
  const h = harness([rows({ org: { status: 'done', at: T0 - 10_000 } })], { now: T0 });
  await h.run();
  assert.ok(h.loads() >= 1);
});
