// Native Fleet control-plane view for the platform workspace. It talks to the fleet control
// plane BFF (public/js/fleet-api.js), not the gateway, and shows the org lifecycle the fleet
// SPA owns: onboarding, costs, secure credentials, offboarding. Chat/A2A stays in the
// fleet app for now (phase 2) — this is the management surface.
//
// Tenant-derived data lives at module scope and is cleared by invalidate(), matching the
// contract app.js uses when the workspace changes underneath a mounted view.

import { el, clear, loading } from '../dom.js';
import { fleetApi, getFleetBase, FleetApiError } from '../fleet-api.js';

// Onboarding/teardown step order, mirroring the edge's step ids (types.ts). Rendering a
// fixed order — not Object.keys(states) — so a partial run still shows every step with its
// real status instead of dropping the ones that have not produced a row yet.
const ONBOARD_STEPS = ['org', 'namespace', 'project', 'plan', 'flexprice', 'key', 'workflow', 'agent', 'attach', 'limits'];
const OFFBOARD_STEPS = ['release', 'detach', 'key', 'workspace', 'team', 'namespace', 'substrate', 'flexprice', 'access'];
const STEP_LABEL = {
  org: 'Organization', namespace: 'Namespace', project: 'Project', plan: 'Plan', flexprice: 'Billing wallet',
  key: 'Model key', workflow: 'Workflow', agent: 'Agent', attach: 'Attach', limits: 'Rate limits',
  release: 'Release runs', detach: 'Detach agents', workspace: 'Workspace', team: 'Team',
  substrate: 'Substrate', access: 'Access',
};

const TABS = [
  { id: 'onboard', label: 'Onboarding' },
  { id: 'costs', label: 'Costs' },
  { id: 'credentials', label: 'Credentials' },
  { id: 'offboard', label: 'Offboarding' },
];

// Module-scope state the view mutates; invalidate() resets it.
let orgs = [];
let selectedId = '';
let activeTab = 'onboard';
let controller = null;      // AbortController for any in-flight stream
let streamDone = null;      // resolves when the current tab stream settles

export function invalidate() {
  controller?.abort();
  controller = null;
  orgs = [];
  selectedId = '';
  activeTab = 'onboard';
}

export async function renderFleet(view) {
  clear(view).append(loading('Connecting to the fleet control plane…'));
  if (!getFleetBase()) {
    clear(view).append(notConfigured());
    return;
  }
  try {
    const [{ user }, { orgs: list }] = await Promise.all([fleetApi.me(), fleetApi.listOrgs()]);
    orgs = Array.isArray(list) ? list : [];
    if (!orgs.some((o) => o.id === selectedId)) selectedId = orgs[0]?.id || '';
    paintShell(view, user);
    if (selectedId) await paintTab(view);
  } catch (err) {
    clear(view).append(errorPanel(err));
  }
}

function notConfigured() {
  return el('div', { class: 'page-head' }, [
    el('div', {}, [
      el('h1', {}, 'Fleet control plane'),
      el('p', { class: 'muted' }, 'This deployment has no fleet control plane configured, so there is nothing to manage here.'),
    ]),
  ]);
}

function errorPanel(err) {
  const configured = err instanceof FleetApiError ? err.configured : true;
  const heading = el('div', { class: 'page-head' }, [el('div', {}, [
    el('h1', {}, 'Fleet control plane'),
    el('p', { class: 'muted' }, configured ? 'The fleet control plane could not be reached.' : 'Not configured for this deployment.'),
  ])]);
  const body = el('div', { class: 'error-banner' }, err?.message || 'The fleet control plane request failed.');
  const retry = el('div', { class: 'fleet-actions' }, [
    el('button', { class: 'primary', type: 'button', onClick: () => renderFleet(document.getElementById('fleet-view-root') || bodyRoot(body)) }, 'Retry'),
  ]);
  return el('div', {}, [heading, body, retry]);
}

function bodyRoot(node) {
  return node.closest('main') || node.parentElement || document.body;
}

