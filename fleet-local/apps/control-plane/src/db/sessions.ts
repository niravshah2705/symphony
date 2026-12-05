import { one, query } from './client.ts';
import type { Outcome } from '../a2a/contract.ts';

export interface SessionRow {
  id: string;
  org_id: string;
  project_id: string;
  user_id: string;
  agent_name: string;
  agent_namespace: string;
  model: string | null;
  kagent_session_id: string | null;
  kagent_task_id: string | null;
  status: string;
  tier: string;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number | null;
  metered_at: string | null;
  outcome: string | null;
  close_reason: string | null;
  meter_seconds: number | null;
  billed_seconds: number | null;
  awaiting_since: string | null;
  // When an approval prompt stops being somebody's decision and becomes the
  // platform's problem. See pauseTurn.
  awaiting_until: string | null;
  turn: number;
  metered_seconds: number | null;
  metered_outcome: string | null;
  thread_id: string | null;
}

const COLS =
  'id, org_id, project_id, user_id, agent_name, agent_namespace, model, kagent_session_id, kagent_task_id, status, tier, started_at, ended_at, duration_seconds, metered_at, outcome, close_reason, meter_seconds, billed_seconds, awaiting_since, turn, metered_seconds, metered_outcome, thread_id, awaiting_until';

export async function createSession(input: {
  orgId: string;
  projectId: string;
  userId: string;
  agentName: string;
  agentNamespace: string;
  model?: string;
  tier?: string;
  threadId?: string;
}): Promise<SessionRow> {
  const row = await one<SessionRow>(
    `INSERT INTO sessions (org_id, project_id, user_id, agent_name, agent_namespace, model, tier, thread_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLS}`,
    [
      input.orgId,
      input.projectId,
      input.userId,
      input.agentName,
      input.agentNamespace,
      input.model ?? null,
      input.tier ?? 'gvisor-default',
      input.threadId ?? null,
    ],
  );
  if (!row) throw new Error('session insert returned no row');
  return row;
}

export async function setKagentIds(sessionId: string, kagentSessionId: string, kagentTaskId?: string): Promise<void> {
  await query('UPDATE sessions SET kagent_session_id = $2, kagent_task_id = COALESCE($3, kagent_task_id) WHERE id = $1', [
    sessionId,
    kagentSessionId,
    kagentTaskId ?? null,
  ]);
}

export async function getSession(id: string): Promise<SessionRow | undefined> {
  return one<SessionRow>(`SELECT ${COLS} FROM sessions WHERE id = $1`, [id]);
}

export async function listSessions(orgId: string, projectId?: string): Promise<SessionRow[]> {
  const res = projectId
    ? await query<SessionRow>(`SELECT ${COLS} FROM sessions WHERE org_id = $1 AND project_id = $2 ORDER BY started_at DESC`, [orgId, projectId])
    : await query<SessionRow>(`SELECT ${COLS} FROM sessions WHERE org_id = $1 ORDER BY started_at DESC`, [orgId]);
  return res.rows;
}

// How many turns an org still has streaming. Offboarding waits on this before
// deleting the namespace: a turn killed mid-pump classifies as upstream_error and
// is NOT settled, so tearing down underneath it writes real compute off.
export async function countRunningSessions(orgId: string): Promise<number> {
  const row = await one<{ n: string }>(
    "SELECT count(*)::text AS n FROM sessions WHERE org_id = $1 AND status = 'running'",
    [orgId],
  );
  return Number(row?.n ?? 0);
}

// One turn of a conversation, settled. duration_seconds stays the session's wall
// clock (the human-facing total); the billable amount is meter_seconds, the time
// an agent stream actually ran. outcome says WHICH terminal it was and reason
// carries the agent's own explanation when it failed — together they are what the
// UI renders instead of "(no output)".
//
// meter_seconds is CUMULATIVE for the conversation, seeded from what history has
// already invoiced (billed_seconds, or the legacy wall clock) so a turn's compute
// is never counted twice and the sweeper's delta is never negative.
export async function settleTurn(
  sessionId: string,
  seconds: number,
  outcome: Outcome,
  reason: string | null = null,
): Promise<SessionRow | undefined> {
  return one<SessionRow>(
    `UPDATE sessions
        SET status = 'closed', ended_at = now(),
            duration_seconds = EXTRACT(EPOCH FROM (now() - started_at)),
            meter_seconds = COALESCE(meter_seconds, billed_seconds, duration_seconds, 0) + $2,
            outcome = $3, close_reason = $4, awaiting_since = NULL, awaiting_until = NULL
      WHERE id = $1 AND status <> 'closed'
      RETURNING ${COLS}`,
    [sessionId, seconds > 0 ? seconds : 0, outcome, reason],
  );
}

