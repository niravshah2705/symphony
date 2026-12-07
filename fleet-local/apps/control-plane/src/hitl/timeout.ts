// An approval prompt is a question to a human, and a human can be absent. This is the
// leg that closes the loop when nobody answers: a paused turn whose deadline passed gets
// a DENIAL posted on its behalf, so the task unblocks, the row settles, and the org's
// offboarding gate clears.
//
// Why it lives in the BFF and not in the harness. The pause is a real A2A task with a
// journaled pending request (go/harness/claude/internal/driver/deferred.go), so the only
// way to end it is a resume or a cancel — both of which are client calls. A timer inside
// the Actor would be a second, invisible decider with no identity to answer as, and a
// timer in the browser is a promise that dies with the tab. The BFF is the one process
// that both owns the row and can mint the session token the controller accepts.
//
// What it is never allowed to become: an auto-approve. The whole point of the pause is
// that a machine does not get to make this call unattended, so expiry answers `false`
// with a reason, and a prompt that can only be answered with new information (an
// ask_user_request) is cancelled rather than answered for.

import { randomUUID } from 'node:crypto';
import { HITL_EXTENSION_URI, a2aFacadeBase } from '@fleet-local/shared';
import { config } from '../config.ts';
import { harnessFor, identityHeaders, type FacadeContext } from '../a2a/facade.ts';
import { claimExpiredApprovals, rearmApprovalDeadline, settleTurn, type SessionRow } from '../db/sessions.ts';
import { getUser } from '../db/users.ts';
import { A2ARequestError } from '../a2a/contract.ts';
import { inspectFrame } from '../a2a/translate.ts';
import { cancelTask, rpcEnvelope, type A2AMessage } from '../kagent/a2a.ts';
import { mintSession } from '../auth/session.ts';

const REASON = 'approval timed out';

interface ApprovalRequestShape {
  type?: string;
  tools?: { id?: string }[];
  nested?: { tools?: { id?: string }[] };
}

// The ids a resume has to name. kagent validates the response against the pending
// request (go/api/a2a/hitl.go ValidateToolApprovalResponse), and a nested child request
// is the one being decided — the same rule HitlCard follows.
export function pendingApprovalIds(hitl: Record<string, unknown> | undefined): string[] {
  const req = hitl as ApprovalRequestShape | undefined;
  const tools = req?.nested?.tools ?? req?.tools ?? [];
  return tools.map((tool) => tool?.id ?? '').filter((id) => id !== '');
}

// The turn nobody answered: one denial per pending tool id, declared on the HITL
// extension exactly as the browser's card declares it. Exported so the wire shape is
// covered by a test instead of by a live canary alone.
export function denialResume(taskId: string, ids: string[]): A2AMessage {
  return {
    messageId: randomUUID(),
    role: 'ROLE_USER',
    parts: [{ text: `Approval timed out after ${config.hitlTimeoutMinutes} minutes.` }],
    taskId,
    metadata: {
      [HITL_EXTENSION_URI]: {
        type: 'tool_approval_response',
        approvals: ids.map((id) => ({ id, approved: false, rejection_reason: REASON })),
      },
    },
    extensions: [HITL_EXTENSION_URI],
  };
}

async function contextFor(session: SessionRow, log: FacadeContext['log']): Promise<FacadeContext | undefined> {
  const user = await getUser(session.user_id);
  if (!user) {
    log?.('approval sweep: session has no user row', { session: session.id });
    return undefined;
  }
  const bearer = await mintSession({ uid: user.id, email: user.email });
  return {
    orgId: session.org_id,
    projectId: session.project_id,
    userId: user.id,
    email: user.email,
    bearer,
    // The project's facade base, not the bare origin: `facadeBase` is the value an agent
    // card gets rewritten to, and the two route legs (a2a, agui) both name the per-project
    // path. A card minted from here pointing at `/` would be an unusable endpoint.
    facadeBase: a2aFacadeBase(config.publicOrigin, session.org_id, session.project_id),
    log,
  };
}

// Reads the pending request from the task rather than from anything stored at pause
// time: the harness is the only writer of what it is waiting for, and a copy here would
// be a second answer to keep in sync (the tool may already have been decided by a
// decision that raced this sweep).
async function pendingHitl(ctx: FacadeContext, session: SessionRow, taskId: string): Promise<Record<string, unknown> | undefined> {
  const rpc = await rpcEnvelope(session.agent_namespace, session.agent_name, identityHeaders(ctx, session.kagent_session_id ?? session.id), 'GetTask', { id: taskId });
  if (rpc.status >= 400) return undefined;
  return inspectFrame(JSON.stringify(rpc.body))?.hitl;
}

// What a delivered denial means for the row. The reply BODY is deliberately not consulted: it is
// the task as it stood when the message was accepted — still input-required, because the actor
// resumes after it answers — and a pause read back out of that snapshot would re-arm the deadline
// this leg just spent itself on. Only the transport outcome can decide, and only three ways.
export function deliverySettlement(status: number): 'settled' | 'gone' | 'retry' {
  if (status >= 400) return status === 404 ? 'gone' : 'retry';
  return 'settled';
}

