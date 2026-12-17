// A2A task frames in, AG-UI run events out. This is the whole translation and it
// is pure: it is handed the frames the facade already parsed
// (`a2a/translate.inspectFrame`) and the verdict the contract already reached
// (`a2a/contract.classifyStreamEnd`), and it returns the event sequence the
// browser's `@ag-ui/client` will accept. It never dials kagent and never touches
// the database, so the sequence can be tested without a cluster.
//
// The client's verifier is strict, and its rules are the shape of this file:
// the first event of a run must be RUN_STARTED; nothing may follow RUN_ERROR or
// RUN_FINISHED except a new RUN_STARTED; TEXT_MESSAGE_CONTENT requires an open
// message with the same id and must be closed by TEXT_MESSAGE_END; an id cannot
// be reopened while it is still open. So every branch here closes what it
// opened before ending the run.
//
// Two mapping decisions are load-bearing, so they are stated rather than implied:
//
// - A failure's `status.message` IS the reason, not an answer. kagent reports a
//   broken credential as an ordinary TASK_STATE_FAILED carrying the provider's
//   text, and `inspectFrame` reads that text as `answer` too (it is a text part).
//   Echoing it as message content would put the error in the transcript and then
//   RUN_ERROR would say it again, so a failed/cancelled/rejected frame emits no
//   text and the reason travels on RUN_ERROR.message — which is the whole reason
//   this protocol was chosen over the artifact workaround.
// - A pause (input-required / auth-required) is not a terminal state. It ends the
//   run with an interrupt outcome, and the question the agent asked reaches the
//   UI exactly once: as message text if the turn is already speaking, as
//   Interrupt.message if it is not.

import { EventType, type Event as AgUiEvent, type Interrupt, type RunFinishedOutcome } from '@ag-ui/core';
import {
  INTERRUPT_AUTH_REQUIRED,
  INTERRUPT_INPUT_REQUIRED,
  A2UI_CUSTOM_EVENT,
  FILE_CUSTOM_EVENT,
  SOURCES_CUSTOM_EVENT,
  UI_CUSTOM_EVENT,
  USAGE_CUSTOM_EVENT,
  sourcesFromToolResult,
  uiSpecFor,
  type UiSpec,
} from '@fleet-local/shared';
import { conflictAdvice, hitlDeclarationAdvice, providerCredentialAdvice, truncate, type Settlement } from '../a2a/contract.ts';
import type { WireFile, WireFrame, WireTextGroup } from '../a2a/translate.ts';

export interface RunIdentity {
  /** The A2A contextId: the conversation this run belongs to. */
  threadId: string;
  /** The A2A taskId when the controller gave one, else the run we minted. */
  runId: string;
}

export interface TurnEnd {
  settlement: Settlement;
  /** Last task state seen on the wire, already normalized. */
  state?: string;
  taskId?: string;
  contextId?: string;
  /**
   * When a pause stops waiting for the human, from the session row the pause was
   * written to. Carried to the card so the countdown the user sees and the deadline the
   * BFF sweeps against are the same instant, not two guesses.
   */
  expiresAt?: string;
}

export interface TurnEncoder {
  /** RUN_STARTED: always the first thing written, before any upstream frame. */
  started(): AgUiEvent[];
  /** One parsed A2A frame, in arrival order. */
  frame(frame: WireFrame): AgUiEvent[];
  /** The turn settled: close whatever is open and end the run. */
  end(end: TurnEnd): AgUiEvent[];
  /** The run failed before/at the boundary: close and report RUN_ERROR. */
  fail(message: string, code?: string): AgUiEvent[];
}

const FAILURE_STATES = new Set(['failed', 'cancelled', 'rejected']);

