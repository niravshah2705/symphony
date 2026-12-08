import type { OffboardingStepId, OnboardingStepId, StepState } from '@fleet-local/shared';
import { query } from './client.ts';

interface RunRow {
  step: string;
  status: string;
  attempt: number;
  idempotency_key: string;
  result_json: Record<string, unknown> | null;
  error: string | null;
  updated_at_ms: number;
}

// A row as stored: the machine's state plus the instant it was last written. The machine never
// sets that itself — it only reads it back, in `onboarding/tail.ts`, where it is the SSE event id
// and the watermark a reconnecting browser resumes from. Epoch milliseconds rather than the
// timestamp column because node-postgres hands `timestamptz` back as a Date and `int8` as a
// string, and a cursor has to be one comparable number on every path.
export type StoredStepState<S extends string> = StepState<S> & { updatedAtMs: number };

// The two machines have identical row shapes and different step vocabularies
// (key, namespace and flexprice mean different things to each), so they live in
// two tables. The parameter is this union and nothing else — it is interpolated,
// never sourced from a request.
type RunsTable = 'onboarding_runs' | 'offboarding_runs';

async function load<S extends string>(
  orgId: string,
  table: RunsTable,
): Promise<Partial<Record<S, StoredStepState<S>>>> {
  const res = await query<RunRow>(
    `SELECT step, status, attempt, idempotency_key, result_json, error,
            (extract(epoch from updated_at) * 1000)::double precision AS updated_at_ms
       FROM ${table} WHERE org_id = $1`,
    [orgId],
  );
  const out: Partial<Record<S, StoredStepState<S>>> = {};
  for (const r of res.rows) {
    const step = r.step as S;
    out[step] = {
      step,
      status: r.status as StepState<S>['status'],
      attempt: r.attempt,
      idempotencyKey: r.idempotency_key,
      result: r.result_json ?? undefined,
      error: r.error ?? undefined,
      updatedAtMs: r.updated_at_ms,
    };
  }
  return out;
}

async function save<S extends string>(orgId: string, state: StepState<S>, table: RunsTable): Promise<void> {
  await query(
    `INSERT INTO ${table} (org_id, step, status, attempt, idempotency_key, result_json, error, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (org_id, step) DO UPDATE SET
       status = EXCLUDED.status,
       attempt = EXCLUDED.attempt,
       idempotency_key = EXCLUDED.idempotency_key,
       result_json = EXCLUDED.result_json,
       error = EXCLUDED.error,
       updated_at = now()`,
    [
      orgId,
      state.step,
      state.status,
      state.attempt,
      state.idempotencyKey,
      state.result ? JSON.stringify(state.result) : null,
      state.error ?? null,
    ],
  );
}

export async function loadStates(
  orgId: string,
): Promise<Partial<Record<OnboardingStepId, StoredStepState<OnboardingStepId>>>> {
  return load<OnboardingStepId>(orgId, 'onboarding_runs');
}

export async function saveState(orgId: string, state: StepState<OnboardingStepId>): Promise<void> {
  await save(orgId, state, 'onboarding_runs');
}

export async function loadOffboardStates(
  orgId: string,
): Promise<Partial<Record<OffboardingStepId, StoredStepState<OffboardingStepId>>>> {
  return load<OffboardingStepId>(orgId, 'offboarding_runs');
}

export async function saveOffboardState(orgId: string, state: StepState<OffboardingStepId>): Promise<void> {
  await save(orgId, state, 'offboarding_runs');
}

// A step the process died inside stays 'running' forever, and a running step is
// never re-selected — so without this a run interrupted by a BFF restart (every
// redeploy, since the deployment is a single replica) could not be resumed: a
// teardown would leave infrastructure and spend behind, and an onboarding would
// stick on a spinner the wizard can never clear. Only called for an org this
// process has no live machine for, so it cannot race itself.
async function resetStaleStates(orgId: string, table: RunsTable): Promise<number> {
  const res = await query(
    `UPDATE ${table} SET status = 'pending', updated_at = now()
      WHERE org_id = $1 AND status = 'running'`,
    [orgId],
  );
  return res.rowCount ?? 0;
}

export function resetStaleOffboardStates(orgId: string): Promise<number> {
  return resetStaleStates(orgId, 'offboarding_runs');
}

export function resetStaleOnboardStates(orgId: string): Promise<number> {
  return resetStaleStates(orgId, 'onboarding_runs');
}
