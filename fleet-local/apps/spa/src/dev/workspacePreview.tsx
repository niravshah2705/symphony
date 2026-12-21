// Dev-only harness: mounts the real workspace shell and the real chat surface
// over fixture responses, so the CopilotKit screens can be opened, themed and
// screenshotted without a BFF, a cluster, or a live run.
//
//   /dev/workspace-preview.html?state=full|running|empty|loading|error|conflict|interrupt|approval|restored|blocked|catan&theme=light|dark
//
// `restored` is the reload of a conversation that ended paused on a question: the journal
// replay plus the pending card, which is the state a blank transcript shows up in. `approval` is
// the same card for a call the harness will not make without a person: decide every call, continue.
//
// `fetch` is stubbed below the same /api paths src/api.ts calls, so useWorkspace
// runs its real state machine; only the wire is fake. The chat body is the
// production MessageList/Composer pair driven by fixture props (the live agent
// binding needs the AG-UI runtime, which a fixture cannot answer).

import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Message } from '@ag-ui/client';
import type { ModelOption, Org, Project, Session, ThreadMessage, WorkspaceCapabilities } from '../types';
import type { FleetEventStore } from '../copilot/chat/useCustomEvents';
import { Workspace } from '../copilot/Workspace';
import { MessageList } from '../copilot/chat/MessageList';
import { A2uiSurfaces } from '../copilot/chat/A2uiSurfaces';
import { InterruptCard, approvalRequest, askRequest } from '../copilot/chat/InterruptCard';
import { Composer } from '../copilot/composer/Composer';
import { QueueStrip } from '../copilot/composer/QueueStrip';
import '../theme/tokens.css';
import '../styles.css';

const params = new URLSearchParams(location.search);
const state = params.get('state') ?? 'full';

const ORG: Org = {
  id: 'acme',
  slug: '9f2c1a44',
  name: 'Acme Robotics',
  status: state === 'blocked' ? 'offboarding' : 'active',
  dedicated_pool: false,
  agent_ids: [],
  onboard_config: {},
  role: 'owner',
  mode: 'shared',
};

const PROJECTS: Project[] = [
  { id: 'firmware', org_id: 'acme', slug: 'firmware', name: 'pick-arm-firmware', agent_name: 'planner-coder', agent_namespace: 'acme' },
  { id: 'console', org_id: 'acme', slug: 'console', name: 'fleet-console', agent_name: null, agent_namespace: null },
];

const MODELS: ModelOption[] = [
  { id: 'claude-sonnet-4.5', label: 'Claude Sonnet 4.5', model: 'anthropic/claude-sonnet-4.5', default: true, hitl: 'durable', contextWindow: 200000 },
  { id: 'gpt-5.2', label: 'GPT-5.2', model: 'openai/gpt-5.2', default: false, hitl: 'live', contextWindow: 400000 },
  { id: 'gemini-3-pro', label: 'Gemini 3 Pro', model: 'google/gemini-3-pro', default: false, contextWindow: 1000000 },
];

function session(id: string, thread: string | null, status: string, outcome: Session['outcome'], minutes: number, model: string): Session {
  const started = new Date(Date.now() - minutes * 60000).toISOString();
  return {
    id,
    org_id: 'acme',
    project_id: 'firmware',
    user_id: 'nirav',
    agent_name: 'planner-coder',
    agent_namespace: 'acme',
    model,
    kagent_session_id: `ks_${id}`,
    kagent_task_id: `kt_${id}`,
    thread_id: thread,
    status,
    tier: 'standard',
    started_at: started,
    ended_at: status === 'closed' ? new Date(Date.now() - (minutes - 4) * 60000).toISOString() : null,
    duration_seconds: status === 'closed' ? 240 : null,
    metered_at: null,
    outcome,
    close_reason: outcome === 'failed' ? 'upstream 503 from the model gateway' : null,
    meter_seconds: null,
    billed_seconds: null,
    awaiting_since: null,
    turn: 3,
    metered_seconds: null,
    metered_outcome: null,
  };
}

