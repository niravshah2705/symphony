import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { btnPressed, btnPrimary, btnQuiet, btnSecondary, field, num, th } from '../ui/controls';
import { A2uiHitl } from '../../assistant-ui/a2ui/A2uiHitl';
import {
  buildAskUserMessages,
  buildToolApprovalMessages,
  EVENT_ASK_USER_SUBMIT,
  EVENT_APPROVAL_SUBMIT,
  EVENT_HITL_ABANDON,
  type HitlAskUserRequest,
  type HitlTool,
  type HitlToolApprovalRequest,
} from '../../assistant-ui/a2ui/hitlSurface';
import type { A2uiWireMessage } from '../../assistant-ui/a2ui/hitlSurface';

interface Props {
  /** True when the run paused on a credential or consent step rather than a question. */
  auth: boolean;
  question: string;
  /** The typed HITL payload of a paused ask (interrupt.metadata.hitl), read as questions.
   *  Null for a pause with no question set attached — auth, or an older BFF — where free text
   *  is the whole of what can be sent. */
  ask: AskRequest | null;
  /** The typed HITL payload of a paused approval (interrupt.metadata.hitl), read as tool calls.
   *  A run that stopped because the harness will not make a call without a person must be answered
   *  with a decision, not with text: a typed reply carries no tool id, and kagent refuses it. */
  approval: ApprovalRequest | null;
  /** The paused interrupt's id: it names the A2UI surface, so a re-render for the next call is a
   *  new surface rather than a second createSurface for an id the processor holds. */
  interruptId?: string;
  /** AG-UI's own deadline, carried from the BFF's row. Its expiry is the platform posting a
   *  denial, so the card says so rather than leaving "no answer" reading as "still waiting". */
  expiresAt?: string;
  onAnswer: (answer: Answer) => void;
  onCancel: () => void;
}

/** One question the agent asked, as the harness declared it (go/api/a2a/hitl.go HITLQuestion):
 *  its text, the choices offered, and whether more than one may be taken. */
export interface AskQuestion {
  question: string;
  choices: string[];
  multiple: boolean;
}

export interface AskRequest {
  /** The paused request's id. The answer names that, not the interrupt: the harness refuses a
   *  response whose id is not the call it parked on (go/harness/qoder/internal/driver/ask.go). */
  id: string;
  questions: AskQuestion[];
  hint?: string;
}

/** One answer: the text that enters the transcript, and the payload that resumes the run.
 *  A choice card sends the structured HITL response; free text sends itself, which is the
 *  shape the BFF forwards as message text (apps/control-plane/src/agui/runinput.ts). */
export interface Answer {
  text: string;
  payload: unknown;
}

const HITL_TYPE_ASK_USER_REQUEST = 'ask_user_request';
const HITL_TYPE_TOOL_APPROVAL_REQUEST = 'tool_approval_request';

/** One tool call a paused run wants a person to decide on (go/api/a2a/hitl.go HITLTool). The
 *  decision is keyed by `id`, not by the interrupt: kagent requires exactly one decision per
 *  pending tool, so a card that lost an id could not resume the run at all. */
