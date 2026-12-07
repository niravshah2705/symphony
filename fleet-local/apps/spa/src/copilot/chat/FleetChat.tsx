import { useEffect, useRef, useState } from 'react';
import {
  CopilotChatConfigurationProvider,
  CopilotKitProvider,
  useAgent,
  useCopilotKit,
  useInterrupt,
  UseAgentUpdate,
  type Attachment,
} from '@copilotkit/react-core/v2';
import type { Message, UserMessage } from '@ag-ui/client';
import { api } from '../../api';
import type { PendingInterrupt, ThreadMessage } from '../../types';
import { useWorkspaceValue } from '../workspaceContext';
import { MessageList } from './MessageList';
import { useCustomEvents } from './useCustomEvents';
import { Composer } from '../composer/Composer';
import { QueueStrip } from '../composer/QueueStrip';
import { useAllowQueue, usePromptQueue } from '../composer/usePromptQueue';

// Mirrors INTERRUPT_INPUT_REQUIRED / INTERRUPT_AUTH_REQUIRED in
// packages/shared/src/agui.ts — the reasons the encoder writes on RUN_FINISHED.
const AUTH_REQUIRED = 'auth-required';
const RUNTIME_AGENT_ID = 'fleet';

// One path for the provider and for anything outside it that must hit the same
// mount (the transcribe fetch), so the two can never drift.
function copilotRuntimeUrl(orgId: string, projectId: string): string {
  return `/api/copilotkit/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}`;
}

// The CopilotKit surface for one thread of one project. The subtree is keyed by
// org+project+thread so switching conversations rebuilds the agent binding
// rather than leaking one thread's messages into another's provider.
export function FleetChat() {
  const ws = useWorkspaceValue();
  const { org, projectId, threadId, model } = ws;

  if (!projectId) {
    return (
      <div className="h-full flex items-center justify-center px-gutter-lg py-section text-on-surface-variant font-body text-body-sm text-center">
        {ws.error || 'Create a project and attach an agent to start chatting.'}
      </div>
    );
  }

  return (
    <CopilotKitProvider
      runtimeUrl={copilotRuntimeUrl(org.id, projectId)}
      credentials="include"
      // The mount reads the model from this header on every request it proxies,
      // so a run started by an interrupt resume carries the choice too.
      headers={model ? { 'x-fleet-model': model } : {}}
    >
      <CopilotChatConfigurationProvider agentId={RUNTIME_AGENT_ID} threadId={threadId} hasExplicitThreadId>
        <ChatSurface key={`${org.id}:${projectId}:${threadId}`} />
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>
  );
}

