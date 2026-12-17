import type { Message } from '@ag-ui/client';
import { argsSketch, headWords, isA2uiToolCall, isRecord, prettyToolJson, stepRuns, tailWords, toolHistogram, type ToolCallView, type TurnStep } from './format';
import { num, th } from '../ui/controls';

/** One assistant turn: everything the agent said between two user messages. */
export interface Turn {
  key: string;
  reasoning: { id: string; text: string }[];
  toolCalls: ToolCallView[];
  texts: string[];
  /** thinking and tool steps in the order they happened; the two lists above stay the
   *  detail sources, this one carries the interleaving they lose. */
  steps: TurnStep[];
}

// The AG-UI transcript splits a turn across a reasoning message, assistant
// messages that carry the tool calls, tool messages that carry the results, and
// the answer text. They are grouped back here, one row per tool-call id, so a
// streaming call extends its own ledger row instead of adding a second one.
export function buildTurns(messages: readonly Message[]): (Turn | Extract<Message, { role: 'user' }>)[] {
  const out: (Turn | Extract<Message, { role: 'user' }>)[] = [];
  let turn: Turn | undefined;
  const callsById = new Map<string, ToolCallView>();
  const flush = () => {
    turn = undefined;
  };
  const openTurn = (key: string): Turn => {
    if (!turn) {
      turn = { key, reasoning: [], toolCalls: [], texts: [], steps: [] };
      out.push(turn);
    }
    return turn;
  };

  for (const message of messages) {
    if (message.role === 'user') {
      flush();
      out.push(message);
      continue;
    }
    if (message.role === 'reasoning') {
      const t = openTurn(message.id);
      t.reasoning.push({ id: message.id, text: message.content });
      t.steps.push({ kind: 'think', id: message.id });
      continue;
    }
    if (message.role === 'assistant') {
      const t = openTurn(message.id);
      if (typeof message.content === 'string' && message.content !== '') t.texts.push(message.content);
      for (const call of message.toolCalls ?? []) {
        // A surface call lives in the transcript as its A2UI card (A2uiSurfaces),
        // so it opens no ledger row and no step chip — and its result message is
        // dropped with it, because callsById never learned the id.
        if (isA2uiToolCall(call.function.name)) continue;
        const view: ToolCallView = {
          id: call.id,
          name: call.function.name,
          argsText: call.function.arguments ?? '',
        };
        const known = callsById.get(call.id);
        if (known) {
          known.argsText = view.argsText || known.argsText;
          known.name = view.name || known.name;
        } else {
          callsById.set(call.id, view);
          t.toolCalls.push(view);
          t.steps.push({ kind: 'tool', id: call.id });
        }
      }
      continue;
    }
    if (message.role === 'tool') {
      const view = callsById.get(message.toolCallId);
      if (view) view.result = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
      continue;
    }
    // system / developer / activity messages are not part of the transcript design.
  }
  return out;
}

/** The assistant turn as the design's ledger: who answered, what it thought,
 *  what it ran, what came back, and the answer at the bottom of the record. */
export function TurnLedger({
  turn,
  live,
  waiting = false,
  thinkingSeconds,
  agentLabel,
}: {
  turn: Turn;
  live: boolean;
  /** A card is open on this turn: the run is stopped on a person, not working. */
  waiting?: boolean;
  thinkingSeconds: Record<string, number>;
  agentLabel: string;
}) {
  const lastReasoning = turn.reasoning.length - 1;
  const idle = live && turn.toolCalls.length === 0 && turn.texts.length === 0 && turn.reasoning.length === 0;

  // A parked turn holds exactly one card: the yes/no (or choice) surface MessageList renders in the
  // interrupts slot just below this record. Until then the working detail — the step trail, the tool
  // table, the scratchpad, and the narration that announced the dialog — only duplicates and crowds
  // the single decision the person is being asked for, so the turn collapses to its header and the
  // card answers alone.
  if (waiting) {
    return (
      <article className="border-l-2 border-cobalt-accent pl-gutter-md flex flex-col gap-gutter-sm">
        <header className="flex flex-wrap items-baseline gap-gutter-md">
          <span className="font-headline text-headline-md text-on-surface">{agentLabel}</span>
          <span className="font-label text-label-sm text-warning">Waiting for your decision</span>
        </header>
      </article>
    );
  }

  return (
    <article className="border-l-2 border-cobalt-accent pl-gutter-md flex flex-col gap-gutter-sm">
      <header className="flex flex-wrap items-baseline gap-gutter-md">
        <span className="font-headline text-headline-md text-on-surface">{agentLabel}</span>
        {live && turn.steps.length === 0 ? <span className="font-label text-label-sm text-warning">Running</span> : null}
      </header>

      {turn.steps.length > 0 ? <StepTrail steps={turn.steps} live={live} /> : null}

      {turn.reasoning.map((reasoning, index) => (
        <Reasoning
          key={reasoning.id}
          text={reasoning.text}
          seconds={thinkingSeconds[reasoning.id]}
          running={live && index === lastReasoning && turn.toolCalls.length === 0 && turn.texts.length === 0}
        />
      ))}

      {turn.toolCalls.length > 0 ? <ToolLedger calls={turn.toolCalls} /> : null}

      {turn.texts.map((text, index) => (
        <p key={index} className="max-w-reading font-body text-body-md text-on-surface whitespace-pre-wrap [text-wrap:pretty]">
          {text}
        </p>
      ))}

      {idle ? (
        <p className="flex items-center gap-gutter-xs font-label text-label-lg text-on-surface-variant">
          <span className="material-symbols-outlined text-body-md motion-safe:animate-spin" aria-hidden="true">
            progress_activity
          </span>
          Working
        </p>
      ) : null}
    </article>
  );
}

