/**
 * The Context Inspector's geometry: treemap rects, the window bar's segments, the bar chart's
 * series. All of it pure, so the parts a reader has to trust are parts a test can check.
 *
 * Hand-rolled rather than a chart library, for the reason `composer/TelemetryRow.tsx` already
 * gives for its one rule and a figure: `recharts` is present in the lockfile transitively and
 * imported nowhere in this app, and a dependency that ships a second axis, a second tooltip and a
 * second colour system into a shadow root is not worth four SVG groups. The bundle the platform
 * mounts is the argument against it, too.
 */
import type { ContextBar, ContextCategory } from '../../types';

/* ------------------------------------------------------------------ treemap */

export interface TreemapInput {
  key: string;
  label: string;
  /** Tokens. A non-positive or non-finite value contributes no area — see `treemap`. */
  value: number | null;
}

export interface TreemapRect extends TreemapInput {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Percent of the drawn total, two decimals. Area is proportional to this. */
  share: number;
}

/** Below these a tile's label does not fit, so the tile stays unlabelled and joins the legend. */
export const MIN_LABEL_WIDTH = 44;
export const MIN_LABEL_HEIGHT = 24;
/** A tile this thin cannot carry a second line under its label at 12px. */
export const MIN_COUNT_HEIGHT = 38;
/** Under this share a tile is a colour with no name: legend, not tile. */
export const MIN_LABEL_SHARE = 1.5;

/** The squarified aspect objective: the worst aspect ratio a row would produce along `short`. */
function worstAspect(areas: readonly number[], short: number, sum: number): number {
  let max = -Infinity;
  let min = Infinity;
  for (const a of areas) {
    if (a > max) max = a;
    if (a < min) min = a;
  }
  if (!(min > 0) || !(short > 0) || !(sum > 0)) return Infinity;
  const square = short * short;
  return Math.max((square * max) / (sum * sum), (sum * sum) / (square * min));
}

/**
 * Squarified treemap, in the order given (largest first is the useful order).
 *
 * Squarified rather than the row-based slice-and-dice a first implementation reaches for: the
 * reference panel is roughly 3:4 and carries tiles at 1%, where a row layout makes a 1% tile about
 * 1px tall and unreadable, while squaring keeps it near 6×6 — big enough for a colour, small
 * enough to belong in the legend.
 *
 * Every input with a positive value gets an area, including the sub-`MIN_LABEL_SHARE` ones.
 * Dropping them and re-normalising would break the one thing the treemap visually asserts — that a
 * tile's area is its share — so the small tiles keep their geometry and lose only their label.
 */
export function treemap(inputs: readonly TreemapInput[], width: number, height: number): TreemapRect[] {
  const kept = inputs.filter((i): i is TreemapInput & { value: number } => typeof i.value === 'number' && Number.isFinite(i.value) && i.value > 0);
  const total = kept.reduce((sum, i) => sum + i.value, 0);
  if (kept.length === 0 || total <= 0 || width <= 0 || height <= 0) return [];

  const cells = kept.map((i) => ({ ...i, area: (i.value / total) * width * height, share: Number(((i.value / total) * 100).toFixed(2)) }));
  const out: TreemapRect[] = [];
  let x = 0;
  let y = 0;
  let w = width;
  let h = height;
  let index = 0;

  while (index < cells.length) {
    const vertical = w >= h;
    const short = vertical ? h : w;
    const row: typeof cells = [cells[index] as (typeof cells)[number]];
    let rowArea = row[0]!.area;
    let next = index + 1;

    // Grow the row while adding the next cell improves the worst aspect ratio in it.
    while (next < cells.length) {
      const candidate = cells[next]!;
      const now = worstAspect(row.map((c) => c.area), short, rowArea);
      const withCandidate = worstAspect([...row.map((c) => c.area), candidate.area], short, rowArea + candidate.area);
      if (withCandidate > now) break;
      row.push(candidate);
      rowArea += candidate.area;
      next += 1;
    }

    const last = next >= cells.length;
    // A final row takes the whole remaining extent perpendicular to the short side. Its areas sum
    // to exactly the area of that box, so this is where the last row's lengths also sum to the
    // short side — forcing it removes the float error that otherwise leaves a sliver of bare canvas
    // along the edge.
    const band = last ? (vertical ? w : h) : Math.min(rowArea / short, vertical ? w : h);
    let offset = 0;

    row.forEach((cell, position) => {
      const isLastInRow = position === row.length - 1;
      const length = isLastInRow ? short - offset : cell.area / band;
      const side = Math.max(0, length);
      out.push(
        vertical
          ? { key: cell.key, label: cell.label, value: cell.value, share: cell.share, x, y: y + offset, w: band, h: side }
          : { key: cell.key, label: cell.label, value: cell.value, share: cell.share, x: x + offset, y, w: side, h: band },
      );
      offset += side;
    });

    if (vertical) {
      x += band;
      w = Math.max(0, w - band);
    } else {
      y += band;
      h = Math.max(0, h - band);
    }
    index = next;
  }

  return out;
}

