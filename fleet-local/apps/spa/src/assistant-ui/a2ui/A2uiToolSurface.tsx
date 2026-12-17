// A live A2UI v1.0 surface attached to a tool call's result: the a2ui-tools MCP
// server returns `_meta.a2ui` and the BFF re-speaks it as a fleet.dev/a2ui custom
// data part (see encode.ts). The human interacts with the trusted catalog and
// their action is sent back as the next user message — the agent-side contract
// (deploy/a2ui-tools skills) is to stop after rendering and read that message.
//
// Same two rules as GenerativeUI: unknown shapes render nothing, never a guess,
// and every string reaches React as a text node.

import { useState } from 'react';
import type { FC } from 'react';
import { useAui } from '@assistant-ui/react';
import type { DataMessagePartProps } from '@assistant-ui/react';
import { A2uiHitl } from './A2uiHitl';
import { surfaceMessagesFromArgs } from './toolSurface';
import type { A2uiWireMessage } from './hitlSurface';

// Byte-identical to A2UI_CUSTOM_EVENT in packages/shared/src/agui.ts (the SPA
// spells the wire keys it matches on locally; see GenerativeUI.tsx).
export const A2UI_CUSTOM_EVENT = 'fleet.dev/a2ui';

const A2UI_MESSAGE_KEYS = ['createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface'];
const A2UI_MAX_MESSAGES = 64;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Validate the encoder's payload. Two shapes: {toolCallId, toolName, messages}
// when the harness forwarded the MCP _meta, or {toolCallId, toolName, args}
// when it stripped the block and the surface is rebuilt from the function_call
// (see toolSurface.ts). Anything else renders nothing, never a guess. The
// browser-side MessageProcessor would reject a malformed message anyway;
// dropping the part quietly keeps a broken tool result from reading as a
// rendering bug in the app. Exported for the copilot view's A2uiSurfaces, which
// mounts the same validated surface from its CUSTOM-event store.
export function readSurface(data: unknown): { toolName: string; messages: A2uiWireMessage[] } | undefined {
  if (!isRecord(data)) return undefined;
  const { messages, toolName, args, toolCallId } = data;
  if (typeof toolName !== 'string') return undefined;
  if (typeof toolCallId === 'string' && messages === undefined && args !== undefined) {
    return { toolName, messages: surfaceMessagesFromArgs(toolName, args, toolCallId) ?? [] };
  }
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > A2UI_MAX_MESSAGES) return undefined;
  if (!messages.every((message) => isRecord(message) && A2UI_MESSAGE_KEYS.some((key) => key in message))) return undefined;
  return { toolName, messages: messages as A2uiWireMessage[] };
}

export const A2uiToolSurface: FC<DataMessagePartProps> = ({ data }) => {
  const aui = useAui();
  const [sent, setSent] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const surface = readSurface(data);
  if (!surface || surface.messages.length === 0) return null;
  const { toolName, messages } = surface;

  // One action ends the surface: the agent asked once, the human answered once.
  // The card unmounts so a second click cannot double-send, and the answer text
  // is the message the agent will read on its next turn.
  function onEvent(name: string, context: Record<string, unknown>): void {
    if (sent) return;
    const text = `[a2ui-action] tool=${toolName} event=${name} context=${JSON.stringify(context)}`;
    try {
      aui.thread().append({ role: 'user', content: [{ type: 'text', text }] });
      setSent(name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="aui-a2ui-tool">
      {sent === undefined ? (
        <A2uiHitl messages={messages} onEvent={onEvent} />
      ) : (
        <p className="aui-hitl-hint">Answer sent ({sent}) — waiting for the agent to continue.</p>
      )}
      {error ? <p className="aui-hitl-hint">Could not send the answer: {error}</p> : null}
    </div>
  );
};
