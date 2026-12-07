import { useState, type ReactNode } from 'react';
import type { Org } from '../types';
import { useWorkspace } from './useWorkspace';
import { WorkspaceContext } from './workspaceContext';
import { TopHeader } from './TopHeader';
import { NavRail } from './NavRail';
import { SubHeader } from './SubHeader';
import { WaterfallCard } from './WaterfallCard';
import { Footer } from './Footer';

interface Props {
  org: Org;
  orgs: { id: string; name: string }[];
  onSelectOrg: (id: string) => void;
  user: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  /** The chat surface (FleetChat), which reads this shell's workspace state
   *  through WorkspaceContext instead of re-deriving projects and sessions. */
  children: ReactNode;
}

export function Workspace({ org, orgs, onSelectOrg, user, onSignIn, onSignOut, children }: Props) {
  const ws = useWorkspace(org);
  const [workflowVisible, setWorkflowVisible] = useState(true);
  const [navOpen, setNavOpen] = useState(false);

  return (
    <div className="min-h-screen flex flex-col bg-surface text-on-background">
      <TopHeader
        user={user}
        connected={ws.ready}
        onSignIn={onSignIn}
        onSignOut={onSignOut}
        onToggleNav={() => setNavOpen((v) => !v)}
      />

      <div className="flex-1 grid grid-cols-1 lg:grid-cols-[240px_minmax(0,1fr)_320px]">
        {navOpen ? (
          <div className="lg:hidden fixed inset-0 z-40 bg-black/40" onClick={() => setNavOpen(false)} aria-hidden="true" />
        ) : null}
        <NavRail
          orgName={org.name}
          orgs={orgs}
          activeOrgId={org.id}
          onSelectOrg={onSelectOrg}
          ready={ws.readyState}
          open={navOpen}
        />

        <main className="flex flex-col bg-surface min-w-0 border-r border-outline-variant">
          <SubHeader
            projectName={ws.project?.name ?? 'No project'}
            workflowVisible={workflowVisible}
            onToggleWorkflow={() => setWorkflowVisible((v) => !v)}
            models={ws.models}
            model={ws.model}
            onModel={ws.setModel}
            modelLocked={ws.started || Boolean(ws.active)}
            sessions={ws.sessions}
            activeThreadId={ws.threadId}
            onResume={ws.resume}
            onNewChat={ws.newChat}
          />
          <div className="flex-1 min-w-0 min-h-0">
            <WorkspaceContext.Provider value={ws}>{children}</WorkspaceContext.Provider>
          </div>
          <Footer />
        </main>

        {workflowVisible ? (
          <aside className="border-t lg:border-t-0 lg:border-l border-outline-variant bg-surface-container-low p-gutter-md flex flex-col gap-gutter-md">
            <WaterfallCard />
          </aside>
        ) : null}
      </div>
    </div>
  );
}
