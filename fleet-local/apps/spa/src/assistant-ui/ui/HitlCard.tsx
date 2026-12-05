// The structured half of a paused run. When kagent pauses on input-required it
// attaches a typed payload (go/api/a2a/hitl.go): a set of tool calls awaiting a
// yes/no, or questions with fixed choices. The BFF carries that payload on the
// interrupt's metadata, and this card compiles it into an A2UI form surface —
// pickers and buttons the renderer owns — so the decision UI is generated on
// the fly from what the harness asked for. The action events come back and are
// re-serialized into the declared HITL extension the controller parses, which
// keeps the resume payload byte-compatible with the server-side validator.

import { useEffect, useMemo, useState } from 'react';
import type { FC } from 'react';
import { useAgUiInterrupts, useAgUiSubmitInterruptResponses } from '@assistant-ui/react-ag-ui';
import { A2uiHitl } from '../a2ui/A2uiHitl';
import {
  buildAskUserMessages,
  buildToolApprovalMessages,
  EVENT_APPROVAL_SUBMIT,
  EVENT_ASK_USER_SUBMIT,
  EVENT_HITL_ABANDON,
  HITL_TYPE_ASK_USER_REQUEST,
  HITL_TYPE_TOOL_APPROVAL_REQUEST,
  type HitlAskUserRequest,
  type HitlTool,
  type HitlToolApprovalRequest,
} from '../a2ui/hitlSurface';

export type { HitlAskUserRequest, HitlTool, HitlToolApprovalRequest };

export interface HitlCardProps {
  onAnswerError?: (message: string) => void;
}

export const HitlCard: FC<HitlCardProps> = ({ onAnswerError }) => {
  const pending = useAgUiInterrupts()[0];
  const hitl = (pending?.metadata as { hitl?: Record<string, unknown> } | undefined)?.hitl;
  if (!pending || !hitl) return null;
  // AG-UI's own expiry, carried verbatim from the BFF's row. The client library
  // refuses a response submitted after it, so the countdown and the refusal agree.
  const { id, expiresAt } = pending;
  // Keyed by the interrupt so selections from a question that was already
  // answered can never ride into the next one.
  if (hitl.type === HITL_TYPE_TOOL_APPROVAL_REQUEST) {
    return <ToolApproval key={id} request={hitl as unknown as HitlToolApprovalRequest} interruptId={id} expiresAt={expiresAt} onAnswerError={onAnswerError} />;
  }
  if (hitl.type === HITL_TYPE_ASK_USER_REQUEST) {
    return <AskUser key={id} request={hitl as unknown as HitlAskUserRequest} interruptId={id} expiresAt={expiresAt} onAnswerError={onAnswerError} />;
  }
  return null;
};

type ErrorSink = { onAnswerError?: (message: string) => void };

function useSubmitGuard({ onAnswerError }: ErrorSink) {
  const submit = useAgUiSubmitInterruptResponses();
  return async (payload: unknown): Promise<boolean> => {
    try {
      await submit(payload as Parameters<typeof submit>[0]);
      return true;
    } catch (err) {
      onAnswerError?.(err instanceof Error ? err.message : String(err));
      return false;
    }
  };
}

/** A2UI binds a DynamicStringList; a mutually-exclusive pick arrives as a one-item array. */
function selectedStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

// The pause is on a clock, and the clock is the BFF's, not the browser's: when it runs
// out the platform posts a denial so the task cannot sit in input-required forever
// (apps/control-plane/src/hitl/timeout.ts). Saying so is what keeps "no answer" from
// reading as "still waiting". A card with no deadline simply omits the line — the BFF
// only advertises one it actually wrote to the row.
const Countdown: FC<{ expiresAt?: string; onExpiry?: 'denied' | 'cancelled' }> = ({ expiresAt, onExpiry = 'denied' }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  if (!expiresAt) return null;
  const seconds = Math.round((new Date(expiresAt).getTime() - now) / 1000);
  if (!Number.isFinite(seconds)) return null;
  if (seconds <= 0) return <p className="aui-hitl-note">This request has expired: the platform is {onExpiry === 'denied' ? 'denying it' : 'cancelling the turn'}.</p>;
  const mins = Math.floor(seconds / 60);
  return (
    <p className="aui-hitl-note" aria-live="off">
      {mins > 0 ? `${mins}m ${seconds % 60}s` : `${seconds}s`} left to answer — after that it is {onExpiry} automatically.
    </p>
  );
};

// "Cancel" on an AG-UI resume is an order, not text: the BFF turns it into a
// CancelTask on the paused A2A task, so the harness stops waiting. The A2UI surface
// carries its own copy for a live request; this is the one for the after state,
// where a denial that arrived too late still leaves the run waiting.
const Abandon: FC<{ interruptId: string } & ErrorSink> = ({ interruptId, onAnswerError }) => {
  const send = useSubmitGuard({ onAnswerError });
  return (
    <button type="button" className="aui-button aui-button-outline" onClick={() => void send([{ interruptId, status: 'cancelled' }])}>
      Abandon task
    </button>
  );
};

