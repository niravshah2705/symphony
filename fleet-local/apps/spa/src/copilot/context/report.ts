/**
 * Everything the Context Inspector says about a payload, kept out of the JSX.
 *
 * These are the strings a reader uses to decide whether to trust a number — what the header means,
 * why a table is dashed, which figures are estimates — so they belong in one module that a test can
 * read rather than spread across three components' ternaries. The payload already distinguishes
 * null from 0; this is where that distinction becomes words.
 */
import type { ContextCategory, ContextReport, ContextRun } from '../../types';
import { compactTokens, listCell, pctCell, tokenCell, wholePct, type Cell } from './format.ts';
import { CATEGORIES, labelFor, tableFor, type ContextTableKey } from './palette.ts';

/* ------------------------------------------------------------------ header */

export interface HeaderLine {
  /** `30%` — the fill, empty when the window is unknown. */
  pct: string;
  /** `61k / 200k`, or `61k used` when the window was never reported. */
  used: string;
  /** `Cache hit 87.53%`, empty when this harness has no cache split. */
  cache: string;
  /** Why a half of the line is missing, so the header explains itself instead of looking broken. */
  note: string;
  /** True when there is a figure at all; false renders the panel's empty state. */
  present: boolean;
}

/**
 * The header, in the reference's order: fill, used over limit, cache hit.
 *
 * The window comes from the trace and nowhere else. The model catalog also carries a
 * `contextWindow`, and `composer/TelemetryRow.tsx` divides the live run's input tokens by it —
 * that is the composer's gauge, and using it here would let the panel claim a fill percentage the
 * run never reported, from a catalog default the harness may not have honoured. A trace without a
 * window says so.
 */
export function headerLine(run: ContextRun | null): HeaderLine {
  if (!run) return { pct: '', used: '', cache: '', note: '', present: false };
  const used = tokenCell(run.usedTokens);
  const window = tokenCell(run.contextWindow);
  const usedText = used.absent ? '' : compactTokens(run.usedTokens as number);
  if (used.absent) {
    return { pct: '', used: '', cache: '', note: 'The run reported no context total.', present: false };
  }
  const pct = run.usagePct === null ? '' : wholePct(run.usagePct, true);
  const windowText = window.absent ? '' : compactTokens(run.contextWindow as number);
  const cache = run.cacheHitRate === null ? '' : `Cache hit ${pctCell(run.cacheHitRate).text}`;
  return {
    pct,
    used: windowText ? `${usedText} / ${windowText}` : `${usedText} used`,
    cache,
    note: window.absent ? 'No context window on this trace, so the fill is unknown.' : cache ? '' : 'This harness reports no cache split.',
    present: true,
  };
}

/* ------------------------------------------------------------- empty states */

export interface PanelState {
  kind: 'ready' | 'loading' | 'empty' | 'unattributed' | 'uninstrumented' | 'unreadable' | 'error';
  title: string;
  detail: string;
}

/**
 * What the panel says when there is nothing to show.
 *
 * Five different absences arrive here and they mean five different actions: the conversation has
 * not run yet, its traces belong to someone else, the runtime writes no context block, the block
 * arrived unreadable, or the read failed. Collapsing them into "no data" is how an operator ends up
 * re-running a job that was traced fine.
 */
export function panelState(state: { loading: boolean; error: string; report: ContextReport | null; started: boolean }): PanelState {
  if (state.loading && !state.report) return { kind: 'loading', title: 'Reading traces…', detail: 'Asking the control plane for this conversation’s context.' };
  if (state.error) return { kind: 'error', title: 'The context read failed', detail: state.error };
  const report = state.report;
  if (!report) {
    return state.started
      ? { kind: 'loading', title: 'Reading traces…', detail: 'Waiting on the first context read.' }
      : { kind: 'empty', title: 'No context yet', detail: 'Send a prompt and this fills in with what the run put into the model.' };
  }
  if (report.reason === 'collected') return { kind: 'ready', title: '', detail: '' };
  if (report.reason === 'no-traces') {
    return {
      kind: 'empty',
      title: 'Nothing traced for this conversation',
      detail: 'Either the run predates context collection, or its trace has aged out of retention. The transcript is unaffected.',
    };
  }
  if (report.reason === 'unattributed') {
    return { kind: 'unattributed', title: 'Traces without this organisation', detail: 'This conversation’s traces exist but carry no readable org tag, so the panel will not show another tenant’s figures.' };
  }
  if (report.reason === 'unreadable') {
    return { kind: 'unreadable', title: 'The context block did not parse', detail: 'A trace reported a context block the reader could not use — usually a metadata field cut off by the API. Open Raw to see what arrived.' };
  }
  return { kind: 'uninstrumented', title: 'No context block on these traces', detail: 'The runs are traced, and usage is there, but not the per-category split. This runtime reports tokens per call only.' };
}

