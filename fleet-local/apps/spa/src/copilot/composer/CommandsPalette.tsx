import { FLEET_COMMANDS } from './commands';

interface Props {
  open: boolean;
  onPick: (command: string) => void;
}

// The design's commands-popover: every preloaded /command with the one-line
// promise it buys, inserted at the caret on click.
export function CommandsPalette({ open, onPick }: Props) {
  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-label="Preloaded commands"
      className="absolute bottom-full right-0 mb-gutter-sm w-80 rounded-md bg-surface-container-high border border-outline-variant p-gutter-sm z-40"
    >
      <div className="flex items-center justify-between px-gutter-xs pb-gutter-xs mb-gutter-xs border-b border-outline-variant">
        <span className="font-label text-label-lg text-on-surface">Preloaded /commands</span>
        <span className="font-mono text-mono-sm text-on-surface-variant">Tab to insert</span>
      </div>
      <div className="flex flex-col gap-gutter-xs">
        {FLEET_COMMANDS.map(({ command, blurb }) => (
          <button
            key={command}
            type="button"
            onClick={() => onPick(`${command} `)}
            className="flex items-center justify-between gap-gutter-sm px-gutter-sm py-gutter-xs rounded hover:bg-surface-container text-left cursor-pointer transition-colors duration-state-change"
          >
            <span className="font-mono text-mono-sm text-primary">{command}</span>
            <span className="font-body text-body-sm text-on-surface-variant">{blurb}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