// input-required / auth-required: the agent is waiting on a human. The turn keeps
// the compute it already spent, but the row stays open so the wait itself is
// never billed and the conversation can resume.
//
// `until` is the deadline after which the platform answers FOR the human — with a
// denial, never an approval (see hitl/timeout.ts). It lives on the row rather than in
// the process that streamed the turn because the reader is gone by then: the pause
// closed the stream, and a browser tab is not a place a timer can survive in. A NULL
// deadline means this row was paused before the deadline existed, so the sweep skips
// it instead of inventing one.
export async function pauseTurn(
  sessionId: string,
  seconds: number,
  reason: string | null = null,
  until?: string,
): Promise<SessionRow | undefined> {
  return one<SessionRow>(
    `UPDATE sessions
        SET status = 'awaiting_input', awaiting_since = now(), awaiting_until = $4, outcome = 'awaiting_input',
            meter_seconds = COALESCE(meter_seconds, billed_seconds, duration_seconds, 0) + $2,
            close_reason = COALESCE($3, close_reason)
      WHERE id = $1 AND status <> 'closed'
      RETURNING ${COLS}`,
    [sessionId, seconds > 0 ? seconds : 0, reason, until ?? null],
  );
}

// A turn of an EXISTING conversation re-arms the row for its own outcome and
// error fields. meter_seconds is NOT reset — it is the conversation's cumulative
// compute, and the sweeper bills the delta against billed_seconds, which is what
// keeps a turn that settles before the next 60s sweep from being discarded.
export async function beginTurn(sessionId: string): Promise<void> {
  await query(
    `UPDATE sessions
        SET status = 'running', turn = turn + 1, metered_at = NULL, turn_started_at = now(),
            outcome = NULL, close_reason = NULL, awaiting_since = NULL, awaiting_until = NULL
      WHERE id = $1`,
    [sessionId],
  );
}

// Closes a turn that is still 'running' although its reader is gone. That happens
// when the process streaming it dies mid-turn — a rollout, an eviction, an OOM — so
// no pump is left to settle the row.
//
// Nothing else does: an open row is never metered (the sweeper only reads settled
// ones) and it holds that org's offboarding gate open, which waits for zero running
// sessions. The bound comes from the transport, not a guess: the ingress and the
// oauth2-proxy both carry upstream-timeout=1800s, so a stream cannot legitimately be
// older than that.
//
// The caller's outcome is a platform fault, which settlementPolicy writes off at 0
// seconds — the honest verdict when nobody knows how much of the turn actually
// streamed. So meter_seconds is NOT advanced here: the elapsed window is time the
// platform lost, not compute an agent ran, and inventing a measurement would put a
// number a customer could be billed onto a statement nobody can attest to.
//
// One consequence is accepted rather than worked around: a row that still owed
// compute from an EARLIER turn (paused, with the emit failing) is written off along
// with the turn that died, because outcome is per-row and upstream_error means "the
// platform broke, charge nothing". The exposure is one sweep interval of already
// measured seconds on a path that needs a repeated Flexprice failure, and the
// alternative — a nonzero duration on an upstream_error event — would break the
// clean rule every failure alert reads.
export async function abandonStaleTurns(cutoff: Date, outcome: Outcome): Promise<SessionRow[]> {
  const res = await query<SessionRow>(
    `UPDATE sessions
        SET status = 'closed', ended_at = now(),
            duration_seconds = EXTRACT(EPOCH FROM (now() - started_at)),
            outcome = $3, close_reason = $1, awaiting_since = NULL, awaiting_until = NULL
      WHERE status = 'running' AND turn_started_at < $2
      RETURNING ${COLS}`,
    ['the turn outlived the stream reading it — the platform lost it', cutoff, outcome],
  );
  return res.rows;
}

// The A2A contextId is the conversation handle the browser holds, so
// continuation resolves by it rather than by the BFF's own row id.
export async function findSessionByContext(orgId: string, projectId: string, contextId: string): Promise<SessionRow | undefined> {
  return one<SessionRow>(
    `SELECT ${COLS} FROM sessions WHERE org_id = $1 AND project_id = $2 AND kagent_session_id = $3`,
    [orgId, projectId, contextId],
  );
}

