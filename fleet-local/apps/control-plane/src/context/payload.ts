import {
  CONTEXT_CATEGORIES,
  CONTEXT_METADATA_KEY,
  CONTEXT_SCHEMA_VERSION,
  CONTEXT_SOURCES,
  CONTEXT_TABLES,
  contextNumber,
  contextRate,
  shareOf,
  type ContextSource,
  type ContextTable,
} from './keys.ts';
import { isTurnGeneration, TURN_GENERATION_PREFIX, type Observation } from '../clients/langfuse.ts';

/**
 * Observation rows in → the payload the panel paints, and nothing else.
 *
 * This module is pure on purpose: no fetch, no config, no clock (`now` is an argument). The
 * reference screen is a set of arithmetic assertions — the treemap tiles sum to the header total,
 * the bars are the turns, a tile is either a number or "not collected" — and every one of those
 * is testable here without a Langfuse to point at. `read.ts` is the only caller that knows the
 * wire exists.
 *
 * The rule that shapes all of it: **an uncollected number is `null`, never `0`.** A zero on this
 * screen is a claim about the model's context; a null is the truth about our instrumentation.
 */

export interface ContextCategory {
  id: string;
  label: string;
  table: ContextTable;
  tokens: number | null;
  share: number | null;
  source: ContextSource;
}

export interface ContextTurn {
  ordinal: number;
  addedTokens: number | null;
  totalTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
}

export interface ContextStatic {
  toolCount: number | null;
  mcpToolCount: number | null;
  skillCount: number | null;
  skillOnDiskTokens: number | null;
}

/** Why a run has no numbers, in the words the panel shows. */
export type ReportReason = 'collected' | 'not-instrumented' | 'unreadable' | 'derived-from-children';

export interface ContextRun {
  traceId: string;
  rootId: string | null;
  name: string | null;
  startedAt: string | null;
  /** The attribution dimensions, read back off the tags Phase A stamps. */
  harness: string | null;
  runtime: string | null;
  agent: string | null;
  pattern: string | null;
  projectId: string | null;
  userId: string | null;
  model: string | null;
  hasReport: boolean;
  reason: ReportReason;
  version: number | null;
  estimated: boolean;
  charsPerToken: number | null;
  usedTokens: number | null;
  contextWindow: number | null;
  usagePct: number | null;
  cacheHitRate: number | null;
  categories: ContextCategory[];
  turns: ContextTurn[];
  truncated: boolean;
  droppedLeadingTurns: number;
  counts: Record<string, number>;
  static: ContextStatic | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** The untouched `context` block, for the `Raw` view and the JSON export. */
  raw: unknown;
}

export interface ContextBar extends ContextTurn {
  key: string;
  runIndex: number;
  traceId: string;
}

export interface ContextPayload {
  sessionId: string;
  available: boolean;
  /**
   * `collected` — at least one run reports.
   * `no-traces` — the session has no attributable trace in the window.
   * `unattributed` — traces exist but carry no `org:` tag for this organisation, which is an
   * attribution fault upstream, not an empty panel.
   * `not-instrumented` — the runs are traced, but written before the context seam (or with the
   * gate off), so there are no per-turn numbers to read.
   * `unreadable` — a report block is there but did not parse, which is the `expandMetadata`
   * truncation case rather than a missing measurement.
   */
  reason: 'collected' | 'no-traces' | 'unattributed' | 'not-instrumented' | 'unreadable';
  generatedAt: string;
  window: { from: string | null; to: string | null };
  ceilings: { maxRoots: number; maxBars: number; truncatedRuns: boolean };
  /** The newest run — the one whose window the header describes. */
  current: ContextRun | null;
  /** Oldest first, so a client can append without re-sorting. */
  runs: ContextRun[];
  bars: ContextBar[];
  session: {
    runs: number;
    turns: number;
    models: string[];
    harnesses: string[];
    firstAt: string | null;
    lastAt: string | null;
    usedTokens: number | null;
    contextWindow: number | null;
    usagePct: number | null;
    cacheHitRate: number | null;
    peakTotalTokens: number | null;
    costUsd: number | null;
  };
  collected: {
    window: boolean;
    cache: boolean;
    categories: boolean;
    turns: boolean;
    cost: boolean;
  };
}

