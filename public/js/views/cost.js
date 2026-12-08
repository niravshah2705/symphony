import { api } from '../api.js';
import { el, clear, loading, toast } from '../dom.js';
import { formatNumber, formatDate, getLocale } from '../i18n.js';
import { payRecharge, isSettled, packageLabel } from '../recharge.js';
import { getAuthenticationState } from '../auth.js';

// Cost monitoring + billing. Per-organization / project / user / task usage with
// task drill-down, backed by first-party LLM metering (services/gateway billing
// API). All org scoping is resolved server-side; the client never sends an org id.
// Every value is rendered via el()/textContent — never innerHTML — so org/project
// names and task titles can't inject markup (xss-frontend checklist).

const GROUPS = [
  { key: 'project', label: 'Project' },
  { key: 'user', label: 'User' },
  { key: 'task', label: 'Task' },
  { key: 'day', label: 'Day' },
  { key: 'billingSource', label: 'Who paid' },
];
const PERIODS = [
  { key: 'day', label: 'Last 24h' },
  { key: 'week', label: 'Last 7 days' },
  { key: 'month', label: 'Last 30 days' },
];

let groupBy = 'project';
let period = 'week';

// The gate's four states, spelled out. A negative wallet (only a platform debit
// can make one) and an unreadable one are both different facts from "out of
// credit", and each needs its own words on the page a customer reads before paying.
const FUND_STATE_LABEL = {
  available: 'Available',
  exhausted: 'Out of credit',
  negative: 'Negative',
  unknown: 'Unknown',
};

