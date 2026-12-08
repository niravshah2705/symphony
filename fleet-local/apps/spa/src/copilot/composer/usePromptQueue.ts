import { useCallback, useRef, useState } from 'react';
import type { Attachment } from '@copilotkit/react-core/v2';
import { newUuid } from '../../agui/uuid';

export interface QueuedPrompt {
  id: string;
  text: string;
  /** Consumed out of the composer when the prompt was queued, so a queued file travels with its
   *  text instead of being dropped. The composer's own list is cleared at the same moment, which
   *  is what keeps one file from being sent twice. */
  attachments: Attachment[];
}

// Client-only queue: the run endpoint serves one turn at a time, so a prompt
// sent while the agent is busy waits here and travels as the next run the
// moment the current one ends. Nothing is persisted — a reload drops the
// backlog rather than silently firing old prompts.
export function usePromptQueue() {
  const [queue, setQueue] = useState<QueuedPrompt[]>([]);
  const queueRef = useRef(queue);
  queueRef.current = queue;

  const enqueue = useCallback((text: string, attachments: Attachment[] = []) => {
    const trimmed = text.trim();
    if (trimmed === '' && attachments.length === 0) return;
    setQueue((q) => [...q, { id: newUuid(), text: trimmed, attachments }]);
  }, []);

  /** Pop the oldest prompt, or null when the backlog is empty. */
  const takeNext = useCallback((): QueuedPrompt | null => {
    const [next, ...rest] = queueRef.current;
    if (!next) return null;
    setQueue(rest);
    return next;
  }, []);

  /** Put a popped prompt back at the front. Taking it out optimistically and never putting it
   *  back means a run that fails to start — a refused send, a dead mount — deletes the message
   *  the person typed, which reads as the queue swallowing it. */
  const restore = useCallback((prompt: QueuedPrompt) => {
    setQueue((q) => (q.some((entry) => entry.id === prompt.id) ? q : [prompt, ...q]));
  }, []);

  return { queue, enqueue, takeNext, restore };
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
