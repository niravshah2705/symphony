/**
 * The thin bar above the treemap: this conversation's context, drawn against its window.
 *
 * Flex with proportional grow rather than SVG. One row of widths is the whole geometry, and grow
 * distributes them without the 1px seams that percentage-positioned rects leave at a rounded
 * container width. The tile colours are the same tokens the treemap and the tables use, so a
 * category is one colour across all three — and the label that colour belongs to is in the table
 * beside it, never in the hue alone.
 */
import { fillFor, tokenFor } from './palette';
import { compactTokens } from './format';
import type { WindowLayout } from './layout';

interface Props {
  layout: WindowLayout;
  usedTokens: number | null;
  contextWindow: number | null;
}

const HATCH = 'repeating-linear-gradient(135deg, var(--color-ctx-remainder) 0 3px, transparent 3px 6px)';

export function SegmentBar({ layout, usedTokens, contextWindow }: Props) {
  const drawn = layout.segments.reduce((sum, s) => sum + s.pct, 0);
  const total = contextWindow ?? usedTokens ?? 0;
  const summary =
    layout.segments.length === 0
      ? 'No category split reported, so the window has nothing to break down.'
      : `${compactTokens(usedTokens ?? 0)} of ${contextWindow ? `${compactTokens(contextWindow)} tokens` : 'an unreported window'}: ${layout.segments
          .map((s) => `${s.label} ${Math.round(s.pct)}%`)
          .join(', ')}`;

  return (
    <div
      role="img"
      aria-label={summary}
      className="flex h-2.5 w-full overflow-hidden rounded-xs border border-outline-variant bg-surface-container-low"
      title={summary}
    >
      {layout.segments.map((segment) => (
        <div
          key={segment.key}
          style={{ flexGrow: Math.max(segment.pct, 0.2), flexBasis: 0, background: fillFor(segment.id, 70) }}
          title={`${segment.label}: ${segment.tokens.toLocaleString('en-US')} tokens (${segment.pct}% of the ${layout.basis === 'window' ? 'window' : 'used context'})`}
        />
      ))}
      {layout.remainderPct > 0.1 ? (
        <div
          key="remainder"
          style={{ flexGrow: layout.remainderPct, flexBasis: 0, background: HATCH }}
          title="Tokens the run spent that no category accounts for."
        />
      ) : null}
      {layout.freePct !== null && layout.freePct > 0.1 ? (
        <div key="free" style={{ flexGrow: layout.freePct, flexBasis: 0, background: 'transparent' }} title={`${Math.round(100 - drawn)}% of the window left`} />
      ) : null}
      {/* A bar with no measured segment still has to show that the run spent something, or the panel
          reads as an empty context on a live conversation. */}
      {layout.segments.length === 0 && total > 0 ? <div style={{ flexGrow: 1, flexBasis: 0, background: 'transparent' }} /> : null}
    </div>
  );
}

/** The swatch the tables use: a hue that matches the tile, with the words beside it doing the work. */
export function Swatch({ id }: { id: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block w-2.5 h-2.5 shrink-0 rounded-xs border"
      style={{ background: fillFor(id, 70), borderColor: `var(${tokenFor(id)})` }}
    />
  );
}
