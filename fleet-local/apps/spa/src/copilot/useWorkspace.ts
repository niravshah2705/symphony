import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { ModelOption, Org, Project, Session, WorkspaceCapabilities } from '../types';
import { newThreadId } from '../agui/useFleetAgUi';
import { addBranch, buildTree, labelFromMessage, loadBranches, type Branch, type BranchNode } from '../assistant-ui/branches';

export type WorkspaceReady =
  | { state: 'ready'; detail: string }
  | { state: 'pending'; detail: string }
  | { state: 'blocked'; detail: string };

// What this browser last showed for one user's project: the thread handle to reopen on the
// initial load, plus a small description (the first prompt) so a restored page names its
// conversation. On this wire the browser names the conversation, so a page load that
// remembers nothing mints a fresh handle and opens a new chat: the conversation being read is
// left behind, its transcript never asked for — which is what a reload of a live run looks
// like to the person at the keyboard. Keyed per user, org and project because a thread
// belongs to one person's project agent — two people sharing a browser must not restore
// each other's conversation.
const THREAD_KEY_PREFIX = 'fleet.thread.';

interface StoredThread {
  threadId: string;
  description?: string;
}

function threadKey(userId: string | null, orgId: string, projectId: string): string {
  return `${THREAD_KEY_PREFIX}${userId ?? 'anon'}.${orgId}:${projectId}`;
}

function readThread(userId: string | null, orgId: string, projectId: string): StoredThread | null {
  try {
    const raw = globalThis.localStorage?.getItem(threadKey(userId, orgId, projectId))
      ?? globalThis.localStorage?.getItem(`${THREAD_KEY_PREFIX}${orgId}:${projectId}`); // pre-user scoping, one-time lift
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as Partial<StoredThread>;
      return typeof parsed.threadId === 'string' && parsed.threadId ? { threadId: parsed.threadId, description: parsed.description } : null;
    }
    return { threadId: raw };
  } catch {
    return null;
  }
}

function writeThread(userId: string | null, orgId: string, projectId: string, thread: StoredThread): void {
  try {
    globalThis.localStorage?.setItem(threadKey(userId, orgId, projectId), JSON.stringify(thread));
    globalThis.localStorage?.removeItem(`${THREAD_KEY_PREFIX}${orgId}:${projectId}`);
  } catch {
    // Private mode or a full disk costs reopen-on-reload only; the Sessions panel still
    // reaches every conversation, so nothing here is a place a conversation can be lost.
  }
}

// The workspace state machine, lifted out of Thread.tsx so the redesigned shell
// (header, rail, sub-header, and later the CopilotKit chat surface) reads the same
// facts instead of re-deriving them. The thread handle stays client-minted: on this
// wire the browser names the conversation and the BFF keys its session row on it.
//
// `pinned` is the exception, and it exists because a host that already owns a
// conversation — the platform's `#/agent/conv_…` — must not be shown a second one.
// Without it this hook does exactly what it was written for (restore what this browser
// last opened, else mint a fresh handle), which on that page means the conversation the
// person clicked is never asked for. The failure is the one the comment above
// THREAD_KEY_PREFIX describes, arriving from the other direction.
export interface WorkspacePin {
  /** The conversation to open. When set, localStorage is neither read nor written: an
   *  adopted handle would overwrite the host's conversation id with a fresh one. "New chat"
   *  still works — it mints a fleet handle that dies with this mount, because remembering it
   *  would point the host's next visit at a conversation its own URL does not name. */
  threadId?: string;
  /** The project to open. Honoured only when the org's own list contains it, so a stale
   *  host-side id degrades to the ready project instead of failing every read below it. */
  projectId?: string;
}