/** A metadata value that is a JSON object rather than a (possibly truncated) string. */
function parseContextBlock(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    // Langfuse truncates a metadata string over 200 characters unless the key is named in
    // `expandMetadata`, and a truncated report does not parse. Reading it as "no context" would
    // blame the harness for a read-side omission, so the caller is told it was unreadable.
    return null;
  }
}

function tagOf(row: Observation, prefix: string): string | null {
  const tags = Array.isArray(row?.tags) ? row.tags : [];
  for (const tag of tags) {
    const text = typeof tag === 'string' ? tag : '';
    if (text.startsWith(prefix) && text.length > prefix.length) return text.slice(prefix.length);
  }
  return null;
}

function text(value: unknown, max = 200): string | null {
  if (value === null || value === undefined) return null;
  const clean = String(value).replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, max) : null;
}

function numberRecord(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const number = contextNumber(raw);
    if (number !== null) out[key] = number;
  }
  return out;
}

/**
 * Rebuild the tile list from the local taxonomy rather than trusting the order that arrived.
 *
 * A tile the writer measured but this list does not know is appended rather than dropped: the
 * treemap's whole claim is that its tiles sum to the header total, and silently losing one would
 * break that on the screen while the numbers stayed "right" in the payload.
 */
function normalizeCategories(value: unknown): ContextCategory[] {
  const rows = Array.isArray(value) ? value : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = text((row as Record<string, unknown>).id, 60);
    if (id) byId.set(id, row as Record<string, unknown>);
  }
  const known = new Set<string>(CONTEXT_CATEGORIES.map((category) => category.id));
  const out = CONTEXT_CATEGORIES.map((category) => {
    const row = byId.get(category.id);
    if (!row) {
      return { ...category, tokens: null, share: null, source: CONTEXT_SOURCES.ABSENT as ContextSource };
    }
    return {
      id: category.id,
      label: category.label,
      table: category.table,
      tokens: contextNumber(row.tokens),
      share: contextRate(row.share),
      source: (text(row.source, 20) as ContextSource) || CONTEXT_SOURCES.ABSENT,
    };
  });
  for (const [id, row] of byId) {
    if (known.has(id)) continue;
    out.push({
      id,
      label: text(row.label, 60) ?? id,
      table: (text(row.table, 20) as ContextTable) === CONTEXT_TABLES.SESSION ? CONTEXT_TABLES.SESSION : CONTEXT_TABLES.SETUP,
      tokens: contextNumber(row.tokens),
      share: contextRate(row.share),
      source: (text(row.source, 20) as ContextSource) || CONTEXT_SOURCES.ABSENT,
    });
  }
  return out;
}

function normalizeTurns(value: unknown): ContextTurn[] {
  const rows = Array.isArray(value) ? value : [];
  const turns: ContextTurn[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const raw = row as Record<string, unknown>;
    const ordinal = contextNumber(raw.ordinal) ?? turns.length + 1;
    turns.push({
      ordinal,
      addedTokens: contextNumber(raw.addedTokens),
      totalTokens: contextNumber(raw.totalTokens),
      cacheReadTokens: contextNumber(raw.cacheReadTokens),
      cacheCreationTokens: contextNumber(raw.cacheCreationTokens),
      outputTokens: contextNumber(raw.outputTokens),
      reasoningTokens: contextNumber(raw.reasoningTokens),
    });
  }
  return turns;
}

function normalizeStatic(value: unknown): ContextStatic | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  return {
    toolCount: contextNumber(raw.toolCount),
    mcpToolCount: contextNumber(raw.mcpToolCount),
    skillCount: contextNumber(raw.skillCount),
    skillOnDiskTokens: contextNumber(raw.skillOnDiskTokens),
  };
}