const SESSIONS: Session[] = [
  session('s-1', 'thread-9f2c1a44', 'closed', 'completed', 12, 'claude-sonnet-4.5'),
  session('s-2', 'thread-41be0d77', 'open', 'awaiting_input', 340, 'gpt-5.2'),
  session('s-3', 'thread-77c4a2b1', 'closed', 'failed', 1900, 'claude-sonnet-4.5'),
  session('s-4', null, 'closed', 'completed', 4300, 'gemini-3-pro'),
];

const CAPABILITIES: WorkspaceCapabilities = {
  skills: [
    { name: 'adlc-plan', description: 'Turn a Linear issue into an implementation plan' },
    { name: 'code-review', description: 'Read the diff, name the risk' },
    { name: 'test-authoring', description: 'Cover the changed branch' },
    { name: 'release-notes', description: 'Summarise merged work' },
    { name: 'incident-triage', description: 'Bisect a failing run' },
  ],
  plugins: [
    { name: 'linear', description: 'Issues, projects, cycles' },
    { name: 'github', description: 'Repos, pull requests, checks' },
  ],
  mcpServers: [
    { name: 'github', description: 'repos, pulls, checks' },
    { name: 'linear', description: 'issues and projects' },
    { name: 'sentry', description: 'issues and releases' },
  ],
  counts: { skills: 58, plugins: 4, mcpServers: 3 },
};

// A fixture transcript in the shape the harness writes: a user turn, a reasoning
// message, the tool calls with their results, then the answer.
const TRANSCRIPT: Message[] = [
  {
    id: 'm-1',
    role: 'user',
    content: 'The gripper calibration job dies on the second attempt. Find where the retry loop loses the torque limit and fix it.',
  },
  { id: 'm-2', role: 'reasoning', content: 'Two failures in a row points at state that is not re-read between attempts. Start with the retry wrapper in calibrate.rs, then check what the torque limit is bound to.' },
  {
    id: 'm-3',
    role: 'assistant',
    toolCalls: [
      { id: 'c-1', type: 'function', function: { name: 'grep', arguments: '{"path":"src/control/calibrate.rs","pattern":"torque_limit"}' } },
      { id: 'c-2', type: 'function', function: { name: 'read', arguments: '{"path":"src/control/retry.rs","offset":120,"limit":60}' } },
    ],
  },
  { id: 'c-1', role: 'tool', toolCallId: 'c-1', content: 'src/control/calibrate.rs:88: let limit = cfg.torque_limit;\nsrc/control/calibrate.rs:141: apply(limit * gain)\nsrc/control/retry.rs:12: let limit = ctx.torque_limit;' },
  { id: 'c-2', role: 'tool', toolCallId: 'c-2', content: 'RetryLoop::new borrows cfg once, before the loop, so the second attempt keeps the calibration values read for the first. 458 lines.' },
  {
    id: 'm-4',
    role: 'assistant',
    toolCalls: [{ id: 'c-3', type: 'function', function: { name: 'edit', arguments: '{"path":"src/control/retry.rs","replace":"cfg.clone()"}' } }],
  },
  { id: 'c-3', role: 'tool', toolCallId: 'c-3', content: '{"approved":true,"lines":6}' },
  {
    id: 'm-5',
    role: 'assistant',
    content: 'The retry loop captured the calibration config before the first attempt, so the second attempt applied a torque limit that was two cycles stale.\n\nsrc/control/retry.rs now re-clones the config on every attempt, and the limit is read inside the loop. Six lines changed, no public signature moved.\n\nRun the calibration bench against the arm before this merges; the failure only appeared on the second attempt, and the bench is the only place that sequence is exercised.',
  },
] as unknown as Message[];

const STREAMING_TRANSCRIPT: Message[] = [
  TRANSCRIPT[0],
  { id: 'r-2', role: 'reasoning', content: 'Re-reading the trace: the second attempt enters apply() with the limit from the first cycle.' },
  {
    id: 'a-2',
    role: 'assistant',
    toolCalls: [
      { id: 'c-1', type: 'function', function: { name: 'grep', arguments: '{"path":"src/control/calibrate.rs","pattern":"torque_limit"}' } },
      { id: 'c-2', type: 'function', function: { name: 'read', arguments: '{"path":"src/control/retry.rs","offset":120,"limit":60}' } },
      { id: 'c-4', type: 'function', function: { name: 'bash', arguments: '{"command":"cargo test calibration -- --nocapture"}' } },
    ],
  },
  { id: 'c-1', role: 'tool', toolCallId: 'c-1', content: 'src/control/calibrate.rs:88: let limit = cfg.torque_limit;\nsrc/control/calibrate.rs:141: apply(limit * gain)\nsrc/control/retry.rs:12: let limit = ctx.torque_limit;' },
  { id: 'c-2', role: 'tool', toolCallId: 'c-2', content: 'RetryLoop::new borrows cfg once, before the loop, so the second attempt keeps the values read for the first.' },
] as unknown as Message[];

