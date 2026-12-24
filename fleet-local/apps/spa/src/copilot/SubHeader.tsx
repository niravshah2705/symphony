import { useState } from 'react';
import type { ModelOption, Session } from '../types';
import { isEmbedded } from '../embed/mode';
import { pauseHint } from '../pauseHint';
import { btnPressed, btnQuiet, btnSecondary, field, num, panel, th } from './ui/controls';

interface Props {
  projectName: string;
  models: ModelOption[];
  model: string;
  onModel: (model: string) => void;
  /** A run has begun on this thread, so its agent is chosen and fixed. */
  modelLocked: boolean;
  sessions: Session[];
  activeThreadId: string;
  onResume: (session: Session) => void;
  onNewChat: () => void;
  /** The Context Inspector rail, which lives beside the transcript rather than in this bar. */
  contextOpen: boolean;
  onToggleContext: () => void;
}

// The context bar: which project, which agent, which conversations. It is
// chrome, one step off the canvas, and it carries no filled control.
export function SubHeader({ projectName, models, model, onModel, modelLocked, sessions, activeThreadId, onResume, onNewChat, contextOpen, onToggleContext }: Props) {
  const [sessionsOpen, setSessionsOpen] = useState(false);
  // Sticky against the app's own 56px banner when it stands alone; inside the platform
  // there is no banner above it, so it sticks to the top of the content column.
  const sticky = isEmbedded() ? 'top-0' : 'top-14';
  return (
    <div className={`sticky ${sticky} z-10 shrink-0 border-b border-outline-variant bg-surface-container-low px-gutter-md lg:px-gutter-lg min-h-12 flex flex-wrap items-center gap-gutter-md`}>
      <h1 className="font-headline text-title-lg text-on-surface truncate max-w-72">{projectName}</h1>

      <div className="flex items-center gap-gutter-sm flex-wrap">
        {/* The model selects the agent for a conversation that has not begun,
            so it lives with the conversation controls, not the composer. */}
        <label className="flex items-center gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Agent</span>
          <select
            value={model}
            onChange={(e) => onModel(e.target.value)}
            disabled={modelLocked || models.length === 0}
            title={modelLocked ? 'Locked: this conversation runs on one agent' : 'Agent for the next new conversation'}
            aria-label="Agent"
            className={`${field} max-w-72`}
          >
            {models.length === 0 ? <option value="">No agent attached yet</option> : null}
            {models.map((m) => {
              const pause = pauseHint(m.hitl);
              return (
                <option key={m.id} value={m.id} title={pause?.title}>
                  {m.label}
                  {pause ? ` (${pause.label})` : ''}
                </option>
              );
            })}
          </select>
        </label>

        <button type="button" onClick={onNewChat} title="Start a new conversation" className={btnSecondary}>
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">add_comment</span>
          New chat
        </button>

        <button
          type="button"
          onClick={onToggleContext}
          aria-expanded={contextOpen}
          title="Show what this conversation put into the model, read from its traces"
          className={`${btnQuiet} ${contextOpen ? btnPressed : ''}`}
        >
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">data_usage</span>
          Context
        </button>

        <button
          type="button"
          onClick={() => setSessionsOpen((v) => !v)}
          aria-expanded={sessionsOpen}
          className={`${btnQuiet} ${sessionsOpen ? 'bg-surface-container-high text-on-surface' : ''}`}
        >
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">forum</span>
          Sessions ({sessions.length})
        </button>

        <div className="relative">
          {sessionsOpen ? (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setSessionsOpen(false)} aria-hidden="true" />
              <div className={`absolute left-0 top-full z-40 mt-gutter-xs w-[26rem] max-w-[88vw] max-h-96 overflow-y-auto ${panel}`}>
                <div className="flex items-center justify-between pb-gutter-xs mb-gutter-xs border-b border-outline-variant">
                  <span className="font-title text-title-md text-on-surface">Sessions ({sessions.length})</span>
                  <button
                    type="button"
                    onClick={() => setSessionsOpen(false)}
                    aria-label="Close sessions"
                    className="hit inline-flex items-center justify-center w-8 h-8 rounded-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container active:bg-surface-container-high transition-colors duration-micro cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-body-md" aria-hidden="true">close</span>
                  </button>
                </div>
                {sessions.length === 0 ? (
                  <p className="font-body text-body-sm text-on-surface-variant py-gutter-sm">
                    No sessions yet. The first prompt starts one.
                  </p>
                ) : (
                  <table className="w-full border-collapse">
                    <thead>
                      <tr className="border-b border-outline-variant">
                        <th className={`${th} py-gutter-xs`}>Thread</th>
                        <th className={`${th} py-gutter-xs`}>State</th>
                        <th className={`${th} py-gutter-xs`}>Outcome</th>
                        <th className={`${th} py-gutter-xs text-right`}>Duration</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sessions.map((s) => (
                        <tr
                          key={s.id}
                          className={`border-b border-outline-variant last:border-b-0 ${s.thread_id === activeThreadId ? 'bg-surface-container' : ''}`}
                        >
                          <th scope="row" className="text-left font-normal py-gutter-xs pr-gutter-sm">
                            <button
                              type="button"
                              className={`${num} text-left text-on-surface underline-offset-2 hover:underline disabled:opacity-50 disabled:no-underline disabled:cursor-default cursor-pointer`}
                              disabled={!s.thread_id}
                              title={s.thread_id ? 'Continue this conversation' : 'Started outside this browser — no thread to resume'}
                              onClick={() => {
                                onResume(s);
                                setSessionsOpen(false);
                              }}
                            >
                              <span className="block max-w-[14ch] truncate">{(s.thread_id ?? s.id).slice(0, 8)}</span>
                              <span className="block max-w-[14ch] truncate font-body text-body-sm font-normal text-on-surface-variant">
                                {s.model ? (models.find((m) => m.id === s.model)?.label ?? s.model) : 'no agent recorded'}
                              </span>
                            </button>
                          </th>
                          <td className={`py-gutter-xs pr-gutter-sm font-label text-label-sm ${s.status === 'open' ? 'text-on-surface' : 'text-on-surface-variant'}`}>
                            {s.status}
                          </td>
                          <td className="py-gutter-xs pr-gutter-sm font-label text-label-sm text-on-surface-variant" title={s.close_reason ?? undefined}>
                            {s.outcome ?? '—'}
                          </td>
                          <td className={`py-gutter-xs text-right ${num} text-on-surface-variant`}>
                            {s.duration_seconds != null ? `${Math.round(s.duration_seconds)}s` : s.status === 'open' ? 'running' : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