// How many runs of steps the trail shows before it counts the rest. A turn that
// alternates thought and call every few seconds would otherwise out-length the
// transcript it summarises.
const MAX_STEP_RUNS = 6;

// The turn's sequence in one line: thinking and running, in the order they happened. The
// disclosures below carry the content; this carries the shape of the work.
function StepTrail({ steps, live }: { steps: TurnStep[]; live: boolean }) {
  const runs = stepRuns(steps);
  const shown = runs.slice(0, MAX_STEP_RUNS);
  const active = live ? shown.length - 1 : -1;
  return (
    <div className="flex flex-wrap items-center gap-gutter-2xs font-label text-label-sm text-on-surface-variant">
      {shown.map((run, index) => (
        <span key={`${run.kind}-${index}`} className="inline-flex items-center gap-gutter-2xs">
          {index > 0 ? (
            <span className="material-symbols-outlined text-body-sm" aria-hidden="true">
              chevron_right
            </span>
          ) : null}
          <span className={`inline-flex items-center gap-gutter-2xs ${index === active ? 'text-on-surface' : ''}`}>
            <span
              className={`material-symbols-outlined text-body-sm ${index === active ? 'motion-safe:animate-spin' : ''}`}
              aria-hidden="true"
            >
              {index === active ? 'progress_activity' : run.kind === 'think' ? 'bolt' : 'terminal'}
            </span>
            {run.count > 1 ? <span className={num}>{run.count}</span> : null}
            {run.kind === 'think' ? 'Thinking' : 'Running'}
          </span>
        </span>
      ))}
      {runs.length > shown.length ? <span className={num}>+{runs.length - shown.length}</span> : null}
    </div>
  );
}

// The scratchpad behind one disclosure, so the answer holds the transcript and
// the reasoning is a click away rather than a bordered box in the middle of it.
function Reasoning({ text, seconds, running }: { text: string; seconds?: number; running: boolean }) {
  return (
    <details className="group">
      <summary className="hit flex items-center gap-gutter-sm py-gutter-xs cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <span className="material-symbols-outlined text-body-md text-on-surface-variant" aria-hidden="true">
          bolt
        </span>
        <span className="font-label text-label-lg text-on-surface shrink-0">
          {running || seconds === undefined ? 'Thinking' : `Thought for ${Math.round(seconds)}s`}
        </span>
        <span className="font-body text-body-sm text-on-surface-variant truncate">{tailWords(text, 8)}</span>
        <span
          className="material-symbols-outlined text-body-md text-on-surface-variant ml-auto shrink-0 group-open:rotate-180 transition-transform duration-micro motion-reduce:transition-none"
          aria-hidden="true"
        >
          expand_more
        </span>
      </summary>
      <pre className="mt-gutter-xs max-h-64 overflow-auto rounded-md bg-code p-gutter-sm font-mono text-mono-md leading-normal whitespace-pre-wrap text-on-code">
        {text}
      </pre>
    </details>
  );
}

