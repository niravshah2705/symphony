// The pause promise, spelled the same in every surface that offers it. Both chat pickers
// used to say "asks before acting" for either mode, which over-promised the live one: its
// question lives in the actor process, so a tab that closes during a pause takes the ask
// with it. The mode comes from the catalog (packages/shared/src/index.ts
// HITL_CAPABLE_RUNTIMES), so this copy is only as honest as that claim.
import type { ModelOption } from './types';

export function pauseHint(hitl: ModelOption['hitl']): { label: string; title: string } | null {
  switch (hitl) {
    case 'durable':
      return {
        label: 'asks, and remembers asking',
        title: 'This agent pauses for your approval before it acts. A question you did not answer survives a reload or a restart.',
      };
    case 'live':
      return {
        label: 'asks while the run is open',
        title: 'This agent pauses for your approval before it acts, but only for as long as the run is open: close this tab and the question is gone.',
      };
    default:
      return null;
  }
}