function paintShell(view, user) {
  const refresh = el('button', { class: 'ghost', type: 'button' }, 'Refresh');
  refresh.addEventListener('click', () => renderFleet(view));

  // The fleet app itself — creating an organization, projects and chat — is published at
  // /fleet/ on this same site. This view is the management surface and has no create-org
  // form, so the empty state below tells the operator to go there; this is the way there.
  const openApp = el('a', { class: 'ghost', href: '/fleet/', target: '_blank', rel: 'noopener' }, 'Open Fleet app');

  const orgSelect = el('select', { class: 'fleet-org-select', 'aria-label': 'Organization' });
  if (orgs.length === 0) {
    orgSelect.append(el('option', { value: '' }, 'No organizations yet'));
    orgSelect.disabled = true;
  } else {
    for (const org of orgs) {
      orgSelect.append(el('option', { value: org.id, selected: org.id === selectedId }, `${org.name} (${org.status})`));
    }
    orgSelect.addEventListener('change', async () => {
      selectedId = orgSelect.value;
      await paintTab(view);
    });
  }

  const tabButtons = TABS.map((tab) => {
    const btn = el('button', { class: `fleet-tab${tab.id === activeTab ? ' active' : ''}`, type: 'button', dataset: { tab: tab.id } }, tab.label);
    btn.addEventListener('click', async () => {
      activeTab = tab.id;
      tabNav.querySelectorAll('.fleet-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === activeTab));
      await paintTab(view);
    });
    return btn;
  });
  const tabNav = el('div', { class: 'fleet-tabs', role: 'tablist' }, tabButtons);

  const panel = el('section', { class: 'fleet-panel', id: 'fleet-panel', 'aria-live': 'polite' });

  clear(view).append(
    el('div', { class: 'page-head operational-head' }, [
      el('div', {}, [
        el('h1', {}, 'Fleet control plane'),
        el('p', { class: 'muted' }, `Managing agent infrastructure for ${user?.email || 'your account'}.`),
      ]),
      el('div', { class: 'fleet-controls' }, [orgSelect, refresh, openApp]),
    ]),
    tabNav,
    panel,
  );
}

async function paintTab(view) {
  const panel = view.querySelector('#fleet-panel');
  if (!panel) return;
  controller?.abort();
  controller = new AbortController();
  streamDone = null;
  if (!selectedId) { panel.replaceChildren(emptyOrg()); return; }
  panel.replaceChildren(loading('Loading…'));
  try {
    if (activeTab === 'onboard') await onboardTab(panel);
    else if (activeTab === 'costs') await costsTab(panel);
    else if (activeTab === 'credentials') await credentialsTab(panel);
    else if (activeTab === 'offboard') await offboardTab(panel);
  } catch (err) {
    if (err?.name === 'AbortError') return;
    panel.replaceChildren(el('div', { class: 'error-banner' }, err?.message || 'This section could not be loaded.'));
  }
}

function emptyOrg() {
  return el('div', { class: 'empty compact-empty' }, [
    el('h3', {}, 'No organization selected'),
    el('p', { class: 'muted' }, 'Create an organization from the fleet app, or ask its owner to invite you.'),
  ]);
}

function currentOrg() {
  return orgs.find((o) => o.id === selectedId) || null;
}

function statusPill(status) {
  const tone = status === 'done' || status === 'active' ? 'ok'
    : status === 'failed' || status === 'deleted' ? 'bad'
      : status === 'running' || status === 'offboarding' ? 'warn' : 'neutral';
  return el('span', { class: `status-pill ${tone}` }, status || 'pending');
}

// --- Onboarding ---

function stepList(steps, states) {
  return el('ol', { class: 'fleet-steps' }, steps.map((step) => {
    const st = states?.[step] || {};
    return el('li', { class: `fleet-step ${st.status || 'pending'}` }, [
      statusPill(st.status || 'pending'),
      el('span', { class: 'fleet-step-label' }, STEP_LABEL[step] || step),
      st.attempt > 1 ? el('span', { class: 'muted' }, `attempt ${st.attempt}`) : null,
      st.error ? el('span', { class: 'fleet-step-error' }, st.error) : null,
    ]);
  }));
}

async function onboardTab(panel) {
  const org = currentOrg();
  const { states } = await fleetApi.getOnboard(org.id);
  const list = stepList(ONBOARD_STEPS, states);
  const log = el('div', { class: 'fleet-stream-log', 'aria-live': 'polite' });
  const runBtn = el('button', { class: 'primary', type: 'button' }, org.status === 'active' ? 'Re-run onboarding' : 'Run onboarding');
  const busy = (msg) => { runBtn.disabled = true; log.textContent = msg; };
  const idle = () => { runBtn.disabled = false; };

  runBtn.addEventListener('click', () => {
    controller?.abort();
    controller = new AbortController();
    busy('Starting…');
    streamDone = fleetApi.runOnboard(org.id, (event, data) => {
      let payload = {};
      try { payload = JSON.parse(data); } catch (_) { /* keep going on a malformed frame */ }
      if (event === 'step' && payload.step) {
        states[payload.step] = payload;
        list.replaceChildren(...stepList(ONBOARD_STEPS, states).children);
        log.textContent = `${STEP_LABEL[payload.step] || payload.step}: ${payload.status}`;
      } else if (event === 'done') {
        log.textContent = payload.complete ? 'Onboarding complete.' : 'Onboarding paused — some steps did not finish.';
        idle();
      } else if (event === 'watching') {
        log.textContent = payload.message || 'Following a run started elsewhere…';
      } else if (event === 'error') {
        log.textContent = `Failed: ${payload.message || 'unknown error'}`;
        idle();
      }
    }, controller.signal).catch((err) => {
      if (err?.name !== 'AbortError') { log.textContent = `Failed: ${err.message}`; }
      idle();
    });
  });

  panel.replaceChildren(
    el('div', { class: 'fleet-section-head' }, [
      el('h2', {}, 'Onboarding'),
      el('span', {}, [el('span', { class: 'muted' }, 'status '), statusPill(org.status)]),
    ]),
    el('p', { class: 'muted' }, org.dedicated_pool ? 'Dedicated worker pool.' : 'Shared tenant namespace.'),
    el('div', { class: 'fleet-actions' }, [runBtn]),
    list,
    log,
  );
}

// --- Costs ---

function money(credits) {
  const value = Number(credits || 0);
  return `₹${(value / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

async function costsTab(panel) {
  const org = currentOrg();
  const data = await fleetApi.getCosts(org.id, 30);
  const fp = data.flexprice || {};
  const totals = fp.totals || {};
  const byProject = fp.byProject || {};
  const projects = Object.entries(byProject);

  const projRows = projects.length
    ? projects.map(([projectId, b]) => el('tr', {}, [
      el('td', {}, projectId),
      el('td', { class: 'num' }, String(b.totalTokens ?? 0)),
      el('td', { class: 'num' }, money(b.credits)),
      el('td', { class: 'num' }, String(Math.round(b.actorSeconds ?? 0))),
    ]))
    : [el('tr', {}, [el('td', { colspan: '4', class: 'muted' }, 'No project usage in this window.')])];

  panel.replaceChildren(
    el('div', { class: 'fleet-section-head' }, [el('h2', {}, 'Costs'), el('span', { class: 'muted' }, 'last 30 days')]),
    el('div', { class: 'fleet-summary' }, [
      summaryCard('Token credits', String(totals.credits ?? 0), `≈ ${money(totals.credits)}`),
      summaryCard('Tokens', String(totals.totalTokens ?? 0), `${totals.inputTokens ?? 0} in · ${totals.outputTokens ?? 0} out`),
      summaryCard('Actor time', `${Math.round(totals.actorSeconds ?? 0)}s`, 'compute seconds'),
    ]),
    el('table', { class: 'fleet-table' }, [
      el('thead', {}, el('tr', {}, [el('th', {}, 'Project'), el('th', { class: 'num' }, 'Tokens'), el('th', { class: 'num' }, 'Credits'), el('th', { class: 'num' }, 'Actor s')])),
      el('tbody', {}, projRows),
    ]),
    el('p', { class: 'muted' }, 'Credits are the ledger unit (100 credits = ₹1); figures come from the org’s FlexPrice wallet.'),
  );
}

function summaryCard(label, value, note) {
  return el('div', { class: 'fleet-summary-card' }, [
    el('span', { class: 'muted' }, label),
    el('strong', {}, value),
    el('small', { class: 'muted' }, note),
  ]);
}

// --- Credentials ---

async function credentialsTab(panel) {
  const org = currentOrg();
  const { credentials } = await fleetApi.getSecureCredentials(org.id);
  const list = Array.isArray(credentials) ? credentials : [];

  const rows = list.map((c) => {
    const mint = c.provider === 'openrouter' && c.mintable && c.source !== 'tenant';
    const action = mint
      ? el('button', { class: 'ghost', type: 'button' }, 'Mint a platform workspace key')
      : c.provider === 'qoder' || c.mode === 'pasted'
        ? el('a', { class: 'ghost', href: 'https://secrets.archagentix.com/', target: '_blank', rel: 'noopener' }, 'Provide a key securely')
        : null;
    if (action && action.tagName === 'BUTTON') {
      action.addEventListener('click', async () => {
        action.disabled = true;
        try {
          await fleetApi.setSecureCredential(org.id, { provider: 'openrouter', mode: 'workspace' });
          await credentialsTab(panel);
        } catch (err) {
          action.disabled = false;
          panel.querySelector('.fleet-cred-msg')?.replaceChildren(el('div', { class: 'error-banner' }, err.message));
        }
      });
    }
    return el('div', { class: 'fleet-cred-row' }, [
      el('strong', {}, c.provider),
      statusPill(c.wired ? 'done' : c.source === 'none' ? 'pending' : 'running'),
      el('span', { class: 'muted' }, `source: ${c.source}${c.mode ? ` · mode: ${c.mode}` : ''}${c.wired ? ' · wired' : ' · not wired'}`),
      action,
    ]);
  });

  panel.replaceChildren(
    el('div', { class: 'fleet-section-head' }, [el('h2', {}, 'Secure credentials')]),
    el('p', { class: 'muted' }, 'Vendor keys are never displayed. Paste a key through the encrypted share link; the platform can mint an OpenRouter workspace key where billing is platform-managed.'),
    el('div', { class: 'fleet-cred-list' }, rows.length ? rows : [el('p', { class: 'muted' }, 'No credential providers for this deployment.')]),
    el('div', { class: 'fleet-cred-msg' }),
  );
}

// --- Offboarding ---

async function offboardTab(panel) {
  const org = currentOrg();
  const { states } = await fleetApi.getOffboard(org.id);
  const list = stepList(OFFBOARD_STEPS, states);
  const log = el('div', { class: 'fleet-stream-log', 'aria-live': 'polite' });
  const confirm = el('input', { type: 'checkbox', id: 'fleet-offboard-confirm' });
  const confirmLabel = el('label', { for: 'fleet-offboard-confirm' }, `I understand this permanently removes “${org.name}” and all its infrastructure.`);
  const runBtn = el('button', { class: 'danger', type: 'button', disabled: true }, 'Start offboarding');
  confirm.addEventListener('change', () => { runBtn.disabled = !confirm.checked; });

  runBtn.addEventListener('click', () => {
    controller?.abort();
    controller = new AbortController();
    runBtn.disabled = true;
    log.textContent = 'Removing infrastructure…';
    fleetApi.runOffboard(org.id, (event, data) => {
      let payload = {};
      try { payload = JSON.parse(data); } catch (_) { /* ignore a malformed frame */ }
      if (event === 'step' && payload.step) {
        states[payload.step] = payload;
        list.replaceChildren(...stepList(OFFBOARD_STEPS, states).children);
        log.textContent = `${STEP_LABEL[payload.step] || payload.step}: ${payload.status}`;
      } else if (event === 'done') {
        log.textContent = payload.complete ? 'Offboarding complete.' : 'Offboarding paused — re-run to continue teardown.';
      } else if (event === 'error') {
        log.textContent = `Failed: ${payload.message || 'unknown error'}`;
        runBtn.disabled = false;
      }
    }, controller.signal).catch((err) => {
      if (err?.name !== 'AbortError') log.textContent = `Failed: ${err.message}`;
    });
  });

  panel.replaceChildren(
    el('div', { class: 'fleet-section-head' }, [el('h2', {}, 'Offboarding'), el('span', {}, [el('span', { class: 'muted' }, 'status '), statusPill(org.status)])]),
    el('p', { class: 'muted' }, org.status === 'deleted' ? 'This organization is already deleted.' : 'Teardown is owner-only and irreversible. It runs server-side and survives closing this tab.'),
    el('div', { class: 'fleet-confirm' }, [confirm, confirmLabel]),
    el('div', { class: 'fleet-actions' }, [runBtn]),
    list,
    log,
  );
}
