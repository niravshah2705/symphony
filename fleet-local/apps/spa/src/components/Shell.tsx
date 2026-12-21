import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { AGENT_CHOICES } from '../agentChoices';
import { isEmbedded } from '../embed/mode';
import type { Org, OrgStatus, SharedTenantStatus, TenantMode, User } from '../types';
import { OnboardingWizard } from './OnboardingWizard';
import { OffboardWizard } from './OffboardWizard';
import { Workspace } from '../copilot/Workspace';
import { ChatErrorBoundary } from '../copilot/ChatErrorBoundary';
import { FleetChat } from '../copilot/chat/FleetChat';
import { Costs } from './Costs';
import { Credentials } from './Credentials';
import { Harness } from './Harness';

type Tab = 'onboard' | 'harness' | 'chat' | 'costs' | 'credentials' | 'offboard';

const TAB_LABEL: Record<Tab, string> = {
  onboard: 'Onboarding',
  harness: 'Harness',
  chat: 'Chat',
  costs: 'Costs',
  credentials: 'Credentials',
  offboard: 'Offboarding',
};

// Where the org's objects live — the useful half of what the slug used to say, since the
// slug is now the uuid and no human can read it.
const MODE_LABEL: Record<TenantMode, string> = {
  legacy: 'legacy names',
  shared: 'shared pool',
  dedicated: 'own pool',
};

// A suspended org has to stay selectable: its owner is the only one who can undo it.
const STATUS_SUFFIX: Record<OrgStatus, string> = {
  active: '',
  disabled: ' — disabled',
  offboarding: ' — removing',
  deleted: ' — removed',
};

// Ticking everything sends no list at all, and the server stores that as "the whole
// catalog" — which is also what makes a model added to FLEET_MODELS later reach this org.
const ALL_AGENT_IDS = AGENT_CHOICES.map((c) => c.id);