export interface ApprovalTool {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ApprovalRequest {
  hint?: string;
  tools: ApprovalTool[];
}

/** Read `interrupt.metadata.hitl` as a question set. Every field on it arrived over the wire,
 *  so anything malformed makes the card fall back to free text rather than render a form whose
 *  answer the harness would reject — a card a person fills in and the run refuses is worse than
 *  a field they can type into. */
export function askRequest(hitl: Record<string, unknown> | undefined): AskRequest | null {
  if (hitl?.type !== HITL_TYPE_ASK_USER_REQUEST || typeof hitl.id !== 'string' || hitl.id === '') return null;
  const questions: AskQuestion[] = [];
  for (const item of Array.isArray(hitl.questions) ? hitl.questions : []) {
    if (typeof item !== 'object' || item === null) return null;
    const { question, choices, multiple } = item as Record<string, unknown>;
    if (typeof question !== 'string' || question === '') return null;
    if (choices !== undefined && !Array.isArray(choices)) return null;
    questions.push({
      question,
      choices: Array.isArray(choices) ? choices.filter((c): c is string => typeof c === 'string' && c !== '') : [],
      multiple: multiple === true,
    });
  }
  if (questions.length === 0) return null;
  const hint = typeof hitl.hint === 'string' ? hitl.hint : undefined;
  return { id: hitl.id, questions, ...(hint ? { hint } : {}) };
}

/** The pair a choice answer and its transcript line, from the selections in question order. */
function answerFor(request: AskRequest, picked: string[][]): Answer {
  return {
    text: request.questions.map((q, i) => `${q.question}: ${(picked[i] ?? []).join(', ')}`).join('  |  '),
    payload: { type: 'ask_user_response', id: request.id, answers: picked.map((answer) => ({ answer })) },
  };
}

/** Read `interrupt.metadata.hitl` as a set of tool calls to decide on — the pause a run lands on
 *  when the harness will not make this call without a person. A request with no readable tool id is
 *  refused here rather than rendered, because a decision that cannot name its call is one kagent
 *  answers with "exactly one decision per tool". */
export function approvalRequest(hitl: Record<string, unknown> | undefined): ApprovalRequest | null {
  if (hitl?.type !== HITL_TYPE_TOOL_APPROVAL_REQUEST) return null;
  const tools: ApprovalTool[] = [];
  for (const item of Array.isArray(hitl.tools) ? hitl.tools : []) {
    if (typeof item !== 'object' || item === null) return null;
    const { id, name, args } = item as Record<string, unknown>;
    if (typeof id !== 'string' || id === '') return null;
    tools.push({
      id,
      name: typeof name === 'string' && name !== '' ? name : 'a tool',
      args: typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {},
    });
  }
  if (tools.length === 0) return null;
  const hint = typeof hitl.hint === 'string' ? hitl.hint : undefined;
  return { tools, ...(hint ? { hint } : {}) };
}

/** One decision per tool, in the order the agent reached for them — the payload kagent validates
 *  against the pending set (go/api/a2a/hitl.go ValidateToolApprovalResponse). */
function answerForApproval(request: ApprovalRequest, decisions: boolean[]): Answer {
  const approved = decisions.filter(Boolean).length;
  const rejected = decisions.length - approved;
  return {
    text: rejected === 0 ? `Approved ${request.tools.map((tool) => tool.name).join(', ')}` : `Approved ${approved}, declined ${rejected} tool call(s)`,
    payload: {
      type: 'tool_approval_response',
      approvals: request.tools.map((tool, i) =>
        decisions[i] ? { id: tool.id, approved: true } : { id: tool.id, approved: false, rejection_reason: 'Declined in the chat.' },
      ),
    },
  };
}

/** The pause card: the agent stopped mid-run and needs this one answer to continue.
 *  Rendered for a live interrupt and for the one a reload restores. It is a ruled block in
 *  the transcript, not a box floating over it, because the question belongs to the record it
 *  interrupted. A question set and a tool approval render as generated A2UI — the same surface
 *  the assistant-ui thread compiles the payload into — and fall back to the plain controls when
 *  the payload cannot be compiled, because a form the person cannot answer is worse than a
 *  button row. Auth and any other pause are one field. */
export function InterruptCard({ auth, question, ask, approval, interruptId, expiresAt, onAnswer, onCancel }: Props) {
  const headline = ask ? (ask.hint ?? question) : approval ? (approval.hint ?? question) : question;
  const targetId = interruptId ?? ask?.id ?? approval?.tools[0]?.id ?? 'interrupt';
  return <Card auth={auth} question={headline} icon={approval ? 'shield' : 'help'} expiresAt={expiresAt}>
    {ask ? (
      <AskSurface ask={ask} interruptId={targetId} onAnswer={onAnswer} onCancel={onCancel} />
    ) : approval ? (
      <ApprovalSurface approval={approval} interruptId={targetId} onAnswer={onAnswer} onCancel={onCancel} />
    ) : (
      <FreeText auth={auth} onAnswer={onAnswer} onCancel={onCancel} />
    )}
  </Card>;
}

function Card({ auth, question, icon, expiresAt, children }: { auth: boolean; question: string; icon: string; expiresAt?: string; children: ReactNode }) {
  return (
    <div className="border-l-2 border-warning bg-warning-container/30 pl-gutter-md pr-gutter-md py-gutter-md flex flex-col gap-gutter-sm max-w-pane">
      <div className="flex items-center gap-gutter-sm font-title text-title-md text-on-surface">
        <span className={`material-symbols-outlined text-body-md ${auth ? 'text-on-surface-variant' : 'text-warning'}`} aria-hidden="true">
          {auth ? 'lock' : icon}
        </span>
        {auth ? 'Authentication required' : 'The agent is waiting for your answer'}
      </div>
      <p className="font-body text-body-md text-on-surface whitespace-pre-wrap max-w-reading">{question}</p>
      {children}
      <Countdown expiresAt={expiresAt} />
    </div>
  );
}

// The pause is on the BFF's clock, not the browser's: when it runs out the platform posts a
// denial (apps/control-plane/src/hitl/timeout.ts). No deadline, no line — the BFF only
// advertises one it actually wrote to the row.
function Countdown({ expiresAt }: { expiresAt?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  if (!expiresAt) return null;
  const seconds = Math.round((new Date(expiresAt).getTime() - now) / 1000);
  if (!Number.isFinite(seconds)) return null;
  if (seconds <= 0) return <p className="font-label text-label-sm text-on-surface-variant">This request has expired: the platform is denying it.</p>;
  const mins = Math.floor(seconds / 60);
  return (
    <p className="font-label text-label-sm text-on-surface-variant" aria-live="off">
      {mins > 0 ? `${mins}m ${seconds % 60}s` : `${seconds}s`} left to answer — after that it is denied automatically.
    </p>
  );
}

/** A2UI binds a DynamicStringList; a mutually-exclusive pick arrives as a one-item array. */
const selectedStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

// Compile the ask into the generated surface. A question with no choices cannot be answered by a
// picker at all, so the plain card — which carries a free-text field per question — is what the
// person needs there; the same holds for a payload the builder rejects.
function AskSurface({ ask, interruptId, onAnswer, onCancel }: { ask: AskRequest; interruptId: string } & Pick<Props, 'onAnswer' | 'onCancel'>) {
  const request: HitlAskUserRequest = { type: 'ask_user_request', id: ask.id, questions: ask.questions };
  // Keyed by the payload's content, not its identity: a parent re-render rebuilds the ask object,
  // and a rebuilt array would hand A2uiHitl a new surface definition mid-selection.
  const fingerprint = JSON.stringify(ask);
  const messages = useMemo<A2uiWireMessage[] | null>(() => {
    if (ask.questions.some((q) => q.choices.length === 0)) return null;
    try {
      const built = buildAskUserMessages(request, interruptId);
      return built.length > 0 ? built : null;
    } catch {
      return null;
    }
    // The compiled surface is keyed by the interrupt; a rebuilt array would re-feed the processor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interruptId, fingerprint]);
  const [hint, setHint] = useState('');

  if (!messages) return <Choices ask={ask} onAnswer={onAnswer} onCancel={onCancel} />;

  const handleEvent = (name: string, context: Record<string, unknown>): void => {
    if (name === EVENT_HITL_ABANDON) return onCancel();
    if (name !== EVENT_ASK_USER_SUBMIT) return;
    const answers = (context.answers ?? {}) as Record<string, unknown>;
    const picked = ask.questions.map((_, index) => selectedStrings(answers[`q${index}`]));
    if (picked.some((selection) => selection.length === 0)) {
      setHint('Pick an answer for every question before sending.');
      return;
    }
    setHint('');
    onAnswer(answerFor(ask, picked));
  };

  return (
    <>
      <A2uiHitl key={interruptId} messages={messages} onEvent={handleEvent} />
      {hint ? <p className="font-label text-label-sm text-warning">{hint}</p> : null}
      <button type="button" onClick={onCancel} className={`${btnQuiet} self-start py-gutter-xs active:bg-surface-container-high`}>
        Cancel run
      </button>
    </>
  );
}

// Approvals compile one call at a time: the harness executor refuses a resume that carries more
// than one decision (go/harness/runtime/a2a/executor.go), so the surface shows the first
// undecided call, and answering it brings the next one out. A payload the builder refuses —
// or a set it cannot present one at a time — falls back to the plain row.
function ApprovalSurface({ approval, interruptId, onAnswer, onCancel }: { approval: ApprovalRequest; interruptId: string } & Pick<Props, 'onAnswer' | 'onCancel'>) {
  const [decided, setDecided] = useState<Record<string, 'approved' | 'denied'>>({});
  const target = approval.tools.find((tool) => !decided[tool.id]);
  const fingerprint = JSON.stringify(approval);
  const targetTool: HitlTool | undefined = target && { id: target.id, call_id: target.id, name: target.name, args: target.args };
  const request: HitlToolApprovalRequest = {
    type: 'tool_approval_request',
    ...(approval.hint ? { hint: approval.hint } : {}),
    tools: approval.tools.map<HitlTool>((tool) => ({ id: tool.id, call_id: tool.id, name: tool.name, args: tool.args })),
  };
  const messages = useMemo<A2uiWireMessage[] | null>(() => {
    if (!targetTool) return null;
    try {
      const built = buildToolApprovalMessages({ ...request, tools: [targetTool] }, interruptId, { singleDecision: true });
      return built.length > 0 ? built : null;
    } catch {
      return null;
    }
    // keyed by the call being presented; rebuilding for the same call would re-feed the processor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interruptId, fingerprint, target?.id]);
  const [hint, setHint] = useState('');

  if (!target) {
    return (
      <>
        <p className="font-body text-body-md text-on-surface">Answers sent — waiting for the agent to continue.</p>
        <button type="button" onClick={onCancel} className={`${btnQuiet} self-start py-gutter-xs active:bg-surface-container-high`}>
          Cancel run
        </button>
      </>
    );
  }

  if (!messages) return <Approvals approval={approval} onAnswer={onAnswer} onCancel={onCancel} />;

  const handleEvent = (name: string, context: Record<string, unknown>): void => {
    if (name === EVENT_HITL_ABANDON) return onCancel();
    if (name !== EVENT_APPROVAL_SUBMIT) return;
    const decisions = (context.decisions ?? {}) as Record<string, unknown>;
    const picked = selectedStrings(decisions.t0)[0];
    if (picked !== 'approve' && picked !== 'deny') {
      setHint(`Choose Approve or Deny for ${target.name} first.`);
      return;
    }
    // One decision in the payload, keyed to this call — the shape the executor validates.
    const approved = picked === 'approve';
    setHint('');
    onAnswer({
      text: approved ? `Approved ${target.name}` : `Declined ${target.name}`,
      payload: {
        type: 'tool_approval_response',
        approvals: [approved ? { id: target.id, approved: true } : { id: target.id, approved: false, rejection_reason: 'Declined in the chat.' }],
      },
    });
    setDecided((prev) => ({ ...prev, [target.id]: approved ? 'approved' : 'denied' }));
  };

  return (
    <>
      <A2uiHitl key={target.id} messages={messages} onEvent={handleEvent} />
      {approval.tools.length > 1 ? (
        <ul className="flex flex-col gap-gutter-xs list-none m-0 p-0">
          {approval.tools.map((tool, index) => (
            <li key={tool.id} className="flex items-baseline gap-gutter-xs font-label text-label-sm text-on-surface-variant">
              <span className={num}>{index + 1}</span>
              <span className="text-on-surface">{tool.name}</span>
              <span>{decided[tool.id] ?? (tool.id === target.id ? 'awaiting your decision' : 'queued')}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {hint ? <p className="font-label text-label-sm text-warning">{hint}</p> : null}
    </>
  );
}

function FreeText({ auth, onAnswer, onCancel }: Pick<Props, 'auth' | 'onAnswer' | 'onCancel'>) {
  const [text, setText] = useState('');
  const say = () => onAnswer({ text: text.trim(), payload: text.trim() });
  return (
    <div className="flex flex-wrap items-center gap-gutter-sm">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && text.trim() !== '') say();
        }}
        aria-label={auth ? 'Confirmation' : 'Your answer'}
        placeholder={auth ? 'Paste the confirmation and press Enter' : 'Type your answer'}
        className={`${field} h-9 flex-1 min-w-40 font-body text-body-md`}
      />
      <button type="button" disabled={text.trim() === ''} onClick={say} className={btnPrimary}>
        Answer
      </button>
      <button type="button" onClick={onCancel} className={`${btnQuiet} py-gutter-xs active:bg-surface-container-high`}>
        Cancel run
      </button>
    </div>
  );
}

function Args({ args }: { args: Record<string, unknown> }) {
  const entries = Object.entries(args);
  if (entries.length === 0) return null;
  // Arguments are shown to identify the call, not to be read in full: a harness bounds what it
  // publishes, and the person deciding needs to recognize the command, not review its output.
  const line = entries.map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('  ');
  return (
    <code className="font-mono text-label-sm text-on-surface-variant break-all line-clamp-2 max-w-reading">
      {line.length > 240 ? `${line.slice(0, 240)}…` : line}
    </code>
  );
}

function Approvals({ approval, onAnswer, onCancel }: Pick<Props, 'approval' | 'onAnswer' | 'onCancel'> & { approval: ApprovalRequest }) {
  // One decision per call, and no sending until every call has one: a partial list is refused by
  // kagent, and a card that silently sent half a decision would look like a dead run.
  const [decided, setDecided] = useState<(boolean | null)[]>(() => approval.tools.map(() => null));
  const complete = decided.every((entry) => entry !== null);
  const decide = (index: number, approved: boolean) =>
    setDecided((prev) => prev.map((entry, i) => (i === index ? approved : entry)));
  const send = () => complete && onAnswer(answerForApproval(approval, decided.map(Boolean)));
  return (
    <>
      <ul className="flex flex-col gap-gutter-sm list-none m-0 p-0">
        {approval.tools.map((tool, index) => (
          <li key={tool.id} className="flex flex-col gap-gutter-xs">
            <div className="flex items-baseline gap-gutter-xs">
              <span className={`${num} text-on-surface-variant`}>{index + 1}</span>
              <span className="font-body text-body-md text-on-surface">{tool.name}</span>
              <span className="font-label text-label-sm text-on-surface-variant">
                {decided[index] === true ? 'will run' : decided[index] === false ? 'will be declined' : ''}
              </span>
            </div>
            <Args args={tool.args} />
            <div className="flex flex-wrap items-center gap-gutter-xs">
              <button
                type="button"
                aria-pressed={decided[index] === true}
                onClick={() => decide(index, true)}
                className={decided[index] === true ? `${btnSecondary} ${btnPressed}` : btnSecondary}
              >
                Approve
              </button>
              <button
                type="button"
                aria-pressed={decided[index] === false}
                onClick={() => decide(index, false)}
                className={decided[index] === false ? `${btnSecondary} ${btnPressed}` : btnQuiet}
              >
                Decline
              </button>
            </div>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-gutter-sm">
        <button type="button" disabled={!complete} onClick={send} className={btnPrimary}>
          Continue
        </button>
        {approval.tools.length > 1 ? (
          <button type="button" onClick={() => setDecided(approval.tools.map(() => true))} className={btnSecondary}>
            Approve all
          </button>
        ) : null}
        <button type="button" onClick={onCancel} className={`${btnQuiet} py-gutter-xs active:bg-surface-container-high`}>
          Cancel run
        </button>
        <span className={`${th} text-on-surface-variant`}>{complete ? '' : 'decide every call to continue'}</span>
      </div>
    </>
  );
}

function Choices({ ask, onAnswer, onCancel }: Pick<Props, 'ask' | 'onAnswer' | 'onCancel'> & { ask: AskRequest }) {
  // Selections are indexed by question, so the answer list is in the order the agent asked —
  // which is how the harness maps it back into the tool input, positionally.
  const [picked, setPicked] = useState<string[][]>(() => ask.questions.map(() => []));
  // One free-text answer per question: the choices are what the model proposed, not necessarily
  // the whole space, and a person who disagrees still has to be able to answer.
  const [other, setOther] = useState<string[]>(() => ask.questions.map(() => ''));
  const pick = (index: number): string[] => picked[index] ?? [];
  const rawNote = (index: number): string => other[index] ?? '';
  const note = (index: number): string => rawNote(index).trim();
  const lines = ask.questions.map((_, i) => (pick(i).length > 0 ? pick(i) : note(i) === '' ? [] : [note(i)]));
  const complete = lines.every((line) => line.length > 0);

  function choose(index: number, choice: string, multiple: boolean) {
    const had = pick(index).includes(choice);
    setPicked((prev) => {
      const next = [...prev];
      const current = prev[index] ?? [];
      next[index] = multiple ? (had ? current.filter((c) => c !== choice) : [...current, choice]) : had ? [] : [choice];
      return next;
    });
    // A click answers the question, so the field for this one goes quiet; the reverse holds in
    // typing, and never both, or the payload would carry an answer the person did not choose.
    if (!had) setOther((prev) => prev.map((value, i) => (i === index ? '' : value)));
  }

  function write(index: number, value: string) {
    setOther((prev) => prev.map((current, i) => (i === index ? value : current)));
    if (value.trim() !== '') setPicked((prev) => prev.map((current, i) => (i === index ? [] : current)));
  }

  return (
    <>
      <ol className="flex flex-col gap-gutter-md list-none m-0 p-0">
        {ask.questions.map((q, index) => {
          const chosen = pick(index);
          return (
            <li key={q.question} className="flex flex-col gap-gutter-xs">
              <div className="flex items-baseline gap-gutter-xs">
                <span className={`${num} text-on-surface-variant`}>{index + 1}</span>
                <span className="font-body text-body-md text-on-surface">{q.question}</span>
                <span className="font-label text-label-sm text-on-surface-variant">
                  {q.multiple ? 'choose any' : chosen.length > 0 ? '' : 'pick one'}
                </span>
              </div>
              {q.choices.length > 0 ? (
                <div className="flex flex-wrap gap-gutter-xs">
                  {q.choices.map((choice) => (
                    <button
                      key={choice}
                      type="button"
                      aria-pressed={chosen.includes(choice)}
                      onClick={() => choose(index, choice, q.multiple)}
                      className={chosen.includes(choice) ? `${btnSecondary} ${btnPressed}` : btnSecondary}
                    >
                      {choice}
                    </button>
                  ))}
                </div>
              ) : null}
              <input
                value={rawNote(index)}
                onChange={(e) => write(index, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && complete) onAnswer(answerFor(ask, lines));
                }}
                aria-label={`Another answer for: ${q.question}`}
                placeholder="Other"
                className={`${field} h-8 self-start max-w-80 font-body text-body-sm`}
              />
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap items-center gap-gutter-sm">
        <button type="button" disabled={!complete} onClick={() => onAnswer(answerFor(ask, lines))} className={btnPrimary}>
          Send answer
        </button>
        <button type="button" onClick={onCancel} className={`${btnQuiet} py-gutter-xs active:bg-surface-container-high`}>
          Cancel run
        </button>
        <span className={`${th} text-on-surface-variant`}>{complete ? '' : 'answer every question to continue'}</span>
      </div>
    </>
  );
}