const RUNNING_TRANSCRIPT: Message[] = [TRANSCRIPT[0], { id: 'r-0', role: 'reasoning', content: 'Two failures in a row points at state that is not re-read between attempts.' }] as unknown as Message[];

const STORE: FleetEventStore = {
  files: [{ name: 'src/control/retry.rs', mimeType: 'text/plain' }, { name: 'calibration-1732.diff', mimeType: 'text/plain' }],
  sources: [
    { url: 'https://github.com/example/pick-arm/pull/214', title: 'pick-arm#214: re-read the calibration config' },
    { url: 'https://linear.app/example/issues/ARM-418' },
  ],
  usage: { inputTokens: 31000, outputTokens: 2400, totalTokens: 33400 },
  lastRun: { inputTokens: 1731, outputTokens: 105, totalTokens: 1836 },
  thinkingSeconds: { 'm-2': 4, 'r-2': 11, 'r-0': 2 },
  a2ui: [],
};

const EMPTY_STORE: FleetEventStore = { files: [], sources: [], a2ui: [], usage: null, lastRun: null, thinkingSeconds: {} };

// A paused ask exactly as the harness declares it (go/api/a2a/hitl.go AskUserRequest), routed
// through the card's own parser: the fixture must be the wire shape, or a preview would render
// a form the real interrupt never produces.
const ASK_WIRE = {
  type: 'ask_user_request',
  id: 'toolu_ask_1',
  questions: [
    { question: 'Push the branch and open the pull request, or stop after the commit?', choices: ['Push and open the PR', 'Commit only'], multiple: false },
    { question: 'Which checks must pass before it merges?', choices: ['unit', 'calibration bench', 'lint'], multiple: true },
  ],
  hint: 'I can finish this two ways, and the difference is a push someone else has to review.',
};
const ASK = askRequest(ASK_WIRE);

// A paused tool approval in the same wire shape (go/api/a2a/hitl.go HITLTool): the decision is keyed
// by the tool call id, so a fixture that left it out would render a card the harness cannot answer.
const APPROVAL_WIRE = {
  type: 'tool_approval_request',
  hint: 'This one writes outside the sandbox, so it stops until you say so.',
  tools: [
    { id: 'toolu_ap_1', call_id: 'call_ap_1', name: 'Bash', args: { command: 'git push origin feat/gripper-calibration' } },
    { id: 'toolu_ap_2', call_id: 'call_ap_2', name: 'Bash', args: { command: 'gh pr create --base main --fill' } },
  ],
};
const APPROVAL = approvalRequest(APPROVAL_WIRE);

// The journal lines a reload replays (apps/control-plane/src/agui/history.ts): the same
// conversation above, with the tool arguments dropped — which is what makes the restored
// transcript a different render from the live one.
const JOURNAL: ThreadMessage[] = [
  { id: 'm-1', role: 'user', content: 'The gripper calibration job dies on the second attempt. Find where the retry loop loses the torque limit and fix it.' },
  { id: 'm-2', role: 'assistant', content: '', toolCalls: [{ id: 'c-1', name: 'grep', done: true }, { id: 'c-2', name: 'read', done: true }] },
  { id: 'm-3', role: 'assistant', content: 'The retry loop captured the calibration config before the first attempt, so the second attempt applied a torque limit that was two cycles stale.', toolCalls: [{ id: 'c-3', name: 'edit', done: true }] },
];

