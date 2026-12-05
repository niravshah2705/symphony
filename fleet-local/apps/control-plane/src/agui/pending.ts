// A pause outlives the stream that announced it. RUN_FINISHED with an interrupt closed
// the SSE, so a browser that reloads — or a second tab on the same conversation, or the
// phone that picks up the question the laptop left open — has an empty transcript and no
// idea the agent is still waiting. The run endpoint cannot answer that: a run is a turn,
// and nobody is asking for one. This is the read-only half: what is this thread paused on
// right now, in the same shape the encoder put on the interrupt.
//
// One source of truth, deliberately. The question and its structured payload come from
// GetTask, because the harness owns what it is waiting for; the deadline comes from the
// session row, because the sweep that enforces it reads that column. A cached copy of the
// payload would be a second answer to keep in sync, and a task that moved on while nobody
// was looking would produce a card for a question that no longer exists — so a state that
// is no longer a pause returns nothing.

import { INTERRUPT_AUTH_REQUIRED, INTERRUPT_INPUT_REQUIRED } from '@fleet-local/shared';
import { findSessionByThread } from '../db/sessions.ts';
import { facadeGetTask, type FacadeContext } from '../a2a/facade.ts';
import { inspectFrame } from '../a2a/translate.ts';

/** The AG-UI Interrupt as the browser's runtime wants it: id, reason, and the two optional
 *  fields the card reads (the question text, and the typed HITL payload). */
export interface PendingInterrupt {
  id: string;
  reason: string;
  message?: string;
  expiresAt?: string;
  metadata?: { hitl: Record<string, unknown> };
}

export async function pendingInterrupt(ctx: FacadeContext, threadId: string): Promise<PendingInterrupt | null> {
  const session = await findSessionByThread(ctx.orgId, ctx.projectId, threadId);
  if (!session || session.status !== 'awaiting_input' || !session.kagent_task_id) return null;

  const rpc = await facadeGetTask(ctx, session.kagent_task_id);
  return pendingFromTask({ id: session.kagent_task_id, awaitingUntil: session.awaiting_until }, rpc.body);
}

/**
 * The pure half: the paused task's own reply, in whatever shape the binding sent it, read
 * against the row that holds the deadline. Split out because a reload is exactly the path a
 * unit test can hold still — the streamed interrupt is proven by the encoder's tests, and
 * this is the same answer rebuilt from a read after the stream closed.
 */
export function pendingFromTask(task: { id: string; awaitingUntil?: unknown }, body: unknown): PendingInterrupt | null {
  const frame = inspectFrame(JSON.stringify(body));
  if (!frame) return null;
  const reason =
    frame.state === INTERRUPT_AUTH_REQUIRED ? INTERRUPT_AUTH_REQUIRED
      : frame.state === INTERRUPT_INPUT_REQUIRED ? INTERRUPT_INPUT_REQUIRED
        : undefined;
  if (!reason) return null;

  const expiresAt = task.awaitingUntil ? new Date(task.awaitingUntil as string | number).toISOString() : undefined;
  return {
    // The resume names this id as the paused task, exactly as encode.ts does for a pause
    // it streamed live — so answering after a refresh is the same call it would have been.
    id: task.id,
    reason,
    ...(frame.statusMessage ? { message: frame.statusMessage } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(frame.hitl ? { metadata: { hitl: frame.hitl } } : {}),
  };
}
