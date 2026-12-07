import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { ModelOption, Org, Project, Session, WorkspaceCapabilities } from '../types';
import { newThreadId } from '../agui/useFleetAgUi';
import { addBranch, buildTree, labelFromMessage, loadBranches, type Branch, type BranchNode } from '../assistant-ui/branches';

export type WorkspaceReady =
  | { state: 'ready'; detail: string }
  | { state: 'pending'; detail: string }
  | { state: 'blocked'; detail: string };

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
  const [started, setStarted] = useState(false);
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

  function newChat() {
    setForkSeed(undefined);
    setThreadId(newThreadId());
    setStarted(false);
  }

  function fork(fromText: string) {
    const branch: Branch = { threadId: newThreadId(), parentThreadId: threadId, label: labelFromMessage(fromText), createdAt: Date.now() };
    setBranches(addBranch(org.id, projectId, branch));
    setForkSeed(fromText);
    setThreadId(branch.threadId);
    setStarted(false);
  }

  function switchBranch(nextThreadId: string) {
    setForkSeed(undefined);
    setThreadId(nextThreadId);
    const session = sessions.find((s) => s.thread_id === nextThreadId);
    if (session) {
      setStarted(true);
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
    setStarted(true);
    setModel(session.model ?? model);
  }

  const noteRunStart = useCallback(() => setStarted(true), []);

  const project = projects.find((p) => p.id === projectId);
  const active = sessions.find((s) => s.thread_id === threadId);
  const ready = Boolean(project?.agent_name) && org.status === 'active';

  const readyState: WorkspaceReady = ready
    ? { state: 'ready', detail: 'BYOM and connected tools' }
    : org.status !== 'active'
      ? { state: 'blocked', detail: `Organisation is ${org.status} — agent calls are off.` }
      : { state: 'pending', detail: 'No agent attached to this project — finish onboarding.' };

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
