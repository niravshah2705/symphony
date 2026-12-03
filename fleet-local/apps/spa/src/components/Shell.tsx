import { useState, type FormEvent } from 'react';
import { api } from '../api';
import type { Org, OrgStatus, TenantMode, User } from '../types';
import { OnboardingWizard } from './OnboardingWizard';
import { OffboardWizard } from './OffboardWizard';
import { Thread } from '../assistant-ui/Thread';
import { Costs } from './Costs';
import { Credentials } from './Credentials';

type Tab = 'onboard' | 'chat' | 'costs' | 'credentials' | 'offboard';

const TAB_LABEL: Record<Tab, string> = {
  onboard: 'Onboarding',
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

export function Shell({
  user,
  orgs,
  onRefresh,
  onLogout,
}: {
  user: User;
  orgs: Org[];
  onRefresh: () => Promise<void>;
  onLogout: () => Promise<void>;
}) {
  const [activeOrgId, setActiveOrgId] = useState(orgs[0]?.id ?? '');
  const [tab, setTab] = useState<Tab>('onboard');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [dedicatedPool, setDedicatedPool] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [offboardStart, setOffboardStart] = useState(false);
  const [busy, setBusy] = useState(false);

  const activeOrg = orgs.find((o) => o.id === activeOrgId) ?? orgs[0];

  async function createOrg(e: FormEvent) {
    e.preventDefault();
    setError('');
    try {
      const { org } = await api.createOrg(name.trim(), dedicatedPool);
      setCreating(false);
      setName('');
      setDedicatedPool(false);
      await onRefresh();
      setActiveOrgId(org.id);
      setTab('onboard');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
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
  if (owner && activeOrg?.status !== 'offboarding') tabs.push('credentials');
  if (owner || activeOrg?.status === 'offboarding') tabs.push('offboard');

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">Fleet</div>
        {orgs.length > 0 ? (
          <select
            className="org-select"
            value={activeOrg?.id ?? ''}
            onChange={(e) => {
              setActiveOrgId(e.target.value);
              setConfirmDelete(false);
              setConfirmName('');
              setError('');
            }}
          >
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} · {MODE_LABEL[o.mode]}{STATUS_SUFFIX[o.status]}
              </option>
            ))}
          </select>
        ) : null}
        <button className="ghost" onClick={() => setCreating((v) => !v)}>
          + New org
        </button>
        <div className="spacer" />
        <span className="muted small">{user.email}</span>
        <button className="ghost" onClick={() => void onLogout()}>
          Sign out
        </button>
      </header>

      {creating ? (
        <form className="card inline-form" onSubmit={createOrg}>
          <input placeholder="Organisation name" value={name} onChange={(e) => setName(e.target.value)} required />
          <label className="muted small">
            <input
              type="checkbox"
              checked={dedicatedPool}
              onChange={(e) => setDedicatedPool(e.target.checked)}
            />{' '}
            Dedicated worker pool
          </label>
          <button className="primary" type="submit">
            Create
          </button>
          <span className="muted small">
            {dedicatedPool
              ? 'Own namespace and actor pool: isolated from every other org, slower to start.'
              : 'Runs in the shared namespace on the shared actor pool: starts fastest, capacity is shared.'}
          </span>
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
            {tab === 'chat' ? <Thread key={activeOrg.id} org={activeOrg} /> : null}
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
