/**
 * "Added over time": one bar per model turn, in the three readings the reference screen offers.
 *
 * The mode lives in this component's state and nowhere else. That is the whole reason the toggle can
 * be instant: `barSeries` is arithmetic over rows the panel already fetched, and the read in
 * `useContextReport` cannot see a mode at all, so a click cannot start a request. A test asserts the
 * hook file never mentions the mode.
 *
 * A turn with no reported figure is drawn as a dashed stub on the baseline rather than a bar of height
 * zero, because those are different sentences — "this turn sent nothing" and "this runtime never told
 * us" — and only one of them is a claim about the model.
 *
 * With no turns at all there is nothing for the three modes to differ over, so the chart and its
 * toggle are replaced by one line saying what is missing. A 130px empty plot reads as a run that did
 * nothing; the harness that reports usage per trace rather than per turn (kagent/LiteLLM, and every
 * antigravity run) has done plenty.
 */
import { useState } from 'react';
import { BAR_MODES, barGeometry, barHeight, barSeries, labelStride, type BarMode, type BarRow } from './layout';
import { NO_TURNS_SENTENCE } from './report';
import { compactTokens } from './format';
import { useSize } from './useSize';
import type { ContextBar } from '../../types';

interface Props {
  bars: ContextBar[];
  className?: string;
}

const PLOT_HEIGHT = 112;

export function TurnBars({ bars, className = '' }: Props) {
  const [mode, setMode] = useState<BarMode>('added');
  const [box, size] = useSize<HTMLDivElement>();
  const series = barSeries(bars, mode);
  // Before any geometry, because the empty state has no plot to measure and no mode to switch.
  if (series.rows.length === 0) return <NoTurns className={className} />;
  const width = Math.max(0, size.width);
  const { barWidth, step } = barGeometry(series.rows.length, width);
  const stride = labelStride(series.rows.length, width);
  const active = BAR_MODES.find((m) => m.id === mode) ?? BAR_MODES[0]!;

  return (
    <div className={className}>
      <div className="flex items-center justify-between gap-gutter-sm mb-gutter-xs">
        <span className="font-label text-label-sm text-on-surface-variant">Added over time</span>
        <ModeToggle mode={mode} onMode={setMode} />
      </div>

      <div ref={box} className="w-full relative">
        {width === 0 ? <div style={{ height: PLOT_HEIGHT + 18 }} /> : (
          <svg width={width} height={PLOT_HEIGHT + 18} role="img" aria-label={`${active.label} per turn, ${series.turnsMeasured} of ${series.rows.length} turns measured. ${spoken(series.rows)}`}>
            <line x1={0} y1={PLOT_HEIGHT + 0.5} x2={width} y2={PLOT_HEIGHT + 0.5} stroke="var(--color-outline-variant)" strokeWidth={1} />
            {series.rows.map((row, index) => {
              const x = index * step + (step - barWidth) / 2;
              const height = barHeight(row.value, series.max, PLOT_HEIGHT);
              const y = PLOT_HEIGHT - height;
              return (
                <g key={row.key}>
                  {row.measured ? (
                    <rect x={x} y={y} width={barWidth} height={height} rx={2} style={{ fill: fillForMode(mode) }}>
                      <title>{row.title}</title>
                    </rect>
                  ) : (
                    <rect x={x} y={PLOT_HEIGHT - 7} width={barWidth} height={7} rx={2} fill="transparent" stroke="var(--color-ctx-neutral)" strokeDasharray="2 2" strokeWidth={1}>
                      <title>{row.title}</title>
                    </rect>
                  )}
                  {row.key === series.peakKey && row.value !== null ? (
                    <text x={x + barWidth / 2} y={Math.max(11, y - 4)} textAnchor="middle" fontSize={12} style={{ fill: 'var(--color-on-surface)' }} fontFamily="var(--font-mono)">
                      {mode === 'cache' ? `${row.value}%` : compactTokens(row.value)}
                    </text>
                  ) : null}
                  {(index + 1) % stride === 0 || index === series.rows.length - 1 ? (
                    <text x={x + barWidth / 2} y={PLOT_HEIGHT + 14} textAnchor="middle" fontSize={12} style={{ fill: 'var(--color-on-surface-variant)' }} fontFamily="var(--font-mono)">
                      {row.label}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </svg>
        )}
      </div>

      <p className="mt-gutter-xs font-label text-label-sm text-on-surface-variant">
        {active.blurb}
        {series.turnsAbsent > 0 ? ` · ${series.turnsAbsent} with no figure` : ''}
        {series.multiRun ? ' · seams mark a new run' : ''}
      </p>
    </div>
  );
}

/**
 * The thin case: a session whose harness never emitted a per-turn generation.
 *
 * The toggle is gone rather than disabled, because all three modes would draw the same nothing, and
 * a control that cannot change the picture asks to be clicked for no reason. The heading stays so the
 * panel's sections line up with the reference and with a conversation that does have turns.
 */
function NoTurns({ className }: { className?: string }) {
  return (
    <div className={className}>
      <div className="mb-gutter-xs">
        <span className="font-label text-label-sm text-on-surface-variant">Added over time</span>
      </div>
      <div className="rounded-sm border border-dashed border-outline flex items-center justify-center px-gutter-md py-gutter-md text-center">
        <span className="font-label text-label-sm text-on-surface-variant">
          {NO_TURNS_SENTENCE}
        </span>
      </div>
    </div>
  );
}

function ModeToggle({ mode, onMode }: { mode: BarMode; onMode: (mode: BarMode) => void }) {
  return (
    <div role="group" aria-label="What each bar measures" className="inline-flex rounded-sm border border-outline overflow-hidden">
      {BAR_MODES.map((option) => {
        const pressed = option.id === mode;
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={pressed}
            title={option.blurb}
            onClick={() => onMode(option.id)}
            className={`border-l border-outline-variant first:border-l-0 px-gutter-sm min-h-7 font-label text-label-sm cursor-pointer transition-colors duration-micro ${
              pressed ? 'bg-surface-container-high text-on-surface' : 'text-on-surface-variant hover:bg-surface-container hover:text-on-surface'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** Three modes, three fills — and the words that name the mode are the toggle's own labels. */
function fillForMode(mode: BarMode): string {
  if (mode === 'cache') return 'color-mix(in srgb, var(--color-ctx-thinking) 60%, transparent)';
  if (mode === 'total') return 'color-mix(in srgb, var(--color-ctx-messages) 60%, transparent)';
  return 'color-mix(in srgb, var(--color-cobalt-accent) 55%, transparent)';
}

function spoken(rows: BarRow[]): string {
  return rows
    .filter((r) => r.value !== null)
    .map((r) => `${r.label} ${r.value}`)
    .join(', ');
}
