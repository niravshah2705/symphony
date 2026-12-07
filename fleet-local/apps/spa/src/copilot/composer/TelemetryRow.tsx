import type { UsageView } from '../chat/useCustomEvents';

interface Props {
  model: string;
  /** Tokens the fill percent divides by; absent until the catalog says. */
  contextWindow?: number;
  /** The latest run's cumulative usage; null until a run has reported any. */
  usage: UsageView | null;
}

// The design's right side of the telemetry row: `Model · ctx 66% +1731 -105`.
// ctx reads the last run's input against the model window (prompt + replayed
// history is what fills a context); the deltas are that run's token counts.
export function TelemetryRow({ model, contextWindow, usage }: Props) {
  const ctx =
    usage && contextWindow && contextWindow > 0
      ? Math.min(100, Math.round((usage.inputTokens / contextWindow) * 100))
      : undefined;
  return (
    <div className="flex items-center gap-gutter-sm font-mono text-mono-sm text-on-surface-variant">
      <span>
        {model || 'catalog default'}
        {ctx !== undefined ? ` · ctx ${ctx}%` : ''}
      </span>
      {usage ? (
        <>
          <span className="text-success">+{usage.inputTokens}</span>
          <span className="text-error">-{usage.outputTokens}</span>
        </>
      ) : null}
    </div>
  );
}