/* --------------------------------------------------------------- the tables */

export interface TableRow {
  id: string;
  label: string;
  tokens: Cell;
  share: Cell;
  /** The same figures unformatted, for the export: a display cell is not a data type. */
  tokensValue: number | null;
  shareValue: number | null;
  /** How the figure was obtained, in words; empty for an absent row. */
  source: string;
  absent: boolean;
}

/**
 * One table's rows: the run's categories if there are any, otherwise the taxonomy with dashed
 * cells.
 *
 * The fallback is the point. A panel that renders an empty `<tbody>` for a substrate actor reads as
 * "this run used no tools", which is a false statement about the run; the same panel listing all
 * five Setup & rules rows as "not collected" says the true one — that this runtime has not reported
 * a split.
 */
export function tableRows(run: ContextRun | null, table: ContextTableKey): TableRow[] {
  const present = (run?.categories ?? []).filter((c) => tableOf(c) === table);
  if (present.length > 0) {
    return present.map((c) => ({
      id: c.id,
      label: c.label || labelFor(c.id),
      tokens: tokenCell(c.tokens),
      share: pctCell(c.share),
      tokensValue: c.tokens,
      shareValue: c.share,
      source: sourceWords(c),
      absent: c.tokens === null,
    }));
  }
  return CATEGORIES.filter((c) => c.table === table).map((c) => ({
    id: c.id,
    label: c.label,
    tokens: tokenCell(null),
    share: pctCell(null),
    tokensValue: null,
    shareValue: null,
    source: '',
    absent: true,
  }));
}

/** The payload's own table field wins; the mirror only fills in for a row that has none. */
function tableOf(category: ContextCategory): ContextTableKey {
  return category.table === 'session' ? 'session' : tableFor(category.id);
}

function sourceWords(category: ContextCategory): string {
  if (category.source === 'provider') return 'reported';
  if (category.source === 'segmented') return 'segmented';
  if (category.source === 'static') return 'estimated';
  if (category.source === 'absent') return '';
  return category.source;
}

/* ------------------------------------------------------------------ facts */

export interface Fact {
  label: string;
  value: Cell;
}

/** The Session block: what this conversation is, read off the payload's own aggregate. */
export function sessionFacts(report: ContextReport): Fact[] {
  const session = report.session;
  return [
    { label: 'Runs', value: tokenCell(session.runs) },
    { label: 'Model turns', value: tokenCell(session.turns) },
    { label: 'Models', value: listCell(session.models) },
    { label: 'Harnesses', value: listCell(session.harnesses) },
    { label: 'First trace', value: timeOr(session.firstAt) },
    { label: 'Last trace', value: timeOr(session.lastAt) },
    { label: 'Cost', value: costCell(session.costUsd) },
  ];
}

function timeOr(value: string | null): Cell {
  if (!value) return { absent: true, text: '', title: '' };
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return { absent: true, text: '', title: '' };
  const text = at.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return { absent: false, text, title: value };
}

/**
 * A money figure, and the only formatter here that is not `null`-preserving by construction.
 *
 * A cost of `0` is a real state (a cached turn on a zero-priced model), so the difference between
 * free and unpriced has to come from the payload's own null, which it does: the BFF maps a missing
 * `totalCost` to null rather than to a sum over empty usage rows.
 */
export function costCell(value: number | null): Cell {
  if (typeof value !== 'number' || !Number.isFinite(value)) return { absent: true, text: '', title: '' };
  const text = value === 0 ? '$0.00' : value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
  return { absent: false, text, title: `${value.toFixed(6)} USD` };
}

/** `12 Read, 9 Grep` from the payload's tool counts — the reference screen's Files-row detail. */
export function formatCounts(counts: Record<string, number> | undefined): string {
  const entries = Object.entries(counts ?? {});
  if (entries.length === 0) return '';
  return entries.map(([name, n]) => `${n} ${name}`).join(', ');
}

/* ---------------------------------------------------------- empty charts */

/**
 * What the per-turn chart says when there is no turn to draw.
 *
 * This module owns the panel's sentences for the reason stated at its top: they are what a reader
 * uses to decide whether to trust a number, so they should be readable by a test rather than sit in a
 * component's ternary. The chart's empty state has to be a sentence and not a blank box, because a
 * runtime that reports usage per trace instead of per generation — kagent/LiteLLM, and every
 * antigravity run — has certainly run turns.
 */
