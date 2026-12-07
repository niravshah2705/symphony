import { Fragment, type ReactNode } from 'react';
import type { Message } from '@ag-ui/client';
import { ThinkingAccordion } from './ThinkingAccordion';
import { ToolCallsAccordion } from './ToolCallsAccordion';
import { shortName, type ToolCallView } from './format';
import type { FleetEventStore } from './useCustomEvents';

interface Props {
  messages: readonly Message[];
  /** True while a run streams into this thread: the trailing call reads Running. */
  running: boolean;
  store: FleetEventStore;
  seeding: boolean;
  errorText: string;
  /** The live generating/queued strip, at the foot of the transcript. */
  queue: ReactNode;
  /** Interrupt cards (live or restored), placed at the foot of the transcript. */
  interrupts: ReactNode;
}

interface Turn {
  key: string;
  reasoning: { id: string; text: string }[];
  toolCalls: ToolCallView[];
  texts: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// One assistant turn = every message between two user messages. The AG-UI
// transcript splits a turn across a reasoning message, assistant messages that
// carry the tool calls, tool messages that carry the results, and the answer
// text, so they are grouped back before the design's accordions get them.
function buildTurns(messages: readonly Message[]): (Turn | Extract<Message, { role: 'user' }>)[] {
  const out: (Turn | Extract<Message, { role: 'user' }>)[] = [];
  let turn: Turn | undefined;
  const callsById = new Map<string, ToolCallView>();
  const flush = () => {
    turn = undefined;
  };
  const openTurn = (key: string): Turn => {
    if (!turn) {
      turn = { key, reasoning: [], toolCalls: [], texts: [] };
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
      openTurn(message.id).reasoning.push({ id: message.id, text: message.content });
      continue;
    }
    if (message.role === 'assistant') {
      const t = openTurn(message.id);
      if (typeof message.content === 'string' && message.content !== '') t.texts.push(message.content);
      for (const call of message.toolCalls ?? []) {
        const view: ToolCallView = {
          id: call.id,
          name: call.function.name,
          argsText: call.function.arguments ?? '',
        };
        // One streaming row per tool-call id: later assistant fragments of the
        // same call extend it instead of duplicating the accordion row.
        const known = callsById.get(call.id);
        if (known) {
          known.argsText = view.argsText || known.argsText;
          known.name = view.name || known.name;
        } else {
          callsById.set(call.id, view);
          t.toolCalls.push(view);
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

export function MessageList({ messages, running, store, seeding, errorText, queue, interrupts }: Props) {
  const items = buildTurns(messages);
  const lastTurnKey = [...items].reverse().find((item) => 'key' in item)?.key;

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-gutter-md lg:px-gutter-lg py-gutter-lg">
      <div className="max-w-3xl mx-auto flex flex-col gap-gutter-md">
        {items.length === 0 ? (
          <EmptyTranscript seeding={seeding} />
        ) : null}
        {items.map((item) =>
          'key' in item ? (
            <AssistantTurn
              key={item.key}
              turn={item}
              live={running && item.key === lastTurnKey}
              thinkingSeconds={store.thinkingSeconds}
            />
          ) : (
            <UserBubble key={item.id} message={item} />
          ),
        )}
        {store.files.length > 0 || store.sources.length > 0 ? <ArtifactsStrip store={store} /> : null}
        {queue}
        {interrupts}
        {errorText ? (
          <div className="rounded-lg border border-error/40 bg-error-container/40 dark:bg-error-container/30 px-gutter-md py-gutter-sm font-label text-label-lg text-on-error-container">
            {errorText}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function EmptyTranscript({ seeding }: { seeding: boolean }) {
  return (
    <div className="flex flex-col items-center justify-center gap-gutter-sm py-section text-center">
      <span className="material-symbols-outlined text-[40px] text-outline" aria-hidden="true">
        terminal
      </span>
      <p className="font-headline text-headline-md text-on-surface">{seeding ? 'Reloading conversation…' : 'Ask the agent'}</p>
      {!seeding ? (
        <p className="font-body text-body-sm text-on-surface-variant max-w-sm">
          Plan, code, review or debug against this project. Tool calls and thinking stream in below.
        </p>
      ) : null}
    </div>
  );
}

function UserBubble({ message }: { message: Extract<Message, { role: 'user' }> }) {
  const parts = typeof message.content === 'string' ? [{ kind: 'text' as const, text: message.content }] : splitParts(message.content);
  return (
    <div className="self-end max-w-[85%] rounded-lg border border-cobalt-accent/40 bg-surface-container-low dark:bg-primary-container/20 px-gutter-md py-gutter-sm flex flex-col gap-gutter-xs">
      {parts.map((part, index) =>
        part.kind === 'text' ? (
          part.text ? (
            <p key={index} className="font-body text-body-md text-on-surface whitespace-pre-wrap">
              {part.text}
            </p>
          ) : null
        ) : (
          <span
            key={index}
            className="inline-flex items-center gap-gutter-xs self-start px-gutter-xs py-0.5 rounded bg-surface-container-high dark:bg-surface-container font-mono text-mono-sm text-on-surface-variant"
          >
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
              {part.kind === 'image' ? 'image' : part.kind === 'document' ? 'description' : 'graphic_eq'}
            </span>
            {part.label}
          </span>
        ),
      )}
    </div>
  );
}

type RenderedPart = { kind: 'text'; text: string } | { kind: 'image' | 'document' | 'audio' | 'video'; label: string };

type UserContent = Extract<Message, { role: 'user' }>['content'];

// runinput.ts sends attachments as image/document parts with metadata.filename;
// the same parts come back in the local message list, so the chip shows the
// name the human typed rather than a bare mime type.
function splitParts(content: Exclude<UserContent, string>): RenderedPart[] {
  const out: RenderedPart[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      out.push({ kind: 'text', text: part.text });
      continue;
    }
    const metadata = 'metadata' in part && isRecord(part.metadata) ? part.metadata : undefined;
    const filename = typeof metadata?.filename === 'string' ? metadata.filename : undefined;
    const mimeType =
      'source' in part && isRecord(part.source) && typeof part.source.mimeType === 'string' ? part.source.mimeType : undefined;
    out.push({ kind: part.type, label: filename ?? mimeType ?? part.type });
  }
  return out;
}

function AssistantTurn({
  turn,
  live,
  thinkingSeconds,
}: {
  turn: Turn;
  live: boolean;
  thinkingSeconds: Record<string, number>;
}) {
  const lastReasoning = turn.reasoning.length - 1;
  return (
    <div className="flex flex-col gap-gutter-sm">
      {turn.reasoning.map((reasoning, index) => (
        <ThinkingAccordion
          key={reasoning.id}
          text={reasoning.text}
          seconds={thinkingSeconds[reasoning.id]}
          running={live && index === lastReasoning && turn.toolCalls.length === 0 && turn.texts.length === 0}
        />
      ))}
      <ToolCallsAccordion calls={turn.toolCalls} />
      {turn.texts.map((text, index) => (
        <p key={index} className="font-body text-body-md text-on-surface whitespace-pre-wrap">
          {text}
        </p>
      ))}
      {live && turn.toolCalls.length === 0 && turn.texts.length === 0 && turn.reasoning.length === 0 ? (
        <RunningPlaceholder />
      ) : null}
    </div>
  );
}

function RunningPlaceholder() {
  return (
    <div className="flex items-center gap-gutter-sm font-mono text-mono-sm text-on-surface-variant">
      <span className="material-symbols-outlined text-[16px] animate-spin" aria-hidden="true">
        progress_activity
      </span>
      working…
    </div>
  );
}

// Files and citations arrive on fleet.dev/* CUSTOM events, which never enter
// the message list, so they surface here at the foot of the transcript.
function ArtifactsStrip({ store }: { store: FleetEventStore }) {
  return (
    <div className="rounded-lg border border-outline-variant bg-surface-container-low px-gutter-md py-gutter-sm flex flex-col gap-gutter-sm">
      {store.files.length > 0 ? (
        <div className="flex flex-wrap items-center gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant uppercase tracking-wide">Files</span>
          {store.files.map((file, index) => (
            <Fragment key={index}>
              <span className="inline-flex items-center gap-1 px-gutter-xs py-0.5 rounded bg-surface-container-high font-mono text-mono-sm text-on-surface">
                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                  insert_drive_file
                </span>
                {file.name ?? file.mimeType ?? file.uri ?? 'file'}
              </span>
              {file.uri ? (
                <a href={file.uri} target="_blank" rel="noreferrer" className="font-mono text-mono-sm text-primary hover:underline">
                  open
                </a>
              ) : null}
            </Fragment>
          ))}
        </div>
      ) : null}
      {store.sources.length > 0 ? (
        <div className="flex flex-wrap items-center gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant uppercase tracking-wide">Sources</span>
          {store.sources.map((source) => (
            <a
              key={source.url}
              href={source.url}
              target="_blank"
              rel="noreferrer"
              title={source.title ?? source.url}
              className="inline-flex items-center gap-1 px-gutter-xs py-0.5 rounded bg-surface-container-high font-mono text-mono-sm text-primary hover:bg-surface-container-highest transition-colors duration-state-change"
            >
              <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                link
              </span>
              {source.title ?? shortName(source.url)}
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}