/** Whether a rect can carry its own label, which decides tile text versus legend row. */
export function labelFits(rect: TreemapRect): boolean {
  return rect.w >= MIN_LABEL_WIDTH && rect.h >= MIN_LABEL_HEIGHT && rect.share >= MIN_LABEL_SHARE;
}

export function countFits(rect: TreemapRect): boolean {
  return rect.h >= MIN_COUNT_HEIGHT && rect.w >= MIN_LABEL_WIDTH;
}

/** Rough glyph width at 12px in this app's two faces — a bound, not a measurement. */
const GLYPH_PX = 6.4;
/** The tile's own padding, both sides, that a label may not use. */
const LABEL_PAD = 12;
/** How much of a name has to survive a cut before the tile still names itself. */
const MIN_KEPT_RATIO = 0.7;

export interface FittedLabel {
  /** What to draw: the name, or its prefix with an ellipsis. */
  text: string;
  cut: boolean;
  /** Whether the tile may carry it at all; false sends the category to the legend. */
  readable: boolean;
}

/**
 * A tile label, fitted to the tile's width.
 *
 * The metric lives here rather than in the component because the drawing rule depends on it: a tile
 * may show its name whole, or show enough of it that the reader still recognises the category, or
 * show nothing and appear in the legend under the chart. `Tool c…` for "Tool catalog" is the case this
 * exists to refuse — an unrecognisable prefix is a second colour with no words, which is the thing
 * the panel's own design gate says colour must never be.
 */
export function fitLabel(text: string, width: number): FittedLabel {
  const room = Math.max(0, Math.floor((width - LABEL_PAD) / GLYPH_PX));
  if (text.length <= room) return { text, cut: false, readable: true };
  const keep = Math.max(1, Math.min(text.length - 1, room - 1));
  // `trimEnd`, because a cut that lands on a word boundary would otherwise draw `Tool …` — an
  // ellipsis floating away from the letters it belongs to.
  return { text: `${text.slice(0, keep).trimEnd()}…`, cut: true, readable: keep >= Math.ceil(text.length * MIN_KEPT_RATIO) };
}

/* --------------------------------------------------------------- window bar */

export interface WindowSegment {
  key: string;
  label: string;
  tokens: number;
  /** Percent of the whole bar, which is the context window when one is known. */
  pct: number;
  id: string;
}

export interface WindowLayout {
  segments: WindowSegment[];
  /** Tokens the run spent that no category accounts for, as a percent of the bar. */
  remainderPct: number;
  /** Window left for the model's next turn; null when no window is reported. */
  freePct: number | null;
  /** What the bar's full width means, for the caption under it. */
  basis: 'window' | 'used';
}

/**
 * The thin bar over the treemap: one segment per category, drawn against the window.
 *
 * Two different drawings, and the difference is the honest part. When the run reported a window the
 * bar is the window and a small tile really is small. When it did not — `contextWindow` is null for
 * every substrate actor and every codex turn until that field lands — the bar is the used context
 * alone, `basis: 'used'`, and the caller says so instead of implying the model was nearly full.
 */