export function Shell({
  user,
  orgs,
  sharedTenant,
  onRefresh,
  onLogout,
}: {
  user: User;
  orgs: Org[];
  /** From /api/me: whether this cluster can run an org in the shared tenant at all. Absent
   *  from an older BFF, which is treated as "available" rather than as a reason to block. */
  sharedTenant?: SharedTenantStatus;
  onRefresh: () => Promise<void>;
  onLogout: () => Promise<void>;
}) {
  const [activeOrgId, setActiveOrgId] = useState(orgs[0]?.id ?? '');
  const [tab, setTab] = useState<Tab>('onboard');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  // An unprovisioned shared tenant leaves a dedicated pool as the only runnable choice, so the
  // form starts there instead of offering a mode whose create route answers 409.
  const sharedReady = sharedTenant?.available ?? true;
  const [dedicatedPool, setDedicatedPool] = useState(!sharedReady);
  const [agents, setAgents] = useState<Set<string>>(new Set(ALL_AGENT_IDS));
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [offboardStart, setOffboardStart] = useState(false);
  const [busy, setBusy] = useState(false);

  // Inside the platform shell this app is the CONTENT, not the page: the host owns the
  // brand, the signed-in identity and sign-out, and the platform nav already lists the
  // fleet surfaces. What stays is what only the fleet BFF knows — the organisation
  // switcher, creating one, and the tab strip.
  const embedded = isEmbedded();

  const activeOrg = orgs.find((o) => o.id === activeOrgId) ?? orgs[0];

  async function createOrg(e: FormEvent) {
    e.preventDefault();
    setError('');
    // An empty selection must never reach the server: an empty list there means
    // "no restriction", so an org that wanted nothing would be provisioned everything.
    if (agents.size === 0) {
      setError('Select at least one agent. Onboarding needs one to attach to the project.');
      return;
    }
    const selected = agents.size === ALL_AGENT_IDS.length ? undefined : [...agents];
    try {
      // `|| !sharedReady` so what is sent matches the ticked box even if the state lagged the
      // capability read: a shared-mode POST against an unprovisioned tenant is a 409 the user
      // cannot act on.
      const { org } = await api.createOrg(name.trim(), dedicatedPool || !sharedReady, selected);
      setCreating(false);
      setName('');
      setDedicatedPool(!sharedReady);
      setAgents(new Set(ALL_AGENT_IDS));
      await onRefresh();
      setActiveOrgId(org.id);
      setTab('onboard');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function toggleAgent(id: string, on: boolean) {
    setAgents((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function openTab(next: Tab) {
    setTab(next);
    // Only the confirmation below may start a teardown, never a tab click.
    setOffboardStart(false);
  }

  async function setStatus(next: Exclude<OrgStatus, 'offboarding' | 'deleted'>) {
    if (!activeOrg) return;
    if (next === 'disabled' && !window.confirm(`Disable ${activeOrg.name}? Every agent call for this organisation is refused until it is enabled again.`)) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api.setOrgStatus(activeOrg.id, next);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function startDelete() {
    if (!activeOrg) return;
    setConfirmDelete(false);
    setConfirmName('');
    setOffboardStart(true);
    setTab('offboard');
  }

  const tabs: Tab[] = ['onboard', 'chat', 'costs'];
  const owner = activeOrg?.role === 'owner';
  // The harness config drives what the tenant runs with, so it sits beside the credentials
  // it references: owner-only, and hidden while the org is being torn down.
  if (owner && activeOrg?.status !== 'offboarding') tabs.push('harness', 'credentials');
  if (owner || activeOrg?.status === 'offboarding') tabs.push('offboard');

  function selectOrg(id: string) {
    setActiveOrgId(id);
    setConfirmDelete(false);
    setConfirmName('');
    setError('');
  }

  // The chat owns the whole window when it stands alone: its shell carries the header,
  // the workspace switcher, the sign-out and the theme toggle, so the admin chrome
  // above it would be a second of each. Its rail links back to the tabs below.
  // Embedded it is one tab among the others, under the platform's own chrome.
  const chatSurface = activeOrg ? (
    <ChatErrorBoundary>
      <Workspace
        key={activeOrg.id}
        org={activeOrg}
        orgs={orgs}
        onSelectOrg={selectOrg}
        user={user.email}
        userId={user.id}
        onSignIn={() => undefined}
        onSignOut={() => void onLogout()}
        destinations={tabs.filter((t) => t !== 'chat').map((t) => ({ id: t, label: TAB_LABEL[t] }))}
        activeDestination={tab}
        onSelectDestination={(id) => {
          const next = tabs.find((t) => t === id);
          if (next) openTab(next);
        }}
      >
        <FleetChat />
      </Workspace>
    </ChatErrorBoundary>
  ) : null;

  if (!embedded && activeOrg && tab === 'chat') return chatSurface;

  return (
    <div className={embedded && tab === 'chat' ? 'shell shell-wide' : 'shell'}>
      <header className="topbar">
        {embedded ? null : <div className="brand">Fleet</div>}
        {orgs.length > 0 ? (
          <select
            className="org-select"
            value={activeOrg?.id ?? ''}
            onChange={(e) => selectOrg(e.target.value)}
          >
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} · {MODE_LABEL[o.mode]}
                {o.agent_ids.length > 0 ? ` · ${o.agent_ids.length} agents` : ''}
                {STATUS_SUFFIX[o.status]}
              </option>
            ))}
          </select>
        ) : null}
        <button className="ghost" onClick={() => setCreating((v) => !v)}>
          + New org
        </button>
        {embedded ? null : (
          <>
            <div className="spacer" />
            <span className="muted small">{user.email}</span>
            <button className="ghost" onClick={() => void onLogout()}>
              Sign out
            </button>
          </>
        )}
      </header>

      {creating ? (
        <form className="card inline-form" onSubmit={createOrg}>
          <input placeholder="Organisation name" value={name} onChange={(e) => setName(e.target.value)} required />
          <label className="muted small" title={sharedReady ? undefined : sharedTenant?.missing.join(', ')}>
            <input
              type="checkbox"
              checked={dedicatedPool || !sharedReady}
              disabled={!sharedReady}
              onChange={(e) => setDedicatedPool(e.target.checked)}
            />{' '}
            Dedicated worker pool{sharedReady ? '' : ' — required on this cluster'}
          </label>
          <div className="agent-choices">
            <span className="muted small">Agents to create:</span>
            {AGENT_CHOICES.map((c) => (
              <label className="muted small" key={c.id} title={c.note}>
                <input
                  type="checkbox"
                  checked={agents.has(c.id)}
                  onChange={(e) => toggleAgent(c.id, e.target.checked)}
                />{' '}
                {c.label}
                {c.experimental ? ' (rendered, not in the picker yet)' : ''}
              </label>
            ))}
          </div>
          <button className="primary" type="submit">
            Create
          </button>
          <span className="muted small">
            {!sharedReady
              ? `No shared tenant on this cluster (${sharedTenant?.missing.join(', ') || 'unknown'}). Orgs get their own namespace and pool; cluster setup provisions the shared one via ${sharedTenant?.owner}.`
              : dedicatedPool
                ? 'Own namespace and actor pool: isolated from every other org, slower to start.'
                : 'Runs in the shared namespace on the shared actor pool: starts fastest, capacity is shared.'}
          </span>
          {agents.size < ALL_AGENT_IDS.length ? (
            <span className="muted small">
              Onboarding creates only the selected agents. You can change this later on the Harness tab, then re-run onboarding.
            </span>
          ) : null}
          {error ? <span className="error">{error}</span> : null}
        </form>
      ) : null}

      {!activeOrg ? (
        <div className="center muted">Create an organisation to begin onboarding.</div>
      ) : (
        <>
          {owner && activeOrg.status !== 'offboarding' ? (
            <div className="row">
              {activeOrg.status === 'active' ? (
                <button className="ghost" disabled={busy} onClick={() => void setStatus('disabled')}>
                  Disable organisation
                </button>
              ) : (
                <button className="primary" disabled={busy} onClick={() => void setStatus('active')}>
                  Enable organisation
                </button>
              )}
              <button className="ghost danger" disabled={busy} onClick={() => setConfirmDelete((v) => !v)}>
                Delete organisation…
              </button>
              {activeOrg.status === 'disabled' ? (
                <span className="muted small">Disabled: agent calls are refused, infrastructure is untouched.</span>
              ) : null}
            </div>
          ) : null}

          {confirmDelete && activeOrg.status !== 'offboarding' ? (
            <form
              className="card inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                startDelete();
              }}
            >
              <span className="error small">
                Delete {activeOrg.name}: its agents, LiteLLM team and key
                {activeOrg.mode === 'shared'
                  ? ' are torn down in the shared namespace, which stays for the other orgs'
                  : ', with the namespace and worker pool, are torn down'}{' '}
                and the subscription is cancelled. You and every other member lose access.
                Projects, sessions and cost history are kept. This cannot be undone.
              </span>
              <input
                placeholder={`type "${activeOrg.name}" to confirm`}
                value={confirmName}
                onChange={(e) => setConfirmName(e.target.value)}
                aria-label="organisation name"
              />
              <button className="danger" type="submit" disabled={confirmName.trim() !== activeOrg.name}>
                Delete permanently
              </button>
              <button className="ghost" type="button" onClick={() => setConfirmDelete(false)}>
                Cancel
              </button>
            </form>
          ) : null}

          <nav className="tabs">
            {tabs.map((t) => (
              <button key={t} className={tab === t ? 'tab active' : 'tab'} onClick={() => openTab(t)}>
                {TAB_LABEL[t]}
              </button>
            ))}
          </nav>
          <main className="content">
            {tab === 'onboard' ? <OnboardingWizard key={activeOrg.id} org={activeOrg} /> : null}
            {tab === 'harness' && owner ? <Harness key={activeOrg.id} org={activeOrg} /> : null}
            {tab === 'chat' ? chatSurface : null}
            {tab === 'costs' ? <Costs key={activeOrg.id} org={activeOrg} /> : null}
            {tab === 'credentials' && owner ? <Credentials key={activeOrg.id} org={activeOrg} /> : null}
            {tab === 'offboard' ? (
              <OffboardWizard
                key={activeOrg.id}
                org={activeOrg}
                autoStart={offboardStart}
                onFinished={() => {
                  setOffboardStart(false);
                  setTab('onboard');
                  setActiveOrgId('');
                  void onRefresh();
                }}
              />
            ) : null}
          </main>
        </>
      )}
    </div>
  );
}
