import { useState } from 'react';
import { btnPrimary, btnQuiet, field } from '../ui/controls';

interface Props {
  /** True when the run paused on a credential or consent step rather than a question. */
  auth: boolean;
  question: string;
  onAnswer: (text: string) => void;
  onCancel: () => void;
}

/** The pause card: the agent stopped mid-run and needs this one answer to
 *  continue. Rendered for a live interrupt and for the one a reload restores.
 *  It is a ruled block in the transcript, not a box floating over it, because
 *  the question belongs to the record it interrupted. */
export function InterruptCard({ auth, question, onAnswer, onCancel }: Props) {
  const [text, setText] = useState('');
  return (
    <div className="border-l-2 border-warning bg-warning-container/30 pl-gutter-md pr-gutter-md py-gutter-md flex flex-col gap-gutter-sm max-w-pane">
      <div className="flex items-center gap-gutter-sm font-title text-title-md text-on-surface">
        <span className={`material-symbols-outlined text-body-md ${auth ? 'text-on-surface-variant' : 'text-warning'}`} aria-hidden="true">
          {auth ? 'lock' : 'help'}
        </span>
        {auth ? 'Authentication required' : 'The agent is waiting for your answer'}
      </div>
      <p className="font-body text-body-md text-on-surface whitespace-pre-wrap max-w-reading">{question}</p>
      <div className="flex flex-wrap items-center gap-gutter-sm">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && text.trim() !== '') onAnswer(text.trim());
          }}
          aria-label={auth ? 'Confirmation' : 'Your answer'}
          placeholder={auth ? 'Paste the confirmation and press Enter' : 'Type your answer'}
          className={`${field} h-9 flex-1 min-w-40 font-body text-body-md`}
        />
        <button type="button" disabled={text.trim() === ''} onClick={() => onAnswer(text.trim())} className={btnPrimary}>
          Answer
        </button>
        <button type="button" onClick={onCancel} className={`${btnQuiet} py-gutter-xs active:bg-surface-container-high`}>
          Cancel run
        </button>
      </div>
    </div>
  );
}