// One expired pause, answered. Returns what it did, for the log line and the tests.
export async function expireApproval(session: SessionRow): Promise<string> {
  const log = (message: string, extra?: Record<string, unknown>) =>
    console.warn(`approval sweep: ${message}`, extra ?? '');
  const taskId = session.kagent_task_id;
  if (!taskId) {
    // Nothing to answer: the row paused before task ids were recorded, or the pump died
    // between creating the task and binding it. Close the row as the platform-side
    // terminal it is; the harness's own grace handles the orphaned actor.
    await settleTurn(session.id, 0, 'cancelled', `${REASON} and the task handle was never recorded`);
    return 'closed-unbound';
  }
  const ctx = await contextFor(session, log);
  if (!ctx) {
    // The claim already cleared the deadline, so returning here without re-arming leaves a row that
    // reads `awaiting_input` with `awaiting_until IS NULL` — a pause the next sweep can never claim
    // again. A user row that went missing is a reason to retry, not a reason to strand the session.
    await rearmApprovalDeadline(session.id, new Date(Date.now() + config.sweeperIntervalSeconds * 1000));
    return 'retried-no-user';
  }

  let hitl: Record<string, unknown> | undefined;
  try {
    hitl = await pendingHitl(ctx, session, taskId);
  } catch (err) {
    // Unreachable is not a refusal. Put the deadline one interval out so the next sweep
    // tries again rather than losing the row to a transient kagent outage.
    await rearmApprovalDeadline(session.id, new Date(Date.now() + config.sweeperIntervalSeconds * 1000));
    log(`gettask failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
    return 'retried';
  }

  const ids = pendingApprovalIds(hitl);
  if (ids.length > 0) {
    // Not sendTurn, deliberately: what SendMessage replies with is the task as it stood when the
    // message was accepted — still input-required, because the actor resumes after it answers — and
    // sendTurn reads any such reply as a fresh pause. An expiry that re-armed its own deadline would
    // leave the row awaiting a human who has already been answered for, which is the opposite of the
    // one thing this leg exists to guarantee.
    // The harness the resumed turn runs on, from the session's own model row: the LLM
    // calls this denial unblocks are metered against the header carried here, and naming
    // no harness would bill a claude/opencode turn to the kagent default. selectCatalog
    // only filters rows, so the full catalog answers with the same runtime openTurn used.
    const harness = harnessFor(config.modelCatalog, session.model ?? undefined);
    const rpc = await rpcEnvelope(session.agent_namespace, session.agent_name, identityHeaders(ctx, session.kagent_session_id ?? session.id, harness), 'SendMessage', { message: denialResume(taskId, ids) }, 120_000);
    const delivery = deliverySettlement(rpc.status);
    if (delivery === 'retry') {
      // Undelivered is not answered: the pause is still real, so the deadline stays real.
      await rearmApprovalDeadline(session.id, new Date(Date.now() + config.sweeperIntervalSeconds * 1000));
      log(`denial refused for ${session.id}: ${rpc.status}`);
      return 'retried-denial-refused';
    }
    if (delivery === 'gone') {
      await settleTurn(session.id, 0, 'cancelled', `${REASON} and the task no longer exists`);
      return 'closed-gone';
    }
    // 'cancelled', not 'completed': what closed here is the human's chance to decide. The turn the
    // denial unblocks streams to nobody, so the platform has not observed it finish — and an outcome
    // it did not observe is one it must not bill.
    await settleTurn(session.id, 0, 'cancelled', `${REASON}; the platform denied ${ids.length} pending call(s)`);
    return `denied:${ids.length}`;
  }

  // Either an ask_user_request — which has no honest automatic answer, since the whole
  // reason it paused is that the agent needs information only a human has — or a task
  // that already moved on and has nothing pending. Cancel is the correct verb for the
  // first and is harmless for the second; the row closes either way, because a pause the
  // harness is not holding cannot be held open by us.
  const rpc = await cancelTask(session.agent_namespace, session.agent_name, identityHeaders(ctx, session.kagent_session_id ?? session.id), taskId);
  const cancel = deliverySettlement(rpc.status);
  if (cancel === 'retry') {
    await rearmApprovalDeadline(session.id, new Date(Date.now() + config.sweeperIntervalSeconds * 1000));
    log(`cancel refused for ${session.id}: ${rpc.status}`);
    return 'retried-cancel-refused';
  }
  // A vanished task is terminal, not transient: re-arming a deadline nobody can ever answer would
  // keep the row — and the org's offboarding gate — waiting on an actor that no longer exists.
  await settleTurn(session.id, 0, 'cancelled', cancel === 'gone'
    ? `${REASON} and the task no longer exists`
    : `${REASON} (${hitl?.type ?? 'no pending request on the task'})`);
  return cancel === 'gone' ? 'closed-gone' : 'cancelled';
}

// Sweeps every expired pause once. Returns how many rows it acted on. A row that throws
// is logged and left for the next pass: one tenant's wedged actor must not stop the
// others from clearing, and the deadline is already NULL from the claim, so a failure
// here would strand the row unless the per-row path rearms it (expireApproval does).
export async function sweepApprovalTimeouts(now: Date = new Date()): Promise<number> {
  const rows = await claimExpiredApprovals(now);
  let handled = 0;
  for (const row of rows) {
    try {
      const outcome = await expireApproval(row);
      handled += 1;
      console.warn(`approval sweep: session ${row.id} org ${row.org_id} -> ${outcome}`);
    } catch (err) {
      // An A2ARequestError from a task that is simply gone is terminal, not transient.
      if (err instanceof A2ARequestError && err.statusCode === 404) {
        await settleTurn(row.id, 0, 'cancelled', `${REASON} and the task no longer exists`).catch(() => undefined);
        handled += 1;
        continue;
      }
      await rearmApprovalDeadline(row.id, new Date(Date.now() + config.sweeperIntervalSeconds * 1000)).catch(() => undefined);
      console.error(`approval sweep: failed to answer session ${row.id}:`, err instanceof Error ? err.message : err);
    }
  }
  return handled;
}

export function startApprovalTimeoutSweep(): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    void sweepApprovalTimeouts().catch((err) => console.error('approval sweep error:', err));
  }, config.sweeperIntervalSeconds * 1000);
  timer.unref();
  return timer;
}