const ToolApproval: FC<{ request: HitlToolApprovalRequest; interruptId: string; expiresAt?: string } & ErrorSink> = ({ request, interruptId, expiresAt, onAnswerError }) => {
  // A nested request (from a child agent) decides the child's tools, and kagent
  // validates the response against exactly that list (hitl.go ValidateToolApprovalResponse).
  const tools = request.nested?.tools ?? request.tools ?? [];
  const send = useSubmitGuard({ onAnswerError });
  // One call per surface, because that is what the runtime accepts: the harness executor
  // refuses a resume carrying more than one approval decision
  // (go/harness/runtime/a2a/executor.go, "runtime requires a single tool approval
  // decision"). A form that collected the set and sent it together looks usable and then
  // fails on the wire, so the remaining calls wait their turn — answering one lets the run
  // proceed, and it comes back with the next question if it needs one.
  const [decided, setDecided] = useState<Record<string, 'approved' | 'denied'>>({});
  const queued = tools.filter((tool) => !decided[tool.id]);
  const target = queued[0];
  const [hint, setHint] = useState('');
  const messages = useMemo(
    () => (target ? buildToolApprovalMessages({ ...request, tools: [target] }, interruptId, { singleDecision: true }) : []),
    [request, interruptId, target],
  );

  async function respond(tool: HitlTool, approved: boolean) {
    const response = {
      type: 'tool_approval_response',
      approvals: [{ id: tool.id, approved, ...(approved ? {} : { rejection_reason: 'denied in the app' }) }],
    };
    if (await send([{ interruptId, status: 'resolved', payload: response }])) {
      setHint('');
      setDecided((prev) => ({ ...prev, [tool.id]: approved ? 'approved' : 'denied' }));
    }
  }

  function handleEvent(name: string, context: Record<string, unknown>) {
    if (name === EVENT_HITL_ABANDON) {
      void send([{ interruptId, status: 'cancelled' }]);
      return;
    }
    if (name !== EVENT_APPROVAL_SUBMIT || !target) return;
    const decisions = (context.decisions ?? {}) as Record<string, unknown>;
    const picked = selectedStrings(decisions.t0)[0];
    if (picked !== 'approve' && picked !== 'deny') {
      setHint(`Choose Approve or Deny for ${target.name} first.`);
      return;
    }
    void respond(target, picked === 'approve');
  }

  if (!target) {
    return (
      <div className="aui-hitl-card" role="group" aria-label="Tool approval requested">
        <p className="aui-hitl-title">Answers sent — waiting for the agent to continue.</p>
        <Countdown expiresAt={expiresAt} />
        <div className="aui-hitl-actions">
          <Abandon interruptId={interruptId} onAnswerError={onAnswerError} />
        </div>
      </div>
    );
  }

  return (
    <div className="aui-hitl-card" role="group" aria-label="Tool approval requested">
      {/* Keyed by the call: the renderer owns one processor per mount, so a remount is
          what drops the answered surface instead of stacking it above the next one. */}
      <A2uiHitl key={target.id} messages={messages} onEvent={handleEvent} />
      {queued.length > 1 ? (
        <ul className="aui-hitl-queue">
          {tools.map((tool) => (
            <li className="aui-hitl-tool" key={tool.id}>
              <span className="aui-hitl-tool-name">{tool.name}</span>
              <span className="aui-hitl-tool-state">{decided[tool.id] ?? (tool.id === target.id ? 'awaiting your decision' : 'queued')}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <Countdown expiresAt={expiresAt} />
      {hint ? <p className="aui-hitl-hint">{hint}</p> : null}
    </div>
  );
};

const AskUser: FC<{ request: HitlAskUserRequest; interruptId: string; expiresAt?: string } & ErrorSink> = ({ request, interruptId, expiresAt, onAnswerError }) => {
  const messages = useMemo(() => buildAskUserMessages(request, interruptId), [request, interruptId]);
  const [hint, setHint] = useState('');
  const send = useSubmitGuard({ onAnswerError });

  function handleEvent(name: string, context: Record<string, unknown>) {
    if (name === EVENT_HITL_ABANDON) {
      void send([{ interruptId, status: 'cancelled' }]);
      return;
    }
    if (name !== EVENT_ASK_USER_SUBMIT) return;
    const answers = (context.answers ?? {}) as Record<string, unknown>;
    const picked = request.questions.map((_, index) => selectedStrings(answers[`q${index}`]));
    if (picked.some((selection) => selection.length === 0)) {
      setHint('Pick an answer for every question before sending.');
      return;
    }
    void send([{ interruptId, status: 'resolved', payload: { type: 'ask_user_response', id: request.id, answers: picked.map((selection) => ({ answer: selection })) } }]).then((ok) => {
      if (ok) setHint('');
    });
  }

  return (
    <div className="aui-hitl-card" role="group" aria-label="The agent is asking">
      <A2uiHitl messages={messages} onEvent={handleEvent} />
      <Countdown expiresAt={expiresAt} onExpiry="cancelled" />
      {hint ? <p className="aui-hitl-hint">{hint}</p> : null}
    </div>
  );
};
