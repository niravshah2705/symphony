import { FLEET_COMMANDS } from './commands';
import { kbd, num, panel } from '../ui/controls';

interface Props {
  open: boolean;
  onPick: (command: string) => void;
}

// Every preloaded /command with the one-line promise it buys, inserted at the
// caret on click. A list of rows with rules, not a stack of chips.
export function CommandsPalette({ open, onPick }: Props) {
  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-label="Preloaded commands"
      className={`absolute bottom-full right-0 mb-gutter-sm z-40 w-[26rem] max-w-[88vw] ${panel}`}
    >
      <div className="flex items-center justify-between gap-gutter-sm px-gutter-xs pb-gutter-xs mb-gutter-xs border-b border-outline-variant">
        <span className="font-title text-title-md text-on-surface">Commands</span>
        <span className="inline-flex items-center gap-gutter-xs font-body text-body-sm text-on-surface-variant">
          <kbd className={kbd}>Tab</kbd> to insert
        </span>
      </div>
      <ul className="flex flex-col">
        {FLEET_COMMANDS.map(({ command, blurb }) => (
          <li key={command} className="border-b border-outline-variant last:border-b-0">
            <button
              type="button"
              onClick={() => onPick(`${command} `)}
              className="w-full flex items-baseline justify-between gap-gutter-md px-gutter-sm py-gutter-xs rounded-sm text-left hover:bg-surface-container active:bg-surface-container-high transition-colors duration-micro cursor-pointer"
            >
              <span className={`${num} text-on-surface shrink-0`}>{command}</span>
              <span className="font-body text-body-sm text-on-surface-variant">{blurb}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
