/**
 * Every number the Context Inspector prints, formatted in one place.
 *
 * The rule this file exists for is the one the whole feature rests on: an uncollected figure is
 * `null`, and a null must not survive the trip to the screen as a zero. A panel that prints `0`
 * where the harness reported nothing tells the operator the model spent nothing on files — a
 * confident, wrong claim about a runtime we simply do not measure. So each formatter returns a
 * `Cell` that says which of the two it is, and the components render the absent case as a dashed
 * "not collected" cell instead of a digit. `0` is a real value and renders as `0`.
 */

/** What a table cell knows how to show, and whether it may show it as a measurement. */
export interface Cell {
  absent: boolean;
  /** The text to print. Empty for an absent cell, which gets its own component. */
  text: string;
  /** The exact figure, for a `title`: a compact `61k` in a header still has to be checkable. */
  title: string;
}

const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** An absent cell: no text, and the caller renders the dashed outline and the words. */
const absent = (): Cell => ({ absent: true, text: '', title: '' });

function cell(text: string, title: string): Cell {
  return { absent: false, text, title };
}

/** Drops a trailing `.0` so `2.0k` reads as `2k` and never as a measurement with false precision. */
function trimTail(value: string): string {
  return value.endsWith('.0') ? value.slice(0, -2) : value;
}

/**
 * The header's shape: `61k`, `200k`, `1.2k`.
 *
 * One decimal below 10k because the rounding that reads well at `61k` would turn `1,480` into
 * `1k` — a third of the figure gone on the small runs where someone is checking whether a skill
 * is worth its slot. Above 10k the decimal costs more width than it buys.
 */
export function compactTokens(value: number): string {
  if (!isNum(value)) return '';
  const magnitude = Math.abs(value);
  if (magnitude < 1_000) return String(Math.round(value));
  if (magnitude < 10_000) return `${trimTail((value / 1_000).toFixed(1))}k`;
  if (magnitude < 1_000_000) return `${Math.round(value / 1_000)}k`;
  return `${trimTail((value / 1_000_000).toFixed(1))}M`;
}

export function tokenCell(value: number | null | undefined): Cell {
  if (!isNum(value)) return absent();
  return cell(value.toLocaleString('en-US'), `${value.toLocaleString('en-US')} tokens`);
}

/** A share or a rate, already a percentage in the payload — kept at two decimals, not rounded off. */
export function pctCell(value: number | null | undefined): Cell {
  if (!isNum(value)) return absent();
  const text = Number.isInteger(value) ? `${value}` : trimTail(value.toFixed(2));
  return cell(`${text}%`, `${text}%`);
}

/**
 * The header's percentage, deliberately whole — and the fill is truncated, not rounded.
 *
 * A header that said `30.50%` implies the division is worth two decimals when the numerator is an
 * estimate; the two-decimal figures on this screen are the rates the writer measured (cache hit,
 * category share), and those keep their precision.
 *
 * `fill: true` floors, so `61k / 200k` reads `30%` the way the reference screen does. Rounding a
 * context fill up is the one percentage on this panel that a reader acts on, and `31%` would claim
 * tokens the trace did not measure. Rates stay rounded: a cache hit of 87.5% is neither overstated
 * nor understated by the direction of the last digit.
 */
export function wholePct(value: number | null | undefined, fill = false): string {
  if (!isNum(value)) return '';
  return `${fill ? Math.floor(value) : Math.round(value)}%`;
}

export function usdCell(value: number | null | undefined): Cell {
  if (!isNum(value)) return absent();
  if (value === 0) return cell('$0.00', '$0.00');
  // Four decimals below a cent: a sub-cent turn is the common case, and `$0.00` reads as free.
  const text = value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
  return cell(text, text);
}

/** A date the payload carries as an ISO string, or absent when the trace had no timestamp. */
export function timeCell(value: string | null | undefined): Cell {
  if (!value) return absent();
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return absent();
  const text = at.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return cell(text, value);
}

/** A duration between two payload timestamps, in the one unit that reads without scrolling. */
export function span(from: string | null | undefined, to: string | null | undefined): Cell {
  if (!from || !to) return absent();
  const ms = new Date(to).getTime() - new Date(from).getTime();
  if (!Number.isFinite(ms) || ms < 0) return absent();
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return cell(`${minutes} min`, `${Math.round(ms / 1000)} seconds`);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return cell(`${hours}h ${rest}m`, `${minutes} minutes`);
  return cell(`${Math.round(hours / 24)} days`, `${hours} hours`);
}

/** A word the payload may not have: a model id, a harness name. Never a zero-shaped placeholder. */
export function textCell(value: string | null | undefined): Cell {
  if (!value) return absent();
  return cell(value, value);
}

/** The list form of a payload array that may be empty: `deepagent, claude-agent-sdk`. */
export function listCell(values: readonly string[] | undefined | null): Cell {
  const kept = (values ?? []).filter((v) => v !== '');
  if (kept.length === 0) return absent();
  return cell(kept.join(', '), kept.join(', '));
}

/** `3 of 13 turns report per-turn usage` — the honest caption for a partial series. */
export function ratioText(part: number, whole: number): string {
  if (whole === 0) return 'none';
  return `${part} of ${whole}`;
}