// The BFF's shape, path by path. Ends-with matching so /models never answers a
// /projects request: both paths end in the same segment.
function fixtureFor(url: string): unknown | undefined {
  const path = new URL(url, location.origin).pathname;
  if (path.endsWith('/api/me')) return { user: { id: 'nirav', email: 'nirav@archagentix.com', name: 'Nirav Shah' }, orgs: [ORG] };
  if (path.endsWith('/models')) return { models: MODELS };
  if (path.endsWith('/capabilities')) return CAPABILITIES;
  // A reload of a paused conversation: the journal replay plus the pending card it paused on.
  // Any other state has nothing to restore, and an empty transcript is the honest fixture for it.
  if (path.endsWith('/messages')) {
    return state === 'restored' ? { messages: JOURNAL, journalAvailable: true } : { messages: [], journalAvailable: true };
  }
  if (path.endsWith('/interrupt')) {
    return state === 'restored'
      ? { interrupt: { id: 'task-9f2c', reason: 'input-required', message: 'The agent is waiting for your answer to continue.', metadata: { hitl: ASK_WIRE } } }
      : { interrupt: null };
  }
  if (path.endsWith('/sessions')) return { sessions: SESSIONS };
  if (path.endsWith('/projects')) return { projects: PROJECTS };
  return undefined;
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const body = fixtureFor(url);
  if (body !== undefined) {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify({ error: 'fixture has no route for this path' }), { status: 404 });
}) as typeof fetch;

const CHOSEN = MODELS[0]!;

// The tenant-qoder catan turn, in the shapes the wire actually carries: the assistant called the
// a2ui-tools MCP surface (so its row must never reach the ledger), the BFF re-spoke the surface as
// fleet.dev/a2ui, and the run parked on the harness's ask_user_request. The browser test drives
// this state and reads the answers back off window, which is the only way to prove the card's
// output contract — [a2ui-action] text and an ask_user_response payload — without a cluster.
const CATAN_ARGS = {
  prompt: 'How should the Catan board be laid out?',
  options: [
    { id: 'classic', label: 'Classic 19-hex', description: 'Fixed resource ring, textbook start' },
    { id: 'random', label: 'Randomized', description: 'Shuffled hexes each game' },
  ],
  allow_multiple: false,
};

const CATAN_TRANSCRIPT: Message[] = [
  { id: 'catan-u', role: 'user', content: 'Build me a Catan application: a hex board, resource rolls, and the robber.' },
  {
    id: 'catan-a',
    role: 'assistant',
    content: 'The layout decides the tiles module, so I am asking before I write it.',
    toolCalls: [
      { id: 'catan-tool', type: 'function', function: { name: 'mcp__a2ui-tools__render_choices', arguments: JSON.stringify(CATAN_ARGS) } },
      { id: 'catan-read', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } },
    ],
  },
  { id: 'catan-tool', role: 'tool', toolCallId: 'catan-tool', content: 'Rendered a choice card for the board layout.' },
  { id: 'catan-read', role: 'tool', toolCallId: 'catan-read', content: '# Catan\nBrowser scaffold.' },
] as unknown as Message[];

const CATAN_ASK_WIRE = {
  type: 'ask_user_request',
  id: 'toolu_ask_catan',
  questions: [{ question: 'How should the Catan board be laid out?', choices: ['Classic 19-hex', 'Randomized'], multiple: false }],
  hint: 'The layout decides the rest of the code, so I stopped before writing it.',
};

const CATAN_STORE: FleetEventStore = {
  ...EMPTY_STORE,
  a2ui: [{ toolCallId: 'catan-tool', value: { toolCallId: 'catan-tool', toolName: 'render_choices', args: CATAN_ARGS } }],
};

interface PreviewRecording {
  answers: { text: string; payload: unknown }[];
  actions: string[];
}

declare global {
  interface Window {
    __fleetPreview?: PreviewRecording;
  }
}

const recording: PreviewRecording = (globalThis.window.__fleetPreview ??= { answers: [], actions: [] });

