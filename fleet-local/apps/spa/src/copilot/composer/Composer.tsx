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
import { btnDanger, btnPressed, btnPrimary, btnQuiet, btnSecondary, btnSquare, num } from '../ui/controls';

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
  onQueue: (text: string, attachments: Attachment[]) => void;
  onStop: () => void;
}

type Popover = 'commands' | 'mcp' | 'skills' | null;

// The composer: one well for the input, one toolbar inside it for the actions,
// one quiet line under it for the commands, the capabilities and the telemetry.
// The full capability set is unchanged — drag-and-drop attachments (the
// CopilotKit useAttachments state, validated against the BFF's MIME allowlist
// and 5 MB cap, consumed into AG-UI content parts on send), the /commands
// palette with caret insertion and Tab completion, the MCP and skills popovers,
// the queue-aware Enter/Send/Queue behaviour, dictation when the mount
// advertises transcription, and Esc to stop a live run.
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
    if (disabled || blocked || uploading) return;
    const readyCount = attachments.filter((att) => att.status === 'ready').length;
    if (trimmed === '' && readyCount === 0) return;
    setNotice('');
    setPopover(null);
    onQueue(trimmed, consumeAttachments());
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

  const over = text.length > MAX_INPUT_CHARS;

  return (
    <div ref={containerRef} className="sticky bottom-0 z-10 shrink-0 border-t border-outline-variant bg-surface-container-low px-gutter-md lg:px-gutter-lg py-gutter-md">
      <div className="max-w-pane flex flex-col gap-gutter-sm relative">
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

        {blocked ? (
          <p role="status" className="border-l-2 border-warning pl-gutter-sm font-body text-body-md text-on-surface">
            {blockedDetail}
          </p>
        ) : null}
        {notice ? (
          <div role="alert" className="border-l-2 border-error pl-gutter-sm flex items-start justify-between gap-gutter-sm">
            <p className="font-body text-body-md text-on-surface">{notice}</p>
            <button type="button" onClick={() => setNotice('')} aria-label="Dismiss message" className="hit inline-flex items-center justify-center w-8 h-8 rounded-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container active:bg-surface-container-high transition-colors duration-micro cursor-pointer">
              <span className="material-symbols-outlined text-body-md" aria-hidden="true">close</span>
            </button>
          </div>
        ) : null}

        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={(event) => void handleDrop(event)}
          className={`rounded-lg bg-surface-container p-gutter-md flex flex-col gap-gutter-sm transition-colors duration-micro motion-reduce:transition-none ${
            dragOver ? 'ring-2 ring-cobalt-accent' : ''
          }`}
        >
          {attachments.length === 0 ? null : (
            <ul className="flex flex-wrap gap-gutter-sm">
              {attachments.map((att) => (
                <li
                  key={att.id}
                  className="inline-flex items-center gap-gutter-xs rounded-sm bg-surface-container-high px-gutter-xs py-gutter-2xs max-w-full"
                >
                  <span className="material-symbols-outlined text-body-sm text-on-surface-variant" aria-hidden="true">
                    {att.type === 'image' ? 'image' : att.type === 'audio' ? 'graphic_eq' : 'description'}
                  </span>
                  <span className={`truncate ${num} text-on-surface`}>{att.filename ?? 'file'}</span>
                  <span className="font-label text-label-sm text-on-surface-variant">
                    {att.status === 'ready' ? 'linked' : 'linking'}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeAttachment(att.id)}
                    aria-label={`Remove ${att.filename ?? 'attachment'}`}
                    className="hit inline-flex items-center justify-center w-8 h-8 rounded-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container active:bg-surface-container-high transition-colors duration-micro cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-body-sm" aria-hidden="true">close</span>
                  </button>
                </li>
              ))}
            </ul>
          )}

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
                ? 'This organisation cannot run agents right now'
                : disabled
                  ? 'Connecting to the agent'
                  : 'Type a prompt, /command, or @path/to/file. Drop an image to link it.'
            }
            aria-label="Message the agent"
            className="w-full resize-none bg-transparent border-b border-outline pb-gutter-xs p-0 font-body text-body-md text-on-surface placeholder:text-on-surface-variant disabled:cursor-not-allowed"
          />

          <div className="flex flex-wrap items-center justify-between gap-gutter-sm pt-gutter-xs">
            <div className="flex flex-wrap items-center gap-gutter-xs">
              <label className={`${btnSquare} ${disabled || blocked ? 'opacity-50 pointer-events-none' : ''}`} title="Attach a file (5 MB max)">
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
                  aria-label={voice.recording ? 'Stop dictation' : 'Dictate'}
                  aria-pressed={voice.recording}
                  title={voice.recording ? 'Stop dictation' : 'Dictate'}
                  className={`${btnSquare} ${voice.recording ? btnPressed : ''}`}
                >
                  <span className="material-symbols-outlined text-title-md" aria-hidden="true">
                    {voice.recording ? 'stop_circle' : 'mic'}
                  </span>
                </button>
              ) : null}
              <button
                type="button"
                aria-pressed={allowQueue}
                onClick={onToggleAllowQueue}
                className={`${btnQuiet} ${allowQueue ? btnPressed : ''}`}
                title="Let a prompt typed during a run wait and send itself after it"
              >
                <span className="material-symbols-outlined text-body-md" aria-hidden="true">
                  {allowQueue ? 'checklist' : 'playlist_add'}
                </span>
                Queue next prompts
              </button>
              <span className={`${num} ${over ? 'text-warning' : 'text-on-surface-variant'}`}>
                {text.length.toLocaleString()} / {MAX_INPUT_CHARS.toLocaleString()}
                {over ? ' over' : ''}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-gutter-sm">
              <span className="hidden lg:inline font-body text-body-sm text-on-surface-variant">
                {running && allowQueue
                  ? 'Enter queues this prompt, Shift+Enter adds a line'
                  : running
                    ? 'Turn on Queue next prompts, or stop the run to send'
                    : 'Enter sends, Shift+Enter adds a line'}
              </span>
              {running ? (
                <>
                  {allowQueue ? (
                    <button type="button" onClick={enqueue} disabled={disabled || text.trim() === ''} className={btnSecondary}>
                      Queue
                    </button>
                  ) : null}
                  <button type="button" onClick={onStop} className={btnDanger}>
                    <span className="material-symbols-outlined text-body-md" aria-hidden="true">stop_circle</span>
                    Stop
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={submit}
                  disabled={disabled || blocked || uploading || (text.trim() === '' && attachments.filter((a) => a.status === 'ready').length === 0)}
                  className={btnPrimary}
                >
                  <span className="material-symbols-outlined text-body-md" aria-hidden="true">send</span>
                  Send
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-gutter-md">
          <div className="flex flex-wrap items-center gap-gutter-xs">
            <button
              type="button"
              onClick={() => setPopover((p) => (p === 'commands' ? null : 'commands'))}
              aria-expanded={popover === 'commands'}
              className={`${btnQuiet} ${popover === 'commands' ? 'bg-surface-container-high text-on-surface' : ''}`}
            >
              <span className="material-symbols-outlined text-body-md" aria-hidden="true">terminal</span>
              Commands
            </button>
            {QUICK_COMMANDS.map((command) => (
              <button key={command} type="button" onClick={() => pickCommand(`${command} `)} className={`${btnQuiet} ${num}`}>
                {command}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-gutter-md">
            {capabilities ? (
              <div className="flex flex-wrap items-center gap-gutter-xs">
                <button
                  type="button"
                  onClick={() => setPopover((p) => (p === 'mcp' ? null : 'mcp'))}
                  aria-expanded={popover === 'mcp'}
                  className={`${btnQuiet} ${popover === 'mcp' ? 'bg-surface-container-high text-on-surface' : ''}`}
                >
                  <span className="material-symbols-outlined text-body-md" aria-hidden="true">hub</span>
                  <span className="font-label text-label-sm">{capabilities.counts.mcpServers} MCP servers</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPopover((p) => (p === 'skills' ? null : 'skills'))}
                  aria-expanded={popover === 'skills'}
                  className={`${btnQuiet} ${popover === 'skills' ? 'bg-surface-container-high text-on-surface' : ''}`}
                >
                  <span className="material-symbols-outlined text-body-md" aria-hidden="true">extension</span>
                  <span className="font-label text-label-sm">{capabilities.counts.skills} skills, {capabilities.counts.plugins} plugins</span>
                </button>
              </div>
            ) : null}
            <TelemetryRow model={model} contextWindow={contextWindow} usage={usage} />
          </div>
        </div>
      </div>
    </div>
  );
}
