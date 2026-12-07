import { useEffect, useState } from 'react';
import type { QueuedPrompt } from './usePromptQueue';

interface Props {
  running: boolean;
  /** Wall-clock start of the current run; null before the first one. */
  startedAt: number | null;
  queued: readonly QueuedPrompt[];
}

// The design's live strip at the foot of the transcript: the run's elapsed
// seconds with the Esc affordance, plus the prompts waiting behind it.
export function QueueStrip({ running, startedAt, queued }: Props) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [running]);

  if (!running && queued.length === 0) return null;
  const seconds = running && startedAt !== null ? Math.max(0, Math.round((now - startedAt) / 1000)) : 0;

  return (
    <div className="rounded bg-surface-container-low border border-outline-variant px-gutter-md py-gutter-sm flex flex-col gap-gutter-sm">
      <div className="flex items-center justify-between gap-gutter-sm">
        <div className="flex items-center gap-gutter-sm">
          <span className={`w-2 h-2 rounded-full bg-warning ${running ? 'animate-pulse' : ''}`} aria-hidden="true" />
          <span className="font-mono text-mono-sm text-warning">{running ? `Generating… · ${seconds}s` : 'Idle'}</span>
          {running ? <span className="font-mono text-mono-sm text-on-surface-variant">(Esc to cancel)</span> : null}
        </div>
        <span className="font-mono text-mono-sm text-info">Queue ({queued.length})</span>
      </div>
      {queued.length > 0 ? (
        <div className="flex flex-col gap-gutter-xs border-t border-outline-variant pt-gutter-xs">
          {queued.map((prompt, index) => (
            <div key={prompt.id} className="flex items-center justify-between gap-gutter-sm">
              <span className="font-mono text-mono-sm text-on-surface-variant truncate">{index + 1}. {prompt.text}</span>
              <span className="font-label text-label-sm text-primary shrink-0">Queued</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