export function useWorkspace(org: Org, userId: string | null, pinned: WorkspacePin = {}) {
  const pinnedThread = (pinned.threadId ?? '').trim();
  const pinnedProject = (pinned.projectId ?? '').trim();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [models, setModels] = useState<ModelOption[]>([]);
  const [model, setModel] = useState('');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [threadId, setThreadId] = useState(() => pinnedThread || newThreadId());
  const [threadDescription, setThreadDescription] = useState('');
  const [runBegun, setRunBegun] = useState(false);
  const adopted = useRef(new Set<string>());
  const [branches, setBranches] = useState<Branch[]>([]);
  const [forkSeed, setForkSeed] = useState<string | undefined>();
  const [capabilities, setCapabilities] = useState<WorkspaceCapabilities | null>(null);
  const [error, setError] = useState('');
  // The Context Inspector rail. Not remembered across loads on purpose: it is a reading tool you open
  // against a conversation you are already in, and a rail that reappears for someone who closed it
  // takes width off the transcript on every reload until they find the control that turns it off.
  const [contextOpen, setContextOpen] = useState(false);
  const toggleContext = useCallback(() => setContextOpen((open) => !open), []);

  useEffect(() => {
    api
      .listProjects(org.id)
      .then(({ projects }) => {
        setProjects(projects);
        // A pinned project wins over the ready one only when the org actually has it: the
        // platform's project ids are its own namespace, so an unmatched pin is treated as no pin.
        const wanted = pinnedProject ? projects.find((p) => p.id === pinnedProject) : undefined;
        const ready = wanted ?? projects.find((p) => p.agent_name);
        setProjectId(ready?.id ?? projects[0]?.id ?? '');
      })
      .catch((err) => setError(String(err)));
  }, [org.id, pinnedProject]);

  const refreshSessions = useCallback(() => {
    if (!projectId) return;
    api
      .listSessions(org.id, projectId)
      .then(({ sessions }) => setSessions(sessions))
      .catch(() => undefined);
  }, [org.id, projectId]);

  useEffect(() => {
    if (!projectId) return;
    api
      .models(org.id, projectId)
      .then(({ models }) => {
        setModels(models);
        setModel((models.find((m) => m.default) ?? models[0])?.id ?? '');
      })
      .catch(() => setModels([]));
    refreshSessions();
    api.capabilities(org.id, projectId).then(setCapabilities).catch(() => setCapabilities(null));
  }, [org.id, projectId, refreshSessions]);

  useEffect(() => {
    if (projectId) setBranches(loadBranches(org.id, projectId));
  }, [org.id, projectId]);

  // The thread handle outlives the page: adopt the stored one once per user+project,
  // then keep it current. Both halves live in one effect because the write would otherwise land
  // with the fresh handle of this render, overwriting the value the read is about to restore —
  // hence a per-key adopted set rather than one remembered key, so a project that arrives after
  // the first effect run (or an org whose fetch order shifts) still adopts before it ever writes.
  useEffect(() => {
    if (!projectId) return;
    // Pinned: the host named this conversation, so this browser's memory of the last one is
    // not just unhelpful, it is wrong — adopting it would answer a different thread than the
    // page's URL, and writing it would leave the pinned handle unremembered for the next visit.
    if (pinnedThread) return;
    const key = `${userId ?? 'anon'}:${org.id}:${projectId}`;
    if (!adopted.current.has(key)) {
      adopted.current.add(key);
      const stored = readThread(userId, org.id, projectId);
      if (stored && stored.threadId !== threadId) {
        setThreadId(stored.threadId);
        setThreadDescription(stored.description ?? '');
        return;
      }
    }
    writeThread(userId, org.id, projectId, { threadId, description: threadDescription });
  }, [userId, org.id, projectId, threadId, threadDescription, pinnedThread]);

  function newChat() {
    setForkSeed(undefined);
    setThreadId(newThreadId());
    setThreadDescription('');
    setRunBegun(false);
  }

  // The one-line name for the stored thread, set when the conversation gets its first
  // prompt (or its first journalled user turn on a resume). First word wins: a reload
  // of a mid-conversation thread must not relabel it with a follow-up.
  const noteThreadDescription = useCallback((text: string) => {
    const label = labelFromMessage(text);
    if (label) setThreadDescription((d) => d || label);
  }, []);

  function fork(fromText: string) {
    const branch: Branch = { threadId: newThreadId(), parentThreadId: threadId, label: labelFromMessage(fromText), createdAt: Date.now() };
    setBranches(addBranch(org.id, projectId, branch));
    setForkSeed(fromText);
    setThreadId(branch.threadId);
    setThreadDescription(branch.label);
    setRunBegun(false);
  }

  function switchBranch(nextThreadId: string) {
    setForkSeed(undefined);
    setThreadId(nextThreadId);
    setThreadDescription('');
    const session = sessions.find((s) => s.thread_id === nextThreadId);
    if (session) {
      setRunBegun(true);
      if (session.model) setModel(session.model);
    }
  }

  function changeProject(next: string) {
    setProjectId(next);
    newChat();
  }

  function resume(session: Session) {
    if (!session.thread_id) return;
    setForkSeed(undefined);
    setThreadId(session.thread_id);
    setThreadDescription('');
    setRunBegun(true);
    setModel(session.model ?? model);
  }

  const noteRunStart = useCallback(() => setRunBegun(true), []);

  const project = projects.find((p) => p.id === projectId);
  const active = sessions.find((s) => s.thread_id === threadId);
  // A conversation has begun either because a run started in this page or because a session row
  // carries its handle — the second witness is the one a reopened conversation has, and the one
  // the transcript read waits for.
  //
  // A pinned handle is the third witness, and the only one available on a host that keys its own
  // conversations: the URL already says this thread exists, and waiting for a session row that a
  // pre-swap conversation never gets is how the pane would show a composer with no history instead
  // of saying "no journalled turns" (FleetChat's seed effect gates on `started`).
  const started = runBegun || Boolean(active) || Boolean(pinnedThread);
  const ready = Boolean(project?.agent_name) && org.status === 'active';

  const readyState: WorkspaceReady = ready
    ? { state: 'ready', detail: 'BYOM and connected tools' }
    : org.status !== 'active'
      ? { state: 'blocked', detail: `Organisation is ${org.status}, so agent calls are off.` }
      : { state: 'pending', detail: 'No agent is attached to this project yet.' };

  return {
    org,
    projects,
    projectId,
    project,
    changeProject,
    models,
    model,
    setModel,
    sessions,
    active,
    refreshSessions,
    threadId,
    threadDescription,
    noteThreadDescription,
    started,
    branchesTree: buildTree(branches) as BranchNode[],
    forkSeed,
    capabilities,
    error,
    ready,
    readyState,
    contextOpen,
    toggleContext,
    newChat,
    fork,
    switchBranch,
    resume,
    noteRunStart,
  };
}

export type WorkspaceState = ReturnType<typeof useWorkspace>;
