import { useState, type ReactNode } from 'react';
import type { Org } from '../types';
import { isEmbedded } from '../embed/mode';
import { useWorkspace, type WorkspacePin } from './useWorkspace';
import { WorkspaceContext } from './workspaceContext';
import { TopHeader } from './TopHeader';
import { NavRail, type WorkspaceDestination } from './NavRail';
import { SubHeader } from './SubHeader';
import { Footer } from './Footer';

interface Props {
  org: Org;
  orgs: { id: string; name: string }[];
  onSelectOrg: (id: string) => void;
  user: string | null;
  /** The signed-in user's id: the thread memory is keyed per user, so two people
   *  sharing a browser each reopen their own last conversation. */
  userId: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  /** The app's other surfaces, reachable from the rail: this shell is the whole
   *  window when it is open, so the legacy tab strip is not rendered above it. */
  destinations: WorkspaceDestination[];
  activeDestination: string;
  onSelectDestination: (id: string) => void;
  /** A conversation the host already owns (src/copilot/ChatOnly.tsx). Absent means the
   *  ordinary behaviour: restore this browser's last thread for the project. */
  pinned?: WorkspacePin;
  /** The chat surface (FleetChat), which reads this shell's workspace state
   *  through WorkspaceContext instead of re-deriving projects and sessions. */
  children: ReactNode;
}

export function Workspace({
  org,
  orgs,
  onSelectOrg,
  user,
  userId,
  onSignIn,
  onSignOut,
  destinations,
  activeDestination,
  onSelectDestination,
  pinned,
  children,
}: Props) {
  const ws = useWorkspace(org, userId, pinned);
  const [navOpen, setNavOpen] = useState(false);

  // Inside the platform shell the banner (brand, sign-in, theme toggle), the rail (whose
  // entries are hardcoded and duplicate the platform's own nav) and the mast line are
  // the host's, and a second copy of each would sit on screen. What survives is the
  // context bar — project, agent, sessions — which nothing in the platform shows.
  if (isEmbedded()) {
    return (
      <div className="cobalt h-full min-h-0 flex flex-col bg-surface text-on-background">
        <SubHeader
          projectName={ws.project?.name ?? 'No project'}
          models={ws.models}
          model={ws.model}
          onModel={ws.setModel}
          modelLocked={ws.started}
          sessions={ws.sessions}
          activeThreadId={ws.threadId}
          onResume={ws.resume}
          onNewChat={ws.newChat}
          contextOpen={ws.contextOpen}
          onToggleContext={ws.toggleContext}
        />
        <div className="flex-1 min-w-0 min-h-0">
          <WorkspaceContext.Provider value={ws}>{children}</WorkspaceContext.Provider>
        </div>
      </div>
    );
  }

  return (
    <div className="cobalt min-h-dvh lg:h-dvh lg:overflow-hidden flex flex-col bg-surface text-on-background">
      <TopHeader
        user={user}
        connected={ws.ready}
        onSignIn={onSignIn}
        onSignOut={onSignOut}
        onToggleNav={() => setNavOpen((v) => !v)}
      />

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[var(--container-rail)_minmax(0,1fr)]">
        {navOpen ? (
          <div className="lg:hidden fixed inset-0 z-40 bg-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />
        ) : null}
        <NavRail
          orgName={org.name}
          orgs={orgs}
          activeOrgId={org.id}
          onSelectOrg={onSelectOrg}
          ready={ws.readyState}
          open={navOpen}
          destinations={destinations}
          activeDestination={activeDestination}
          onSelectDestination={onSelectDestination}
        />

        <main className="flex flex-col bg-surface min-w-0 min-h-0">
          <SubHeader
            projectName={ws.project?.name ?? 'No project'}
            models={ws.models}
            model={ws.model}
            onModel={ws.setModel}
            modelLocked={ws.started}
            sessions={ws.sessions}
            activeThreadId={ws.threadId}
            onResume={ws.resume}
            onNewChat={ws.newChat}
            contextOpen={ws.contextOpen}
            onToggleContext={ws.toggleContext}
          />
          <div className="flex-1 min-w-0 min-h-0">
            <WorkspaceContext.Provider value={ws}>{children}</WorkspaceContext.Provider>
          </div>
          <Footer />
        </main>
      </div>
    </div>
  );
}
