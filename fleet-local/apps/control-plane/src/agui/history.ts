// The transcript a reload asks for. The SSE stream is gone when the browser
// returns, and the run endpoint answers turns, not reads — so the resume path
// needs its own read: every task this conversation's context owns, oldest first,
// re-spoken as the message list the chat UI seeds from.
//
// The source of truth is kagent's task journal, not a BFF copy: the controller
// already stores every message of every task in the context (that is what
// GetTask's `history` is), and a second store here would be a second answer to
// keep in sync — one that would drift the moment the approval sweep settles a
// turn nobody streamed. What the journal cannot give (a store that prunes
// `history`) degrades to the task's artifacts, and a thread with no row at all
// simply has no transcript.

import { isThoughtPart, parseToolActivityPart } from '@fleet-local/shared';
import { findSessionByThread } from '../db/sessions.ts';
import { getTask, listTasks, type A2AReadMessage, type A2ATask } from '../kagent/a2a.ts';
import { identityHeaders, type FacadeContext } from '../a2a/facade.ts';

/** One replayed chat message, in the shape the SPA seeds its runtime with. */
export interface ThreadMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Files the user attached to this turn — name and type only, never bytes. */
  attachments?: { name?: string; mimeType?: string }[];
  /** The tool calls the agent ran during this turn, for the replayed accordion. */
  toolCalls?: { id: string; name: string; done: boolean }[];
}

export interface ThreadTranscript {
  messages: ThreadMessage[];
  /**
   * False when the thread is known but no task answered with a journal — the UI
   * says "earlier messages are no longer available" instead of showing a chat
   * that silently starts mid-conversation.
   */
  journalAvailable: boolean;
}

const isUser = (role: string | undefined): boolean => role === 'ROLE_USER' || role === 'user';
const isAgent = (role: string | undefined): boolean =>
  role === 'ROLE_AGENT' || role === 'agent' || role === 'ROLE_ASSISTANT' || role === 'assistant';

/**
 * One A2A history message (either binding's spelling) as a transcript line.
 * Text parts are joined; thought-marked parts are dropped (the design replays
 * answers, not the reasoning stream); file parts become chips without their
 * bytes — the journal holds base64 the browser has no reason to re-download.
 */
function messageLine(msg: A2AReadMessage): Omit<ThreadMessage, 'id'> | undefined {
  const role = isUser(msg.role) ? 'user' : isAgent(msg.role) ? 'assistant' : undefined;
  if (!role) return undefined;
  const parts = Array.isArray(msg.parts) ? msg.parts : [];
  const texts: string[] = [];
  const attachments: ThreadMessage['attachments'] = [];
  const tools: ThreadMessage['toolCalls'] = [];
  const toolIndex = new Map<string, number>();
  for (const part of parts) {
    if (typeof part.text === 'string' && part.text !== '' && !isThoughtPart(part)) texts.push(part.text);
    if (part.url !== undefined || part.raw !== undefined) {
      attachments.push({
        ...(part.filename !== undefined ? { name: part.filename } : {}),
        ...(part.mediaType !== undefined ? { mimeType: part.mediaType } : {}),
      });
      continue;
    }
    const activity = parseToolActivityPart(part);
    if (!activity) continue;
    const key = activity.id || activity.name;
    if (activity.kind === 'function_call') {
      toolIndex.set(key, tools.length);
      tools.push({ id: key, name: activity.name, done: false });
    } else if (toolIndex.has(key)) {
      const at = toolIndex.get(key)!;
      tools[at] = { ...(tools[at] ?? { id: key, name: activity.name }), done: true };
    } else {
      toolIndex.set(key, tools.length);
      tools.push({ id: key, name: activity.name, done: true });
    }
  }
  const content = texts.join('\n');
  if (!content && attachments.length === 0 && tools.length === 0) return undefined;
  return {
    role,
    content,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(tools.length > 0 ? { toolCalls: tools } : {}),
  };
}

