import { useEffect, useState } from 'react';
import type { QueuedPrompt } from './usePromptQueue';
import { kbd, num } from '../ui/controls';

interface Props {
  running: boolean;
  /** Wall-clock start of the current run; null before the first one. */
  startedAt: number | null;
  queued: readonly QueuedPrompt[];
}

// The live strip at the foot of the transcript: how long this run has gone on,
// how to stop it, and what is waiting behind it. The elapsed figure is the
// status; a pulsing dot that says nothing is not.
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
    <div className="border-t border-outline-variant pt-gutter-sm flex flex-col gap-gutter-sm">
      <div className="flex flex-wrap items-center gap-gutter-md">
        {running ? (
          <span className="inline-flex items-center gap-gutter-xs font-label text-label-lg text-on-surface">
            <span className="material-symbols-outlined text-body-md text-cobalt-accent motion-safe:animate-spin" aria-hidden="true">
              progress_activity
            </span>
            Running
            <span className={num}>for {seconds}s</span>
          </span>
        ) : (
          <span className="font-label text-label-lg text-on-surface-variant">Idle</span>
        )}
        {running ? (
          <span className="inline-flex items-center gap-gutter-xs font-body text-body-sm text-on-surface-variant">
            <kbd className={kbd}>Esc</kbd> to stop
          </span>
        ) : null}
        <span className="ml-auto font-label text-label-sm text-on-surface-variant">Queued ({queued.length})</span>
      </div>
      {queued.length > 0 ? (
        <ol className="flex flex-col">
          {queued.map((prompt, index) => (
            <li
              key={prompt.id}
              className="flex items-baseline gap-gutter-sm py-gutter-xs border-b border-outline-variant last:border-b-0 min-w-0"
            >
              <span className={`${num} text-on-surface-variant shrink-0`}>{index + 1}</span>
              <span className="font-body text-body-sm text-on-surface truncate">{prompt.text}</span>
              <span className="ml-auto shrink-0 font-label text-label-sm text-on-surface-variant">Queued</span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
