/**
 * The panel's JSON export.
 *
 * It serialises the same derivation the screen draws — the tables' rows, the bar series in all three
 * modes, the header's figures, the caveats — rather than the raw observation envelope, because the
 * thing an operator exports is the thing they were reading. The current run's `raw` block rides along
 * for the case where the derivation itself is in question.
 *
 * Nulls are preserved as nulls here. An export that wrote `0` for a figure the harness never reported
 * would put a false claim into a spreadsheet, which is the one place nobody can see that it came from
 * a panel with a dashed cell.
 */
import type { ContextReport, ContextRun } from '../../types';
import { barSeries, windowLayout } from './layout.ts';
import { tableRows } from './report.ts';
import { CATEGORIES, type ContextTableKey } from './palette.ts';

/** A table row as data: the panel's labels and order, the payload's numbers. */
function exportRows(run: ContextRun | null, table: ContextTableKey) {
  return tableRows(run, table).map((row) => ({ id: row.id, label: row.label, tokens: row.tokensValue, share: row.shareValue, source: row.source, collected: !row.absent }));
}

export function contextExport(report: ContextReport, threadId: string): Record<string, unknown> {
  const run = report.current;
  const layout = windowLayout(run?.categories ?? [], run?.usedTokens ?? null, run?.contextWindow ?? null);
  return {
    exportedAt: new Date().toISOString(),
    generatedAt: report.generatedAt,
    threadId,
    sessionId: report.sessionId,
    available: report.available,
    reason: report.reason,
    window: report.window,
    ceilings: report.ceilings,
    collected: report.collected,
    header: run
      ? {
          usedTokens: run.usedTokens,
          contextWindow: run.contextWindow,
          usagePct: run.usagePct,
          cacheHitRate: run.cacheHitRate,
          estimated: run.estimated,
          charsPerToken: run.charsPerToken,
          harness: run.harness,
          runtime: run.runtime,
          agent: run.agent,
          model: run.model,
          traceId: run.traceId,
          costUsd: run.costUsd,
        }
      : null,
    // The tables, row for row, in the order and with the labels the panel lists — plus the raw
    // figures, so a spreadsheet never has to parse "1,234" out of a display cell.
    sessionTable: exportRows(run, 'session'),
    setupTable: exportRows(run, 'setup'),
    categories: (run?.categories ?? []).map((c) => ({ id: c.id, label: c.label, table: c.table, tokens: c.tokens, share: c.share, source: c.source })),
    windowBar: {
      basis: layout.basis,
      freePct: layout.freePct,
      remainderPct: layout.remainderPct,
      segments: layout.segments.map((s) => ({ id: s.id, label: s.label, tokens: s.tokens, pct: s.pct })),
    },
    turns: report.bars.map((bar) => ({
      key: bar.key,
      ordinal: bar.ordinal,
      runIndex: bar.runIndex,
      traceId: bar.traceId,
      addedTokens: bar.addedTokens,
      totalTokens: bar.totalTokens,
      cacheReadTokens: bar.cacheReadTokens,
      cacheCreationTokens: bar.cacheCreationTokens,
      outputTokens: bar.outputTokens,
      reasoningTokens: bar.reasoningTokens,
      cacheHitPct: barSeries([bar], 'cache').rows[0]?.value ?? null,
    })),
    session: report.session,
    runs: report.runs.map((r) => ({ traceId: r.traceId, name: r.name, startedAt: r.startedAt, reason: r.reason, harness: r.harness, usedTokens: r.usedTokens, costUsd: r.costUsd, truncated: r.truncated })),
    // The taxonomy the panel would have drawn, so a reader can tell an empty category from an
    // unmeasured one without the file.
    taxonomy: CATEGORIES.map((c) => ({ id: c.id, label: c.label, table: c.table })),
    raw: run?.raw ?? null,
  };
}

/**
 * A stable, sortable name: the thread handle is what ties the file back to a conversation.
 *
 * `20261223-1000` rather than an ISO slice, because a name with dashes in the date sorts by year and
 * then by nothing useful, and the handle is client-supplied — every character outside a small set is
 * replaced, so `../../etc/passwd` cannot escape the download folder through a filename.
 */
export function exportFilename(threadId: string, generatedAt?: string): string {
  const safe = threadId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'thread';
  const at = generatedAt ? new Date(generatedAt) : new Date();
  const stamp = Number.isNaN(at.getTime()) ? '' : `-${at.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}`;
  return `context-${safe}${stamp}.json`;
}

export function contextJson(report: ContextReport, threadId: string): string {
  return `${JSON.stringify(contextExport(report, threadId), null, 2)}\n`;
}

/**
 * The download itself, kept apart from the serialisation so the pure half is testable.
 *
 * A `Blob` and an object URL rather than a `data:` href: the payload is a few dozen kilobytes of
 * JSON, and a data URI of that size in a shadow-root document has been known to make a browser
 * regret its choices. The URL is revoked on the next tick because a revoked-too-early link downloads
 * an empty file in Safari, and never revoked leaks the buffer for the page's lifetime.
 */
export function downloadJson(filename: string, json: string): void {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
