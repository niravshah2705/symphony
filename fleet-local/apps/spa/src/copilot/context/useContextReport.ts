/**
 * The Context Inspector's read, as a hook.
 *
 * Deliberately blind to anything the panel does with the payload: it takes a conversation handle and
 * returns a report, and it has no idea which chart mode is selected, which section is open, or what
 * colour a category is. That separation is what makes the Added|Total|Cache toggle a repaint instead
 * of a request — see `test/context-read.test.ts`, which asserts the word for the mode never appears
 * in this file.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from '../../api';
import type { ContextReport } from '../../types';

export interface ContextRead {
  report: ContextReport | null;
  loading: boolean;
  error: string;
  /** Re-read the same conversation, keeping the previous report on screen while it is in flight. */
  refresh: () => void;
}

interface Options {
  orgId: string;
  projectId: string;
  threadId: string;
  /** Skip the request entirely: a thread with no run has nothing traced, and the route answers 404. */
  enabled: boolean;
}

/**
 * How long to wait after a run ends before re-reading.
 *
 * The traces are written by the harness and shipped asynchronously — an OTLP batch is flushed on a
 * timer, and the storage side is columnar — so a read fired the instant the stream closes tends to
 * answer with the previous run. One short delay is what makes the panel follow the conversation; a
 * Refresh button covers the case where the ingest is slower than the delay.
 */
const SETTLE_MS = 1_500;

export function useContextReport({ orgId, projectId, threadId, enabled }: Options): ContextRead {
  const [report, setReport] = useState<ContextReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  // The thread this state belongs to. A report shown against a different conversation is a
  // cross-conversation leak, so the identity is checked here rather than trusted from the effect.
  const held = useRef('');

  useEffect(() => {
    if (held.current !== threadId) {
      held.current = threadId;
      setReport(null);
      setError('');
    }
    if (!enabled || !orgId || !projectId || !threadId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const next = await api.contextReport(orgId, projectId, threadId);
        if (cancelled) return;
        held.current = threadId;
        setReport(next);
        setError('');
      } catch (err) {
        if (cancelled) return;
        // A 404 is an ordinary answer for a conversation that has not run inside this project: the
        // route refuses a thread it cannot attribute. Saying so quietly beats an error box.
        if (err instanceof ApiError && err.status === 404) setReport(null);
        setError(err instanceof ApiError && err.status === 404 ? '' : err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [orgId, projectId, threadId, enabled, nonce]);

  return { report, loading, error, refresh };
}

/**
 * Schedule a post-run re-read and cancel it if the component is gone or the thread changed.
 *
 * Returns the cleanup for an effect, so a run that finishes during a navigation cannot land its
 * report on the next conversation's panel.
 */
export function scheduleRefresh(onRefresh: () => void): () => void {
  const timer = setTimeout(onRefresh, SETTLE_MS);
  return () => clearTimeout(timer);
}
