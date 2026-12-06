import { actorComputeEventId, customerId } from '@fleet-local/shared';
import { config } from '../config.ts';
import { isOutcome, settlementPolicy, type Outcome } from '../a2a/contract.ts';
import { flexprice } from '../clients/flexprice.ts';
import { abandonStaleTurns, listUnmeteredSettled, markMetered, type SessionRow } from '../db/sessions.ts';
import { getUser } from '../db/users.ts';
import { recordActorSeconds } from './otlp.ts';

export interface ActorComputeEvent {
  event_name: 'fleet.actor_compute';
  event_id: string;
  timestamp: string;
  source: 'fleet-bff';
  external_customer_id: string;
  properties: Record<string, string>;
}

// Rows created before the outcome column read as a completed turn, so billing
// history keeps reconciling instead of silently stopping.
export function turnOutcome(s: SessionRow): Outcome {
  return isOutcome(s.outcome) ? s.outcome : 'completed';
}

// The billable amount is the compute measured since the last accounting: the
// conversation's cumulative stream seconds minus whatever was already invoiced.
// A turn that settles while an earlier one is still unsweeped therefore bills
// both, and no window is lost. Legacy rows carry no measurement and fall back to
// the wall clock they were billed on before, keeping old statements reproducible.
export function turnSeconds(s: SessionRow): number {
  return Math.max(0, (s.meter_seconds ?? s.duration_seconds ?? 0) - (s.billed_seconds ?? 0));
}

// Deterministic per (org, session, turn): the turn number is what lets a
// continuing conversation bill more than once while a retry of the SAME turn
// still dedups in Flexprice.
export function turnEventId(s: SessionRow): string {
  return actorComputeEventId(s.org_id, `${s.id}:t${s.turn}`);
}

// Pure so the shape + id stability are unit-testable. Callers only build an event
// when settlementPolicy says the turn is billable.
export function buildActorComputeEvent(s: SessionRow, rawUser: string): ActorComputeEvent {
  return {
    event_name: 'fleet.actor_compute',
    event_id: turnEventId(s),
    timestamp: s.ended_at ?? new Date().toISOString(),
    source: 'fleet-bff',
    external_customer_id: customerId(s.org_id),
    properties: {
      duration_seconds: String(turnSeconds(s)),
      // Money unit for the actor-compute-credits meter (₹1 per credit): 100 stream
      // seconds = 1 credit, CEILED per turn. The ceil is forced by Flexprice itself —
      // a PACKAGE price bills ceil(quantity/divide_by) whole packs, so a fractional
      // 2.5 would charge as 3 anyway (measured live) — and it matches the
      // whole-credit scale of the AI usage callback (FLEXPRICE_CREDIT_SCALE=1).
      // Same ₹36-per-actor-hour rate; a short turn pays a ₹1 minimum. duration_seconds
      // stays for the costs breakdown and the retired seconds-summing meter.
      compute_credits: String(Math.ceil(turnSeconds(s) / 100)),
      wall_seconds: String(s.duration_seconds ?? 0),
      outcome: turnOutcome(s),
      turn: String(s.turn),
      org_id: s.org_id,
      project_id: s.project_id,
      user_id: rawUser,
      agent_id: s.agent_name,
      tier: s.tier,
      session_id: s.id,
    },
  };
}

// The ceiling one turn may legitimately stay open for. The ingress and the
// oauth2-proxy both carry upstream-timeout=1800s, so no stream the platform is
// still reading can outlive that; the margin keeps a slow final settle from being
// reaped while it is being written.
export const TURN_CEILING_SECONDS = 1800 + 900;

export function staleTurnCutoff(now: Date, ceilingSeconds = TURN_CEILING_SECONDS): Date {
  return new Date(now.getTime() - ceilingSeconds * 1000);
}

// The outcome a reaped turn settles as. It is passed INTO the write rather than
// spelled in the SQL so that the row the reaper closes and the policy that decides
// its billing can never drift apart — one spelling, checked by test/metering-policy.
export const ABANDONED_OUTCOME: Outcome = 'upstream_error';

// Replaces the absent symphony orchestrator: on a settled turn, emit the measured
// compute seconds to Flexprice (fleet.actor_compute, dedup by event_id) and to
// Prometheus via OTLP. Retries are safe — the event_id is deterministic and
// metered_at is only stamped once the emit succeeded.
export async function sweepOnce(): Promise<number> {
  // Reap before listing, so a row closed here is accounted by this same pass and
  // the org's offboarding gate — which waits for zero running sessions — clears.
  const abandoned = await abandonStaleTurns(staleTurnCutoff(new Date()), ABANDONED_OUTCOME);
  for (const s of abandoned) {
    // Any of the three handles may be null — a row created before the A2A ids
    // were stamped has none of them, and the session id alone still identifies it.
    const conversation = s.thread_id ?? s.kagent_session_id ?? s.kagent_task_id ?? 'no handle';
    console.warn(`sweeper: closed an abandoned turn ${s.id} (org ${s.org_id}, conversation ${conversation})`);
  }
  const sessions = await listUnmeteredSettled();
  let metered = 0;
  for (const s of sessions) {
    const outcome = turnOutcome(s);
    const seconds = settlementPolicy(s.status, outcome) === 'meter' ? turnSeconds(s) : 0;
    const user = await getUser(s.user_id);
    const rawUser = user?.email ?? s.user_id;
    try {
      if (seconds > 0) {
        await flexprice.bulkEvents([buildActorComputeEvent(s, rawUser)]);
        recordActorSeconds(
          { fleet_org_id: s.org_id, project_id: s.project_id, user_id: rawUser, agent_id: s.agent_name, tier: s.tier },
          seconds,
        );
      }
      await markMetered(s.id, seconds, outcome);
      if (seconds > 0) metered += 1;
    } catch (err) {
      // Leave metered_at null so the next sweep retries this turn.
      console.error(`sweeper: failed to meter session ${s.id} turn ${s.turn}:`, err instanceof Error ? err.message : err);
    }
  }
  return metered;
}

export function startSweeper(): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    void sweepOnce().catch((err) => console.error('sweeper error:', err));
  }, config.sweeperIntervalSeconds * 1000);
  timer.unref();
  return timer;
}
