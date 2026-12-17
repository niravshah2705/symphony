// The copilot view has no assistant-ui data parts, so the a2ui-tools surfaces
// the BFF re-speaks as fleet.dev/a2ui CUSTOM events are held in the event store
// (useCustomEvents) and mounted here. One card per tool call: same validation
// (readSurface), same renderer (A2uiHitl), and the same answer contract the
// assistant-ui card sends — [a2ui-action] tool=… event=… context=… as the next
// user message, which the agent-side skill reads after it stops on the render.

import { useMemo, useState } from 'react';
import { A2uiHitl } from '../../assistant-ui/a2ui/A2uiHitl';
import { readSurface } from '../../assistant-ui/a2ui/A2uiToolSurface';
import type { A2uiEventView, FleetEventStore } from './useCustomEvents';

interface Props {
  store: FleetEventStore;
  /** Carries the answer text as the next user message (FleetChat submit → queue/send). */
  onAction: (text: string) => void;
  /** Fires with the tool-call id once its card has been answered, so the turn's
   *  parked collapse can stand down while an unanswered card is still on screen. */
  onAnswered?: (toolCallId: string) => void;
}

export function A2uiSurfaces({ store, onAction, onAnswered }: Props) {
  if (store.a2ui.length === 0) return null;
  return (
    <div className="flex flex-col gap-gutter-sm">
      {store.a2ui.map((entry) => (
        <SurfaceCard key={entry.toolCallId} entry={entry} onAction={onAction} onAnswered={onAnswered} />
      ))}
    </div>
  );
}

function SurfaceCard({
  entry,
  onAction,
  onAnswered,
}: {
  entry: A2uiEventView;
  onAction: (text: string) => void;
  onAnswered?: (toolCallId: string) => void;
}) {
  // A new messages array would re-feed the processor and stack a second card,
  // so it is built once per event.
  const surface = useMemo(() => readSurface(entry.value), [entry]);
  const [sent, setSent] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  if (!surface || surface.messages.length === 0) return null;

  // One action ends the surface: the agent asked once, the human answered once.
  // The card unmounts so a second click cannot double-send.
  const onEvent = (name: string, context: Record<string, unknown>): void => {
    if (sent) return;
    const text = `[a2ui-action] tool=${surface.toolName} event=${name} context=${JSON.stringify(context)}`;
    try {
      onAction(text);
      setSent(name);
      onAnswered?.(entry.toolCallId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="aui-a2ui-tool">
      {sent === undefined ? (
        <A2uiHitl messages={surface.messages} onEvent={onEvent} />
      ) : (
        <p className="aui-hitl-hint">Answer sent ({sent}) — waiting for the agent to continue.</p>
      )}
      {error ? <p className="aui-hitl-hint">Could not send the answer: {error}</p> : null}
    </div>
  );
}
