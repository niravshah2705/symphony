import { ExportedMessageRepository } from '@assistant-ui/react';
import type { ThreadHistoryAdapter, ThreadMessageLike } from '@assistant-ui/react';
import type { AgUiInterrupt } from '@assistant-ui/react-ag-ui';
import { api } from '../api';
import type { PendingInterrupt } from '../types';

// A pause reaches the browser as the terminal event of a run, and a run is a stream that
// is over by the time the question is asked. Reload the tab and the runtime holds nothing:
// the transcript lived in the stream, and the agent is still parked on a task nobody is
// watching. This adapter is the re-entry — the library reads a pending interrupt off the
// trailing assistant message (its `status: requires-action/interrupt` plus the interrupts
// it carries in metadata), so handing it that one message on load is exactly the state the
// stream left behind, and the answer then resumes the same task it would have done live.
//
// Only the pending question is restored, never the conversation: the transcript belongs to
// kagent's task, and a second copy here would be a second history to keep in sync.

// Byte-identical to AG_UI_METADATA_NAMESPACE in @assistant-ui/react-ag-ui (dist/runtime/
// types.js), which the package does not re-export from its entry point. The controller
// reads metadata.custom under this key to find the interrupts it will accept answers for.
const AGUI_METADATA_NAMESPACE = 'agui';

export function fleetPendingHistory(orgId: string, projectId: string, threadId: string): ThreadHistoryAdapter {
  return {
    async load() {
      // A conversation that is not paused — or a BFF that cannot be reached — loads as an
      // empty thread. The chat must open on a failure here, not choke on it: the run
      // endpoint is what reports a real problem, and it is one fetch away.
      const interrupt: PendingInterrupt | null = await api
        .pendingInterrupt(orgId, projectId, threadId)
        .then((r) => r.interrupt)
        .catch(() => null);
      if (!interrupt) return ExportedMessageRepository.fromBranchableArray([], { headId: null });

      const id = `interrupt-${interrupt.id}`;
      const items: { message: ThreadMessageLike; parentId: string | null }[] = [
        {
          parentId: null,
          message: {
            id,
            role: 'assistant',
            // The question in the transcript and the card below it are one decision seen
            // twice on purpose: the text says what the agent asked, the card is how it is
            // answered. encode.ts suppresses the text only when the live stream already
            // spoke it, which cannot happen for a thread restored from nothing.
            content: interrupt.message ? [{ type: 'text', text: interrupt.message }] : [],
            status: { type: 'requires-action', reason: 'interrupt' },
            metadata: {
              custom: {
                [AGUI_METADATA_NAMESPACE]: {
                  interrupts: [{ ...interrupt }] as AgUiInterrupt[],
                },
              },
            },
          },
        },
      ];
      return ExportedMessageRepository.fromBranchableArray(items, { headId: id });
    },
    // Nothing to write back. The turn lives in kagent's task journal; this adapter exists
    // for the one thing a stream cannot survive, which is a reload.
    async append() {
      // intentionally empty
    },
  };
}
