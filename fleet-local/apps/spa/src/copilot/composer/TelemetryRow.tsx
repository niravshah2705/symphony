import type { UsageView } from '../chat/useCustomEvents';
import { num } from '../ui/controls';

interface Props {
  model: string;
  /** Tokens the fill percent divides by; absent until the catalog says. */
  contextWindow?: number;
  /** The latest run's cumulative usage; null until a run has reported any. */
  usage: UsageView | null;
}

// What this thread is running on and what the last run cost. The context fill is
// one rule and a figure; the token counts are words, because green and red on
// `1731` and `105` say nothing an unreadable colour cannot.
export function TelemetryRow({ model, contextWindow, usage }: Props) {
  const ctx =
    usage && contextWindow && contextWindow > 0
      ? Math.min(100, Math.round((usage.inputTokens / contextWindow) * 100))
      : undefined;
  return (
    <div className="flex flex-wrap items-baseline gap-gutter-md">
      <span className="font-label text-label-lg text-on-surface">{model || 'catalog default'}</span>
      {ctx === undefined ? null : (
        <span className="inline-flex items-center gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Context</span>
          <span
            role="img"
            aria-label={`Context used ${ctx} percent`}
            className="inline-block w-16 h-1 rounded-sm bg-surface-container-highest overflow-hidden"
          >
            <span className="block h-full bg-cobalt-accent" style={{ width: `${ctx}%` }} />
          </span>
          <span className={`${num} text-on-surface`}>{ctx}%</span>
        </span>
      )}
      {usage ? (
        <span className={`${num} text-on-surface-variant`}>
          {usage.inputTokens.toLocaleString()} in
          <span className="text-on-surface"> {usage.outputTokens.toLocaleString()} out</span>
        </span>
      ) : null}
    </div>
  );
}
