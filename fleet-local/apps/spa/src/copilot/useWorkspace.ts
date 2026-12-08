import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { ModelOption, Org, Project, Session, WorkspaceCapabilities } from '../types';
import { newThreadId } from '../agui/useFleetAgUi';
import { addBranch, buildTree, labelFromMessage, loadBranches, type Branch, type BranchNode } from '../assistant-ui/branches';

export type WorkspaceReady =
  | { state: 'ready'; detail: string }
  | { state: 'pending'; detail: string }
  | { state: 'blocked'; detail: string };

// The thread this browser last showed for one project. On this wire the browser names the
// conversation, so a page load that remembers nothing mints a fresh handle and opens a new chat:
// the conversation being read is left behind, its transcript never asked for — which is what a
// reload of a live run looks like to the person at the keyboard. Keyed per org and project because
// a thread belongs to one project's agent.
const THREAD_KEY_PREFIX = 'fleet.thread.';

function readThread(orgId: string, projectId: string): string | null {
  try {
    return globalThis.localStorage?.getItem(`${THREAD_KEY_PREFIX}${orgId}:${projectId}`) ?? null;
  } catch {
    return null;
  }
}

function writeThread(orgId: string, projectId: string, threadId: string): void {
  try {
    globalThis.localStorage?.setItem(`${THREAD_KEY_PREFIX}${orgId}:${projectId}`, threadId);
  } catch {
    // Private mode or a full disk costs reopen-on-reload only; the Sessions panel still
    // reaches every conversation, so nothing here is a place a conversation can be lost.
  }
}

// The workspace state machine, lifted out of Thread.tsx so the redesigned shell
// (header, rail, sub-header, and later the CopilotKit chat surface) reads the same
// facts instead of re-deriving them. The thread handle stays client-minted: on this
// wire the browser names the conversation and the BFF keys its session row on it.
export function useWorkspace(org: Org) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [models, setModels] = useState<ModelOption[]>([]);
  const [model, setModel] = useState('');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [threadId, setThreadId] = useState(newThreadId);
  const [runBegun, setRunBegun] = useState(false);
  const remembered = useRef('');
  const [branches, setBranches] = useState<Branch[]>([]);
  const [forkSeed, setForkSeed] = useState<string | undefined>();
  const [capabilities, setCapabilities] = useState<WorkspaceCapabilities | null>(null);
  const [error, setError] = useState('');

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

  // The thread handle outlives the page: adopt the stored one the first time a project is in view,
  // then keep it current. Both halves live in one effect because the write would otherwise land
  // with the fresh handle of this render, overwriting the value the read is about to restore.
  useEffect(() => {
    if (!projectId) return;
    const key = `${org.id}:${projectId}`;
    if (remembered.current !== key) {
      remembered.current = key;
      const stored = readThread(org.id, projectId);
      if (stored && stored !== threadId) {
        setThreadId(stored);
        return;
      }
    }
    writeThread(org.id, projectId, threadId);
  }, [org.id, projectId, threadId]);

  function newChat() {
    setForkSeed(undefined);
    setThreadId(newThreadId());
    setRunBegun(false);
  }

  function fork(fromText: string) {
    const branch: Branch = { threadId: newThreadId(), parentThreadId: threadId, label: labelFromMessage(fromText), createdAt: Date.now() };
    setBranches(addBranch(org.id, projectId, branch));
    setForkSeed(fromText);
    setThreadId(branch.threadId);
    setRunBegun(false);
  }

  function switchBranch(nextThreadId: string) {
    setForkSeed(undefined);
    setThreadId(nextThreadId);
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
    started,
    branchesTree: buildTree(branches) as BranchNode[],
    forkSeed,
    capabilities,
    error,
    ready,
    readyState,
    newChat,
    fork,
    switchBranch,
    resume,
    noteRunStart,
  };
}

export type WorkspaceState = ReturnType<typeof useWorkspace>;
