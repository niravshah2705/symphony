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
export function useWorkspace(org: Org, userId: string | null) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [models, setModels] = useState<ModelOption[]>([]);
  const [model, setModel] = useState('');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [threadId, setThreadId] = useState(newThreadId);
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
        const ready = projects.find((p) => p.agent_name);
        setProjectId(ready?.id ?? projects[0]?.id ?? '');
      })
      .catch((err) => setError(String(err)));
  }, [org.id]);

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
  }, [userId, org.id, projectId, threadId, threadDescription]);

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
  const started = runBegun || Boolean(active);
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