export function windowLayout(categories: readonly ContextCategory[], usedTokens: number | null, contextWindow: number | null): WindowLayout {
  const measured = categories.filter((c): c is ContextCategory & { tokens: number } => typeof c.tokens === 'number' && Number.isFinite(c.tokens) && c.tokens > 0);
  const measuredSum = measured.reduce((sum, c) => sum + c.tokens, 0);
  const window = typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : null;
  const used = typeof usedTokens === 'number' && Number.isFinite(usedTokens) && usedTokens > 0 ? usedTokens : null;
  const basis: WindowLayout['basis'] = window === null ? 'used' : 'window';
  // The whole bar: the window when known, else the measured total. A run that reported a used
  // figure larger than the window (a provider counting cache separately) is scaled to fit rather
  // than drawn off the edge.
  const full = window ?? used ?? measuredSum;
  if (!(full > 0) || measured.length === 0) {
    return { segments: [], remainderPct: 0, freePct: window === null ? null : 100, basis };
  }

  const segments: WindowSegment[] = measured.map((c) => ({
    key: c.id,
    id: c.id,
    label: c.label,
    tokens: c.tokens,
    pct: Number(Math.min(100, (c.tokens / full) * 100).toFixed(2)),
  }));
  const drawn = segments.reduce((sum, s) => sum + s.pct, 0);
  const unattributed = used === null ? 0 : Math.max(0, used - measuredSum);
  const remainderPct = Number(Math.min(Math.max(0, 100 - drawn), (unattributed / full) * 100).toFixed(2));
  const freePct = window === null ? null : Number(Math.max(0, 100 - drawn - remainderPct).toFixed(2));
  return { segments, remainderPct, freePct, basis };
}

/* -------------------------------------------------------- added over time */

/** The reference screen's toggle: what each turn added, what it held, what it re-read. */
export type BarMode = 'added' | 'total' | 'cache';

export const BAR_MODES: readonly { id: BarMode; label: string; blurb: string }[] = [
  { id: 'added', label: 'Added', blurb: 'tokens this turn put on top of the previous one' },
  { id: 'total', label: 'Total', blurb: 'context the model was given on this turn' },
  { id: 'cache', label: 'Cache', blurb: 'percent of this turn read from cache instead of re-sent' },
];

export interface BarRow {
  key: string;
  /** `#3` — the turn ordinal, the same axis label as the reference. */
  label: string;
  ordinal: number;
  /** The drawn height, in this mode's unit: tokens, or percent for `cache`. */
  value: number | null;
  /** The tooltip: the figure with its unit, plus what it was made of. */
  title: string;
  /** False when the harness never reported this turn — drawn as a dashed stub, not a zero bar. */
  measured: boolean;
  runIndex: number;
}

export interface BarSeries {
  rows: BarRow[];
  /** The scale's top, with headroom for the peak label. */
  max: number;
  unit: 'tokens' | 'percent';
  /** The tallest bar's key, which is the only one that gets a printed figure. */
  peakKey: string | null;
  turnsMeasured: number;
  turnsAbsent: number;
  /** True when any turn belongs to a different run than its neighbour: the seam is drawn. */
  multiRun: boolean;
  /** Row indexes that begin a new run, so the chart can mark where one conversation's turns end. */
  seams: number[];
}

/** The y value for one turn in one mode, or null when the pair needed is missing. */
function barValue(row: ContextBar, mode: BarMode): number | null {
  if (mode === 'added') return numberOr(row.addedTokens);
  if (mode === 'total') return numberOr(row.totalTokens);
  const cache = numberOr(row.cacheReadTokens);
  const total = numberOr(row.totalTokens);
  // A turn that reported no cache read is a real zero — the harness said it re-sent everything.
  // A turn that reported neither side is uncollected, which is the case that must stay blank.
  if (cache === null || total === null || total <= 0) return null;
  return Number(((cache / total) * 100).toFixed(2));
}