// The signature: every call the turn made as a row of one table, rules only,
// the machine values in mono with tabular figures, the status as a word.
function ToolLedger({ calls }: { calls: Turn['toolCalls'] }) {
  const completed = calls.filter((call) => call.result !== undefined).length;
  return (
    <details open className="group">
      <summary className="hit flex items-center gap-gutter-sm py-gutter-xs cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <span className="font-title text-title-md text-on-surface shrink-0">Tool calls</span>
        <span className="font-label text-label-sm text-on-surface-variant shrink-0">
          {completed} of {calls.length} returned
        </span>
        <span className="font-body text-body-sm text-on-surface-variant">{toolHistogram(calls)}</span>
        <span
          className="material-symbols-outlined text-body-md text-on-surface-variant ml-auto shrink-0 group-open:rotate-180 transition-transform duration-micro motion-reduce:transition-none"
          aria-hidden="true"
        >
          expand_more
        </span>
      </summary>

      <table className="mt-gutter-xs w-full border-collapse text-left">
        <caption className="sr-only">Every tool call this turn made, with its arguments, result and status.</caption>
        <thead>
          <tr className="border-b border-outline-variant">
            <th scope="col" className={`${th} py-gutter-xs pr-gutter-sm`}>Tool</th>
            <th scope="col" className={`${th} py-gutter-xs pr-gutter-sm`}>Arguments</th>
            <th scope="col" className={`${th} py-gutter-xs pr-gutter-sm`}>Result</th>
            <th scope="col" className={`${th} py-gutter-xs text-right`}>Status</th>
          </tr>
        </thead>
        <tbody>
          {calls.map((call) => (
            <tr key={call.id} className="border-b border-outline-variant last:border-b-0 align-top">
              <th scope="row" className={`py-gutter-xs pr-gutter-sm font-normal ${num} text-on-surface whitespace-nowrap`}>
                {call.name}
              </th>
              <td className={`py-gutter-xs pr-gutter-sm ${num} text-on-surface-variant`}>{argsSketch(call.argsText) || 'none'}</td>
              <td className={`py-gutter-xs pr-gutter-sm ${num} text-on-surface-variant`}>
                {call.result === undefined ? 'not returned' : resultSketch(call.result)}
              </td>
              <td
                className={`py-gutter-xs text-right font-label text-label-sm ${
                  call.result === undefined ? 'text-warning' : 'text-on-surface'
                }`}
              >
                {call.result === undefined
                  ? call.elapsedS !== undefined
                    ? `Running ${Math.round(call.elapsedS)}s`
                    : 'Running'
                  : 'Returned'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <details className="mt-gutter-xs">
        <summary className="hit font-body text-body-sm text-on-surface-variant hover:text-on-surface cursor-pointer list-none [&::-webkit-details-marker]:hidden">
          Full arguments and results
        </summary>
        <div className="mt-gutter-xs flex flex-col gap-gutter-sm rounded-md bg-code p-gutter-sm overflow-x-auto">
          {calls.map((call) => (
            <div key={call.id} className="flex flex-col gap-gutter-2xs min-w-0">
              <span className="font-mono text-mono-md text-on-code">{call.name}</span>
              {call.argsText ? (
                <pre className="font-mono text-mono-sm leading-normal whitespace-pre-wrap break-words text-on-code">{prettyToolJson(call.argsText)}</pre>
              ) : null}
              {call.result !== undefined ? (
                <pre className="font-mono text-mono-sm leading-normal whitespace-pre-wrap break-words text-on-code/80">{prettyToolJson(call.result)}</pre>
              ) : null}
            </div>
          ))}
        </div>
      </details>
    </details>
  );
}

// The status column keeps the design's shape ("458 lines", "Accepted") where the
// result says so, and falls back to the honest word: a returned call is
// "Returned", whatever the payload was.
function resultSketch(result: string): string {
  const lines = result.split('\n').length;
  if (/^\s*[[{]/.test(result)) {
    try {
      const parsed = JSON.parse(result) as Record<string, unknown>;
      if (isRecord(parsed) && typeof parsed.approved === 'boolean') return parsed.approved ? 'Accepted' : 'Denied';
      if (isRecord(parsed) && typeof parsed.approved_or_denied === 'boolean') return parsed.approved_or_denied ? 'Accepted' : 'Denied';
    } catch {
      /* not JSON after all; fall through */
    }
  }
  if (lines > 1) return `${lines} lines`;
  return result.trim() === '' ? 'Returned' : headWords(result, 48);
}
