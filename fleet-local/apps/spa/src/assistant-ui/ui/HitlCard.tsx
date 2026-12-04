// The structured half of a paused run. When kagent pauses on input-required it
// attaches a typed payload (go/api/a2a/hitl.go): a set of tool calls awaiting a
// yes/no, or questions with fixed choices. The BFF carries that payload on the
// interrupt's metadata, and this card compiles it into an A2UI form surface —
// pickers and buttons the renderer owns — so the decision UI is generated on
// the fly from what the harness asked for. The action events come back and are
// re-serialized into the declared HITL extension the controller parses, which
// keeps the resume payload byte-compatible with the server-side validator.

import { useMemo, useState } from 'react';
import type { FC } from 'react';
import { useAgUiInterrupts, useAgUiSubmitInterruptResponses } from '@assistant-ui/react-ag-ui';
import { A2uiHitl } from '../a2ui/A2uiHitl';
import {
  buildAskUserMessages,
  buildToolApprovalMessages,
  EVENT_APPROVAL_DENY_ALL,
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
  // Keyed by the interrupt so selections from a question that was already
  // answered can never ride into the next one.
  if (hitl.type === HITL_TYPE_TOOL_APPROVAL_REQUEST) {
    return <ToolApproval key={pending.id} request={hitl as unknown as HitlToolApprovalRequest} interruptId={pending.id} onAnswerError={onAnswerError} />;
  }
  if (hitl.type === HITL_TYPE_ASK_USER_REQUEST) {
    return <AskUser key={pending.id} request={hitl as unknown as HitlAskUserRequest} interruptId={pending.id} onAnswerError={onAnswerError} />;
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

const ToolApproval: FC<{ request: HitlToolApprovalRequest; interruptId: string } & ErrorSink> = ({ request, interruptId, onAnswerError }) => {
  // A nested request (from a child agent) decides the child's tools, and kagent
  // validates the response against exactly that list (hitl.go ValidateToolApprovalResponse).
  const tools = request.nested?.tools ?? request.tools ?? [];
  const messages = useMemo(() => buildToolApprovalMessages(request, interruptId), [request, interruptId]);
  const [hint, setHint] = useState('');
  const send = useSubmitGuard({ onAnswerError });

  async function respond(approvals: { id: string; approved: boolean }[]) {
    if (await send([{ interruptId, status: 'resolved', payload: { type: 'tool_approval_response', approvals } }])) {
      setHint('');
    }
  }

  function handleEvent(name: string, context: Record<string, unknown>) {
    if (name === EVENT_HITL_ABANDON) {
      void send([{ interruptId, status: 'cancelled' }]);
      return;
    }
    if (name === EVENT_APPROVAL_DENY_ALL) {
      void respond(tools.map((tool) => ({ id: tool.id, approved: false })));
      return;
    }
    if (name !== EVENT_APPROVAL_SUBMIT) return;
    const decisions = (context.decisions ?? {}) as Record<string, unknown>;
    const picked = tools.map((_, index) => selectedStrings(decisions[`t${index}`])[0]);
    if (picked.some((decision) => decision !== 'approve' && decision !== 'deny')) {
      setHint(`Decide ${picked.filter((decision) => decision === 'approve' || decision === 'deny').length}/${tools.length} — every tool needs Approve or Deny.`);
      return;
    }
    void respond(tools.map((tool, index) => ({ id: tool.id, approved: picked[index] === 'approve' })));
  }

  return (
    <div className="aui-hitl-card" role="group" aria-label="Tool approval requested">
      <A2uiHitl messages={messages} onEvent={handleEvent} />
      {hint ? <p className="aui-hitl-hint">{hint}</p> : null}
    </div>
  );
};

const AskUser: FC<{ request: HitlAskUserRequest; interruptId: string } & ErrorSink> = ({ request, interruptId, onAnswerError }) => {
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
      {hint ? <p className="aui-hitl-hint">{hint}</p> : null}
    </div>
  );
};
