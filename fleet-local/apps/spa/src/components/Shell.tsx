import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { isEmbedded } from '../embed/mode';
import type { CreateOptions, Org, OrgStatus, SharedTenantStatus, TenantMode, User } from '../types';
import { OnboardingWizard } from './OnboardingWizard';
import { OffboardWizard } from './OffboardWizard';
import { Workspace } from '../copilot/Workspace';
import { ChatErrorBoundary } from '../copilot/ChatErrorBoundary';
import { FleetChat } from '../copilot/chat/FleetChat';
import { Costs } from './Costs';
import { Credentials } from './Credentials';
import { Harness } from './Harness';
import { PluginPicker, SystemMessagePicker, type SystemMessageDraft } from './Pickers';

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
  // The whole create ask: one harness × model, the MCP servers to bind, whether the runner
  // may pause for approvals, and the system prompt. Which pool the tenant lands on is not a
  // question — the server answers it from what the cluster has provisioned and reports the
  // answer in the notes below. The server DERIVES the catalog row from these answers (qoder +
  // a2ui-tools → qoder-a2ui), so nobody has to choose among the mapping twins, and what it
  // stores is the same OrgOnboardConfig the Harness tab edits afterwards.
  const [options, setOptions] = useState<CreateOptions | null>(null);
  const [optionsError, setOptionsError] = useState('');
  const [runtime, setRuntime] = useState('');
  const [model, setModel] = useState('');
  const [plugins, setPlugins] = useState<string[]>([]);
  const [hitl, setHitl] = useState(false);
  const [systemDraft, setSystemDraft] = useState<SystemMessageDraft>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [offboardStart, setOffboardStart] = useState(false);
  const [busy, setBusy] = useState(false);

  // The options are deployment configuration (FLEET_MODELS + image-gated BYO rows), read
  // once. A failure here used to fall back to "create the whole catalog", which turned a
  // dead dropdown into an org nobody asked for; now it blocks the form and says why, because
  // the only real cause is a control plane older than this bundle.
  useEffect(() => {
    let cancelled = false;
    api
      .getCreateOptions()
      .then((o) => {
        if (cancelled) return;
        if (!o.plugins || o.plugins.length === 0) {
          setOptionsError('This fleet control plane predates the plugin picker — rebuild fleet-bff (fleet-local/scripts/50-bff-spa.sh).');
          return;
        }
        setOptions(o);
        setPlugins(o.defaultPluginIds ?? []);
        const settled = o.rows.filter((r) => !r.experimental);
        const pool = settled.length > 0 ? settled : o.rows;
        setRuntime(pool[0]?.runtime ?? '');
        setModel(pool.find((r) => r.runtime === (pool[0]?.runtime ?? ''))?.model ?? '');
      })
      .catch((err) => {
        if (!cancelled) setOptionsError(err instanceof Error ? err.message : String(err));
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
  // Absent from an older BFF, and treated as "available" — the create route now falls back to a
  // dedicated pool on its own, so this is only the sentence explaining what the org got.
  const sharedReady = sharedTenant?.available ?? true;
  // Approval pausing is a promise the runner makes, not a server the tenant dials, so it is
  // offered only when some row for the chosen pair can carry it — a checkbox that can never be
  // satisfied is what made the old feature list confusing.
  const hitlOffered = candidates.some((r) => r.hitl !== null);

  function resetForm() {
    setName('');
    setHitl(false);
    setSystemDraft({});
    setPlugins(options?.defaultPluginIds ?? []);
  }

  async function createOrg(e: FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!runtime || !model) {
      setError('Pick a harness and a model.');
      return;
    }
    try {
      const { org, setupNotes } = await api.createOrg(name.trim(), {
        runtime,
        model,
        pluginIds: plugins,
        ...(hitl && hitlOffered ? { hitl: true } : {}),
        ...(systemDraft.systemMessage !== undefined ? { systemMessage: systemDraft.systemMessage } : {}),
      });
      setCreating(false);
      resetForm();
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
          {optionsError ? (
            <span className="error small">{optionsError}</span>
          ) : !options ? (
            <span className="muted small">Loading harness options…</span>
          ) : (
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
                  <select value={model} onChange={(e) => setModel(e.target.value)}>
                    <option value="">—</option>
                    {models.map(([m, label]) => (
                      <option key={m} value={m}>{label}</option>
                    ))}
                  </select>
                </label>
                {model && candidates.some((r) => r.experimental) ? (
                  <span className="muted small">This pair is experimental; the derived row may change.</span>
                ) : null}
              </div>
              <div className="agent-choices">
                <span className="small">Plugins &amp; MCP servers</span>
                <PluginPicker plugins={options.plugins} value={plugins} onChange={(next) => setPlugins(next ?? options.plugins.map((p) => p.id))} />
                <label className="muted small" title={hitlOffered ? 'The runner parks each turn for an approval before a tool call leaves the workspace.' : `No ${runtime} × ${model || '—'} row can pause for approvals.`}>
                  <input type="checkbox" disabled={!hitlOffered} checked={hitl} onChange={(e) => setHitl(e.target.checked)} />{' '}
                  Ask before tool calls
                </label>
              </div>
              <div className="agent-choices">
                <span className="small">System prompt</span>
                <SystemMessagePicker presets={options.systemPresets} value={systemDraft} onChange={setSystemDraft} />
              </div>
            </>
          )}
          <button className="primary" type="submit" disabled={!!optionsError || !options}>
            Create
          </button>
          <span className="muted small">
            {options
              ? 'One harness, the servers it can dial and the prompt it runs with. The server picks which catalog row that is and which pool has room; change either later on the Harness tab and re-run onboarding.'
              : ''}
          </span>
          {!sharedReady && sharedTenant ? (
            <span className="muted small">
              No shared tenant on this cluster ({sharedTenant.missing.join(', ') || 'unknown'}), so new orgs get their own namespace and
              worker pool; cluster setup provisions the shared one via {sharedTenant.owner}.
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
