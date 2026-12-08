import { useCallback, useRef, useState } from 'react';
import { newUuid } from '../../agui/uuid';

export interface QueuedPrompt {
  id: string;
  text: string;
}

// Client-only queue: the run endpoint serves one turn at a time, so a prompt
// sent while the agent is busy waits here and travels as the next run the
// moment the current one ends. Nothing is persisted — a reload drops the
// backlog rather than silently firing old prompts.
export function usePromptQueue() {
  const [queue, setQueue] = useState<QueuedPrompt[]>([]);
  const queueRef = useRef(queue);
  queueRef.current = queue;

  const enqueue = useCallback((text: string) => {
    const trimmed = text.trim();
    if (trimmed === '') return;
    setQueue((q) => [...q, { id: newUuid(), text: trimmed }]);
  }, []);

  /** Pop the oldest prompt, or null when the backlog is empty. */
  const takeNext = useCallback((): QueuedPrompt | null => {
    const [next, ...rest] = queueRef.current;
    if (!next) return null;
    setQueue(rest);
    return next;
  }, []);

  return { queue, enqueue, takeNext };
}

const ALLOW_QUEUE_KEY = 'fleet.composer.allowQueue';

// The toggle survives a reload (the design's "Allow Queue: ON"); only its
// stored value is trusted, never anything typed into localStorage.
export function useAllowQueue(): { allowQueue: boolean; toggle: () => void } {
  const [allowQueue, setAllowQueue] = useState(() => {
    try {
      return globalThis.localStorage?.getItem(ALLOW_QUEUE_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const toggle = useCallback(() => {
    setAllowQueue((on) => {
      try {
        globalThis.localStorage?.setItem(ALLOW_QUEUE_KEY, on ? '0' : '1');
      } catch {
        /* a private-mode store that throws only loses the preference */
      }
      return !on;
    });
  }, []);
  return { allowQueue, toggle };
}
