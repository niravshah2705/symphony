import { createContext, useContext } from 'react';
import type { WorkspaceState } from './useWorkspace';

// The workspace state machine is computed once in <Workspace>; the chat surface
// and the later composer/popover trees read it through this context instead of
// each re-fetching projects, models and sessions for the same org.
export const WorkspaceContext = createContext<WorkspaceState | null>(null);

export function useWorkspaceValue(): WorkspaceState {
  const ws = useContext(WorkspaceContext);
  if (!ws) throw new Error('useWorkspaceValue must be used inside <Workspace>');
  return ws;
}
