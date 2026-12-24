/**
 * The Context Inspector: what one conversation put into the model, read from its traces.
 *
 * One component, mounted by both hosts — the fleet app's Chat tab renders it beside the transcript,
 * and the platform's workspace chat gets it with the mount (Phase E) rather than with a second
 * implementation to drift. Everything it shows comes from one read of one endpoint, and the whole
 * panel is honest about the three cases where a figure does not exist: a runtime that reports usage
 * but no split, a conversation that predates collection, and a category the harness has no source for
 * at all. Each renders as "not collected", never as 0.
 *
 * The panel does not read the model catalog. `composer/TelemetryRow.tsx` already shows the live run's
 * fill against the catalog's window; this one shows the traced run's context against the window the
 * trace reported, and mixing the two sources would produce a percentage that belongs to neither.
 */
import { useEffect, useRef, useState } from 'react';
import { langfuseUi } from '../../transport';
import { btnQuiet, btnSquare, hairline, num, td, th } from '../ui/controls';
import { useContextReport, scheduleRefresh } from './useContextReport';
import { windowLayout } from './layout';
import { barCaption, caveats, formatCounts, headerLine, panelState, sessionFacts, tableRows, traceRef, type TableRow } from './report';
import { contextJson, downloadJson, exportFilename } from './export';
import { SegmentBar, Swatch } from './SegmentBar';
import { Treemap } from './Treemap';
import { TurnBars } from './TurnBars';
import type { Cell } from './format';
import type { ContextReport } from '../../types';

interface Props {
  orgId: string;
  projectId: string;
  threadId: string;
  /** A conversation that has begun has something to read; before that the route answers 404. */
  started: boolean;
  /** The chat's live run state, so the panel follows the conversation instead of needing a click. */
  running: boolean;
  onClose: () => void;
}

export function ContextPanel({ orgId, projectId, threadId, started, running, onClose }: Props) {
  const { report, loading, error, refresh } = useContextReport({ orgId, projectId, threadId, enabled: started });
  const [raw, setRaw] = useState(false);
  const wasRunning = useRef(running);

  // Follow the run: when a stream closes, re-read once the ingest has had its moment. The previous
  // report stays on screen meanwhile, so a second turn appends a bar instead of flashing an empty panel.
  useEffect(() => {
    const finished = wasRunning.current && !running;
    wasRunning.current = running;
    if (!finished) return;
    return scheduleRefresh(refresh);
  }, [running, refresh]);

  const state = panelState({ loading, error, report, started });

  return (
    <aside className="h-full min-h-0 flex flex-col bg-surface-container-low border-l border-outline-variant" aria-label="Context inspector">
      <header className="shrink-0 flex items-center gap-gutter-xs px-gutter-md min-h-11 border-b border-outline-variant">
        <h2 className="font-headline text-title-md text-on-surface flex-1 min-w-0 truncate">Context</h2>
        <button type="button" onClick={refresh} className={btnSquare} aria-label="Re-read traces" title="Re-read traces">
          <span className={`material-symbols-outlined text-body-md ${loading ? 'animate-spin' : ''}`} aria-hidden="true">
            {loading ? 'progress_activity' : 'sync'}
          </span>
        </button>
        <button type="button" onClick={onClose} className={btnSquare} aria-label="Close context inspector" title="Close">
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">close</span>
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-gutter-md py-gutter-md">
        {!report ? (
          state.kind === 'loading' ? (
            <Skeleton />
          ) : (
            <Notice state={state} />
          )
        ) : (
          <Body report={report} state={state} raw={raw} onRaw={setRaw} threadId={threadId} loading={loading} />
        )}
      </div>
    </aside>
  );
}