function inr(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '—';
  return new Intl.NumberFormat(getLocale(), { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(amount);
}

/**
 * Credits, for the figures that are money the org holds.
 *
 * The server sends a decimal string of whole credits (or `null` when the gate could not
 * read the wallet). `null` must not reach `inr()`-style formatting: ₹0.00 on this page
 * means "you are out of credit", which is a different fact from "we do not know".
 */
function creditText(value) {
  return value === null || value === undefined ? '—' : formatNumber(Number(value));
}

/** The same figure with its unit spelled, for a value that stands alone in a cell. */
function creditAmount(value) {
  const text = creditText(value);
  return text === '—' ? text : `${text} credits`;
}

function metric(label, value, note) {
  return el('article', { class: 'metric-card' }, [
    el('span', { class: 'metric-label' }, label),
    el('strong', { class: 'metric-value' }, value),
    note ? el('span', { class: 'metric-note' }, note) : null,
  ]);
}

/** One "who paid" series, with zeros rather than gaps when the billing service
 * predates the split (a missing series must never read as an unmeasured one). */
function sourceSeries(summary, source) {
  const week = summary.spend && summary.spend.week;
  const bySource = summary.bySource && summary.bySource.week && summary.bySource.week.sources;
  const series = bySource && bySource[source];
  if (series) {
    return {
      runs: Number(series.runs) || 0,
      tokens: Number(series.tokens) || 0,
      costTokenCredits: Number(series.costTokenCredits) || 0,
      costCredits: series.costCredits ?? null,
      notionalTokenCredits: Number(series.notionalTokenCredits) || 0,
      notionalCredits: series.notionalCredits ?? null,
    };
  }
  return source === 'customer'
    ? { runs: 0, tokens: 0, costTokenCredits: 0, costCredits: '0.00', notionalTokenCredits: 0, notionalCredits: '0.00' }
    : {
        runs: (week && Number(week.runs)) || 0,
        tokens: (week && Number(week.tokens)) || 0,
        costTokenCredits: (week && Number(week.costTokenCredits)) || 0,
        costCredits: (week && week.costCredits) ?? '0.00',
        notionalTokenCredits: 0,
        notionalCredits: '0.00',
      };
}

/**
 * The guest demo cost tab (GET /api/demo/cost). Demo-org rows only — the
 * server filters by the demo org, so there is nothing tenant-specific to hide
 * here; the group-by, drill-down, wallet, and recharge surfaces of the real
 * Cost page are simply not part of this projection.
 */
async function renderGuestDemoCost(view) {
  clear(view).append(loading('Loading demo cost…'));
  let data;
  try {
    data = await api.getDemoCost();
  } catch (err) {
    clear(view).append(
      el('div', { class: 'page-head' }, [el('div', {}, [el('h1', {}, 'Cost'), el('p', { class: 'muted' }, 'Guest demo usage.')])]),
      el('div', { class: 'empty operational-empty' }, [
        el('h2', {}, 'Demo cost data is not available yet'),
        el('p', { class: 'muted' }, (err && err.message) || 'The gateway could not be reached.'),
      ]),
    );
    return;
  }
  const totals = (data && data.totals) || {};
  const perRun = Array.isArray(data && data.perRun) ? data.perRun : [];
  const rows = perRun.map((r) => el('tr', {}, [
    el('td', {}, formatDate(r.createdAt)),
    el('td', {}, r.model || 'unknown'),
    el('td', {}, formatNumber(r.inputTokens || 0)),
    el('td', {}, formatNumber(r.outputTokens || 0)),
    el('td', {}, creditAmount(r.credits || 0)),
  ]));
  clear(view).append(
    el('div', { class: 'page-head operational-head' }, [
      el('div', {}, [
        el('h1', {}, 'Cost'),
        el('p', { class: 'muted' }, `Guest demo spending only — the ${Number(data && data.runs) || 0} Games Archagentix runs in the last ${Number(data && data.windowDays) || 30} days. Sign in for your organization's full cost view.`),
      ]),
    ]),
    el('div', { class: 'metrics-grid' }, [
      metric('Demo runs', formatNumber(data && data.runs)),
      metric('Input tokens', formatNumber(totals.inputTokens || 0)),
      metric('Output tokens', formatNumber(totals.outputTokens || 0)),
      metric('Credits spent', creditAmount(totals.credits || 0), data && data.budgetCredits ? `Budget: ${formatNumber(data.budgetCredits)} credits / ${formatNumber(data.windowDays)}d` : undefined),
    ]),
    rows.length
      ? el('table', { class: 'table' }, [
        el('thead', {}, [el('tr', {}, [el('th', {}, 'When'), el('th', {}, 'Model'), el('th', {}, 'In'), el('th', {}, 'Out'), el('th', {}, 'Credits')])]),
        el('tbody', {}, rows),
      ])
      : el('div', { class: 'empty operational-empty' }, [
        el('h2', {}, 'No demo runs yet'),
        el('p', { class: 'muted' }, 'Open the Agent workspace and let Games Archagentix build its first game — it will show up here.'),
      ]),
    el('p', { class: 'muted' }, [
      'Only the demo organization\'s own rows are exposed on this page. ',
      el('a', { href: '#/settings' }, 'Sign in'),
      ' for per-project, per-user, and per-task cost with billing controls.',
    ]),
  );
}

export async function renderCost(view) {
  const session = getAuthenticationState();
  if (!session.authenticated && Boolean(session.publicDemo && session.publicDemo.cost)) {
    await renderGuestDemoCost(view);
    return;
  }
  clear(view).append(loading('Loading cost & billing…'));
  let summary;
  try {
    summary = await api.billing.getSummary();
  } catch (err) {
    clear(view).append(
      el('div', { class: 'page-head' }, [el('div', {}, [el('h1', {}, 'Cost'), el('p', { class: 'muted' }, 'Usage and billing.')])]),
      el('div', { class: 'empty operational-empty' }, [
        el('h2', {}, 'Cost data is not available yet'),
        el('p', { class: 'muted' }, (err && err.message) || 'The billing service could not be reached.'),
      ]),
    );
    return;
  }

  const refresh = el('button', { type: 'button' }, 'Refresh');
  refresh.addEventListener('click', () => renderCost(view));

  const content = [
    el('div', { class: 'page-head operational-head' }, [
      el('div', {}, [
        el('h1', {}, 'Cost'),
        el('p', { class: 'muted' }, 'Per-organization, project, user and task usage — metered from LLM runs and priced from the deployed rate card.'),
      ]),
      refresh,
    ]),
  ];

  if (!summary.sweepEnabled) {
    content.push(el('div', { class: 'notice operational-notice' }, [
      el('strong', {}, 'Usage aggregation is off'),
      el('span', {}, ' Runs are metered and delivered to the wallet, but the periodic usage sweep and retention prune stay off until BILLING_SWEEP_ENABLED is set.'),
    ]));
  }
  // The gate's verdict decides what this says, and `unknown` is its own case: a
  // balance that could not read is not an empty wallet, so telling the customer to
  // add credits would be wrong twice over.
  if (summary.fundState === 'unknown') {
    content.push(el('div', { class: 'notice operational-notice' }, [
      el('strong', {}, 'Wallet balance unknown'),
      el('span', {}, summary.gatePolicy === 'off'
        ? ' The billing gate is off (BILLING_GATE_POLICY=off, or no FlexPrice wallet is configured), so nothing is enforced and no balance is read.'
        : ' The FlexPrice wallet could not be read, so runs are still allowed. This resolves itself on the next read.'),
    ]));
  } else if (!summary.fundsAvailable) {
    // The org row's flag outranks the balance here: `org_defunct` is the money
    // decision that was taken and persisted, and it is the one that survives the
    // wallet read changing underneath it. Its one exception is a fresh solvent
    // balance, which the gate already resolves in favor of the money.
    const why = summary.blockCode === 'org_defunct'
      ? 'the organization is flagged out of credits'
      : summary.fundState === 'negative'
        ? 'a platform debit exceeded it'
        : 'the credit is spent';
    content.push(el('div', { class: 'notice operational-notice operational-notice-warn' }, [
      el('strong', {}, 'Funds Unavailable — Runners & Scheduled Calls Disabled'),
      el('span', {}, ` Organization balance is ${creditAmount(summary.balanceCredits)} because ${why}. Add credits or configure auto-reload${summary.isAdmin ? ' below' : ''} to re-enable runner jobs and scheduled ticks.`),
    ]));
  } else if (summary.billingStatus === 'defunct') {
    // Money came back through a path that is not a settled recharge, so the flag on the
    // org row outlives the balance that set it. The gate admits runs on the fresh balance;
    // the org service still refuses to create a workspace. Saying nothing here would make
    // that 402 look unrelated to this page.
    content.push(el('div', { class: 'notice operational-notice operational-notice-warn' }, [
      el('strong', {}, 'Still Flagged Out of Credits'),
      el('span', {}, ' The balance has recovered, so existing runs proceed, but new workspaces stay refused until a recharge settles and clears the flag.'),
    ]));
  }

  content.push(
    el('section', { class: 'metric-grid', 'aria-label': 'Billing summary' }, [
      metric('Wallet balance', creditText(summary.balanceCredits),
        `credits · opening credit ${creditText(summary.initialCreditCredits)}${summary.balanceStale ? ' · cached read' : ''}`),
      metric('Fund status', FUND_STATE_LABEL[summary.fundState] || 'Unknown',
        summary.fundsAvailable
          ? (summary.gatePolicy === 'off' ? 'Gate off — nothing enforced' : 'Active & ready')
          : (summary.fundState === 'negative' ? 'Platform debit exceeded the wallet' : 'Runners & scheduler paused')),
      // Two series, deliberately: the second one is the number the platform never
      // spent, and its zero is what an organization on its own key is buying.
      metric('Managed spend (7 days)', creditAmount(sourceSeries(summary, 'managed').costCredits),
        `${formatNumber(sourceSeries(summary, 'managed').runs)} runs · ${formatNumber(sourceSeries(summary, 'managed').tokens)} tokens`),
      metric('Your key (not charged)', creditAmount(sourceSeries(summary, 'customer').notionalCredits),
        `${formatNumber(sourceSeries(summary, 'customer').runs)} runs at list price — debited 0 credits`),
      metric('Auto-recharge', summary.autoRecharge.enabled ? 'On' : 'Off',
        // No rate is quoted here any more, and that is the point: a debit comes from the
        // rate card, so no currency movement changes what this page says was spent.
        summary.autoRecharge.enabled
          ? `+${creditText(summary.autoRecharge.amountCredits)} credits below ${creditText(summary.autoRecharge.thresholdCredits)} credits`
          : 'Not scheduled — top up from Recharge'),
    ]),
  );

  // The notional figure has no ledger copy — a run on your own key posts no debit
  // — so the retained window is its real history, and the page must say so instead
  // of implying the two series above add up to all time.
  const history = summary.bySource && summary.bySource.month;
  if (history && history.retentionDays) {
    content.push(el('p', { class: 'muted cost-history-note' }, history.historyTruncated
      ? `Per-run figures cover the most recent ${history.retentionDays} days and the record store is at its cap, so older runs are no longer listed.`
      : `Per-run figures cover the most recent ${history.retentionDays} days.`));
  }

  // Usage table panel (group-by + period controls; its body is loaded async).
  const tableHost = el('div', { class: 'table-host' }, loading('Loading usage…'));
  const groupControls = el('div', { class: 'row seg-toggle' }, GROUPS.map((g) => {
    const btn = el('button', { type: 'button', class: g.key === groupBy ? 'btn active' : 'btn' }, g.label);
    btn.addEventListener('click', () => { groupBy = g.key; loadUsage(tableHost, groupControls); syncSeg(groupControls, groupBy); });
    return btn;
  }));
  const periodSelect = el('select', { name: 'cost-period', }, PERIODS.map((p) => el('option', { value: p.key, ...(p.key === period ? { selected: 'selected' } : {}) }, p.label)));
  periodSelect.addEventListener('change', () => { period = periodSelect.value; loadUsage(tableHost, groupControls); });

  content.push(
    el('section', { class: 'operational-panel' }, [
      el('div', { class: 'panel-heading' }, [
        el('div', {}, [el('h2', {}, 'Usage'), el('p', { class: 'muted' }, 'Grouped LLM cost. Group by Task, then expand a row to see each run.')]),
        el('div', { class: 'row' }, [groupControls, periodSelect]),
      ]),
      tableHost,
    ]),
  );

  if (summary.isAdmin) content.push(adminPanel(view, summary));

  clear(view).append(...content);
  loadUsage(tableHost, groupControls);
}

function syncSeg(groupControls, active) {
  [...groupControls.children].forEach((btn, i) => {
    btn.className = GROUPS[i].key === active ? 'btn active' : 'btn';
  });
}

async function loadUsage(host, _groupControls) {
  clear(host).append(loading('Loading usage…'));
  let data;
  try {
    data = await api.billing.getUsage(groupBy, period);
  } catch (err) {
    clear(host).append(el('div', { class: 'empty compact-empty' }, [el('p', { class: 'muted' }, (err && err.message) || 'Usage could not be loaded.')]));
    return;
  }
  const rows = Array.isArray(data.rows) ? data.rows : [];
  if (!rows.length) {
    clear(host).append(el('div', { class: 'empty compact-empty' }, [
      el('h3', {}, 'No usage in this window'),
      el('p', { class: 'muted' }, 'Run a planner or coder task, then refresh.'),
    ]));
    return;
  }
  clear(host).append(usageTable(rows, data.totals));
}

function usageTable(rows, totals) {
  const body = el('tbody', {}, rows.map((row) => usageRow(row)));
  const foot = totals
    ? el('tfoot', {}, [el('tr', {}, [
        el('td', {}, el('strong', {}, 'Total')),
        el('td', {}, formatNumber(totals.runs)),
        el('td', {}, formatNumber(totals.tokens)),
        el('td', { class: 'cost-cell' }, el('strong', {}, creditAmount(totals.costCredits))),
      ])])
    : null;
  return el('div', { class: 'table-scroll' }, [
    el('table', { class: 'operational-table' }, [
      el('thead', {}, [el('tr', {}, [groupBy === 'task' ? 'Task' : groupBy === 'user' ? 'User' : groupBy === 'day' ? 'Day' : groupBy === 'billingSource' ? 'Who paid' : 'Project', 'Runs', 'Tokens', 'Credits'].map((h) => el('th', {}, h)))]),
      body,
      foot,
    ].filter(Boolean)),
  ]);
}

/**
 * The charge in credits, plus — when the organization paid the provider itself — the
 * value it did NOT pay us. Both in one cell, because a bare 0 next to real token volume
 * reads as missing data rather than as the whole point of bring-your-own-key.
 *
 * The ₹ line appears only when the server sent one, which it does only for an admin
 * (`rupeeFields()` in billing-api.js): an operator reconciling a run against a provider
 * bill needs the rupee figure the rate card produced, and a customer needs none of it.
 */
function costCell(row) {
  const charged = creditText(row.costCredits);
  const notional = Number(row.notionalCredits) || 0;
  const rupees = row.costInr === null || row.costInr === undefined
    ? null
    : `≈ ${inr(row.costInr)}${row.notionalInr ? ` / ${inr(row.notionalInr)} list` : ''}`;
  if (!notional && !rupees) return el('td', { class: 'cost-cell' }, charged);
  return el('td', { class: 'cost-cell' }, [
    el('strong', {}, charged),
    notional ? el('small', { class: 'table-sub' }, `${creditText(row.notionalCredits)} at list price · not charged`) : null,
    rupees ? el('small', { class: 'table-sub' }, rupees) : null,
  ].filter(Boolean));
}

function usageRow(row) {
  const expandable = groupBy === 'task' && row.key && row.key !== 'unknown';
  const labelCell = expandable
    ? el('td', {}, [el('button', { type: 'button', class: 'link-button' }, `${row.label} ▸`)])
    : el('td', {}, el('strong', {}, row.label));
  const tr = el('tr', {}, [
    labelCell,
    el('td', {}, formatNumber(row.runs)),
    el('td', {}, formatNumber(row.tokens)),
    costCell(row),
  ]);
  if (!expandable) return tr;

  let expanded = false;
  let detailRow = null;
  const trigger = labelCell.querySelector('button');
  trigger.addEventListener('click', async () => {
    if (expanded) {
      if (detailRow) detailRow.remove();
      detailRow = null;
      expanded = false;
      trigger.textContent = `${row.label} ▸`;
      return;
    }
    expanded = true;
    trigger.textContent = `${row.label} ▾`;
    detailRow = el('tr', { class: 'detail-row' }, [el('td', { colspan: '4' }, loading('Loading runs…'))]);
    tr.after(detailRow);
    try {
      const data = await api.billing.getTaskUsage(row.key);
      const records = Array.isArray(data.records) ? data.records : [];
      clear(detailRow.firstChild).append(taskDetail(records));
    } catch (err) {
      clear(detailRow.firstChild).append(el('span', { class: 'muted' }, (err && err.message) || 'Could not load runs.'));
    }
  });
  return tr;
}

function taskDetail(records) {
  if (!records.length) return el('span', { class: 'muted' }, 'No individual runs recorded.');
  return el('div', { class: 'table-scroll' }, [
    el('table', { class: 'operational-table subtable' }, [
      el('thead', {}, [el('tr', {}, ['When', 'Project', 'Runtime / model', 'Tokens', 'Credits'].map((h) => el('th', {}, h)))]),
      el('tbody', {}, records.map((r) => el('tr', {}, [
        el('td', {}, r.createdAt ? formatDate(r.createdAt, { dateStyle: 'medium', timeStyle: 'short' }) : '—'),
        el('td', {}, r.projectName || '—'),
        el('td', {}, [el('span', {}, r.source || 'agent'), el('small', { class: 'table-sub' }, `${r.provider || '—'} / ${r.model || '—'}`)]),
        el('td', {}, formatNumber(r.tokens)),
        costCell(r),
      ]))),
    ]),
  ]);
}

function loadCashfreeSdk() {
  if (window.Cashfree) return Promise.resolve(window.Cashfree);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://sdk.cashfree.com/js/v3/cashfree.js';
    script.onload = () => resolve(window.Cashfree);
    script.onerror = () => reject(new Error('Failed to load Cashfree Checkout SDK'));
    document.head.appendChild(script);
  });
}