// One A2UI v1.0 message must name exactly one envelope operation; a payload of
// arbitrary JSON objects is not a surface and must not reach the renderer.
const A2UI_MESSAGE_KEYS = ['createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface'];
const A2UI_MAX_MESSAGES = 64;
// The MCP server's surface tools; an args-carrying call to one of these is a
// surface even when the harness strips the result's _meta. The harnesses report
// them under their MCP binding — qoder spells `mcp__a2ui-tools__render_choices` —
// so the match strips the prefix, and the CUSTOM event carries the BARE name:
// apps/spa/src/assistant-ui/a2ui/toolSurface.ts rebuilds the surface keyed on the
// bare tool, and a prefixed name silently matches nothing there.
const A2UI_TOOL_NAMES = new Set(['render_choices', 'render_confirmation']);

export function a2uiToolName(raw: string): string {
  const stripped = raw.startsWith('mcp__') ? raw.slice(raw.lastIndexOf('__') + 2) : raw;
  return A2UI_TOOL_NAMES.has(stripped) ? stripped : '';
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The blog-canonical MCP delivery of a surface
// (developers.googleblog.com/a2ui-and-mcp-apps/): an embedded resource in the
// CallToolResult content[], which a CLI bridge that flattens content[] into one text
// result renders as
//   "<summary>\n[Resource from a2ui-tools at a2ui://dynamic-ui/<id>] [{version,createSurface…}]".
// qodercli's mcp_call does exactly that and drops result._meta, so without reading this
// form the SPA gets the summary line and no card — and the args-rebuild fallback below
// cannot fire either, because that bridge reports a generic wrapper tool name rather
// than the MCP tool's own.
const A2UI_RESOURCE_MARKER = /\[Resource from [^\]\n]*a2ui:\/\/[^\]\n]*\]\s*/;

// The resource text is the messages list and may be followed by anything the bridge
// appended after it, so take the balanced array rather than the remainder of the string.
function jsonArrayAt(text: string, from: number): string | undefined {
  const start = text.indexOf('[', from);
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '[' || char === '{') depth += 1;
    else if (char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function blockFromResourceText(text: string): Record<string, unknown> | undefined {
  if (!text.includes('a2ui://')) return undefined;
  const match = A2UI_RESOURCE_MARKER.exec(text);
  if (!match) return undefined;
  const candidate = jsonArrayAt(text, match.index + match[0].length);
  if (!candidate) return undefined;
  let messages: unknown;
  try {
    messages = JSON.parse(candidate);
  } catch {
    return undefined;
  }
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const first = messages[0];
  // The version lives on each message in this envelope. A payload that does not state
  // one is left unparsed rather than stamped with a guess: the loop below accepts 1.0
  // only, so a default here would hand a v0.9 surface to the v1.0 renderer.
  const version = isPlainRecord(first) && typeof first.version === 'string' ? first.version : '';
  return { version, messages };
}

// The a2ui-tools MCP result carries `_meta.a2ui = {version, catalogId, messages}`.
// Which envelope the harness keeps it on is not guaranteed: kagent may hang the
// block on the A2A part data (surfaced as activity.meta) or leave it inside the
// function_response payload (a record or its JSON string). Every candidate is
// read; the first well-formed v1.0 block wins.
function a2uiMessagesFor(activity: { meta?: unknown; response?: unknown }): Record<string, unknown>[] | undefined {
  const blocks: unknown[] = [];
  if (isPlainRecord(activity.meta) && 'a2ui' in activity.meta) blocks.push(activity.meta.a2ui);
  if (isPlainRecord(activity.response)) {
    const fromResponse = activity.response._meta;
    if (isPlainRecord(fromResponse) && 'a2ui' in fromResponse) blocks.push(fromResponse.a2ui);
    if ('a2ui' in activity.response) blocks.push(activity.response.a2ui);
  } else if (typeof activity.response === 'string' && activity.response.includes('a2ui')) {
    try {
      const parsed: unknown = JSON.parse(activity.response);
      if (isPlainRecord(parsed)) {
        const fromResponse = parsed._meta;
        if (isPlainRecord(fromResponse) && 'a2ui' in fromResponse) blocks.push(fromResponse.a2ui);
      }
    } catch {
      // Not JSON: simply no surface here.
    }
  }
  // No envelope carried the block as data: read the embedded-resource text form, whose
  // host is either the result string itself or one of its string fields.
  if (blocks.length === 0) {
    const texts =
      typeof activity.response === 'string'
        ? [activity.response]
        : isPlainRecord(activity.response)
          ? Object.values(activity.response).filter((value): value is string => typeof value === 'string')
          : [];
    for (const text of texts) {
      const block = blockFromResourceText(text);
      if (block) blocks.push(block);
    }
  }
  for (const block of blocks) {
    if (!isPlainRecord(block) || block.version !== '1.0') continue;
    const messages = block.messages;
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > A2UI_MAX_MESSAGES) continue;
    if (!messages.every((message) => isPlainRecord(message) && A2UI_MESSAGE_KEYS.some((key) => key in message))) continue;
    return messages as Record<string, unknown>[];
  }
  return undefined;
}

