import { ONBOARDING_STEPS, type StepDef, type OnboardingStepId } from '@fleet-local/shared';
import { loadStates, type StoredStepState } from '../db/onboarding.ts';

// Watching an onboarding, rather than driving it.
//
// `POST …/onboard` ran the machine inside the request, so the browser held the pen: refresh the
// tab at the wrong moment and a helm install that had written its `running` row was simply
// abandoned, leaving the org half-provisioned with a spinner nobody owns. The durable state makes
// that avoidable — every transition is already a row (see `machine.ts`, which saves before it
// emits) — so a watcher needs only to read the table. This module is that reader, and it is the
// reason a second edge instance that *lost* the lease (`queue/onboard-lease.ts`) has something
// better to do than report an error: it shows the run that is genuinely happening next door.
//
// Two things it must not get wrong:
//
// 1. Declaring a run finished while it is merely between steps. The machine marks a step
//    `running` immediately before executing it, so between two steps of one wave there is an
//    instant with nothing running and a pending row still untouched. Settling on "no running row"
//    at that instant would tell the wizard it can stop watching one step before it starts. The
//    grace window below is what distinguishes that instant from a run that really has stopped: a
//    gap between steps is sub-second, while a dead holder stops writing forever.
// 2. Trusting a cursor it was handed. `Last-Event-ID` comes from the client, so it is parsed to a
//    number or discarded; a discarded cursor means "send the whole current state", which is always
//    safe because the state is a map, not a log.
// 3. Reading an empty table as a finished run. A `POST …/onboard` that the lease refused has no rows
//    to show on its first read — the winner is milliseconds from writing its first `running` row — so
//    the route says the run has an owner (`ownerHeld`) and the tail keeps following it. Without that
//    signal the refusal streamed `watching` and then `done` in the same tick, which is what a browser
//    showed: a watch that instantly gave up.

export type StoredOnboardStates = Partial<Record<OnboardingStepId, StoredStepState<OnboardingStepId>>>;

export interface TailEvent {
  event: 'step' | 'done' | 'stalled';
  data: unknown;
  /** The SSE `id:` line: the row's own write instant, so any instance can resume from it. */
  id?: string;
}

export interface OnboardTailDeps {
  orgId: string;
  onEvent: (event: TailEvent) => void;
  load?: (orgId: string) => Promise<StoredOnboardStates>;
  steps?: readonly StepDef<OnboardingStepId>[];
  intervalMs?: number;
  /** How long nothing may move before the tail calls it settled. See note 1 above. */
  graceMs?: number;
  /** How long to keep watching a run that is still moving, before giving up on it. */
  limitMs?: number;
  /** `Last-Event-ID` as milliseconds. Rows written before it are this client's already-seen state. */
  cursorMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The browser went away. Stop without a terminal event: the run is unaffected either way. */
  clientGone?: () => boolean;
  /**
   * The caller knows a lease holder exists — a `POST …/onboard` that the lease refused. An empty
   * table then means the run has not written its first row yet, not that there is nothing to follow,
   * so the tail keeps watching until `limitMs` says the holder is wedged.
   */
  ownerHeld?: boolean;
}

export type TailOutcome = 'settled' | 'stalled' | 'client-gone';

// Node hands a repeated header back as an array, and an EventSource-style client may send both.
// Anything that is not a positive integer is no cursor at all: the tail then sends the whole
// current state, which is the safe answer for a map of per-step rows.
export function parseLastEventId(value: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(value) ? value.at(-1) : value;
  if (!raw) return undefined;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

export async function tailOnboarding(deps: OnboardTailDeps): Promise<TailOutcome> {
  const load = deps.load ?? loadStates;
  const steps = deps.steps ?? ONBOARDING_STEPS;
  const intervalMs = deps.intervalMs ?? 700;
  const graceMs = deps.graceMs ?? intervalMs * 3;
  const limitMs = deps.limitMs ?? 20 * 60 * 1000;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();
  const delivered = new Map<OnboardingStepId, string>();

  for (;;) {
    if (deps.clientGone?.()) return 'client-gone';
    const states = await load(deps.orgId);
    let newest = 0;
    let rows = 0;
    let running = 0;

    for (const def of steps) {
      const state = states[def.id];
      if (!state) continue;
      rows += 1;
      if (state.status === 'running') running += 1;
      newest = Math.max(newest, state.updatedAtMs);
      // (status, attempt) identifies a transition: a retry of the same step is a different event,
      // and a re-read of an unchanged row is not one.
      const key = `${state.status}:${state.attempt}`;
      if (delivered.get(def.id) === key) continue;
      delivered.set(def.id, key);
      // Inclusive: two writes inside the cursor's millisecond are indistinguishable, and a
      // duplicate costs one idempotent map entry on the client while a miss leaves a spinner that
      // never clears.
      if (deps.cursorMs !== undefined && state.updatedAtMs < deps.cursorMs) continue;
      deps.onEvent({ event: 'step', data: state, id: String(state.updatedAtMs) });
    }

    // Two shapes of "nothing is running", and the caller's `ownerHeld` tells them apart. Rows: quiet
    // for `graceMs` since the newest write means the run stopped. No rows: an org nobody is
    // onboarding settles after the same window measured from the watch's start, but a POST refused by
    // a holder is a run about to write its first row — settling there streamed `watching` and `done`
    // in the same tick, which the wizard faithfully rendered as a watch that instantly gave up.
    const settled = running === 0
      && (rows === 0 ? !deps.ownerHeld && now() - startedAt >= graceMs : now() - newest >= graceMs);
    if (settled) {
      const complete = steps.every((def) => states[def.id]?.status === 'done');
      deps.onEvent({ event: 'done', data: { complete, states } });
      return 'settled';
    }
    if (now() - startedAt >= limitMs) {
      // A `running` row that never moves means the holder died without releasing (or the lease
      // outlived the reason). Terminal for this watcher, and the wizard's Retry is the way out:
      // the next claim resets stale rows inside the lease.
      deps.onEvent({ event: 'stalled', data: { states, waitedMs: now() - startedAt } });
      return 'stalled';
    }
    await sleep(intervalMs);
  }
}