function ChatSurface() {
  const ws = useWorkspaceValue();
  const { copilotkit } = useCopilotKit();
  // The thread-scoped binding: a private agent instance for this threadId whose
  // requests go through the mount. isReady flips once /info has synced the real
  // runtime agent — everything that touches the wire waits for it.
  const { agent, isReady } = useAgent({
    agentId: RUNTIME_AGENT_ID,
    runtimeAgentId: RUNTIME_AGENT_ID,
    threadId: ws.threadId,
    updates: [UseAgentUpdate.OnMessagesChanged, UseAgentUpdate.OnRunStatusChanged],
  });
  const store = useCustomEvents(agent, isReady);
  const [seeding, setSeeding] = useState(ws.started);
  const [errorText, setErrorText] = useState('');
  const [restored, setRestored] = useState<PendingInterrupt | null>(null);
  const [busy, setBusy] = useState(false);
  const { queue, enqueue, takeNext } = usePromptQueue();
  const { allowQueue, toggle: toggleAllowQueue } = useAllowQueue();
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);

  // Resume: a thread opened after its stream closed gets its transcript back,
  // rebuilt from kagent's task journal (the run endpoint keeps no copy), plus
  // any question the run paused on. The composer stays disabled until this has
  // settled so a first message cannot race the seeded history.
  useEffect(() => {
    if (!isReady || !ws.started) return;
    let cancelled = false;
    setSeeding(true);
    void (async () => {
      try {
        const transcript = await api.threadMessages(ws.org.id, ws.projectId, ws.threadId);
        if (cancelled) return;
        if (transcript.messages.length > 0) agent.setMessages(toTranscriptMessages(transcript.messages));
        if (!transcript.journalAvailable) {
          setErrorText('Older turns of this conversation are no longer in the task journal.');
        }
        const pending = await api.pendingInterrupt(ws.org.id, ws.projectId, ws.threadId);
        if (!cancelled) setRestored(pending.interrupt);
      } catch {
        if (!cancelled) setErrorText('Could not reload this conversation.');
      } finally {
        if (!cancelled) setSeeding(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agent, isReady, ws.started, ws.org.id, ws.projectId, ws.threadId]);

  // Run-lifecycle tail: the session row appears/refreshes when a run finalizes,
  // and a RUN_ERROR gets a line in the transcript instead of silence.
  useEffect(() => {
    if (!isReady) return;
    const sub = agent.subscribe({
      onRunFinalized: () => ws.refreshSessions(),
      onRunErrorEvent: ({ event }) => setErrorText(event.message || 'The run failed.'),
    });
    return () => sub.unsubscribe();
  }, [agent, isReady, ws]);

  async function send(text: string, attachments: Attachment[] = []) {
    setErrorText('');
    setRestored(null);
    agent.addMessage({ id: crypto.randomUUID(), role: 'user', content: userContent(text, attachments) });
    ws.noteRunStart();
    setBusy(true);
    try {
      await copilotkit.runAgent({ agent });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      ws.refreshSessions();
    }
  }

  // The answer to a question restored after a reload: the same resume contract
  // the live useInterrupt resolve path sends, built by hand.
  async function answerRestored(text: string) {
    if (!restored) return;
    setErrorText('');
    agent.addMessage({ id: crypto.randomUUID(), role: 'user', content: text });
    setBusy(true);
    try {
      await copilotkit.runAgent({ agent, resume: [{ interruptId: restored.id, status: 'resolved', payload: text }] });
      setRestored(null);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      ws.refreshSessions();
    }
  }

  async function declineRestored() {
    if (!restored) return;
    setBusy(true);
    try {
      await copilotkit.runAgent({ agent, resume: [{ interruptId: restored.id, status: 'cancelled' }] });
      setRestored(null);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      ws.refreshSessions();
    }
  }

  const liveInterrupt = useInterrupt({
    agentId: RUNTIME_AGENT_ID,
    renderInChat: false,
    render: ({ interrupt, interrupts, resolve, cancel }) => {
      const target = interrupt ?? interrupts[0];
      return (
        <InterruptCard
          auth={target?.reason === AUTH_REQUIRED}
          question={target?.message ?? 'The agent is waiting for your answer to continue.'}
          onAnswer={(text) => {
            // The resume payload is what the BFF reads; the local bubble only
            // keeps the answer visible in the transcript.
            agent.addMessage({ id: crypto.randomUUID(), role: 'user', content: text });
            setRestored(null);
            void resolve(text);
          }}
          onCancel={() => {
            void cancel();
          }}
        />
      );
    },
  });

  const running = agent.isRunning || busy;

  // Queue tail: mark the run's start for the strip's timer, and when a run
  // ends, the first waiting prompt travels as the next one. A run that ends
  // paused on a question does not auto-send — the answer belongs to the
  // interrupt, not the backlog.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (running && !wasRunning.current) setRunStartedAt(Date.now());
    const finished = wasRunning.current && !running;
    wasRunning.current = running;
    if (!finished || liveInterrupt || restored) return;
    const next = takeNext();
    if (next) void send(next.text);
  });

  const modelOption = ws.models.find((m) => m.id === ws.model);
  // A live interrupt wins over a restored one: after an answer resumes the run,
  // the journal read is stale and the hook is the fresh source.
  const interruptSlot =
    liveInterrupt ??
    (restored && !running ? (
      <InterruptCard
        auth={restored.reason === AUTH_REQUIRED}
        question={restored.message ?? 'The agent is waiting for your answer to continue.'}
        onAnswer={(text) => {
          void answerRestored(text);
        }}
        onCancel={() => {
          void declineRestored();
        }}
      />
    ) : null);

  return (
    <div className="h-full min-h-0 flex flex-col">
      <MessageList
        messages={agent.messages}
        running={running}
        store={store}
        seeding={seeding || !isReady}
        errorText={errorText}
        queue={<QueueStrip running={running} startedAt={runStartedAt} queued={queue} />}
        interrupts={interruptSlot}
      />
      <Composer
        disabled={!isReady || seeding}
        running={running}
        blocked={ws.readyState.state === 'blocked'}
        blockedDetail={ws.readyState.detail}
        capabilities={ws.capabilities}
        allowQueue={allowQueue}
        onToggleAllowQueue={toggleAllowQueue}
        model={modelOption?.label ?? ws.model}
        contextWindow={modelOption?.contextWindow}
        usage={store.lastRun}
        forkSeed={ws.forkSeed}
        runtimeUrl={copilotRuntimeUrl(ws.org.id, ws.projectId)}
        transcriptionEnabled={copilotkit.audioFileTranscriptionEnabled}
        onSend={(text, attachments) => {
          void send(text, attachments);
        }}
        onQueue={enqueue}
        onStop={() => copilotkit.stopAgent({ agent })}
      />
    </div>
  );
}

// Text alone travels as a plain string; with attachments the message carries
// AG-UI input parts — the exact shape runinput.ts turns into A2A file parts
// (source.type 'data' with base64, or 'url'; metadata.filename names the file).
type UserContent = Extract<UserMessage, { role: 'user' }>['content'];

function userContent(text: string, attachments: readonly Attachment[]): UserContent {
  if (attachments.length === 0) return text;
  const parts: Exclude<UserContent, string> = [];
  if (text !== '') parts.push({ type: 'text', text });
  for (const att of attachments) {
    parts.push({
      type: att.type,
      source: att.source,
      metadata: { ...(att.filename ? { filename: att.filename } : {}), ...att.metadata },
    });
  }
  return parts;
}

// Journal lines → AG-UI messages. A done tool call gets a synthetic empty tool
// message so the accordion reads "Returned" instead of "Running"; the journal
// kept no argument text, so the sketch stays empty.
function toTranscriptMessages(history: ThreadMessage[]): Message[] {
  const out: Message[] = [];
  for (const line of history) {
    if (line.role === 'user') {
      const files = line.attachments ?? [];
      out.push(
        files.length === 0
          ? { id: line.id, role: 'user', content: line.content }
          : {
              id: line.id,
              role: 'user',
              // Display-only chips: the journal kept names and types, not bytes,
              // and a replayed message never travels back to the BFF as a live
              // attachment — the next send replaces it.
              content: [
                ...(line.content ? [{ type: 'text' as const, text: line.content }] : []),
                ...files.map((file) => ({
                  type: file.mimeType?.startsWith('image/') ? ('image' as const) : ('document' as const),
                  source: {
                    type: 'data' as const,
                    value: '',
                    mimeType: file.mimeType ?? 'application/octet-stream',
                  },
                  metadata: { filename: file.name ?? 'file' },
                })),
              ],
            },
      );
      continue;
    }
    const calls = line.toolCalls ?? [];
    out.push({
      id: line.id,
      role: 'assistant',
      ...(line.content ? { content: line.content } : {}),
      ...(calls.length > 0
        ? {
            toolCalls: calls.map((call) => ({
              id: call.id,
              type: 'function' as const,
              function: { name: call.name, arguments: '' },
            })),
          }
        : {}),
    });
    for (const call of calls) {
      if (call.done) out.push({ id: `${line.id}-tool-${call.id}`, role: 'tool', toolCallId: call.id, content: '' });
    }
  }
  return out;
}

function InterruptCard({
  auth,
  question,
  onAnswer,
  onCancel,
}: {
  auth: boolean;
  question: string;
  onAnswer: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState('');
  return (
    <div className="rounded-lg border border-warning/50 bg-warning-container/20 dark:bg-warning-container/30 px-gutter-md py-gutter-md flex flex-col gap-gutter-sm">
      <div className="flex items-center gap-gutter-sm font-label text-label-lg text-on-surface">
        <span className="material-symbols-outlined text-body-md text-warning" aria-hidden="true">
          {auth ? 'lock' : 'help'}
        </span>
        {auth ? 'Authentication required' : 'The agent is waiting for your answer'}
      </div>
      <p className="font-body text-body-sm text-on-surface whitespace-pre-wrap">{question}</p>
      <div className="flex flex-wrap items-center gap-gutter-sm">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && text.trim() !== '') onAnswer(text.trim());
          }}
          placeholder={auth ? 'Paste the confirmation and press Enter' : 'Type your answer'}
          className="flex-1 min-w-40 rounded bg-surface-container-lowest dark:bg-surface-container border border-outline-variant px-gutter-sm py-1 font-body text-body-sm text-on-surface placeholder:text-outline focus:outline-none focus:border-cobalt-accent/60"
        />
        <button
          type="button"
          disabled={text.trim() === ''}
          onClick={() => onAnswer(text.trim())}
          className="rounded px-gutter-md py-1 font-label text-label-lg bg-primary text-on-primary disabled:opacity-40 transition-opacity duration-state-change"
        >
          Answer
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded px-gutter-md py-1 font-label text-label-lg border border-outline-variant text-on-surface-variant hover:bg-surface-container transition-colors duration-state-change"
        >
          Cancel run
        </button>
      </div>
    </div>
  );
}