function numberOr(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The per-turn series for the current mode.
 *
 * Pure and derived from the rows it is handed, because the toggle must repaint without refetching:
 * the fetch lives in `useContextReport` and cannot see `BarMode` at all, so switching Added→Cache
 * is arithmetic on data the panel already has. A turn with no reported figure gets `value: null`
 * rather than 0 — the reference draws those as gaps, and a zero-height bar would read as a turn
 * that sent nothing.
 */
export function barSeries(bars: readonly ContextBar[], mode: BarMode): BarSeries {
  let peakKey: string | null = null;
  let max = 0;
  let turnsMeasured = 0;
  let turnsAbsent = 0;
  const rows: BarRow[] = bars.map((bar) => {
    const value = barValue(bar, mode);
    if (value === null) turnsAbsent += 1;
    else {
      turnsMeasured += 1;
      if (value > max) {
        max = value;
        peakKey = bar.key;
      }
    }
    return { key: bar.key, label: `#${bar.ordinal}`, ordinal: bar.ordinal, value, measured: value !== null, runIndex: bar.runIndex, title: barTitle(bar, mode, value) };
  });
  const multiRun = bars.some((b, i) => i > 0 && b.runIndex !== bars[i - 1]?.runIndex);
  const seams: number[] = [];
  bars.forEach((bar, i) => {
    if (i > 0 && bar.runIndex !== bars[i - 1]?.runIndex) seams.push(i);
  });
  return {
    rows,
    // Headroom so the peak's figure does not sit on the chart's ceiling, and a floor of one unit so
    // an all-zero series still divides.
    max: max <= 0 ? (mode === 'cache' ? 100 : 1) : Math.round(max * 1.15),
    unit: mode === 'cache' ? 'percent' : 'tokens',
    peakKey,
    turnsMeasured,
    turnsAbsent,
    multiRun: seams.length > 0,
    seams,
  };
}

function barTitle(bar: ContextBar, mode: BarMode, value: number | null): string {
  if (value === null) return `Turn ${bar.ordinal}: no per-turn usage reported`;
  const parts = [
    bar.addedTokens === null ? null : `+${bar.addedTokens.toLocaleString('en-US')} added`,
    bar.totalTokens === null ? null : `${bar.totalTokens.toLocaleString('en-US')} total`,
    bar.cacheReadTokens === null ? null : `${bar.cacheReadTokens.toLocaleString('en-US')} cached`,
  ].filter(Boolean);
  const head = mode === 'cache' ? `${value}% of turn ${bar.ordinal} read from cache` : `Turn ${bar.ordinal}: ${value.toLocaleString('en-US')} ${mode === 'added' ? 'added' : 'total'} tokens`;
  return parts.length ? `${head} (${parts.join(', ')})` : head;
}

/** Bar widths, from the series: what the component needs to place a rect without doing maths. */
export function barGeometry(count: number, width: number, gap = 3): { barWidth: number; step: number } {
  if (count <= 0 || width <= 0) return { barWidth: 0, step: 0 };
  const step = width / count;
  return { barWidth: Math.max(2, Math.min(26, step - gap)), step };
}

/**
 * Which turn labels fit under the axis.
 *
 * With 48 turns in a 320px plot there is no room for `#48` under every bar, and a crowded axis is
 * worse than a sparse one: it reads as noise and the reader cannot find turn 7. Every bar gets a
 * label while they have 18px each, then every 5th, then every 10th.
 */
export function labelStride(count: number, width: number, minPx = 18): number {
  if (count <= 0) return 1;
  const step = width / count;
  if (step >= minPx) return 1;
  if (step * 5 >= minPx) return 5;
  return 10;
}

/** A bar's height in pixels for a value on this scale. Null draws nothing, which is the point. */
export function barHeight(value: number | null, max: number, plotHeight: number): number {
  if (value === null || !(max > 0) || !(plotHeight > 0)) return 0;
  const ratio = Math.max(0, Math.min(1, value / max));
  // A measured turn is never drawn as a hairline of zero height, or it reads as an absent one.
  return ratio <= 0 ? 1.5 : Math.max(1.5, Math.round(ratio * plotHeight));
}