function Body({
  report,
  state,
  raw,
  onRaw,
  threadId,
  loading,
}: {
  report: ContextReport;
  state: ReturnType<typeof panelState>;
  raw: boolean;
  onRaw: (next: boolean) => void;
  threadId: string;
  loading: boolean;
}) {
  const run = report.current;
  const header = headerLine(run);
  const layout = windowLayout(run?.categories ?? [], run?.usedTokens ?? null, run?.contextWindow ?? null);
  const notes = caveats(report);
  const counts = formatCounts(run?.counts);
  const warn = state.kind !== 'ready' && state.kind !== 'loading';
  const hasAnything = layout.segments.length > 0 || (run?.usedTokens ?? 0) > 0 || (run?.contextWindow ?? 0) > 0;

  return (
    <div className="flex flex-col gap-gutter-lg">
      <section className="flex flex-col gap-gutter-sm">
        <div className="flex flex-wrap items-baseline gap-x-gutter-sm gap-y-2xs">
          {header.pct ? <span className={`${num} text-mono-md text-on-surface`}>{header.pct}</span> : null}
          {header.used ? <span className={`${num} text-on-surface`} title={header.used}>{header.used}</span> : null}
          {header.cache ? <span className={`${num} text-on-surface-variant`}>{header.cache}</span> : null}
        </div>
        {warn ? <Notice state={state} inline /> : loading ? <p className="font-label text-label-sm text-on-surface-variant">Re-reading traces…</p> : header.note ? <p className="font-label text-label-sm text-on-surface-variant">{header.note}</p> : null}
        <SegmentBar layout={layout} usedTokens={run?.usedTokens ?? null} contextWindow={run?.contextWindow ?? null} />
        <div className="flex items-start justify-between gap-gutter-sm">
          <span className="font-label text-label-sm text-on-surface-variant">
            {barCaption(layout.basis, hasAnything)}
          </span>
          <div className="flex items-center gap-gutter-xs shrink-0">
            <button type="button" onClick={() => onRaw(!raw)} aria-expanded={raw} className={`${btnQuiet} ${raw ? 'bg-surface-container-high text-on-surface' : ''}`}>
              Raw
            </button>
            <button
              type="button"
              onClick={() => downloadJson(exportFilename(threadId, report.generatedAt), contextJson(report, threadId))}
              className={btnQuiet}
              title="Download the figures on this panel as JSON"
            >
              <span className="material-symbols-outlined text-body-md" aria-hidden="true">download</span>
              Export
            </button>
          </div>
        </div>
        {raw ? <RawBlock report={report} threadId={threadId} /> : null}
      </section>

      <section className="flex flex-col gap-gutter-md min-w-0">
        <div className="flex flex-col gap-gutter-sm min-w-0">
          <h3 className="font-title text-title-md text-on-surface">Context used</h3>
          <Treemap categories={run?.categories ?? []} usedTokens={run?.usedTokens ?? null} />
        </div>
        <TurnBars bars={report.bars} />
      </section>

      <section className="flex flex-col gap-gutter-sm">
        <h3 className="font-title text-title-md text-on-surface">Session</h3>
        <CategoryTable rows={tableRows(run, 'session')} />
        {counts ? <p className={`${num} text-on-surface-variant`}>{counts}</p> : null}
      </section>

      <section className="flex flex-col gap-gutter-sm">
        <h3 className="font-title text-title-md text-on-surface">Setup &amp; rules</h3>
        <CategoryTable rows={tableRows(run, 'setup')} />
      </section>

      <section className="flex flex-col gap-gutter-xs">
        <h3 className="font-title text-title-md text-on-surface mb-gutter-2xs">This conversation</h3>
        <dl className="grid grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)] gap-y-gutter-xs">
          {sessionFacts(report).map((fact) => (
            <Fact key={fact.label} label={fact.label} value={fact.value} />
          ))}
          {run?.agent ? <Fact label="Agent" value={{ absent: false, text: run.agent, title: run.agent }} /> : null}
          {run?.runtime ? <Fact label="Runtime" value={{ absent: false, text: run.runtime, title: run.runtime }} /> : null}
        </dl>
        {run ? <TraceId traceId={run.traceId} /> : null}
      </section>

      {notes.length > 0 ? (
        <section className="flex flex-col gap-gutter-xs pb-gutter-md">
          <h3 className="font-title text-title-md text-on-surface">Notes</h3>
          <ul className="flex flex-col gap-gutter-xs">
            {notes.map((note) => (
              <li key={note} className="font-body text-body-sm text-on-surface-variant flex gap-gutter-xs">
                <span aria-hidden="true">•</span>
                <span>{note}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function CategoryTable({ rows }: { rows: TableRow[] }) {
  return (
    <table className="w-full border-collapse">
      <thead>
        <tr className={`border-b ${hairline}`}>
          <th className={`${th} py-gutter-xs`}>Category</th>
          <th className={`${th} py-gutter-xs text-right`}>Tokens</th>
          <th className={`${th} py-gutter-xs text-right`}>Share</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id} className={`border-b ${hairline} last:border-b-0`}>
            <th scope="row" className="py-gutter-xs pr-gutter-sm text-left font-normal text-on-surface">
              <span className="inline-flex items-center gap-gutter-xs min-w-0">
                <Swatch id={row.id} />
                <span className="font-label text-label-lg truncate max-w-[11rem]">{row.label}</span>
                {row.source ? <span className="font-label text-label-sm text-on-surface-variant shrink-0">{row.source}</span> : null}
              </span>
            </th>
            <td className={`py-gutter-xs text-right ${td}`}>
              {row.tokens.absent ? <NotCollected /> : <span className={`${num} text-on-surface`} title={row.tokens.title}>{row.tokens.text}</span>}
            </td>
            <td className="py-gutter-xs text-right">
              {row.share.absent ? <NotCollected /> : <span className={`${num} text-on-surface-variant`} title={row.share.title}>{row.share.text}</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The dashed cell: an absent figure is different from a zero in shape as well as in words. */
function NotCollected() {
  return <span className="inline-block font-label text-label-sm text-on-surface-variant border border-dashed border-outline rounded-xs px-gutter-xs leading-5">not collected</span>;
}

function Fact({ label, value }: { label: string; value: Cell }) {
  return (
    <>
      <dt className="font-label text-label-sm text-on-surface-variant">{label}</dt>
      <dd className={`${value.absent ? 'font-label text-label-sm text-on-surface-variant' : `${num} text-on-surface`} min-w-0 break-words`} title={value.title || undefined}>
        {value.absent ? 'not collected' : value.text}
      </dd>
    </>
  );
}

/**
 * The trace handle, copyable, and no anchor unless the console is really exposed.
 *
 * The self-hosted Langfuse is in-cluster and unexposed by invariant, so there is nothing to click and
 * a dead link reads as a bug rather than as a locked-down deployment. A copyable id is the honest
 * handoff to someone with cluster access.
 */
function TraceId({ traceId }: { traceId: string }) {
  const [copied, setCopied] = useState(false);
  const ref = traceRef(langfuseUi());

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <div className="flex flex-wrap items-center gap-gutter-xs pt-gutter-2xs">
      <code className={`${num} text-on-surface-variant break-all`}>{traceId}</code>
      <button
        type="button"
        className={btnQuiet}
        title={ref.words}
        onClick={() => {
          void navigator.clipboard?.writeText(traceId).then(
            () => setCopied(true),
            () => setCopied(false),
          );
        }}
      >
        <span className="material-symbols-outlined text-body-md" aria-hidden="true">{copied ? 'check' : 'content_copy'}</span>
        {copied ? 'Copied' : 'Copy trace id'}
      </button>
      {ref.href ? (
        <a href={ref.href} target="_blank" rel="noreferrer" className={btnQuiet}>
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">open_in_new</span>
          Langfuse
        </a>
      ) : null}
    </div>
  );
}

function RawBlock({ report, threadId }: { report: ContextReport; threadId: string }) {
  const run = report.current;
  const text = JSON.stringify(
    { sessionId: report.sessionId, threadId, reason: report.reason, available: report.available, collected: report.collected, ceilings: report.ceilings, raw: run?.raw ?? null },
    null,
    2,
  );
  return (
    <pre className={`${num} bg-code text-on-code rounded-sm p-gutter-sm overflow-auto max-h-72 whitespace-pre-wrap break-words`} tabIndex={0}>
      {text}
    </pre>
  );
}

function Notice({ state, inline = false }: { state: ReturnType<typeof panelState>; inline?: boolean }) {
  if (inline) {
    return (
      <p className="font-body text-body-sm text-on-surface-variant border-l-2 border-warning pl-gutter-sm">
        <span className="font-label text-label-lg text-on-surface">{state.title}. </span>
        {state.detail}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-gutter-xs py-section">
      <p className="font-title text-title-md text-on-surface">{state.title}</p>
      <p className="font-body text-body-sm text-on-surface-variant">{state.detail}</p>
    </div>
  );
}

function Skeleton() {
  return (
    <div className="flex flex-col gap-gutter-md" aria-hidden="true">
      <div className="h-6 w-2/3 rounded-sm bg-surface-container-high" />
      <div className="h-2.5 w-full rounded-xs bg-surface-container-high" />
      <div className="h-40 w-full rounded-sm bg-surface-container-high" />
      <div className="h-24 w-full rounded-sm bg-surface-container-high" />
    </div>
  );
}
