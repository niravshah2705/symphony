// The structured half of a paused run. When kagent pauses on input-required it
// attaches a typed payload (go/api/a2a/hitl.go): a set of tool calls awaiting a
// yes/no, or questions with fixed choices. The BFF carries that payload on the
// interrupt's metadata, so this card renders the decision the harness actually
// asked for instead of a textbox, and the answer goes back as the declared
// HITL extension the controller parses.

import { useEffect, useState } from 'react';
import type { FC } from 'react';
import { useAgUiInterrupts, useAgUiSubmitInterruptResponses } from '@assistant-ui/react-ag-ui';

// Byte-identical to packages/shared/src/a2a.ts (the same local-spelling choice
// as FleetAgUiAgent.ts: the SPA does not import the shared package's .ts source).
const HITL_TYPE_TOOL_APPROVAL_REQUEST = 'tool_approval_request';
const HITL_TYPE_ASK_USER_REQUEST = 'ask_user_request';

interface HitlTool {
  id: string;
  call_id: string;
  name: string;
  args?: Record<string, unknown>;
}

interface HitlToolApprovalRequest {
  type: string;
  hint?: string;
  tools: HitlTool[];
  nested?: { tools: HitlTool[] };
}

interface HitlQuestion {
  question: string;
  choices: string[];
  multiple: boolean;
}

interface HitlAskUserRequest {
  type: string;
  id: string;
  questions: HitlQuestion[];
}

export interface HitlCardProps {
  onAnswerError?: (message: string) => void;
}