function CatanChat() {
  // The same two pieces of state FleetChat holds: which surface cards are answered, and whether
  // the park has been answered yet — an unanswered card holds the decision, so the parked-turn
  // collapse stands down for it.
  const [answered, setAnswered] = useState<Record<string, boolean>>({});
  const [parked, setParked] = useState(true);
  const openSurface = CATAN_STORE.a2ui.some((entry) => !answered[entry.toolCallId]);
  return (
    <div className="h-full min-h-0 flex flex-col">
      <MessageList
        messages={CATAN_TRANSCRIPT}
        running={false}
        store={CATAN_STORE}
        seeding={false}
        errorText=""
        agentLabel="qoder · agent-qoder-a2ui-worker-1e4d68f4"
        queue={<QueueStrip running={false} startedAt={null} queued={[]} />}
        a2ui={
          <A2uiSurfaces
            store={CATAN_STORE}
            onAction={(text) => recording.actions.push(text)}
            onAnswered={(toolCallId) => setAnswered((prev) => ({ ...prev, [toolCallId]: true }))}
          />
        }
        surfaceOpen={openSurface}
        interrupts={
          parked ? (
            <InterruptCard
              auth={false}
              question={CATAN_ASK_WIRE.hint}
              ask={askRequest(CATAN_ASK_WIRE)}
              approval={null}
              interruptId="task-catan"
              onAnswer={(answer) => {
                recording.answers.push(answer);
                setParked(false);
              }}
              onCancel={() => setParked(false)}
            />
          ) : null
        }
      />
    </div>
  );
}

function PreviewChat() {
  const running = state === 'running';
  const seeding = state === 'loading';
  const paused = state === 'interrupt' || state === 'restored';
  const approving = state === 'approval';
  const messages = running ? STREAMING_TRANSCRIPT : state === 'empty' || seeding ? [] : TRANSCRIPT;
  const errorText =
    state === 'error'
      ? 'The run failed: the model gateway returned 503 for gpt-5.2. Nothing was written to the repository; try again in a minute.'
      : state === 'conflict'
        ? 'resource conflict: session has an active task — the previous turn is still running for this conversation. Stop or cancel it, then send your message again. (code: failed)'
        : '';
  const startedAt = running ? Date.now() - 42000 : null;

  return (
    <div className="h-full min-h-0 flex flex-col">
      <MessageList
        messages={messages}
        running={running}
        store={running || state === 'empty' || seeding ? EMPTY_STORE : STORE}
        seeding={seeding}
        errorText={errorText}
        agentLabel={CHOSEN.label}
        queue={<QueueStrip running={running} startedAt={startedAt} queued={running ? [{ id: 'q1', text: '/review the diff for risks', attachments: [] }] : []} />}
        a2ui={null}
        surfaceOpen={false}
        interrupts={
          paused || approving ? (
            <InterruptCard
              auth={false}
              question={approving ? APPROVAL_WIRE.hint : state === 'restored' ? 'The agent is waiting for your answer to continue.' : ASK_WIRE.hint}
              ask={approving ? null : ASK}
              approval={approving ? APPROVAL : null}
              onAnswer={() => undefined}
              onCancel={() => undefined}
            />
          ) : null
        }
      />
      <Composer
        disabled={seeding}
        running={running}
        blocked={state === 'blocked'}
        blockedDetail="Organisation is offboarding, so agent calls are off."
        capabilities={CAPABILITIES}
        allowQueue
        onToggleAllowQueue={() => undefined}
        model={CHOSEN.label}
        contextWindow={CHOSEN.contextWindow}
        usage={STORE.lastRun}
        forkSeed={undefined}
        runtimeUrl="/api/copilotkit/orgs/acme/projects/firmware"
        transcriptionEnabled
        onSend={() => undefined}
        onQueue={() => undefined}
        onStop={() => undefined}
      />
    </div>
  );
}

function Preview() {
  return (
    <Workspace
      org={ORG}
      orgs={[ORG, { ...ORG, id: 'northstar', slug: 'b7d1', name: 'Northstar Labs' }]}
      onSelectOrg={() => undefined}
      user="nirav@archagentix.com"
      userId="preview-user"
      onSignIn={() => undefined}
      onSignOut={() => undefined}
      destinations={[
        { id: 'onboard', label: 'Onboarding' },
        { id: 'costs', label: 'Costs' },
        { id: 'credentials', label: 'Credentials' },
        { id: 'offboard', label: 'Offboarding' },
      ]}
      activeDestination="chat"
      onSelectDestination={() => undefined}
    >
      {state === 'catan' ? <CatanChat /> : <PreviewChat />}
    </Workspace>
  );
}

createRoot(document.getElementById('root')!).render(<Preview />);
