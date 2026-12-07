import { useEffect, useRef, useState } from 'react';
import { useAttachments, type Attachment } from '@copilotkit/react-core/v2';
import type { WorkspaceCapabilities } from '../../types';
import type { UsageView } from '../chat/useCustomEvents';
import { ATTACHMENT_ACCEPT, FLEET_COMMANDS, MAX_ATTACHMENT_BYTES, MAX_INPUT_CHARS, QUICK_COMMANDS } from './commands';
import { CommandsPalette } from './CommandsPalette';
import { McpPopover } from './McpPopover';
import { SkillsPopover } from './SkillsPopover';
import { TelemetryRow } from './TelemetryRow';
import { useVoiceMic } from './useVoiceMic';

interface Props {
  /** Transcript still seeding or the runtime agent not synced yet. */
  disabled: boolean;
  running: boolean;
  blocked: boolean;
  blockedDetail: string;
  capabilities: WorkspaceCapabilities | null;
  allowQueue: boolean;
  onToggleAllowQueue: () => void;
  model: string;
  contextWindow?: number;
  /** The last run's usage; null until one has reported. */
  usage: UsageView | null;
  forkSeed: string | undefined;
  runtimeUrl: string;
  transcriptionEnabled: boolean;
  onSend: (text: string, attachments: Attachment[]) => void;
  onQueue: (text: string) => void;
  onStop: () => void;
}

type Popover = 'commands' | 'mcp' | 'skills' | null;

const chipClass =
  'inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-surface-container border border-outline-variant text-on-surface hover:border-cobalt-accent transition-colors duration-state-change cursor-pointer';
const squareClass =
  'inline-flex items-center justify-center w-8 h-8 rounded bg-surface-container border border-outline-variant text-on-surface-variant hover:text-on-surface cursor-pointer transition-colors duration-state-change';