/**
 * A run traced before the context seam still has generations, and its numbers are worth showing:
 * the aggregate `llm` child carries the window, and each `llm #N` is one turn. What it cannot
 * produce is the category split, because nothing measured it — so the series arrives with
 * `hasReport: false` and no tiles, which the panel renders as "not collected" beside real bars.
 */
function fromChildren(children: Observation[]): { turns: ContextTurn[]; inputTokens: number | null; model: string | null } {
  const turnRows = children
    .filter((row) => isTurnGeneration(row?.name))
    .map((row) => ({
      ordinal: contextNumber(String(row?.name ?? '').slice(TURN_GENERATION_PREFIX.length)) ?? 0,
      usage: row?.usageDetails ?? {},
    }))
    .sort((a, b) => a.ordinal - b.ordinal);
  const turns: ContextTurn[] = [];
  let previous: number | null = null;
  for (const row of turnRows) {
    const total = contextNumber(row.usage.input);
    turns.push({
      ordinal: row.ordinal || turns.length + 1,
      totalTokens: total,
      addedTokens: total === null ? null : previous === null ? total : Math.max(0, total - previous),
      cacheReadTokens: contextNumber(row.usage.cache_read_input_tokens),
      cacheCreationTokens: contextNumber(row.usage.cache_creation_input_tokens),
      outputTokens: contextNumber(row.usage.output),
      reasoningTokens: contextNumber(row.usage.reasoning),
    });
    if (total !== null) previous = total;
  }
  const aggregate = children.find((row) => !isTurnGeneration(row?.name) && row?.usageDetails && Object.keys(row.usageDetails).length);
  return {
    turns,
    inputTokens: aggregate ? contextNumber(aggregate.usageDetails?.input) : null,
    model: text(children.find((row) => row?.model)?.model, 200),
  };
}

function usageTotals(children: Observation[]): { input: number | null; output: number | null; cost: number | null } {
  const pick = (key: string): number | null => {
    let total = 0;
    let seen = false;
    for (const row of billable(children)) {
      const value = contextNumber(row?.usageDetails?.[key]);
      if (value === null) continue;
      total += value;
      seen = true;
    }
    return seen ? Math.round(total) : null;
  };
  let cost = 0;
  let any = false;
  for (const row of billable(children)) {
    const value = Number(row?.totalCost);
    if (!Number.isFinite(value) || value <= 0) continue;
    cost += value;
    any = true;
  }
  return { input: pick('input'), output: pick('output'), cost: any ? Math.round(cost * 1e6) / 1e6 : null };
}

/**
 * The children whose figures may be added. Phase B writes an aggregate `llm` generation *and* one
 * `llm #N` per model call for the same tokens, so where an aggregate exists it is the total and
 * the per-turn rows are detail.
 */
function billable(children: Observation[]): Observation[] {
  const turns = children.filter((row) => isTurnGeneration(row?.name));
  if (!turns.length) return children;
  const aggregate = children.filter((row) => !isTurnGeneration(row?.name) && (Object.keys(row?.usageDetails ?? {}).length || Number(row?.totalCost) > 0));
  return aggregate.length ? aggregate : children;
}

