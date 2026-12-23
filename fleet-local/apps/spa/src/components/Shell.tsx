import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { isEmbedded } from '../embed/mode';
import type { CreateOptions, HarnessFeature, Org, OrgStatus, SharedTenantStatus, TenantMode, User } from '../types';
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
  // The simplified create ask: harness × model × features, with the SERVER deriving which
  // catalog row that is (qoder + a2ui → qoder-a2ui) — no more picking among the mapping
  // twins. `wholeCatalog` preserves the old "create everything" behavior for parity.
  const [options, setOptions] = useState<CreateOptions | null>(null);
  const [runtime, setRuntime] = useState('');
  const [model, setModel] = useState('');
  const [features, setFeatures] = useState<Set<HarnessFeature>>(new Set());
  const [wholeCatalog, setWholeCatalog] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [offboardStart, setOffboardStart] = useState(false);
  const [busy, setBusy] = useState(false);

  // The options are deployment configuration (FLEET_MODELS + image-gated BYO rows), read
  // once. If the fetch fails the form still creates a whole-catalog org — a dead dropdown
  // is no reason to block onboarding.
  useEffect(() => {
    let cancelled = false;
    api
      .getCreateOptions()
      .then((o) => {
        if (cancelled) return;
        setOptions(o);
        const settled = o.rows.filter((r) => !r.experimental);
        const pool = settled.length > 0 ? settled : o.rows;
        setRuntime(pool[0]?.runtime ?? '');
        setModel(pool.find((r) => r.runtime === (pool[0]?.runtime ?? ''))?.model ?? '');
      })
      .catch(() => {
        if (!cancelled) setWholeCatalog(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Inside the platform shell this app is the CONTENT, not the page: the host owns the
  // brand, the signed-in identity and sign-out, and the platform nav already lists the
  // fleet surfaces. What stays is what only the fleet BFF knows — the organisation
  // switcher, creating one, and the tab strip.
  const embedded = isEmbedded();

  const activeOrg = orgs.find((o) => o.id === activeOrgId) ?? orgs[0];

  const runtimes = options ? [...new Set(options.rows.map((r) => r.runtime))] : [];
  const models = options
    ? [...new Map(options.rows.filter((r) => r.runtime === runtime).map((r) => [r.model, r.label])).entries()]
    : [];
  const candidates = options?.rows.filter((r) => r.runtime === runtime && r.model === model) ?? [];
  // A feature is offered only when some row for the chosen pair could carry it — an
  // always-on checkbox that can never be satisfied is how the old row list confused people.
  const featureOffered = (id: HarnessFeature): boolean =>
    id === 'memory' ||
    (id === 'a2ui'
      ? candidates.some((r) => r.surfaces === 'a2ui')
      : id === 'decision'
        ? candidates.some((r) => r.decisionHook)
        : candidates.some((r) => r.hitl !== null));

  async function createOrg(e: FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    const askSetup = !wholeCatalog && options !== null;
    if (askSetup && (!runtime || !model)) {
      setError('Pick a harness and model, or tick "provision the whole catalog".');
      return;
    }
    try {
      // `|| !sharedReady` so what is sent matches the ticked box even if the state lagged the
      // capability read: a shared-mode POST against an unprovisioned tenant is a 409 the user
      // cannot act on.
      const { org, setupNotes } = await api.createOrg(
        name.trim(),
        dedicatedPool || !sharedReady,
        undefined,
        askSetup ? { runtime, model, features: [...features] } : undefined,
      );
      setCreating(false);
      setName('');
      setDedicatedPool(!sharedReady);
      setFeatures(new Set());
      if (setupNotes && setupNotes.length > 0) setNotice(setupNotes.join(' '));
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
          {options && !wholeCatalog ? (
            <>
              <div className="agent-choices">
                <label className="muted small">
                  Harness:{' '}
                  <select value={runtime} onChange={(e) => { setRuntime(e.target.value); setModel(''); }}>
                    {runtimes.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                </label>
                <label className="muted small">
                  Model:{' '}
                  <select value={model} onChange={(e) => { setModel(e.target.value); setFeatures(new Set()); }}>
                    <option value="">—</option>
                    {models.map(([m, label]) => (
                      <option key={m} value={m}>{label}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="agent-choices">
                <span className="muted small">Features:</span>
                {options.features.map((f) => (
                  <label className="muted small" key={f.id} title={featureOffered(f.id) ? f.note : `No ${runtime} × ${model || '—'} row provides this.`}>
                    <input
                      type="checkbox"
                      disabled={!featureOffered(f.id) || !model}
                      checked={features.has(f.id)}
                      onChange={(e) =>
                        setFeatures((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(f.id);
                          else next.delete(f.id);
                          return next;
                        })
                      }
                    />{' '}
                    {f.label}
                  </label>
                ))}
              </div>
              <label className="muted small">
                <input type="checkbox" checked={wholeCatalog} onChange={(e) => setWholeCatalog(e.target.checked)} />{' '}
                Advanced: provision the whole catalog instead of one derived harness
              </label>
              {model && candidates.some((r) => r.experimental) ? (
                <span className="muted small">This pair is experimental; the derived row may change.</span>
              ) : null}
            </>
          ) : (
            <label className="muted small">
              <input
                type="checkbox"
                checked={wholeCatalog || !options}
                disabled={!options}
                onChange={(e) => setWholeCatalog(e.target.checked)}
              />{' '}
              {options
                ? 'Provision the whole catalog (create every harness row)'
                : 'Loading harness options… creating the whole catalog'}
            </label>
          )}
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
          {!wholeCatalog && options ? (
            <span className="muted small">
              The server picks which harness configuration matches your answers. Change it later on the Harness tab, then re-run onboarding.
            </span>
          ) : null}
          {error ? <span className="error">{error}</span> : null}
        </form>
      ) : null}
      {/* The derivation notes outlive the form: they explain the created org's row choice. */}
      {notice ? <div className="muted small">{notice}</div> : null}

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