export const HitlCard: FC<HitlCardProps> = ({ onAnswerError }) => {
  const pending = useAgUiInterrupts()[0];
  const hitl = (pending?.metadata as { hitl?: Record<string, unknown> } | undefined)?.hitl;
  if (!pending || !hitl) return null;
  // AG-UI's own expiry, carried verbatim from the BFF's row. The client library
  // refuses a response submitted after it, so the countdown and the refusal agree.
  const expiresAt = pending.expiresAt;
  // Keyed by the interrupt so selections from a question that was already
  // answered can never ride into the next one.
  if (hitl.type === HITL_TYPE_TOOL_APPROVAL_REQUEST) {
    return <ToolApproval key={pending.id} request={hitl as unknown as HitlToolApprovalRequest} interruptId={pending.id} expiresAt={expiresAt} onAnswerError={onAnswerError} />;
  }
  if (hitl.type === HITL_TYPE_ASK_USER_REQUEST) {
    return <AskUser key={pending.id} request={hitl as unknown as HitlAskUserRequest} interruptId={pending.id} expiresAt={expiresAt} onAnswerError={onAnswerError} />;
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

const ToolApproval: FC<{ request: HitlToolApprovalRequest; interruptId: string; expiresAt?: string } & ErrorSink> = ({ request, interruptId, expiresAt, onAnswerError }) => {
  // A nested request (from a child agent) decides the child's tools, and kagent
  // validates the response against exactly that list (hitl.go ValidateToolApprovalResponse).
  const tools = request.nested?.tools ?? request.tools ?? [];
  const send = useSubmitGuard({ onAnswerError });
  // One call per submit, because that is what the runtime accepts: the fleet harness
  // executor refuses a resume carrying more than one decision
  // (go/harness/runtime/a2a/executor.go, "runtime requires a single tool approval
  // decision"). A card that collected a set and sent it together would look usable and
  // then fail on the wire, so the extra calls wait their turn — answering one lets the
  // run proceed, and it comes back with the next question if it needs one.
  const [decided, setDecided] = useState<Record<string, 'approved' | 'denied'>>({});
  const queued = tools.filter((tool) => !decided[tool.id]);
  const target = queued[0];

  async function respond(tool: HitlTool, approved: boolean) {
    const response = {
      type: 'tool_approval_response',
      approvals: [{ id: tool.id, approved, ...(approved ? {} : { rejection_reason: 'denied in the app' }) }],
    };
    if (await send([{ interruptId, status: 'resolved', payload: response }])) {
      setDecided((prev) => ({ ...prev, [tool.id]: approved ? 'approved' : 'denied' }));
    }
  }

  if (!target) {
    return (
      <div className="aui-hitl-card" role="group" aria-label="Tool approval requested">
        <p className="aui-hitl-title">Answers sent — waiting for the agent to continue.</p>
        <Abandon interruptId={interruptId} onAnswerError={onAnswerError} />
      </div>
    );
  }

  return (
    <div className="aui-hitl-card" role="group" aria-label="Tool approval requested">
      <p className="aui-hitl-title">{request.hint || `Approve ${target.name}?`}</p>
      <div className="aui-hitl-tool" key={target.id}>
        <span className="aui-hitl-tool-name">{target.name}</span>
        {target.args && Object.keys(target.args).length > 0 ? (
          <code className="aui-hitl-tool-args">{JSON.stringify(target.args)}</code>
        ) : null}
        <span className="aui-hitl-choices">
          <button type="button" className="aui-button aui-button-primary" aria-label={`Approve ${target.name}`} onClick={() => void respond(target, true)}>
            Approve
          </button>
          <button type="button" className="aui-button aui-button-outline" aria-label={`Deny ${target.name}`} onClick={() => void respond(target, false)}>
            Deny
          </button>
        </span>
      </div>
      {queued.length > 1 || Object.keys(decided).length > 0 ? (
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
      <div className="aui-hitl-actions">
        <Abandon interruptId={interruptId} onAnswerError={onAnswerError} />
      </div>
    </div>
  );
};

const AskUser: FC<{ request: HitlAskUserRequest; interruptId: string; expiresAt?: string } & ErrorSink> = ({ request, interruptId, expiresAt, onAnswerError }) => {
  const [picked, setPicked] = useState<string[][]>(() => request.questions.map(() => []));
  const send = useSubmitGuard({ onAnswerError });
  const answered = picked.every((answers) => answers.length > 0);

  function toggle(qIndex: number, choice: string, multiple: boolean) {
    setPicked((prev) =>
      prev.map((answers, i) => {
        if (i !== qIndex) return answers;
        if (!multiple) return [choice];
        return answers.includes(choice) ? answers.filter((a) => a !== choice) : [...answers, choice];
      }),
    );
  }

  async function respond() {
    const answers = picked.map((selection) => ({ answer: selection }));
    if (await send([{ interruptId, status: 'resolved', payload: { type: 'ask_user_response', id: request.id, answers } }])) {
      setPicked(request.questions.map(() => []));
    }
  }

  return (
    <div className="aui-hitl-card" role="group" aria-label="The agent is asking">
      {request.questions.map((question, qIndex) => (
        <div className="aui-hitl-question" key={`${request.id}:${qIndex}`}>
          <p className="aui-hitl-title">{question.question}</p>
          <div className="aui-hitl-choices">
            {question.choices.map((choice) => (
              <button
                type="button"
                key={choice}
                className={`aui-button aui-button-outline${picked[qIndex]?.includes(choice) ? ' aui-hitl-on' : ''}`}
                onClick={() => toggle(qIndex, choice, question.multiple)}
              >
                {choice}
              </button>
            ))}
          </div>
        </div>
      ))}
      <Countdown expiresAt={expiresAt} onExpiry="cancelled" />
      <div className="aui-hitl-actions">
        <button type="button" className="aui-button aui-button-primary" disabled={!answered} onClick={() => void respond()}>
          Send answer
        </button>
        <Abandon interruptId={interruptId} onAnswerError={onAnswerError} />
      </div>
    </div>
  );
};

// "Cancel" on an AG-UI resume is an order, not text: the BFF turns it into a
// CancelTask on the paused A2A task, so the harness stops waiting.
const Abandon: FC<{ interruptId: string } & ErrorSink> = ({ interruptId, onAnswerError }) => {
  const send = useSubmitGuard({ onAnswerError });
  return (
    <button type="button" className="aui-button aui-button-outline" onClick={() => void send([{ interruptId, status: 'cancelled' }])}>
      Abandon task
    </button>
  );
};