// A task id is not tenant-scoped upstream, so the facade resolves which agent
// owns a task through the session row that recorded it — that lookup IS the
// cross-tenant check, and GetTask then confirms the task's own context id.
export async function findSessionByTask(orgId: string, projectId: string, taskId: string): Promise<SessionRow | undefined> {
  return one<SessionRow>(
    `SELECT ${COLS} FROM sessions
      WHERE org_id = $1 AND project_id = $2 AND kagent_task_id = $3
      ORDER BY started_at DESC LIMIT 1`,
    [orgId, projectId, taskId],
  );
}

// The AG-UI client mints its own threadId and never learns the A2A contextId, so
// a resumed conversation arrives identified by the thread handle alone. Project
// scope is the tenant check here, exactly as in the two lookups above.
export async function findSessionByThread(orgId: string, projectId: string, threadId: string): Promise<SessionRow | undefined> {
  return one<SessionRow>(
    `SELECT ${COLS} FROM sessions WHERE org_id = $1 AND project_id = $2 AND thread_id = $3`,
    [orgId, projectId, threadId],
  );
}

export async function listContextIds(orgId: string, projectId: string): Promise<string[]> {
  const res = await query<{ kagent_session_id: string }>(
    `SELECT DISTINCT kagent_session_id FROM sessions
      WHERE org_id = $1 AND project_id = $2 AND kagent_session_id IS NOT NULL`,
    [orgId, projectId],
  );
  return res.rows.map((row) => row.kagent_session_id);
}

// Turns owed an accounting. 'awaiting_input' is included on purpose: a turn that
// paused did real compute before it paused, and that must not vanish. What must
// NOT be billed is the wait itself, which is why this compares the measured
// stream windows against what has already been invoiced and never the wall
// clock. A NULL meter_seconds means the row predates measurement, so the only
// signal that it is still owing is metered_at.
// Deliberately org-blind: offboarding removes an organisation's membership and its
// infrastructure, never its accounting. A turn that ran while the org was live is
// billed after the org is gone, so this must not grow a status join.
export async function listUnmeteredSettled(): Promise<SessionRow[]> {
  const res = await query<SessionRow>(
    `SELECT ${COLS} FROM sessions
      WHERE status IN ('closed', 'awaiting_input')
        AND ( meter_seconds > COALESCE(billed_seconds, 0)
              OR (meter_seconds IS NULL AND metered_at IS NULL) )
      ORDER BY started_at, turn`,
  );
  return res.rows;
}

// Records WHAT was accounted, not just that something was, so a disputed line on
// a statement can be explained from the row alone. billed_seconds moves up to
// everything measured — a turn the platform broke is written off, not left in
// the sweep forever — while metered_seconds says how much of it was invoiced.
export async function markMetered(sessionId: string, seconds: number, outcome: Outcome): Promise<void> {
  await query(
    `UPDATE sessions
        SET metered_at = now(), metered_seconds = $2, metered_outcome = $3,
            billed_seconds = COALESCE(meter_seconds, COALESCE(billed_seconds, 0) + $2)
      WHERE id = $1`,
    [sessionId, seconds, outcome],
  );
}

// Paused turns whose approval deadline has passed, claimed as they are read.
//
// The claim IS the read: `FOR UPDATE SKIP LOCKED` inside the subselect means a second
// replica running the same sweep takes different rows instead of posting the same
// denial twice, and clearing `awaiting_until` in the same statement means a row that is
// being answered stops being owed an answer. A row paused before this column existed has
// no deadline and is skipped rather than back-dated — nobody asked it a question the
// harness would accept an answer for.
export async function claimExpiredApprovals(now: Date, limit = 20): Promise<SessionRow[]> {
  const res = await query<SessionRow>(
    `UPDATE sessions SET awaiting_until = NULL
      WHERE id IN (
        SELECT id FROM sessions
         WHERE status = 'awaiting_input' AND awaiting_until IS NOT NULL AND awaiting_until <= $1
         ORDER BY awaiting_until
         FOR UPDATE SKIP LOCKED
         LIMIT $2
      )
      RETURNING ${COLS}`,
    [now, limit],
  );
  return res.rows;
}

// The denial could not be delivered — kagent was unreachable, not refusing. Hand the
// row back to the next sweep instead of leaving a claimed row that waits forever: the
// pause is real, so the deadline must stay real.
export async function rearmApprovalDeadline(sessionId: string, until: Date): Promise<void> {
  await query(`UPDATE sessions SET awaiting_until = $2 WHERE id = $1 AND status = 'awaiting_input'`, [sessionId, until]);
}