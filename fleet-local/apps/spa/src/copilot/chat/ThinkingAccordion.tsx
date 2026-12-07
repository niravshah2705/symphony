import { tailWords } from './format';

interface Props {
  /** Full reasoning text, shown behind the disclosure. */
  text: string;
  /** Seconds the model spent thinking; the row reads "Thinking…" without it. */
  seconds?: number;
  running: boolean;
}

// The design's accordion-single: label · duration, a last-words tail on one line,
// and the full scratchpad only behind the disclosure — so the answer, not the
// thinking, holds the transcript.
export function ThinkingAccordion({ text, seconds, running }: Props) {
  const tail = tailWords(text, 7);
  return (
    <details className="group rounded bg-surface-container-low border border-outline-variant overflow-hidden">
      <summary className="flex items-center justify-between gap-gutter-sm px-gutter-md py-gutter-sm cursor-pointer list-none hover:bg-surface-container transition-colors duration-state-change">
        <div className="flex items-center gap-gutter-sm min-w-0">
          <span className="material-symbols-outlined text-body-md text-warning shrink-0" aria-hidden="true">psychology</span>
          <span className="font-label text-label-lg text-on-surface shrink-0">
            {running || seconds === undefined ? 'Thinking…' : `Thinking · ${Math.round(seconds)}s`}
          </span>
          <span className="text-on-surface-variant" aria-hidden="true">|</span>
          <span className="font-mono text-mono-sm text-on-surface-variant truncate">{tail}</span>
        </div>
        <span
          className="material-symbols-outlined text-body-md text-on-surface-variant group-open:rotate-180 transition-transform duration-state-change shrink-0"
          aria-hidden="true"
        >
          expand_more
        </span>
      </summary>
      <div className="px-gutter-md py-gutter-sm border-t border-outline-variant bg-surface-container-lowest">
        <pre className="font-mono text-mono-sm text-on-surface-variant whitespace-pre-wrap">{text}</pre>
      </div>
    </details>
  );
}
