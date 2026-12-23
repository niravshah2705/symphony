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
import { apiUrl, authHeaders, requestCredentials } from '../../transport';
import type { PendingInterrupt, ThreadMessage } from '../../types';
import { newUuid } from '../../agui/uuid';
import { useWorkspaceValue } from '../workspaceContext';
import { MessageList } from './MessageList';
import { A2uiSurfaces } from './A2uiSurfaces';
import { InterruptCard, approvalRequest, askRequest, type Answer } from './InterruptCard';
import { useCustomEvents } from './useCustomEvents';
import { Composer } from '../composer/Composer';
import { ContextPanel } from '../context/ContextPanel';
import { QueueStrip } from '../composer/QueueStrip';
import { useAllowQueue, usePromptQueue } from '../composer/usePromptQueue';

// Mirrors INTERRUPT_INPUT_REQUIRED / INTERRUPT_AUTH_REQUIRED in
// packages/shared/src/agui.ts — the reasons the encoder writes on RUN_FINISHED.
const AUTH_REQUIRED = 'auth-required';
const RUNTIME_AGENT_ID = 'fleet';

// One path for the provider and for anything outside it that must hit the same
// mount (the transcribe fetch), so the two can never drift. apiUrl() leaves the
// path relative in dev/kind and makes it absolute against the BFF when this SPA
// is served as static files from another origin.
function copilotRuntimeUrl(orgId: string, projectId: string): string {
  return apiUrl(`/api/copilotkit/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}`);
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
      credentials={requestCredentials()}
      // The AG-UI inspector docks itself against the DOCUMENT: it lazy-loads a ~1MB
      // bundle whose applyDockStyles writes document.body.style.marginLeft and
      // documentElement.style.overflowX. Inside the platform shell that would shove the
      // host's own chrome sideways, and nothing in the fleet app uses the inspector.
      enableInspector={false}
      // The mount reads the model from this header on every request it proxies,
      // so a run started by an interrupt resume carries the choice too. A builder
      // rather than a record because the provider keeps one stable wrapper and
      // invokes the LATEST prop per request — so this sees both a model switch
      // and a rotated token. It must never throw: a rejecting header source
      // aborts the request with header_resolution_failed.
      headers={async () => ({
        ...(model ? { 'x-fleet-model': model } : {}),
        ...(await authHeaders()),
      })}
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
  // A mount that never readies (an unreachable runtime, the /info hang) used to leave the
  // transcript in its skeleton forever — blank with no explanation. Name it instead.
  const [runtimeDown, setRuntimeDown] = useState(false);
  useEffect(() => {
    if (isReady) {
      setRuntimeDown(false);
      return;
    }
    const timer = setTimeout(() => setRuntimeDown(true), 10_000);
    return () => clearTimeout(timer);
  }, [isReady]);
  const [errorText, setErrorText] = useState('');
  const [restored, setRestored] = useState<PendingInterrupt | null>(null);
  // The journal lines for this thread, held until a run begins: see the seed effect.
  const seed = useRef<Message[] | null>(null);
  // True once a run of this mount owns the transcript. From then on the journal is history the
  // page already has, and replaying it would delete the streaming answer it produced.
  const owned = useRef(false);
  const [busy, setBusy] = useState(false);
  const { queue, enqueue, takeNext, restore } = usePromptQueue();
  const { allowQueue, toggle: toggleAllowQueue } = useAllowQueue();
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  // Surface cards answered on this mount, keyed by tool-call id: an unanswered
  // card holds the decision, so the parked-turn collapse stands down for it.
  const [answeredSurfaces, setAnsweredSurfaces] = useState<Record<string, boolean>>({});

  // Resume: a thread opened after its stream closed gets its transcript back,
  // rebuilt from kagent's task journal (the run endpoint keeps no copy), plus
  // any question the run paused on. The composer stays disabled until this has
  // settled so a first message cannot race the seeded history. The lines are kept in a ref
  // because binding the thread erases them a second later — see the subscription below.
  useEffect(() => {
    if (!isReady || !ws.started || owned.current) return;
    let cancelled = false;
    setSeeding(true);
    void (async () => {
      try {
        const transcript = await api.threadMessages(ws.org.id, ws.projectId, ws.threadId);
        if (cancelled || owned.current) return;
        const lines = toTranscriptMessages(transcript.messages);
        // Arm the erase-guard even when the journal came back empty: connectAgent's
        // setMessages([]) lands whenever it likes, and an unarmed guard is how a
        // resumed conversation renders blank after its transcript was applied.
        seed.current = lines;
        if (lines.length > 0) {
          const firstPrompt = transcript.messages.find((m) => m.role === 'user')?.content;
          if (firstPrompt) ws.noteThreadDescription(firstPrompt);
          agent.setMessages(lines);
        }
        if (!transcript.journalAvailable) {
          setErrorText('This conversation has no journalled turns on the server — it cannot be replayed here.');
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
  //
  // The messages clause is what makes a reopened conversation visible. Binding a thread whose id
  // the runtime has not seen in this session runs `setMessages([])` (CopilotKit's `connectAgent`,
  // fresh-restore branch) and that await settles whenever it likes — including after the journal
  // read above has already written the transcript. The page then shows a conversation that is
  // open, resumed and empty. Until a run takes the transcript over, an empty message list is
  // always wrong for a started thread, so put the journal back.
  useEffect(() => {
    if (!isReady) return;
    const sub = agent.subscribe({
      onRunInitialized: () => {
        // Only a run this page started retires the journal. connectAgent's fresh-restore
        // branch also initializes a run, and disarming on that unguards the erase below.
        if (owned.current) seed.current = null;
      },
      onMessagesChanged: ({ messages }) => {
        if (messages.length === 0 && seed.current) agent.setMessages(seed.current);
      },
      onRunFinalized: () => ws.refreshSessions(),
      // The code is what separates the two kinds of failure a person can act on: a conflict means
      // the session still holds a turn (cancel it, then send), anything else is the run's own
      // error. The message alone reads the same either way.
      onRunErrorEvent: ({ event }) =>
        setErrorText([event.message || 'The run failed.', event.code ? `(code: ${event.code})` : ''].filter(Boolean).join(' ')),
    });
    return () => sub.unsubscribe();
  }, [agent, isReady, ws]);

  // Returns '' when the run reached its end, otherwise the line explaining why it did not. The
  // queue tail needs that answer: a prompt that was taken out of the backlog to run and never
  // started has to go back, or the queue has eaten a message.
  async function send(text: string, attachments: Attachment[] = []): Promise<string> {
    setErrorText('');
    setRestored(null);
    owned.current = true;
    ws.noteThreadDescription(text);
    agent.addMessage({ id: newUuid(), role: 'user', content: userContent(text, attachments) });
    ws.noteRunStart();
    setBusy(true);
    let failure = '';
    try {
      await copilotkit.runAgent({ agent });
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      setErrorText(failure);
    } finally {
      setBusy(false);
      ws.refreshSessions();
    }
    return failure;
  }

  // A parked turn answers through its card, and the executor refuses a second turn while one is
  // waiting (go/harness/qoder: a parked CLI holds the process). So text typed into the composer
  // mid-park waits in the backlog and travels as the run after the answer, rather than being sent
  // at a mount that cannot start it and losing the message.
  function submit(text: string, attachments: Attachment[] = []) {
    if (restored || liveInterrupt) {
      enqueue(text, attachments);
      return;
    }
    void send(text, attachments);
  }

  // The answer to a question restored after a reload: the same resume contract
  // the live useInterrupt resolve path sends, built by hand.
  async function answerRestored(answer: Answer) {
    if (!restored) return;
    setErrorText('');
    agent.addMessage({ id: newUuid(), role: 'user', content: answer.text });
    setBusy(true);
    try {
      await copilotkit.runAgent({ agent, resume: [{ interruptId: restored.id, status: 'resolved', payload: answer.payload }] });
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

  // A resume that the runtime refuses — an expired pause, a session still holding the previous
  // turn — leaves the task parked. Swallowing that rejection would drop the only card that can
  // answer it, so the failure goes to the error line and the card comes back from the server's
  // own pending read, answerable again.
  async function anchorAfter(outcome: Promise<unknown>) {
    try {
      await outcome;
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
      try {
        const pending = await api.pendingInterrupt(ws.org.id, ws.projectId, ws.threadId);
        setRestored(pending.interrupt);
      } catch {
        /* the pending read is the retry path, not the failure being reported */
      }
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
          ask={askRequest(hitlOf(target?.metadata))}
          approval={approvalRequest(hitlOf(target?.metadata))}
          interruptId={target?.id}
          expiresAt={target?.expiresAt}
          onAnswer={(answer) => {
            // The resume payload is what the BFF reads; the local bubble only
            // keeps the answer visible in the transcript.
            agent.addMessage({ id: newUuid(), role: 'user', content: answer.text });
            setRestored(null);
            void anchorAfter(resolve(answer.payload));
          }}
          onCancel={() => {
            void anchorAfter(cancel());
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
    if (!next) return;
    void send(next.text, next.attachments).then((failure) => {
      // The prompt leaves the backlog to run, so a run that never started has to put it back —
      // otherwise the queue silently deletes the message it failed to send.
      if (failure !== '') restore(next);
    });
  });

  const modelOption = ws.models.find((m) => m.id === ws.model);
  const openSurface = store.a2ui.some((entry) => !answeredSurfaces[entry.toolCallId]);
  // A live interrupt wins over a restored one: after an answer resumes the run,
  // the journal read is stale and the hook is the fresh source.
  const interruptSlot =
    liveInterrupt ??
    (restored && !running ? (
      <InterruptCard
        auth={restored.reason === AUTH_REQUIRED}
        question={restored.message ?? 'The agent is waiting for your answer to continue.'}
        ask={askRequest(restored.metadata?.hitl)}
        approval={approvalRequest(restored.metadata?.hitl)}
        interruptId={restored.id}
        expiresAt={restored.expiresAt}
        onAnswer={(answer) => {
          void answerRestored(answer);
        }}
        onCancel={() => {
          void declineRestored();
        }}
      />
    ) : null);

  return (
    // The transcript column and the Context Inspector share this box, and the rail is an overlay below
    // lg rather than a fixed sheet: inside the platform shell the mount sits in a shadow root, where
    // `position: fixed` escapes the box it was asked to stay in and covers the host's own chrome.
    <div className="relative h-full min-h-0 flex">
      <div className="flex-1 min-w-0 h-full min-h-0 flex flex-col">
        <MessageList
          messages={agent.messages}
          running={running}
          store={store}
          seeding={(seeding || !isReady) && !runtimeDown}
          errorText={errorText || (runtimeDown ? 'The agent runtime is not responding. Check the control plane, then reload this page.' : '')}
          agentLabel={modelOption?.label ?? ws.model}
          queue={<QueueStrip running={running} startedAt={runStartedAt} queued={queue} />}
          interrupts={interruptSlot}
          a2ui={
            <A2uiSurfaces
              store={store}
              onAction={submit}
              onAnswered={(toolCallId) => setAnsweredSurfaces((prev) => (prev[toolCallId] ? prev : { ...prev, [toolCallId]: true }))}
            />
          }
          surfaceOpen={openSurface}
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
          onSend={submit}
          onQueue={enqueue}
          onStop={() => copilotkit.stopAgent({ agent })}
        />
      </div>
      {ws.contextOpen ? (
        <div className="absolute inset-y-0 right-0 z-20 w-[min(360px,90%)] lg:static lg:w-[var(--container-inspector)] lg:shrink-0">
          <ContextPanel
            orgId={ws.org.id}
            projectId={ws.projectId}
            threadId={ws.threadId}
            started={ws.started}
            running={running}
            onClose={ws.toggleContext}
          />
        </div>
      ) : null}
    </div>
  );
}

// An AG-UI Interrupt carries the harness's typed payload on `metadata` and nowhere else, and
// its type is opaque JSON, so the one read of it is here: the same `hitl` key the restored
// card reads off PendingInterrupt.metadata.
function hitlOf(metadata: unknown): Record<string, unknown> | undefined {
  return (metadata as { hitl?: Record<string, unknown> } | undefined)?.hitl;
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

// Journal lines → AG-UI messages. The server's replay carries each tool call's
// arguments and result, so the accordion reads the same turn it streamed; a done
// call gets a synthetic tool message so it settles on "Returned", not "Running".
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
              function: { name: call.name, arguments: call.args ?? '' },
            })),
          }
        : {}),
    });
    for (const call of calls) {
      if (call.done) out.push({ id: `${line.id}-tool-${call.id}`, role: 'tool', toolCallId: call.id, content: call.result ?? '' });
    }
  }
  return out;
}
