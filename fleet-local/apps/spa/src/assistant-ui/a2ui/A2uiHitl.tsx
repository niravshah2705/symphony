// Renders a set of A2UI v1.0 messages as live surfaces with the trusted React
// catalog, and routes the component actions the human triggers back up as
// (eventName, resolvedContext) — the card that owns the payload types decides
// what to send to the agent. One processor per mounted card: the surface lives
// and dies with the interrupt it was generated from.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { FC } from 'react';
import { A2uiSurface } from '@a2ui/react';
import type { ReactCatalogComponent } from '@a2ui/react';
import {
  basicCatalog,
  injectBasicCatalogStyles,
  MessageProcessor,
  setMarkdownRenderer,
} from '@a2ui/web_core/v1_0';
import type { SurfaceModel } from '@a2ui/web_core/v1_0';
import { renderMarkdown } from '@a2ui/markdown-it';
import type { A2uiWireMessage } from './hitlSurface';

let stylesInjected = false;
function ensureA2uiRuntime(): void {
  if (stylesInjected) return;
  stylesInjected = true;
  injectBasicCatalogStyles();
  setMarkdownRenderer(renderMarkdown);
}

export interface A2uiHitlProps {
  messages: A2uiWireMessage[];
  onEvent: (name: string, context: Record<string, unknown>) => void;
}

export const A2uiHitl: FC<A2uiHitlProps> = ({ messages, onEvent }) => {
  ensureA2uiRuntime();
  // The handler is read through a ref so a new callback never re-creates the processor.
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  // One processor per payload array. The processor holds the surface ids it has been fed, so
  // re-feeding a rebuilt array for the same card collides with its own createSurface
  // ("Surface hitl-ask-… already exists") and the card renders an error instead of a form.
  // A caller that cannot keep the array referentially stable then gets a fresh render of the
  // same definition rather than a dead card.
  const processor = useMemo(
    () => new MessageProcessor<ReactCatalogComponent>([basicCatalog], (action) => onEventRef.current(action.name, action.context)),
    [messages],
  );

  const [surfaces, setSurfaces] = useState<SurfaceModel<ReactCatalogComponent>[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const sync = () => setSurfaces(Array.from(processor.getSurfaces().values()));
    const created = processor.onSurfaceCreated(sync);
    const deleted = processor.onSurfaceDeleted(sync);
    setError(null);
    try {
      processor.processMessages(messages);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    sync();
    return () => {
      created.unsubscribe();
      deleted.unsubscribe();
    };
  }, [processor, messages]);

  if (error) return <p className="aui-hitl-hint">The interactive form failed to render: {error}</p>;

  return (
    <div className="aui-hitl-a2ui a2ui-dark">
      {surfaces.map((surface) => (
        <A2uiSurface key={surface.id} surface={surface} />
      ))}
    </div>
  );
};
