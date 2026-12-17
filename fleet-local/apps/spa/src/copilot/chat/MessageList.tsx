import { useEffect, useRef, type ReactNode } from 'react';
import type { Message } from '@ag-ui/client';
import { TurnLedger, buildTurns } from './TurnLedger';
import { isRecord, shortName } from './format';
import type { FleetEventStore } from './useCustomEvents';
import { num } from '../ui/controls';

interface Props {
  messages: readonly Message[];
  /** True while a run streams into this thread: the trailing call reads Running. */
  running: boolean;
  store: FleetEventStore;
  /** The journal read has not come back yet: the transcript shows its shape. */
  seeding: boolean;
  errorText: string;
  /** Names the agent on the turn heads; the transcript has no per-message author. */
  agentLabel: string;
  /** The live generating/queued strip, at the foot of the transcript. */
  queue: ReactNode;
  /** Interrupt cards (live or restored), placed at the foot of the transcript. */
  interrupts: ReactNode;
  /** The a2ui-tools surface cards (fleet.dev/a2ui), rendered above the interrupt
   *  they belong to — the ledger hides the MCP call, this shows its card. */
  a2ui: ReactNode;
  /** True while an unanswered surface card is on screen: the parked-turn collapse
   *  stands down, because its card is not in the interrupts slot. */
  surfaceOpen: boolean;
}