export const NO_TURNS_SENTENCE = 'No per-turn usage on these traces — this runtime reports totals per trace, not per turn.';

/**
 * The treemap's empty state, in the three versions the payload can earn.
 *
 * They are three different problems: a split that exists and is too thin to draw (a rendering limit,
 * nothing wrong with the run), a run whose total is known but whose breakdown never arrived (a thin
 * runtime), and a run with no context figures at all (uninstrumented). One sentence covering all three
 * tells an operator to go looking for a bug that is not there.
 */
export function emptySplitWords(measured: boolean, hasTotal: boolean): string {
  if (measured) return 'The split was reported too small to draw.';
  if (hasTotal) return 'No per-category split on these traces — the total is known, the breakdown is not.';
  return 'No context figures on these traces — neither a total nor a split.';
}

/**
 * The line under the window bar, which is the bar's legend: it says what the full width means.
 *
 * It is only worth saying when the bar holds something. An untraced conversation has a 10px empty
 * rule, and "full width is the used context" over it would be a claim about a quantity the panel has
 * never seen — the same mistake as a zero bar, in prose.
 */
export function barCaption(basis: 'window' | 'used', hasAnything: boolean): string {
  if (!hasAnything) return 'Nothing measured on these traces, so the bar has no width to explain.';
  return basis === 'window' ? 'Full width is the context window.' : 'Full width is the used context: no window on this trace.';
}

/* ------------------------------------------------------------- caveats */

/**
 * The notes under the charts, in the order a reader needs them.
 *
 * Each is a claim about the data's provenance, and each is only emitted when the payload actually
 * says so: an estimated figure names the characters-per-token the writer used, a truncated series
 * names how many turns were dropped, and a capped read names the ceiling, because a panel that
 * quietly shows 20 of 60 runs is showing a sum that is not the conversation's.
 */
export function caveats(report: ContextReport): string[] {
  const run = report.current;
  const out: string[] = [];
  if (run?.estimated) out.push(`Token counts are estimated at ${run.charsPerToken ?? 3} characters per token; the provider’s own usage row is the measured figure.`);
  if (run?.truncated) {
    // Two shapes of the same fact. A run that kept some turns can count them against what it lost; a
    // run the cap emptied cannot say "reported 0 of more turns" and mean anything — the reader needs
    // to know the whole turn list is outside the window, which is a different action than scrolling.
    out.push(
      run.turns.length === 0
        ? `No turns of this run survived the collector’s cap: its oldest ${run.droppedLeadingTurns} were dropped, so its per-turn figures are absent rather than zero.`
        : `This run reported ${run.turns.length} of more turns: the oldest ${run.droppedLeadingTurns} were dropped by the collector’s cap.`,
    );
  }
  if (report.ceilings.truncatedRuns) out.push(`Showing the newest ${report.ceilings.maxRoots} runs of this conversation, so the totals below are not the whole session.`);
  if (report.bars.length > report.ceilings.maxBars) out.push(`The chart draws ${report.ceilings.maxBars} of ${report.bars.length} turns.`);
  if (run && run.reason === 'derived-from-children') out.push('Usage was summed from the per-turn generations; this runtime reported no context split.');
  if (!report.collected.cache) out.push('No cache split on these traces, so Cache stays empty rather than showing 0%.');
  if (!report.collected.categories) out.push('No per-category split on these traces, so the treemap and the tables have nothing to break down.');
  return out;
}

/* ----------------------------------------------------------- trace handle */

export interface TraceRef {
  /** Only ever set for a deployment that actually exposes the console. */
  href: string;
  words: string;
}

/**
 * What to do with a trace id when the console is not reachable.
 *
 * The self-hosted Langfuse is in-cluster and unexposed by invariant, and the project id is not on
 * the payload, so there is no honest deep link to build — and an anchor to a host nobody can open is
 * worse than none, because it reads as a broken feature rather than a locked-down deployment. With
 * a UI configured the link is the origin, as `components/Costs.tsx` already does; without one the id
 * is copyable and that is the whole affordance.
 */
export function traceRef(langfuseUi: string): TraceRef {
  const origin = langfuseUi.trim().replace(/\/+$/, '');
  if (!origin) return { href: '', words: 'The tracing console is not exposed for this deployment. Copy the trace id and ask an operator to open it in-cluster.' };
  return { href: `${origin}/project`, words: 'Open the tracing console.' };
}