export function createTurnEncoder(identity: RunIdentity): TurnEncoder {
  const messageId = `${identity.runId}-answer`;
  const reasoningId = `${identity.runId}-reasoning`;

  let textOpen = false;
  let textSpoken = false;
  let reasoningOpen = false;
  let closed = false;
  let statusMessage: string | undefined;
  // The typed HITL payload (tool_approval_request / ask_user_request) the
  // harness attached to the pausing message. It rides out to the UI on the
  // interrupt's metadata, because an Interrupt has no field for anything else.
  let hitl: Record<string, unknown> | undefined;

  // Tool calls arrive as separate artifacts (call, then result) and every one of
  // them is replayed inside the final task frame, so each id is emitted at most
  // once per run. A tool sequence never closes an open text/reasoning block:
  // a harness streams "text, tool, more text" for one answer, and the answer's
  // messageId may not be reopened once ended.
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  // tool call id -> the call as it arrived, for the args-based surface fallback.
  const a2uiCallArgs = new Map<string, { name: string; args: unknown }>();

  // Files ride the same replay as tools, so each one is emitted once. An inline
  // image and the URI of the image it was uploaded from are different objects,
  // hence the byte-prefix key rather than the name alone.
  const fileIds = new Set<string>();
  const fileKey = (file: WireFile): string =>
    file.uri ?? `${file.name ?? ''}|${file.mimeType ?? ''}|${file.bytes?.length ?? 0}|${file.bytes?.slice(0, 64) ?? ''}`;

  // Answer and reasoning text ride the same replay: kagent streams an artifact chunk
  // by chunk, then restates it — once as an artifact-update on the SAME artifactId
  // without `append` (which sets the artifact, per A2A) and again assembled on the
  // terminal task frame. `inspectFrame` marks a container whole when a frame does not
  // `append: true` to it, and a whole container only speaks what the chunks missed. An
  // append chunk is never a replay, so an agent that says "ok" and then "ok" again
  // keeps both words; a second artifact with the first one's wording is a new container
  // and is spoken in full.
  const spokenText = new Map<string, string>();
  const newText = (key: string, text: string, snapshot: boolean): string => {
    const spoken = spokenText.get(key) ?? '';
    if (!snapshot) {
      spokenText.set(key, `${spoken}${text}`);
      return text;
    }
    spokenText.set(key, text);
    return text.startsWith(spoken) ? text.slice(spoken.length) : text;
  };
  // `answer` / `thought` without groups is a frame a caller built itself rather
  // than read off the wire; one unkeyed container is the honest reading of it.
  const textGroups = (grouped?: WireTextGroup[], joined?: string, key = 'answer'): WireTextGroup[] =>
    grouped ?? (joined ? [{ key, text: joined }] : []);

  // Citations are collected across the whole run and spoken once, after the
  // answer: a chip per page the agent's web tools fetched, deduped by URL so the
  // final-task artifact replay cannot double the list.
  const sources: { url: string; title?: string }[] = [];
  const noteSources = (activity: NonNullable<WireFrame['toolCalls']>[number]): void => {
    if (activity.kind !== 'function_response') return;
    for (const source of sourcesFromToolResult(activity.name, activity.response)) {
      if (sources.some((seen) => seen.url === source.url)) continue;
      sources.push(source);
    }
  };
  const sourcesEvent = (): AgUiEvent[] =>
    sources.length === 0
      ? []
      : [{ type: EventType.CUSTOM, name: SOURCES_CUSTOM_EVENT, value: { sources } }];

  // The structured result is the run's terminal payload, so it is spoken once,
  // with the answer closed, exactly like the citations beside it.
  let ui: UiSpec | undefined;
  const uiEvent = (): AgUiEvent[] => (ui ? [{ type: EventType.CUSTOM, name: UI_CUSTOM_EVENT, value: ui }] : []);

  // Token counts are cumulative on the task, so the last frame that carried any
  // is the terminal one — recording each overwrite leaves the run's final total.
  let usage: WireFrame['usage'];
  const usageEvent = (): AgUiEvent[] => (usage ? [{ type: EventType.CUSTOM, name: USAGE_CUSTOM_EVENT, value: usage }] : []);

  const fileEvents = (file: WireFile): AgUiEvent[] => {
    const key = fileKey(file);
    if (fileIds.has(key)) return [];
    fileIds.add(key);
    const value: Record<string, string> = {};
    if (file.bytes !== undefined) value.dataUri = `data:${file.mimeType ?? 'application/octet-stream'};base64,${file.bytes}`;
    if (file.uri !== undefined) value.uri = file.uri;
    if (file.mimeType !== undefined) value.mimeType = file.mimeType;
    if (file.name !== undefined) value.name = file.name;
    return [{ type: EventType.CUSTOM, name: FILE_CUSTOM_EVENT, value }];
  };

  const openText = (): AgUiEvent[] => {
    if (textOpen) return [];
    const opened: AgUiEvent[] = [];
    if (reasoningOpen) {
      reasoningOpen = false;
      opened.push({ type: EventType.REASONING_MESSAGE_END, messageId: reasoningId });
      opened.push({ type: EventType.REASONING_END, messageId: reasoningId });
    }
    textOpen = true;
    opened.push({ type: EventType.TEXT_MESSAGE_START, messageId, role: 'assistant' });
    return opened;
  };

  const closeText = (): AgUiEvent[] => {
    if (!textOpen) return [];
    textOpen = false;
    return [{ type: EventType.TEXT_MESSAGE_END, messageId }];
  };

  const openReasoning = (): AgUiEvent[] => {
    if (reasoningOpen) return [];
    reasoningOpen = true;
    return [
      { type: EventType.REASONING_START, messageId: reasoningId },
      { type: EventType.REASONING_MESSAGE_START, messageId: reasoningId, role: 'reasoning' },
    ];
  };

  const closeReasoning = (): AgUiEvent[] => {
    if (!reasoningOpen) return [];
    reasoningOpen = false;
    return [
      { type: EventType.REASONING_MESSAGE_END, messageId: reasoningId },
      { type: EventType.REASONING_END, messageId: reasoningId },
    ];
  };

  const closeAll = (): AgUiEvent[] => [...closeText(), ...closeReasoning()];

  const resultContent = (value: unknown): string => {
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value : JSON.stringify(value);
  };

  const a2uiSurfaceFor = (activity: NonNullable<WireFrame['toolCalls']>[number]): AgUiEvent[] => {
    const bare = a2uiToolName(activity.name);
    const messages = a2uiMessagesFor(activity);
    if (messages) return [{ type: EventType.CUSTOM, name: A2UI_CUSTOM_EVENT, value: { toolCallId: activity.id, toolName: bare || activity.name, messages } }];
    // The live kagent A2A conversion drops the MCP `_meta` (verified 2026-12 on
    // the cluster: the function_response part carries only `response.output`).
    // The function_call part DOES keep the full args, and the a2ui-tools payloads
    // are a pure function of them — exactly how the HITL cards build their
    // surfaces — so hand the args to the SPA and let its builders reconstruct.
    const call = a2uiCallArgs.get(activity.id);
    const callName = call ? a2uiToolName(call.name) : '';
    if (call && callName) {
      return [{ type: EventType.CUSTOM, name: A2UI_CUSTOM_EVENT, value: { toolCallId: activity.id, toolName: callName, args: call.args } }];
    }
    return [];
  };

  // One function_call / function_response part as the AG-UI sequence. A result
  // whose call was never seen (a stripped or out-of-order artifact) still gets a
  // synthetic start so the verifier sees a closed call before its result.
  const toolEvents = (activity: NonNullable<WireFrame['toolCalls']>[number]): AgUiEvent[] => {
    if (!activity.id) return [];
    const out: AgUiEvent[] = [];
    if (activity.kind === 'function_call') {
      if (callIds.has(activity.id)) return [];
      callIds.add(activity.id);
      a2uiCallArgs.set(activity.id, { name: activity.name, args: activity.args });
      out.push({ type: EventType.TOOL_CALL_START, toolCallId: activity.id, toolCallName: activity.name });
      out.push({ type: EventType.TOOL_CALL_ARGS, toolCallId: activity.id, delta: JSON.stringify(activity.args ?? {}) });
      out.push({ type: EventType.TOOL_CALL_END, toolCallId: activity.id });
      return out;
    }
    if (resultIds.has(activity.id)) return [];
    resultIds.add(activity.id);
    if (!callIds.has(activity.id)) {
      callIds.add(activity.id);
      out.push({ type: EventType.TOOL_CALL_START, toolCallId: activity.id, toolCallName: activity.name });
      out.push({ type: EventType.TOOL_CALL_END, toolCallId: activity.id });
    }
    out.push({
      type: EventType.TOOL_CALL_RESULT,
      messageId: `${identity.runId}-tool-${activity.id}-result`,
      toolCallId: activity.id,
      content: resultContent(activity.response),
      role: 'tool',
    });
    // The A2UI surface rides after its result: the tool part shows the text
    // summary, the custom part mounts the live surface beside it.
    out.push(...a2uiSurfaceFor(activity));
    return out;
  };

  const finishWith = (outcome: RunFinishedOutcome, result?: Record<string, string | number | boolean>): AgUiEvent[] => [
    { type: EventType.RUN_FINISHED, threadId: identity.threadId, runId: identity.runId, outcome, result },
  ];

  return {
    started(): AgUiEvent[] {
      return [{ type: EventType.RUN_STARTED, threadId: identity.threadId, runId: identity.runId }];
    },

    frame(frame: WireFrame): AgUiEvent[] {
      // Anything the controller sends after the run is closed is not this run's
      // business: the client rejects events after RUN_FINISHED/RUN_ERROR.
      if (closed) return [];
      if (frame.statusMessage) statusMessage = frame.statusMessage;
      if (frame.hitl) hitl = frame.hitl;
      if (frame.usage) usage = frame.usage;
      const out: AgUiEvent[] = [];
      // The task frame is the assembled turn, not a chunk: its artifacts and its
      // status.message carry everything the streamed frames already said.
      const snapshot = frame.view === 'task';

      // Reasoning first, then the answer: opening the answer closes the thought.
      for (const group of textGroups(frame.thoughts, frame.thought, 'thought')) {
        const delta = newText(`t:${group.key}`, group.text, group.snapshot ?? snapshot);
        if (!delta) continue;
        out.push(...openReasoning());
        out.push({ type: EventType.REASONING_MESSAGE_CONTENT, messageId: reasoningId, delta });
      }

      const failure = frame.state !== undefined && FAILURE_STATES.has(frame.state);

      // Tools before the answer: a tool result is what the following text
      // summarizes, and on a failed frame the status message is the payload —
      // a stale mid-flight tool card would only confuse the UI.
      if (!failure && frame.toolCalls) {
        for (const activity of frame.toolCalls) {
          out.push(...toolEvents(activity));
          noteSources(activity);
        }
      }

      // Files after tools and before the text: the artifact is what the
      // following sentence describes, and a failed frame's status message is
      // the payload, exactly as above.
      if (!failure && frame.files) {
        for (const file of frame.files) out.push(...fileEvents(file));
      }

      if (!failure && frame.structured) ui = uiSpecFor(frame.structured.value);

      // `inspectFrame` reads a task's status.message as answer text too, so a
      // FAILED frame would otherwise put the error in the transcript and then
      // say it again on RUN_ERROR. Failed state outranks "it is text".
      if (!failure) {
        for (const group of textGroups(frame.answers, frame.answer)) {
          const delta = newText(`a:${group.key}`, group.text, group.snapshot ?? snapshot);
          if (!delta) continue;
          out.push(...openText());
          textSpoken = true;
          out.push({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta });
        }
      }
      return out;
    },

    end({ settlement, state, taskId, contextId, expiresAt }: TurnEnd): AgUiEvent[] {
      if (closed) return [];
      const closing = closeAll();
      const outcome = settlement.outcome;

      if (outcome === 'awaiting_input') {
        // The paused A2A state IS the interrupt reason: one spelling for both,
        // so the UI that matches on it and the facade that wrote it agree.
        const reason = state === INTERRUPT_AUTH_REQUIRED ? INTERRUPT_AUTH_REQUIRED : INTERRUPT_INPUT_REQUIRED;
        const interrupt: Interrupt = {
          // The resume names this interrupt and the task it belongs to, so the
          // id is the controller's task handle whenever we have one.
          id: taskId ?? identity.runId,
          reason,
          // Never say the question twice: it already reached the transcript as
          // message text when the agent put it in a part we streamed.
          ...(textSpoken || !statusMessage ? {} : { message: statusMessage }),
          // AG-UI's own field, and the client library enforces it: a response
          // submitted after `expiresAt` is rejected before it reaches the wire
          // (AgUiThreadController), which is the same deadline the BFF sweeps on.
          ...(expiresAt ? { expiresAt } : {}),
          // The structured request (which tools await approval, which questions
          // await answers) so the UI can render a decision card, not a textbox.
          ...(hitl ? { metadata: { hitl } } : {}),
        };
        closed = true;
        return [...closing, ...finishWith({ type: 'interrupt', interrupts: [interrupt] })];
      }

      if (outcome === 'cancelled' || outcome === 'client_abort') {
        closed = true;
        return [...closing, ...finishWith({ type: 'cancelled' })];
      }

      if (outcome === 'completed') {
        closed = true;
        const result: Record<string, string | number | boolean> = {
          contextId: contextId ?? identity.threadId,
          outcome,
          answered: textSpoken,
        };
        if (taskId) result.taskId = taskId;
        // Citations land under the answer, once, after the text is closed — a
        // chip list mid-sentence would split the message the human is reading.
        return [...closing, ...sourcesEvent(), ...uiEvent(), ...usageEvent(), ...finishWith({ type: 'success' }, result)];
      }

      // failed / rejected / upstream_error / no_events: the reason is the payload, and three refusals
      // get the one sentence that says what to do about them — whose credential key to look at,
      // that a paused turn is answered with its card rather than with a typed message, or which
      // still-live turn is holding the session.
      closed = true;
      const message = settlement.reason ?? `the turn ended as ${outcome}`;
      const advice = `${providerCredentialAdvice(settlement.reason)}${hitlDeclarationAdvice(settlement.reason)}${conflictAdvice(settlement.reason)}`;
      return [...closing, { type: EventType.RUN_ERROR, message: `${truncate(message)}${advice}`, code: outcome }];
    },

    fail(message: string, code = 'run_failed'): AgUiEvent[] {
      if (closed) return [];
      closed = true;
      return [...closeAll(), { type: EventType.RUN_ERROR, message: truncate(message), code }];
    },
  };
}