export function MessageList({ messages, running, store, seeding, errorText, agentLabel, queue, interrupts, a2ui, surfaceOpen }: Props) {
  const items = buildTurns(messages);
  const lastTurnKey = [...items].reverse().find((item) => 'key' in item)?.key;
  const pane = useRef<HTMLDivElement | null>(null);

  // The pane is the scroll container, so the live edge follows the reader: the
  // newest turn, the waiting interrupt, the failure line. It lets go the moment
  // the reader scrolls up, and picks the ledger back up at the bottom.
  useEffect(() => {
    const el = pane.current;
    const content = el?.firstElementChild;
    if (!el || !content) return;
    let atEdge = true;
    const onScroll = () => {
      atEdge = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    const follow = () => {
      if (atEdge) el.scrollTop = el.scrollHeight;
    };
    const resize = new ResizeObserver(follow);
    resize.observe(content);
    follow();
    return () => {
      resize.disconnect();
      el.removeEventListener('scroll', onScroll);
    };
  }, []);

  return (
    <div ref={pane} className="flex-1 min-h-0 overflow-y-auto px-gutter-md lg:px-gutter-lg py-gutter-lg">
      {/* Left-aligned and capped: the measure holds at 1920 and the gutter takes
          the rest, instead of a narrow column marooned in the middle. */}
      <div className="max-w-pane flex flex-col gap-gutter-lg">
        {items.length > 0 ? null : seeding ? <TranscriptSkeleton /> : <EmptyTranscript />}

        {items.map((item) =>
          'key' in item ? (
            <TurnLedger
              key={item.key}
              turn={item}
              live={running && item.key === lastTurnKey}
              waiting={interrupts !== null && !surfaceOpen && item.key === lastTurnKey}
              thinkingSeconds={store.thinkingSeconds}
              agentLabel={agentLabel}
            />
          ) : (
            <UserTurn key={item.id} message={item} />
          ),
        )}

        {store.files.length > 0 || store.sources.length > 0 ? <Artifacts store={store} /> : null}
        {a2ui}
        {queue}
        {interrupts}
        {errorText ? (
          <div role="status" aria-live="polite" className="border-l-2 border-error pl-gutter-md py-gutter-xs flex items-center gap-gutter-sm">
            <span className="material-symbols-outlined text-body-md text-error" aria-hidden="true">error</span>
            <p className="font-body text-body-md text-on-surface">{errorText}</p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// The loading state in the shape of the thing that replaces it: a prompt row,
// then a turn with its ledger. Visible without any script, and it never reads
// as a spinner parked in an empty room.
function TranscriptSkeleton() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-gutter-lg motion-safe:animate-pulse">
      <div className="border-l-2 border-outline pl-gutter-md flex flex-col gap-gutter-sm py-gutter-xs">
        <span className="h-3 w-16 rounded-sm bg-surface-container-high" />
        <span className="h-3 w-3/4 rounded-sm bg-surface-container-high" />
      </div>
      <div className="border-l-2 border-cobalt-accent/50 pl-gutter-md flex flex-col gap-gutter-sm py-gutter-xs">
        <span className="h-3 w-40 rounded-sm bg-surface-container-high" />
        <span className="h-3 w-full rounded-sm bg-surface-container-high" />
        <span className="h-3 w-5/6 rounded-sm bg-surface-container-high" />
        <span className="h-3 w-2/3 rounded-sm bg-surface-container-high" />
      </div>
    </div>
  );
}

function EmptyTranscript() {
  return (
    <div className="flex flex-col gap-gutter-xs py-section max-w-reading">
      <h2 className="font-headline text-headline-md text-on-surface">No turns in this conversation yet</h2>
      <p className="font-body text-body-md text-on-surface-variant">
        The first prompt below starts a run. Its thinking, its tool calls and its answer land here as one record.
      </p>
    </div>
  );
}

function UserTurn({ message }: { message: Extract<Message, { role: 'user' }> }) {
  const parts = typeof message.content === 'string' ? [{ kind: 'text' as const, text: message.content }] : splitParts(message.content);
  return (
    <article className="border-l-2 border-outline pl-gutter-md flex flex-col gap-gutter-sm py-gutter-xs">
      <header className="font-title text-title-md text-on-surface-variant">You</header>
      {parts.map((part, index) =>
        part.kind === 'text' ? (
          part.text ? (
            <p key={index} className="max-w-reading font-body text-body-md text-on-surface whitespace-pre-wrap [text-wrap:pretty]">
              {part.text}
            </p>
          ) : null
        ) : (
          <span
            key={index}
            className="self-start inline-flex items-center gap-gutter-xs rounded-sm bg-surface-container px-gutter-xs py-gutter-2xs max-w-full"
          >
            <span className="material-symbols-outlined text-body-sm text-on-surface-variant" aria-hidden="true">
              {part.kind === 'image' ? 'image' : part.kind === 'document' ? 'description' : 'graphic_eq'}
            </span>
            <span className={`truncate ${num} text-on-surface-variant`}>{part.label}</span>
          </span>
        ),
      )}
    </article>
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

// Files and citations arrive on fleet.dev/* CUSTOM events, which never enter
// the message list, so they surface here as the record's own definitions.
function Artifacts({ store }: { store: FleetEventStore }) {
  return (
    <dl className="border-t border-outline-variant pt-gutter-md grid gap-gutter-sm">
      {store.files.length > 0 ? (
        <div className="grid sm:grid-cols-[6rem_1fr] gap-x-gutter-md gap-y-gutter-xs items-baseline">
          <dt className="font-label text-label-sm text-on-surface-variant">Files</dt>
          <dd className="flex flex-wrap gap-gutter-sm">
            {store.files.map((file, index) => (
              <span key={index} className="inline-flex items-center gap-gutter-xs min-w-0">
                <span className="material-symbols-outlined text-body-sm text-on-surface-variant" aria-hidden="true">
                  insert_drive_file
                </span>
                <span className={`truncate ${num} text-on-surface`}>{file.name ?? file.mimeType ?? file.uri ?? 'file'}</span>
                {file.uri ? (
                  <a href={file.uri} target="_blank" rel="noreferrer" className="font-label text-label-sm text-primary whitespace-nowrap underline-offset-2 hover:underline active:opacity-70 transition-opacity duration-micro">
                    Open
                  </a>
                ) : null}
              </span>
            ))}
          </dd>
        </div>
      ) : null}
      {store.sources.length > 0 ? (
        <div className="grid sm:grid-cols-[6rem_1fr] gap-x-gutter-md gap-y-gutter-xs items-baseline">
          <dt className="font-label text-label-sm text-on-surface-variant">Sources</dt>
          <dd>
            <ul className="flex flex-col gap-gutter-xs">
              {store.sources.map((source) => (
                <li key={source.url} className="min-w-0">
                  <a
                    href={source.url}
                    target="_blank"
                    rel="noreferrer"
                    title={source.url}
                    className="inline-flex items-baseline gap-gutter-xs font-body text-body-sm text-primary underline-offset-2 hover:underline active:opacity-70 transition-opacity duration-micro"
                  >
                    <span className="material-symbols-outlined text-body-sm self-center" aria-hidden="true">link</span>
                    <span className="truncate">{source.title ?? shortName(source.url)}</span>
                  </a>
                </li>
              ))}
            </ul>
          </dd>
        </div>
      ) : null}
    </dl>
  );
}
