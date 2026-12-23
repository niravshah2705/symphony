/**
 * "Context used": where the model's attention actually went, as a squarified treemap.
 *
 * Area is the claim this chart makes, so area is what the test checks: a tile that is twice another's
 * area is twice its tokens. That is why the small categories keep their geometry and lose only their
 * label — dropping a 1% tile and re-normalising the rest would make every drawn area a lie about a
 * share the payload reported. A tile is labelled only when the name survives its width: whole, or cut
 * at a prefix a reader still recognises. `Tool c…` is not a label, so that category is listed under
 * the chart with the same numbers instead.
 *
 * The label colour is `--color-on-surface` on a 22% tint of the category's hue, never the hue at full
 * strength under ink: at `#1e5eff` a 12px label measures 3.4:1 against white and fails. Estimated
 * tiles also carry a dashed edge, but the word that says "estimated" is in the table, not in the
 * stroke — the same rule the token deltas were reworded for.
 */
import { treemap, labelFits, countFits, fitLabel, type TreemapRect } from './layout';
import { emptySplitWords } from './report';
import { compactTokens } from './format';
import { fillFor, labelFor, tokenFor } from './palette';
import { useSize } from './useSize';
import type { ContextCategory } from '../../types';

interface Props {
  categories: ContextCategory[];
  /**
   * The run's own used total. The empty state has to say whether a total exists, and the chart is not
   * the module that knows it.
   */
  usedTokens: number | null;
  /** The plot's height; width comes from the container. */
  height?: number;
}

export function Treemap({ categories, usedTokens, height = 208 }: Props) {
  const [box, size] = useSize<HTMLDivElement>();
  const measured = categories.filter((c): c is ContextCategory & { tokens: number } => typeof c.tokens === 'number' && c.tokens > 0);
  const rects = size.width > 0 ? treemap(measured.map((c) => ({ key: c.id, label: c.label || labelFor(c.id), value: c.tokens })), size.width, height) : [];
  // A tile is labelled when it is big enough for a line of text *and* the name still reads as that
  // category at its width; everything else is listed under the chart with the same numbers.
  const placed = rects.map((rect) => {
    const label = fitLabel(rect.label, rect.w);
    return { rect, label, drawn: labelFits(rect) && label.readable };
  });
  const labelled = placed.filter((p) => p.drawn);
  const legend = placed.filter((p) => !p.drawn);
  const total = measured.reduce((sum, c) => sum + c.tokens, 0);

  return (
    <div className="min-w-0">
      <div ref={box} className="w-full relative" style={{ height }}>
        {/* The first paint has no measured width, and that is not the same fact as "there is nothing
            to draw" — saying so here is what stops the empty-state sentence flashing on screen. */}
        {size.width === 0 ? null : rects.length === 0 ? (
          <EmptySplit measured={measured.length > 0} hasTotal={typeof usedTokens === 'number' && usedTokens > 0} />
        ) : (
          <svg
            width={size.width}
            height={height}
            role="img"
            aria-label={`Context used, ${total.toLocaleString('en-US')} tokens across ${rects.length} categories. ${labelled.map((p) => `${p.rect.label} ${p.rect.share}%`).join(', ')}.`}
            className="block"
          >
            {placed.map(({ rect, label, drawn }) => (
              <Tile key={rect.key} rect={rect} label={label.text} estimated={measured.find((c) => c.id === rect.key)?.source !== 'provider'} showLabel={drawn} showCount={drawn && countFits(rect)} />
            ))}
          </svg>
        )}
      </div>
      {legend.length > 0 ? (
        <ul className="mt-gutter-xs flex flex-wrap gap-x-gutter-md gap-y-2xs">
          {legend.map(({ rect }) => (
            <li key={rect.key} className="font-label text-label-sm text-on-surface-variant inline-flex items-center gap-gutter-xs">
              <span aria-hidden="true" className="inline-block w-2 h-2 rounded-xs" style={{ background: fillFor(rect.key, 70) }} />
              {rect.label} <span className="font-mono text-mono-sm tabular-nums text-on-surface">{rect.share}%</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function Tile({ rect, label, estimated, showLabel, showCount }: { rect: TreemapRect; label: string; estimated: boolean; showLabel: boolean; showCount: boolean }) {
  return (
    <g>
      <rect
        x={rect.x}
        y={rect.y}
        width={Math.max(0, rect.w - 1)}
        height={Math.max(0, rect.h - 1)}
        rx={3}
        style={{ fill: fillFor(rect.key, 22) }}
        stroke={`var(${tokenFor(rect.key)})`}
        strokeOpacity={0.5}
        strokeWidth={1}
        strokeDasharray={estimated ? '2 2' : undefined}
      >
        <title>{`${rect.label}: ${rect.value?.toLocaleString('en-US') ?? '—'} tokens (${rect.share}%${estimated ? ', estimated' : ''})`}</title>
      </rect>
      {showLabel ? (
        <text x={rect.x + 6} y={rect.y + 15} style={{ fill: 'var(--color-on-surface)' }} fontSize={12} fontWeight={500}>
          {label}
        </text>
      ) : null}
      {showCount ? (
        <text x={rect.x + 6} y={rect.y + 31} style={{ fill: 'var(--color-on-surface-variant)' }} fontSize={12} fontFamily="var(--font-mono)">
          {compactTokens(rect.value ?? 0)}
        </text>
      ) : null}
    </g>
  );
}

/**
 * The empty treemap. Its three sentences come from `report.ts` so they can be read and tested as the
 * panel's claims, which is what they are — the difference between "too small to draw", "known total,
 * unknown split", and "no figures at all" is the difference between a rendering problem, a thin runtime
 * and an uninstrumented one.
 */
function EmptySplit({ measured, hasTotal }: { measured: boolean; hasTotal: boolean }) {
  return (
    <div className="w-full h-full rounded-sm border border-dashed border-outline flex items-center justify-center px-gutter-md text-center">
      <span className="font-label text-label-sm text-on-surface-variant">{emptySplitWords(measured, hasTotal)}</span>
    </div>
  );
}