/** The assistant text a task produced, read off its artifacts (the fallback for
 *  a journal without `history`). Thought artifacts are skipped, as on the wire. */
function artifactLine(task: A2ATask): Omit<ThreadMessage, 'id'> | undefined {
  const texts: string[] = [];
  for (const artifact of task.artifacts ?? []) {
    for (const part of artifact.parts ?? []) {
      if (typeof part.text === 'string' && part.text !== '' && !isThoughtPart(part)) texts.push(part.text);
    }
  }
  if (texts.length === 0) {
    const statusText = task.status?.message?.parts
      ?.map((part) => part.text)
      .filter((text): text is string => typeof text === 'string' && text !== '')
      .join('\n');
    if (!statusText) return undefined;
    return { role: 'assistant', content: statusText };
  }
  return { role: 'assistant', content: texts.join('\n') };
}

/**
 * The pure half: tasks as ListTasks/GetTask returned them, in list order, read
 * into one transcript. Each task contributes its journal history (every message
 * of that turn, user first) or, when the journal carries none, its artifacts.
 */
export function transcriptFromTasks(tasks: A2ATask[]): { messages: ThreadMessage[]; journalAvailable: boolean } {
  const messages: ThreadMessage[] = [];
  const seenIds = new Set<string>();
  let journalAvailable = false;
  for (const task of tasks) {
    const lines: { key: string; line: Omit<ThreadMessage, 'id'> }[] = [];
    const history = Array.isArray(task.history) ? task.history : [];
    if (history.length > 0) {
      journalAvailable = true;
      history.forEach((msg, index) => {
        const line = messageLine(msg);
        if (!line) return;
        lines.push({ key: `${task.id}-${msg.messageId ?? index}`, line });
      });
    }
    if (lines.length === 0) {
      const line = artifactLine(task);
      if (line) lines.push({ key: `${task.id}-artifacts`, line });
    }
    // The last turn of a paused conversation is a task whose asking message may
    // not be in history but only in status.message; the interrupt endpoint owns
    // that card, so a task contributing nothing here adds nothing — and a
    // settled task's status text that IS an answer already arrived as a line.
    for (const { key, line } of lines) {
      // Same message text twice back-to-back is a journal that restates the
      // turn (a resume re-appends the answered question); keep one copy.
      const previous = messages[messages.length - 1];
      if (previous && previous.role === line.role && previous.content === line.content) continue;
      let id = key;
      let n = 1;
      while (seenIds.has(id)) id = `${key}-${(n += 1)}`;
      seenIds.add(id);
      messages.push({ id, ...line });
    }
  }
  return { messages, journalAvailable };
}

/**
 * Resolve the thread's conversation and read its journal. The session row is the
 * tenant check (thread ids are minted by the browser, so an unknown one is just
 * an empty transcript, never someone else's); the context id stored on that row
 * is what scopes the task list to this conversation.
 */
export async function threadTranscript(ctx: FacadeContext, threadId: string): Promise<ThreadTranscript> {
  const session = await findSessionByThread(ctx.orgId, ctx.projectId, threadId);
  if (!session || !session.kagent_session_id) return { messages: [], journalAvailable: Boolean(session) };
  const contextId = session.kagent_session_id;
  const headers = identityHeaders(ctx, contextId);
  const tasks = await listTasks(session.agent_namespace, session.agent_name, headers, contextId).catch((err) => {
    ctx.log?.('agui history list failed', { threadId, error: err instanceof Error ? err.message : String(err) });
    return [];
  });
  const full: A2ATask[] = [];
  for (const task of tasks) {
    if (!task.id) continue;
    try {
      const read = await getTask(session.agent_namespace, session.agent_name, headers, task.id);
      full.push(read ?? task);
    } catch {
      // A task the store no longer holds contributes its listed shape (id at
      // least); the read degrades per task, never as a whole.
      full.push(task);
    }
  }
  const { messages, journalAvailable } = transcriptFromTasks(full);
  return { messages, journalAvailable };
}
