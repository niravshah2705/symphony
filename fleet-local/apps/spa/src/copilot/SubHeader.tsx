import { useState } from 'react';
import type { ModelOption, Session } from '../types';

interface Props {
  projectName: string;
  workflowVisible: boolean;
  onToggleWorkflow: () => void;
  models: ModelOption[];
  model: string;
  onModel: (model: string) => void;
  /** A run has begun on this thread, so its agent is chosen and fixed. */
  modelLocked: boolean;
  sessions: Session[];
  activeThreadId: string;
  onResume: (session: Session) => void;
  onNewChat: () => void;
}

export function SubHeader({ projectName, workflowVisible, onToggleWorkflow, models, model, onModel, modelLocked, sessions, activeThreadId, onResume, onNewChat }: Props) {
  const [sessionsOpen, setSessionsOpen] = useState(false);
  return (
    <div className="border-b border-outline-variant px-gutter-lg py-gutter-sm flex flex-wrap items-center justify-between gap-gutter-sm bg-surface-container-low/50">
      <div className="flex items-center gap-gutter-xs text-on-surface-variant min-w-0 flex-wrap">
        <span className="font-body text-body-sm">Workspace</span>
        <span className="material-symbols-outlined text-body-sm" aria-hidden="true">chevron_right</span>
        <span className="font-title text-title-md text-on-surface truncate">{projectName}</span>
        {/* The model selects the agent for a conversation that has not begun,
            so it lives with the conversation controls, not the composer. */}
        <select
          value={model}
          onChange={(e) => onModel(e.target.value)}
          disabled={modelLocked || models.length === 0}
          title={modelLocked ? 'Locked: this conversation runs on one agent' : 'Agent for the next new conversation'}
          aria-label="Agent"
          className="rounded bg-surface-container border border-outline-variant px-gutter-sm py-gutter-xs font-label text-label-sm text-on-surface focus:outline-none focus:border-cobalt-accent/60 disabled:opacity-50"
        >
          {models.length === 0 ? <option value={model}>mock-gpt</option> : null}
          {models.map((m) => (
            <option key={m.id} value={m.id} title={m.hitl ? 'This agent pauses for your approval before it uses an outside tool.' : undefined}>
              {m.label}
              {m.hitl ? ' · asks before acting' : ''}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={onNewChat}
          title="Start a new conversation"
          className="inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-surface-container border border-outline-variant text-on-surface hover:border-cobalt-accent transition-colors duration-state-change cursor-pointer"
        >
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">add_comment</span>
          <span className="font-label text-label-sm">New chat</span>
        </button>
        <div className="relative">
          <button
            type="button"
            onClick={() => setSessionsOpen((v) => !v)}
            aria-expanded={sessionsOpen}
            className="inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-surface-container border border-outline-variant text-on-surface hover:border-cobalt-accent transition-colors duration-state-change cursor-pointer"
          >
            <span className="material-symbols-outlined text-body-md" aria-hidden="true">forum</span>
            <span className="font-label text-label-sm">Sessions ({sessions.length})</span>
          </button>
          {sessionsOpen ? (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setSessionsOpen(false)} aria-hidden="true" />
              <div className="absolute left-0 top-full z-40 mt-gutter-xs w-80 max-h-96 overflow-y-auto rounded-lg border border-outline-variant bg-surface-container-lowest dark:bg-surface-container p-gutter-sm shadow-lg">
                {sessions.length === 0 ? <p className="font-body text-body-sm text-on-surface-variant p-gutter-sm">No sessions yet.</p> : null}
                <ul className="flex flex-col gap-gutter-xs">
                  {sessions.map((s) => (
                    <li key={s.id} className={`rounded p-gutter-sm ${s.thread_id === activeThreadId ? 'bg-surface-container-high' : ''}`}>
                      <button
                        type="button"
                        className="w-full text-left font-body text-body-sm text-on-surface disabled:opacity-50 disabled:cursor-default"
                        disabled={!s.thread_id}
                        title={s.thread_id ? 'Continue this conversation' : 'Started outside this browser — no thread to resume'}
                        onClick={() => {
                          onResume(s);
                          setSessionsOpen(false);
                        }}
                      >
                        {(s.thread_id ?? s.id).slice(0, 8)} · {s.status}
                        {s.model ? ` · ${models.find((m) => m.id === s.model)?.label ?? s.model}` : ''}
                      </button>
                      <span className="font-mono text-mono-sm text-on-surface-variant" title={s.close_reason ?? undefined}>
                        {s.outcome ? `${s.outcome} · ` : ''}
                        {s.duration_seconds != null ? `${Math.round(s.duration_seconds)}s` : 'running'}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </>
          ) : null}
        </div>
        <span className="ml-gutter-sm inline-flex items-center px-gutter-sm py-0.5 rounded bg-surface-container-high border border-outline-variant">
          <span className="font-mono text-mono-sm text-primary dark:text-info">LiteLLM topic governance</span>
        </span>
      </div>

      <div className="flex items-center gap-gutter-sm">
        <span className="inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-success-container text-on-success-container">
          <span className="w-1.5 h-1.5 rounded-full bg-success" aria-hidden="true" />
          <span className="font-label text-label-sm">Reviewed docs only</span>
        </span>
        <button
          type="button"
          onClick={onToggleWorkflow}
          aria-pressed={workflowVisible}
          className="inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-surface-container border border-outline-variant text-on-surface hover:border-cobalt-accent transition-colors duration-state-change cursor-pointer"
        >
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">schema</span>
          <span className="font-label text-label-sm">{workflowVisible ? 'Hide workflow' : 'Show workflow'}</span>
        </button>
      </div>
    </div>
  );
}
