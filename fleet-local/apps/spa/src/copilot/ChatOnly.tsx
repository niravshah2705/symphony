import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { Org, User } from '../types';
import { ChatErrorBoundary } from './ChatErrorBoundary';
import { FleetChat } from './chat/FleetChat';
import { Workspace } from './Workspace';
import type { WorkspacePin } from './useWorkspace';

/**
 * Why the mount could not show a chat, in the host's words.
 *
 * The platform's own view renders the fallback (`public/js/views/agent.js` puts a
 * platform-chrome message in its place), so the reason has to cross the mount boundary
 * rather than stay a string inside the shadow tree.
 */
export type FleetChatUnavailable = 'no-session' | 'no-org' | 'no-thread';

export interface ChatOnlyProps {
  /** The conversation to open, as the host names it. Pinned into the workspace state machine. */
  pin: WorkspacePin;
  /**
   * The host's workspace, matched against the fleet org list — never forwarded. Fleet org ids
   * are uuids and platform org ids are `services/org` identifiers, and both halves stamp
   * `x-fleet-org-id`, so an unmatched id sent straight through would read one tenant's project
   * list with another tenant's conversation. Only an id this call actually returned is used.
   */
  hint?: { id?: string; name?: string; projectId?: string };
  onUnavailable?: (reason: FleetChatUnavailable, detail: string) => void;
}

type Phase =
  | { state: 'loading' }
  | { state: 'unavailable'; reason: FleetChatUnavailable; detail: string }
  | { state: 'ready'; user: User; org: Org; why: string };

/**
 * The fleet chat as one surface, for a host that owns the rest of the page.
 *
 * `App.tsx` decides the same thing from a tab strip; this decides it from a mount request, and
 * deliberately shows less: no org admin, no rail, no sign-in. It is the `Shell.tsx` chat surface
 * with the shell taken away, which is why it renders `Workspace` rather than re-implementing it —
 * the SubHeader's project/model/session bar and the Context Inspector toggle come from there, and
 * a second copy of that logic is a second thing to keep in sync with the panel.
 */
export function ChatOnly({ pin, hint, onUnavailable }: ChatOnlyProps) {
  const [phase, setPhase] = useState<Phase>(() => (pin.threadId ? { state: 'loading' } : { state: 'unavailable', reason: 'no-thread', detail: 'No conversation was named for this mount.' }));

  useEffect(() => {
    if (phase.state !== 'loading') return;
    let cancelled = false;
    void (async () => {
      try {
        const { user, orgs } = await api.me();
        if (cancelled) return;
        const picked = pickOrg(orgs, hint);
        if (!picked) {
          setPhase({
            state: 'unavailable',
            reason: 'no-org',
            detail: orgs.length
              ? `None of your ${orgs.length} fleet organisation${orgs.length === 1 ? '' : 's'} matches ${hint?.name || hint?.id || 'this workspace'}.`
              : 'This account has no fleet organisation yet.',
          });
          return;
        }
        if (!user.id) {
          setPhase({ state: 'unavailable', reason: 'no-session', detail: 'The fleet control plane returned no user id for this session.' });
          return;
        }
        setPhase({ state: 'ready', user, org: picked.org, why: picked.why });
      } catch (err) {
        if (cancelled) return;
        // 401 is the ordinary "the platform session does not reach the BFF" answer; anything
        // else is the control plane being down, which the host must be able to tell apart.
        const unauthorized = err instanceof ApiError && err.status === 401;
        setPhase({
          state: 'unavailable',
          reason: 'no-session',
          detail: unauthorized
            ? 'The fleet control plane did not accept your platform session.'
            : `The fleet control plane could not be reached: ${String(err)}`,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
    // The hint is read once: a mount whose conversation changes is a new mount (the host keys the
    // React tree by thread), and re-resolving on a hint-object identity change would re-fetch
    // /api/me on every host render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (phase.state === 'unavailable') onUnavailable?.(phase.reason, phase.detail);
  }, [onUnavailable, phase]);

  if (phase.state === 'loading') {
    return (
      <div className="h-full flex items-center justify-center px-gutter-lg py-section font-body text-body-sm text-on-surface-variant">
        Opening this conversation on the fleet agent…
      </div>
    );
  }

  if (phase.state === 'unavailable') {
    // Rendered as well as reported: a host that ignores onUnavailable must still say why the
    // pane is empty. The platform message replaces this one when it does handle it.
    return (
      <div className="h-full flex items-center justify-center px-gutter-lg py-section text-center">
        <p className="max-w-reading font-body text-body-sm text-on-surface-variant">{phase.detail}</p>
      </div>
    );
  }

  return (
    <ChatErrorBoundary>
      <Workspace
        key={`${phase.org.id}:${pin.threadId ?? ''}`}
        org={phase.org}
        orgs={[phase.org]}
        onSelectOrg={() => undefined}
        user={phase.user.email}
        userId={phase.user.id}
        onSignIn={() => undefined}
        onSignOut={() => undefined}
        destinations={[]}
        activeDestination=""
        onSelectDestination={() => undefined}
        pinned={{ threadId: pin.threadId, projectId: hint?.projectId }}
      >
        <FleetChat />
      </Workspace>
    </ChatErrorBoundary>
  );
}

/**
 * Match the host's workspace to a fleet organisation, or name nothing.
 *
 * Three answers, in order of trust: the fleet id (a mount from the Fleet view already knows it),
 * then the platform's name against the org's name and slug — `Org.slug` is the uuid form for orgs
 * predating uuid slugs, whose names the platform still carries — then, only when the account has
 * exactly one org, that org. A multi-org account gets no fallback: picking `orgs[0]` there would
 * answer the person's question about a tenant they did not ask about, and the transcript, the
 * model list and the Context Inspector would all be that other tenant's.
 */
export function pickOrg(orgs: Org[], hint?: { id?: string; name?: string }): { org: Org; why: string } | null {
  const id = (hint?.id ?? '').trim();
  const name = (hint?.name ?? '').trim().toLowerCase();
  if (id) {
    const direct = orgs.find((o) => o.id === id || o.slug === id);
    if (direct) return { org: direct, why: 'id' };
  }
  if (name) {
    const byName = orgs.find((o) => o.name.trim().toLowerCase() === name || o.slug.trim().toLowerCase() === name);
    if (byName) return { org: byName, why: 'name' };
  }
  if (orgs.length === 1 && orgs[0]) return { org: orgs[0], why: 'only' };
  return null;
}