// The full composer of the design: drag-and-drop attachments (the CopilotKit
// useAttachments state — validated against the BFF's MIME allowlist and 5 MB
// cap, consumed into AG-UI content parts on send), the preloaded /commands
// palette with caret insertion, capability-count chips opening the MCP and
// skills popovers, the queue-aware Enter/Send/Queue behavior, and the model +
// token telemetry row. The mic renders only when the mount advertises
// transcription; Esc stops a live run.
export function Composer({
  disabled,
  running,
  blocked,
  blockedDetail,
  capabilities,
  allowQueue,
  onToggleAllowQueue,
  model,
  contextWindow,
  usage,
  forkSeed,
  runtimeUrl,
  transcriptionEnabled,
  onSend,
  onQueue,
  onStop,
}: Props) {
  const [text, setText] = useState('');
  const [popover, setPopover] = useState<Popover>(null);
  const [notice, setNotice] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const {
    attachments,
    dragOver,
    fileInputRef,
    containerRef,
    handleFileUpload,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    removeAttachment,
    consumeAttachments,
  } = useAttachments({
    config: {
      enabled: true,
      accept: ATTACHMENT_ACCEPT,
      maxSize: MAX_ATTACHMENT_BYTES,
      onUploadFailed: (failure) => setNotice(failure.message),
    },
  });
  const uploading = attachments.some((att) => att.status === 'uploading');

  useEffect(() => setText(forkSeed ?? ''), [forkSeed]);

  const voice = useVoiceMic(
    runtimeUrl,
    transcriptionEnabled,
    (tr) => setText((t) => (t === '' ? tr : `${t} ${tr}`)),
    (message) => setNotice(message),
  );

  function submit() {
    if (disabled || blocked || uploading) return;
    const trimmed = text.trim();
    const readyCount = attachments.filter((att) => att.status === 'ready').length;
    if (trimmed === '' && readyCount === 0) return;
    setNotice('');
    setPopover(null);
    onSend(trimmed, consumeAttachments());
    setText('');
  }

  function enqueue() {
    const trimmed = text.trim();
    if (trimmed === '' || disabled || blocked) return;
    setNotice('');
    setPopover(null);
    onQueue(trimmed);
    setText('');
  }

  // The palette's insert-at-caret: the command lands where the caret is (the
  // design prepends; caret insertion is that plus mid-line editing), focus and
  // the caret return to just after it.
  function insertAtCaret(insert: string) {
    const el = textareaRef.current;
    if (!el) {
      setText((t) => insert + t);
      return;
    }
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    setText(el.value.slice(0, start) + insert + el.value.slice(end));
    requestAnimationFrame(() => {
      el.focus();
      const caret = start + insert.length;
      el.setSelectionRange(caret, caret);
    });
  }

  function pickCommand(command: string) {
    insertAtCaret(command);
    if (command.startsWith('/mcp')) setPopover('mcp');
    else setPopover(null);
  }

  // "Tab to insert": with a bare slash-token at the start, Tab completes it to
  // the first command matching the typed prefix.
  function completeSlashToken(): boolean {
    const el = textareaRef.current;
    if (!el || !text.startsWith('/')) return false;
    const token = text.split(/\s/)[0] ?? '';
    const match = FLEET_COMMANDS.find((cmd) => cmd.command.startsWith(token) && cmd.command !== token);
    if (!match) return false;
    const rest = text.slice(token.length);
    const padded = rest === '';
    setText(match.command + (padded ? ' ' : rest));
    const caret = match.command.length + (padded ? 1 : 0);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
    return true;
  }

  return (
    <div ref={containerRef} className="border-t border-outline-variant bg-surface-container-lowest px-gutter-md py-gutter-md">
      <div className="max-w-3xl mx-auto flex flex-col gap-gutter-sm relative">
        {popover === null ? null : (
          <button
            type="button"
            aria-label="Close open popover"
            onClick={() => setPopover(null)}
            className="fixed inset-0 z-30 cursor-default"
            tabIndex={-1}
          />
        )}

        <CommandsPalette open={popover === 'commands'} onPick={pickCommand} />
        {capabilities ? <McpPopover open={popover === 'mcp'} onClose={() => setPopover(null)} capabilities={capabilities} /> : null}
        {capabilities ? (
          <SkillsPopover open={popover === 'skills'} onClose={() => setPopover(null)} capabilities={capabilities} />
        ) : null}

        {blocked ? <p className="font-label text-label-lg text-warning">{blockedDetail}</p> : null}
        {notice ? (
          <div className="flex items-center justify-between gap-gutter-sm rounded bg-error-container/40 px-gutter-sm py-gutter-xs">
            <p className="font-body text-body-sm text-on-error-container">{notice}</p>
            <button type="button" onClick={() => setNotice('')} aria-label="Dismiss" className="text-on-error-container cursor-pointer">
              <span className="material-symbols-outlined text-body-sm" aria-hidden="true">close</span>
            </button>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div className="flex flex-wrap items-center gap-gutter-xs">
            {capabilities ? (
              <>
                <button type="button" onClick={() => setPopover((p) => (p === 'mcp' ? null : 'mcp'))} className={chipClass}>
                  <span className="w-2 h-2 rounded-full bg-success" aria-hidden="true" />
                  <span className="font-mono text-mono-sm">{capabilities.counts.mcpServers} MCP servers</span>
                </button>
                <button type="button" onClick={() => setPopover((p) => (p === 'skills' ? null : 'skills'))} className={chipClass}>
                  <span className="material-symbols-outlined text-body-md text-info" aria-hidden="true">extension</span>
                  <span className="font-mono text-mono-sm">
                    {capabilities.counts.skills} skills · {capabilities.counts.plugins} plugins
                  </span>
                </button>
              </>
            ) : null}
            <button
              type="button"
              aria-pressed={allowQueue}
              onClick={onToggleAllowQueue}
              className={`inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded border cursor-pointer transition-colors duration-state-change ${
                allowQueue ? 'bg-primary-container/25 border-cobalt-accent/40 text-on-surface' : 'bg-surface-container border-outline-variant text-on-surface-variant'
              }`}
            >
              <span className="material-symbols-outlined text-body-md text-primary" aria-hidden="true">queue</span>
              <span className="font-mono text-mono-sm">Allow Queue: {allowQueue ? 'ON' : 'OFF'}</span>
            </button>
          </div>
          <TelemetryRow model={model} contextWindow={contextWindow} usage={usage} />
        </div>

        <div className="flex flex-wrap items-center gap-gutter-xs">
          <button
            type="button"
            onClick={() => setPopover((p) => (p === 'commands' ? null : 'commands'))}
            className={`inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded border cursor-pointer transition-colors duration-state-change ${
              popover === 'commands' ? 'bg-primary-container/25 border-cobalt-accent/40 text-primary' : 'bg-surface-container border-outline-variant text-on-surface hover:border-cobalt-accent'
            }`}
          >
            <span className="material-symbols-outlined text-body-sm" aria-hidden="true">terminal</span>
            <span className="font-mono text-mono-sm">/commands</span>
          </button>
          {QUICK_COMMANDS.map((command) => (
            <button key={command} type="button" onClick={() => pickCommand(`${command} `)} className={chipClass}>
              <span className="font-mono text-mono-sm">{command}</span>
            </button>
          ))}
        </div>

        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={(event) => void handleDrop(event)}
          className={`rounded-md bg-surface-container-low border p-gutter-md flex flex-col gap-gutter-sm transition-colors duration-state-change focus-within:border-cobalt-accent ${
            dragOver ? 'border-cobalt-accent' : 'border-outline-variant'
          }`}
        >
          <div className="flex flex-wrap items-center gap-gutter-xs">
            {attachments.map((att) => (
              <span
                key={att.id}
                className="inline-flex items-center gap-gutter-sm px-gutter-sm py-gutter-xs rounded bg-surface-container-high border border-outline-variant text-on-surface"
              >
                <span className="material-symbols-outlined text-body-md text-info" aria-hidden="true">
                  {att.type === 'image' ? 'image' : att.type === 'audio' ? 'graphic_eq' : 'description'}
                </span>
                <span className="font-mono text-mono-sm">
                  {att.filename ?? 'file'} {att.status === 'ready' ? '(linked)' : '(linking…)'}
                </span>
                <button
                  type="button"
                  onClick={() => removeAttachment(att.id)}
                  aria-label={`Remove ${att.filename ?? 'attachment'}`}
                  className="inline-flex items-center justify-center text-on-surface-variant hover:text-on-surface cursor-pointer"
                >
                  <span className="material-symbols-outlined text-body-sm" aria-hidden="true">close</span>
                </button>
              </span>
            ))}
            {attachments.length === 0 ? (
              <span className="font-body text-body-sm text-on-surface-variant">Drag &amp; drop images or files to link in chat</span>
            ) : null}
          </div>

          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (running) {
                  if (allowQueue) enqueue();
                } else {
                  submit();
                }
                return;
              }
              if (e.key === 'Escape' && running) {
                e.preventDefault();
                onStop();
                return;
              }
              if (e.key === 'Tab' && completeSlashToken()) e.preventDefault();
            }}
            rows={2}
            disabled={disabled || blocked}
            placeholder={
              blocked
                ? 'Organisation cannot run agents right now'
                : disabled
                  ? 'Connecting…'
                  : 'Type /command, @path/to/file, or drag an image here…'
            }
            className="w-full resize-none bg-transparent border-0 p-0 focus:outline-none font-body text-body-md text-on-surface placeholder:text-on-surface-variant"
          />

          <div className="flex flex-wrap items-center justify-between gap-gutter-sm pt-gutter-xs">
            <span className={`font-mono text-mono-sm ${text.length > MAX_INPUT_CHARS ? 'text-warning' : 'text-on-surface-variant'}`}>
              {text.length.toLocaleString()} / {MAX_INPUT_CHARS.toLocaleString()}
            </span>
            <div className="flex items-center gap-gutter-sm">
              <span className="hidden sm:inline font-body text-body-sm text-on-surface-variant">
                {running && allowQueue
                  ? 'Enter to queue · Shift+Enter for a new line'
                  : running
                    ? 'Run in progress — stop it or turn on Allow Queue'
                    : 'Enter to send · Shift+Enter for a new line'}
              </span>
              <label className={`${squareClass} ${disabled || blocked ? 'opacity-40 pointer-events-none' : ''}`} title="Attach a file (5 MB max)">
                <span className="material-symbols-outlined text-title-md" aria-hidden="true">attach_file</span>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={ATTACHMENT_ACCEPT}
                  className="sr-only"
                  onChange={(e) => void handleFileUpload(e)}
                />
              </label>
              {transcriptionEnabled ? (
                <button
                  type="button"
                  onClick={voice.toggle}
                  aria-label={voice.recording ? 'Stop dictation' : 'Voice input'}
                  title={voice.recording ? 'Stop dictation' : 'Voice input'}
                  className={`${squareClass} ${voice.recording ? 'border-cobalt-accent text-primary' : ''}`}
                >
                  <span className="material-symbols-outlined text-title-md" aria-hidden="true">
                    {voice.recording ? 'stop_circle' : 'mic'}
                  </span>
                </button>
              ) : null}
              {running ? (
                <>
                  {allowQueue ? (
                    <button
                      type="button"
                      onClick={enqueue}
                      disabled={disabled || text.trim() === ''}
                      className="inline-flex items-center justify-center gap-gutter-xs px-gutter-md py-gutter-xs rounded bg-primary-container text-on-primary-container hover:opacity-90 transition-opacity duration-state-change disabled:opacity-40"
                    >
                      <span className="font-label text-label-lg">Queue</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={onStop}
                    className="inline-flex items-center gap-gutter-xs rounded px-gutter-md py-1 font-label text-label-lg bg-error text-on-error hover:opacity-90 transition-opacity duration-state-change"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">stop_circle</span>
                    Stop
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={submit}
                  disabled={disabled || blocked || uploading || (text.trim() === '' && attachments.filter((a) => a.status === 'ready').length === 0)}
                  className="inline-flex items-center justify-center gap-gutter-xs px-gutter-md py-gutter-xs rounded bg-primary text-on-primary hover:opacity-90 transition-opacity duration-state-change disabled:opacity-40"
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">send</span>
                  <span className="font-label text-label-lg">Send</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