function buildRun(root: Observation, children: Observation[]): ContextRun {
  const raw = root?.metadata?.[CONTEXT_METADATA_KEY];
  const block = parseContextBlock(raw);
  const derived = block ? null : fromChildren(children);
  const totals = usageTotals(children);
  // A `context` key that is present but does not parse is a different fault from one that is
  // absent: the first is the read forgetting `expandMetadata` (Langfuse truncates a long metadata
  // string at 200 characters), the second is a run that was never instrumented. Both answer "no
  // numbers", and only one of them is fixable by the operator reading this screen.
  const unreadable = !block && raw !== undefined && raw !== null;

  const turns = block ? normalizeTurns(block.turns) : (derived?.turns ?? []);
  const usedTokens = block ? contextNumber(block.usedTokens) : (lastTotal(turns) ?? derived?.inputTokens ?? totals.input);
  const contextWindow = block ? contextNumber(block.contextWindow) : null;
  // The writer's own rate is the measurement, and it keeps its decimals: rounding 87.53 to 88 is a
  // different claim than the one Langfuse's usage row supports. Deriving it from the series is only
  // for a run whose numbers came off the generations instead of a report block.
  const cacheHitRate = block ? contextRate(block.cacheHitRate) ?? shareOf(lastRow(turns)?.cacheReadTokens, usedTokens) : cacheHitFrom(turns);

  return {
    traceId: String(root?.traceId ?? ''),
    rootId: root?.id ? String(root.id) : null,
    name: text(root?.name, 200) ?? text(root?.traceName, 200),
    startedAt: root?.startTime ? String(root.startTime) : null,
    harness: tagOf(root, 'harness:'),
    runtime: tagOf(root, 'runtime:'),
    agent: tagOf(root, 'agent:'),
    pattern: tagOf(root, 'pattern:'),
    projectId: tagOf(root, 'project:'),
    userId: text(root?.userId, 200),
    model: text(root?.model, 200) ?? derived?.model ?? null,
    hasReport: Boolean(block) || Boolean(derived?.turns.length),
    reason: block ? 'collected' : unreadable ? 'unreadable' : derived?.turns.length ? 'derived-from-children' : 'not-instrumented',
    version: block ? (contextNumber(block.version) ?? CONTEXT_SCHEMA_VERSION) : null,
    estimated: block ? block.estimated === true : false,
    charsPerToken: block ? contextNumber(block.charsPerToken) : null,
    usedTokens,
    contextWindow,
    usagePct: shareOf(usedTokens, contextWindow),
    cacheHitRate,
    categories: block ? normalizeCategories(block.categories) : [],
    turns,
    truncated: block ? block.truncated === true : false,
    droppedLeadingTurns: (block ? contextNumber(block.droppedLeadingTurns) : null) ?? 0,
    counts: block ? numberRecord(block.counts) : {},
    static: block ? normalizeStatic(block.static) : null,
    costUsd: totals.cost,
    inputTokens: totals.input ?? usedTokens,
    outputTokens: totals.output,
    // The Raw view and the JSON export. With a report block, that block is the raw payload — it
    // is ours, and it is numbers only. Without one, the Raw view gets the SHAPE of what exists
    // (which metadata keys, which generations, what each booked) rather than a copy of the root's
    // metadata: `io` was never requested, and an unreviewed blob echoed to a browser is not
    // something a telemetry panel should be responsible for.
    raw: block ?? {
      metadataKeys: Object.keys(root?.metadata ?? {}).sort(),
      children: children.map(childSummary),
    },
  };
}

function childSummary(row: Observation): Record<string, unknown> {
  return {
    name: row?.name ?? null,
    model: row?.model ?? null,
    usageDetails: row?.usageDetails ?? null,
    totalCost: row?.totalCost ?? null,
  };
}

function lastRow(turns: ContextTurn[]): ContextTurn | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const row = turns[index];
    if (row && row.totalTokens !== null) return row;
  }
  return null;
}

function lastTotal(turns: ContextTurn[]): number | null {
  return lastRow(turns)?.totalTokens ?? null;
}

/**
 * The cache rate for a run whose numbers came off the generations instead of a report block.
 *
 * Deliberately the SAME definition the writer uses on the block path — the last turn that reports
 * both sides, not an average over the series. A header that meant "this turn's cache share" for an
 * instrumented run and "the run's average" for a thin one would move when the telemetry gate
 * flipped, and a number that changes with our own deployment is not a measurement. Turn 1 has no
 * cache to read by definition, so an average is always the lower figure.
 */
function cacheHitFrom(turns: ContextTurn[]): number | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const row = turns[index];
    if (row && row.cacheReadTokens !== null && row.totalTokens !== null) return shareOf(row.cacheReadTokens, row.totalTokens);
  }
  return null;
}