/**
 * The tax split, in the words the customer needs: the same ₹360 arrived either because they
 * told us a GSTIN or because we guessed, and only one of those is a fact on an invoice.
 */
function placeOfSupplyNote(pos) {
  const state = pos.stateCode || '—';
  if (pos.basis === 'customer-gstin') return `Place of supply: state ${state}, from your GSTIN · ${pos.type}.`;
  return `Place of supply assumed as state ${state}. Answer the GST question below for the exact split.`;
}

function adminPanel(view, summary) {
  const ar = summary.autoRecharge || {};
  const currentMode = ar.mode || 'amount';

  // The offer list is the server's rate card, not a field to type into. `packageId`
  // is the only thing this panel sends, and the quote it renders is the quote the
  // order will be created from.
  const packages = Array.isArray(summary.rechargePackages) ? summary.rechargePackages : [];
  const chooser = packages.length
    ? el('select', { name: 'recharge-package', 'aria-label': 'Credit package' }, [
      el('option', { value: '' }, 'Choose a package…'),
      ...packages.map((pkg) => el('option', { value: pkg.packageId }, packageLabel(pkg))),
    ])
    : el('span', { class: 'muted' }, 'No credit package is configured on this deployment, so credits cannot be purchased from here.');
  const preferredProvider = (summary.paymentInfo && summary.paymentInfo.provider) === 'razorpay' ? 'razorpay' : 'cashfree';
  const payCashfree = el('input', { type: 'radio', name: 'rechargeProvider', value: 'cashfree', ...(preferredProvider === 'cashfree' ? { checked: 'checked' } : {}) });
  const payRazorpay = el('input', { type: 'radio', name: 'rechargeProvider', value: 'razorpay', ...(preferredProvider === 'razorpay' ? { checked: 'checked' } : {}) });
  const quoteBox = el('div', { class: 'recharge-quote muted' }, packages.length ? 'Pick a package to see the GST breakdown.' : 'Nothing to quote until the rate card has an enabled package.');
  const payBtn = el('button', { type: 'button', class: 'btn primary' }, 'Pay and add credits');
  payBtn.disabled = true;
  let chosen = null;

  // An empty GSTIN used to answer two different questions — "this org is not registered" and
  // "nobody asked" — and a Shape A invoice may not state a guess as a fact. So the panel that
  // shows the tax line also asks the question, because this is the only screen where the answer
  // changes a number the admin is about to pay.
  const declared = summary.paymentInfo || {};
  const neverAsked = !String(declared.taxId || '').trim()
    && declared.gstRegistered !== true && declared.gstRegistered !== false;
  const askNote = el('small', { class: 'muted' }, 'GST is added to every recharge. Registered organizations are billed on their GSTIN state; everyone else on the supplier state.');
  const gstinInput = el('input', { name: 'recharge-gstin', type: 'text', maxlength: '15', placeholder: 'GSTIN (15 characters)', 'aria-label': 'GSTIN' });
  const saveGstinBtn = el('button', { type: 'button', class: 'btn' }, 'Save GSTIN');
  const notRegisteredBtn = el('button', { type: 'button', class: 'btn' }, 'We are not registered');
  const say = (msg) => clear(askNote).append(el('span', { class: 'muted' }, msg));
  const saveDeclaration = async (paymentInfo, msg) => {
    saveGstinBtn.disabled = true;
    notRegisteredBtn.disabled = true;
    try {
      await api.billing.updateConfig({ paymentInfo });
      toast(msg, 'ok');
      renderCost(view);
    } catch (err) {
      // The server owns what a valid GSTIN is; its refusal is shown in its words, and the
      // org's previous answer is untouched because nothing was written.
      say((err && err.message) || 'Could not save that.');
      saveGstinBtn.disabled = false;
      notRegisteredBtn.disabled = false;
    }
  };
  saveGstinBtn.addEventListener('click', () => {
    const taxId = gstinInput.value.trim();
    if (!taxId) return say('Enter the GSTIN, or choose “We are not registered”.');
    return saveDeclaration({ taxId, gstRegistered: true }, 'GSTIN saved — re-quote to see the split it produces.');
  });
  notRegisteredBtn.addEventListener('click', () => saveDeclaration({ gstRegistered: false },
    'Recorded as not registered — GST is charged on the supplier state, and the invoice says so.'));
  const gstAsk = neverAsked ? el('div', { class: 'field-group' }, [
    el('strong', {}, 'Is this organization registered for GST?'),
    askNote,
    el('div', { class: 'row' }, [gstinInput, saveGstinBtn, notRegisteredBtn]),
  ]) : null;

  // The quote comes from the server because it IS the server's: ₹2,000 + CGST ₹180
  // + SGST ₹180 = ₹2,360 for 3,500 credits, and 1 credit = ₹1 on the subtotal, never
  // on the ₹2,360. Computing any of it here would put a second copy of the tax rule
  // in the browser, which is the thing that made the old "Add credits" button lie.
  let quoteToken = 0;
  const showQuote = async () => {
    const selected = packages.find((pkg) => pkg.packageId === chooser.value) || null;
    const token = quoteToken + 1;
    quoteToken = token;
    chosen = selected;
    payBtn.disabled = !chosen;
    if (!chosen) {
      clear(quoteBox);
      quoteBox.append(el('span', {}, 'Pick a package to see the GST breakdown.'));
      return;
    }
    try {
      const data = await api.billing.rechargeQuote(chosen.packageId);
      if (token !== quoteToken) return;
      const q = data.quote;
      clear(quoteBox);
      quoteBox.append(
        el('div', {}, `Recharge ${inr(q.subtotalInr)}`),
        ...q.components.map((c) => el('div', { class: 'muted' }, `${c.name} ${c.rateBps / 100}% · ${inr(c.inr)}`)),
        el('strong', {}, `Pay ${inr(q.totalInr)} incl. GST ${inr(q.gstInr)}`),
        el('div', {}, `${formatNumber(q.prepaidCredits)} credits added · 1 credit = ₹1, so the ${inr(q.gstInr)} GST is collected and never spendable`),
        q.bonusTokenCredits ? el('div', { class: 'muted' }, `${formatNumber(Number(q.bonusCredits))} bonus credits, credited separately and expiring ${chosen.bonusValidDays} days after payment`) : null,
        q.placeOfSupply
          ? el('small', { class: 'muted' }, placeOfSupplyNote(q.placeOfSupply))
          : null,
        ...(data.warnings || []).map((w) => el('small', { class: 'muted' }, w === 'saved_tax_id_invalid'
          ? 'Your saved GSTIN is not valid, so it was ignored for this quote.'
          : w)),
      );
    } catch (err) {
      if (token !== quoteToken) return;
      // The server owns the money rules; this is its refusal, in its words.
      clear(quoteBox).append(el('span', { class: 'muted' }, (err && err.message) || 'That package cannot be quoted.'));
    }
  };
  if (packages.length) chooser.addEventListener('change', showQuote);

  payBtn.addEventListener('click', async () => {
    if (!chosen) return toast('Choose a credit package', 'warn');
    payBtn.disabled = true;
    const pi = summary.paymentInfo || {};
    try {
      const settlement = await payRecharge({
        packageId: chosen.packageId,
        provider: payRazorpay.checked ? 'razorpay' : 'cashfree',
        customer: {
          customerName: pi.billingName || 'Admin',
          customerEmail: pi.billingEmail || 'billing@example.com',
          customerPhone: pi.billingPhone || '9999999999',
        },
        returnUrl: window.location.href,
        onStatus: (msg) => toast(msg, 'ok'),
      });
      if (isSettled(settlement)) {
        const bonus = settlement.bonusCredits ? ` + ${settlement.bonusCredits} bonus` : '';
        // A bonus that lapsed between paying and settling is skipped, not silently
        // missing: the customer paid ₹2,360 and needs to know they got 2,000 credits.
        const skipped = settlement.bonusSkipped === 'expired'
          ? ' · the bonus window had closed, so no bonus credits were added'
          : '';
        toast(`${inr(settlement.payableInr)} paid · ${settlement.totalCredits} credits added${bonus}${skipped}`, 'ok');
      } else {
        toast(`The gateway answered, but nothing was credited (${settlement && settlement.status || 'no settlement'}).`, 'warn');
      }
      renderCost(view);
    } catch (err) {
      toast((err && err.message) || 'Recharge failed', 'error');
      payBtn.disabled = false;
    }
  });

  const thresholds = el('input', { name: 'alert-thresholds', type: 'text', value: (summary.alertThresholdsCredits || []).join(', '), placeholder: 'e.g. 100, 0' });
  const arEnabled = el('input', { name: 'alert-auto-reload-enabled', type: 'checkbox', ...(ar.enabled ? { checked: 'checked' } : {}) });

  // Mode selection: Specific Amount vs Percentage
  const modeAmountRadio = el('input', { type: 'radio', name: 'arMode', value: 'amount', ...(currentMode === 'amount' ? { checked: 'checked' } : {}) });
  const modePercentRadio = el('input', { type: 'radio', name: 'arMode', value: 'percentage', ...(currentMode === 'percentage' ? { checked: 'checked' } : {}) });

  const arThresholdCredits = el('input', { name: 'alert-auto-reload-threshold-credits', type: 'number', step: '1', value: String(ar.thresholdCredits ?? 0), placeholder: 'Threshold (credits)' });
  const arThresholdPercent = el('input', { name: 'alert-auto-reload-threshold-percent', type: 'number', min: '1', max: '100', step: '1', value: String(ar.thresholdPercent ?? 20), placeholder: 'Threshold (%)' });
  const arAmount = el('input', { name: 'alert-auto-reload-amount', type: 'number', step: '1', value: String(ar.amountCredits ?? 0), placeholder: 'Reload Amount (credits)' });

  const amountGroup = el('label', { class: 'field', id: 'ar-amount-field' }, [el('span', {}, 'When balance falls below (credits)'), arThresholdCredits]);
  const percentGroup = el('label', { class: 'field', id: 'ar-percent-field' }, [el('span', {}, 'When balance falls below (% of credit)'), arThresholdPercent]);

  const updateModeVisibility = () => {
    if (modeAmountRadio.checked) {
      amountGroup.style.display = 'flex';
      percentGroup.style.display = 'none';
    } else {
      amountGroup.style.display = 'none';
      percentGroup.style.display = 'flex';
    }
  };

  modeAmountRadio.addEventListener('change', updateModeVisibility);
  modePercentRadio.addEventListener('change', updateModeVisibility);

  const chBrowser = el('input', { name: 'alert-channel-browser', type: 'checkbox', ...(summary.notifyChannels.browser !== false ? { checked: 'checked' } : {}) });
  const chEmail = el('input', { name: 'alert-channel-email', type: 'checkbox', ...(summary.notifyChannels.email ? { checked: 'checked' } : {}) });
  const chSlack = el('input', { name: 'alert-channel-slack', type: 'checkbox', ...(summary.notifyChannels.slack ? { checked: 'checked' } : {}) });
  const gateEnabled = el('input', { name: 'alert-gate-enabled', type: 'checkbox', ...(summary.gateEnabled !== false ? { checked: 'checked' } : {}) });

  const saveBtn = el('button', { type: 'button', class: 'btn' }, 'Save settings');
  saveBtn.addEventListener('click', async () => {
    const selectedMode = modePercentRadio.checked ? 'percentage' : 'amount';
    const payload = {
      alertThresholdsCredits: thresholds.value.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n)),
      autoRecharge: {
        enabled: arEnabled.checked,
        mode: selectedMode,
        thresholdCredits: Number(arThresholdCredits.value) || 0,
        thresholdPercent: Number(arThresholdPercent.value) || 20,
        amountCredits: Number(arAmount.value) || 0,
      },
      notifyChannels: { browser: chBrowser.checked, email: chEmail.checked, slack: chSlack.checked },
      gateEnabled: gateEnabled.checked,
    };
    saveBtn.disabled = true;
    try {
      await api.billing.updateConfig(payload);
      toast('Settings saved', 'ok');
      renderCost(view);
    } catch (err) {
      toast((err && err.message) || 'Save failed', 'error');
      saveBtn.disabled = false;
    }
  });

  // Cashfree Mandate Section
  const hasSub = Boolean(ar.cashfreeSubscriptionId);
  const subStatusBadge = el('span', { class: `status-pill ${hasSub ? 'ok' : 'neutral'}` }, hasSub ? `Active Mandate: ${ar.cashfreeSubscriptionId}` : 'No Mandate');
  const authMandateBtn = el('button', { type: 'button', class: 'btn primary' }, 'Authorize Payment Method (UPI / Card / eNACH)');

  authMandateBtn.addEventListener('click', async () => {
    authMandateBtn.disabled = true;
    try {
      const res = await api.billing.createCashfreeMandate({
        returnUrl: window.location.href,
      });

      if (!res.subscriptionSessionId) {
        throw new Error('Did not receive subscription session ID from Cashfree.');
      }

      toast('Opening Cashfree Payment Authorization…', 'ok');
      const CashfreeSdk = await loadCashfreeSdk();
      const cashfree = CashfreeSdk({ mode: 'sandbox' });

      cashfree.subscriptionsCheckout({
        subsSessionId: res.subscriptionSessionId,
        redirectTarget: '_blank',
      }).then(async (result) => {
        if (result && result.error) {
          toast(`Authorization error: ${result.error.message}`, 'error');
          authMandateBtn.disabled = false;
        } else {
          toast('Verifying mandate authorization…', 'ok');
          await api.billing.verifyCashfreeMandate(res.subscriptionId);
          renderCost(view);
        }
      }).catch((err) => {
        toast((err && err.message) || 'Checkout window closed or failed', 'warn');
        authMandateBtn.disabled = false;
      });
    } catch (err) {
      toast((err && err.message) || 'Failed to initialize Cashfree mandate', 'error');
      authMandateBtn.disabled = false;
    }
  });

  const field = (label, input) => el('label', { class: 'field' }, [el('span', {}, label), input]);

  const panel = el('section', { class: 'operational-panel' }, [
    el('div', { class: 'panel-heading' }, [
      el('div', {}, [
        el('h2', {}, 'Billing settings'),
        el('p', { class: 'muted' }, 'Admin only. Auto-reload with Cashfree Payments threshold (% or amount) and mandate authorization.'),
      ]),
    ]),
    el('div', { class: 'form-grid' }, [
      el('div', { class: 'row' }, [chooser, payBtn]),
      el('div', { class: 'field-group' }, [
        el('strong', {}, 'Payment gateway'),
        el('div', { class: 'row' }, [
          el('label', { class: 'radio-label' }, [payCashfree, el('span', {}, 'Cashfree')]),
          el('label', { class: 'radio-label' }, [payRazorpay, el('span', {}, 'Razorpay')]),
        ]),
      ]),
      quoteBox,
      gstAsk,
      field('Alert thresholds (credits, comma-separated)', thresholds),
      el('div', { class: 'field-group' }, [
        el('strong', {}, 'Auto-Reload Threshold Method (OpenAI style)'),
        el('div', { class: 'row' }, [
          el('label', { class: 'radio-label' }, [modeAmountRadio, el('span', {}, 'Specific Amount (credits)')]),
          el('label', { class: 'radio-label' }, [modePercentRadio, el('span', {}, 'Percentage (%) of Credit')]),
        ]),
      ]),
      el('div', { class: 'row' }, [
        field('Enable Auto-Reload', arEnabled),
        amountGroup,
        percentGroup,
        field('Reload Amount (credits)', arAmount),
      ]),
      el('div', { class: 'field-group' }, [
        el('strong', {}, 'Cashfree Payments Mandate (UPI AutoPay, Cards SI, eNACH)'),
        el('div', { class: 'row' }, [
          subStatusBadge,
          authMandateBtn,
        ]),
      ]),
      el('div', { class: 'row' }, [field('Notify: browser', chBrowser), field('Email', chEmail), field('Slack', chSlack)]),
      field('Pause runners on negative balance', gateEnabled),
      saveBtn,
    ]),
  ]);

  setTimeout(updateModeVisibility, 0);
  return panel;
}
