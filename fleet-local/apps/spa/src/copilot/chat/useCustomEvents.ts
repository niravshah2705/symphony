import { useEffect, useState } from 'react';
import { EventType } from '@ag-ui/client';
import type { AbstractAgent, CustomEvent, ReasoningMessageEndEvent, ReasoningMessageStartEvent } from '@ag-ui/client';

// Mirrors the fleet.dev/* CUSTOM names in packages/shared/src/agui.ts: the BFF
// writes them, this store reads them. A drift here silences a feature rather
// than breaking a run, so each name is spelled once and noted against its twin.
const FILE_CUSTOM_EVENT = 'fleet.dev/file';
const SOURCES_CUSTOM_EVENT = 'fleet.dev/sources';
const USAGE_CUSTOM_EVENT = 'fleet.dev/usage';
// Twin of A2UI_CUSTOM_EVENT in packages/shared/src/agui.ts and in
// assistant-ui/a2ui/A2uiToolSurface.tsx: the a2ui-tools surface the encoder
// speaks after a tool result. The assistant-ui thread mounts it as a data part;
// this view has no data parts, so the store holds it and A2uiSurfaces renders it.
export const A2UI_CUSTOM_EVENT = 'fleet.dev/a2ui';

export interface FileEventView {
  name?: string;
  mimeType?: string;
  uri?: string;
}

export interface SourceView {
  url: string;
  title?: string;
}

export interface UsageView {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** One fleet.dev/a2ui event, kept raw: A2uiSurfaces validates and rebuilds it
 *  through the same readSurface the assistant-ui card uses. */
export interface A2uiEventView {
  toolCallId: string;
  value: unknown;
}

export interface FleetEventStore {
  files: FileEventView[];
  sources: SourceView[];
  a2ui: A2uiEventView[];
  /** Summed across every run of this thread; the telemetry strip reads it. */
  usage: UsageView | null;
  /** The latest fleet.dev/usage value — the current run's cumulative totals,
   *  which is what the composer's ctx% fill and +IN −OUT deltas show. */
  lastRun: UsageView | null;
  /** Seconds of wall-clock thinking per reasoning message id, measured live. */
  thinkingSeconds: Record<string, number>;
}

const EMPTY: FleetEventStore = { files: [], sources: [], a2ui: [], usage: null, lastRun: null, thinkingSeconds: {} };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

// The @ag-ui agent keeps CUSTOM events out of `messages`, so the only channel
// into these values is the raw subscriber — core's own subscribe options expose
// run-lifecycle callbacks only. The thread is remounted per key above it, so the
// store needs no explicit clear.
export function useCustomEvents(agent: AbstractAgent, enabled: boolean): FleetEventStore {
  const [store, setStore] = useState<FleetEventStore>(EMPTY);

  useEffect(() => {
    if (!enabled) return;
    const reasoningOpenedAt = new Map<string, number>();
    const stamp = (event: { timestamp?: number }): number =>
      typeof event.timestamp === 'number' && event.timestamp > 0 ? event.timestamp : Date.now();

    const handleCustom = (event: CustomEvent): void => {
      const value = event.value;
      if (!isRecord(value)) return;
      if (event.name === USAGE_CUSTOM_EVENT) {
        // One terminal event per run (encode.ts emits the task's cumulative
        // frame), so the last one is this run's totals and the thread total is
        // the sum over runs.
        const run: UsageView = {
          inputTokens: num(value.inputTokens),
          outputTokens: num(value.outputTokens),
          totalTokens: num(value.totalTokens),
        };
        setStore((s) => ({
          ...s,
          lastRun: run,
          usage: {
            inputTokens: (s.usage?.inputTokens ?? 0) + run.inputTokens,
            outputTokens: (s.usage?.outputTokens ?? 0) + run.outputTokens,
            totalTokens: (s.usage?.totalTokens ?? 0) + run.totalTokens,
          },
        }));
      } else if (event.name === FILE_CUSTOM_EVENT) {
        setStore((s) => ({
          ...s,
          files: [
            ...s.files,
            {
              ...(typeof value.name === 'string' ? { name: value.name } : {}),
              ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
              ...(typeof value.uri === 'string' ? { uri: value.uri } : {}),
            },
          ],
        }));
      } else if (event.name === SOURCES_CUSTOM_EVENT && Array.isArray(value.sources)) {
        const fresh = value.sources.filter(isRecord).flatMap((src) =>
          typeof src.url === 'string' ? [{ url: src.url, ...(typeof src.title === 'string' ? { title: src.title } : {}) }] : [],
        );
        setStore((s) => {
          const byUrl = new Map(s.sources.map((src) => [src.url, src]));
          for (const src of fresh) byUrl.set(src.url, { ...byUrl.get(src.url), ...src });
          return { ...s, sources: [...byUrl.values()] };
        });
      } else if (event.name === A2UI_CUSTOM_EVENT && typeof value.toolCallId === 'string') {
        // One surface per tool call: the terminal task frame replays every tool
        // sequence, and a re-fed createSurface for an id the processor holds
        // would stack a second card.
        const toolCallId: string = value.toolCallId;
        setStore((s) => (
          s.a2ui.some((entry) => entry.toolCallId === toolCallId)
            ? s
            : { ...s, a2ui: [...s.a2ui, { toolCallId, value }] }
        ));
      }
    };

    const sub = agent.subscribe({
      onEvent: ({ event }) => {
        // BaseEvent carries only the shared members; the reasoning ids live on
        // the concrete event the type tag selects.
        if (event.type === EventType.REASONING_MESSAGE_START) {
          const { messageId } = event as ReasoningMessageStartEvent;
          reasoningOpenedAt.set(messageId, stamp(event));
        } else if (event.type === EventType.REASONING_MESSAGE_END) {
          const { messageId } = event as ReasoningMessageEndEvent;
          const openedAt = reasoningOpenedAt.get(messageId);
          if (openedAt === undefined) return;
          const seconds = Math.max(0, (stamp(event) - openedAt) / 1000);
          setStore((s) => ({ ...s, thinkingSeconds: { ...s.thinkingSeconds, [messageId]: seconds } }));
        }
      },
      onCustomEvent: ({ event }) => handleCustom(event),
    });
    return () => sub.unsubscribe();
  }, [agent, enabled]);

  return store;
}