function flatten(runs: ContextRun[], maxBars: number): { bars: ContextBar[]; truncated: boolean } {
  const bars: ContextBar[] = [];
  runs.forEach((run, runIndex) => {
    for (const turn of run.turns) {
      bars.push({ ...turn, key: `${run.traceId || runIndex}:${turn.ordinal}`, runIndex, traceId: run.traceId });
    }
  });
  if (bars.length <= maxBars) return { bars, truncated: false };
  // Keep the tail: on a growth chart the peak and the last delta are what an operator reads, and
  // every surviving bar carries an absolute total, so dropping leading bars costs history, never
  // correctness. Same rule the writer applies to `context.turns`.
  return { bars: bars.slice(bars.length - maxBars), truncated: true };
}

export function toContextPayload(input: {
  sessionId: string;
  roots: Observation[];
  children?: Map<string, Observation[]> | null;
  untagged?: number;
  now?: Date;
  window?: { from: string | null; to: string | null };
  ceilings?: { maxRoots?: number; maxBars?: number };
}): ContextPayload {
  const maxRoots = input.ceilings?.maxRoots ?? 20;
  const maxBars = input.ceilings?.maxBars ?? 48;
  const childMap = input.children ?? new Map<string, Observation[]>();
  // `rootsForSession` answers newest first. Keep the NEWEST `maxRoots` of them, then flip to
  // oldest-first for the payload, so a client appending a run after a turn does not re-sort and a
  // long conversation never renders its first run as its current window.
  const newest = [...input.roots].slice(0, maxRoots);
  const truncatedRuns = input.roots.length > maxRoots;
  const runs = newest.reverse().map((root) => buildRun(root, childMap.get(String(root?.traceId ?? '')) ?? []));

  const current = runs.length ? (runs[runs.length - 1] ?? null) : null;
  const { bars, truncated } = flatten(runs, maxBars);
  const reported = runs.filter((run) => run.hasReport);

  const peak = runs.reduce<number | null>((acc, run) => {
    for (const turn of run.turns) {
      if (turn.totalTokens === null) continue;
      acc = acc === null ? turn.totalTokens : Math.max(acc, turn.totalTokens);
    }
    return acc;
  }, null);

  let reason: ContextPayload['reason'];
  if (runs.length && reported.length) reason = 'collected';
  else if (runs.some((run) => run.reason === 'unreadable')) reason = 'unreadable';
  else if (runs.length) reason = 'not-instrumented';
  else if ((input.untagged ?? 0) > 0) reason = 'unattributed';
  else reason = 'no-traces';

  return {
    sessionId: input.sessionId,
    available: reported.length > 0 || bars.length > 0,
    reason,
    generatedAt: (input.now instanceof Date ? input.now : new Date()).toISOString(),
    window: input.window ?? { from: null, to: null },
    ceilings: { maxRoots, maxBars, truncatedRuns: truncatedRuns || truncated },
    current,
    runs,
    bars,
    session: {
      runs: runs.length,
      turns: runs.reduce((acc, run) => acc + run.turns.length, 0),
      models: unique(runs.map((run) => run.model)),
      harnesses: unique(runs.map((run) => run.harness)),
      firstAt: runs[0]?.startedAt ?? null,
      lastAt: runs[runs.length - 1]?.startedAt ?? null,
      usedTokens: current?.usedTokens ?? null,
      contextWindow: current?.contextWindow ?? null,
      usagePct: current?.usagePct ?? null,
      cacheHitRate: current?.cacheHitRate ?? null,
      peakTotalTokens: peak,
      costUsd: sumOrNull(runs.map((run) => run.costUsd)),
    },
    collected: {
      window: current ? current.usedTokens !== null && current.contextWindow !== null : false,
      cache: runs.some((run) => run.turns.some((turn) => turn.cacheReadTokens !== null)),
      categories: runs.some((run) => run.categories.some((category) => category.tokens !== null)),
      turns: bars.length > 0,
      cost: runs.some((run) => run.costUsd !== null),
    },
  };
}

function unique(values: Array<string | null>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function sumOrNull(values: Array<number | null>): number | null {
  if (!values.some((value) => value !== null)) return null;
  return Math.round(values.reduce((acc: number, value) => acc + (value ?? 0), 0) * 1e6) / 1e6;
}
