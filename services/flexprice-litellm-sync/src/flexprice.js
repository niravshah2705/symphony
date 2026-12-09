'use strict';

const { fetchJson, isUnreachable } = require('./http');

// This service's OWN Flexprice client. It is a second implementation of the read that
// fleet-local/apps/control-plane/src/routes/usage-gate.ts:68 already performs, and that
// duplication is the explicit cost of a dedicated service rather than a control-plane sweep:
// usage-gate.ts:57-60 warns that "a second implementation is a second answer to 'which
// wallet'". Two things keep that cost bounded, and both are load-bearing rather than
// stylistic:
//
//   1. The state vocabulary below is gate.js's (packages/shared-core/src/billing/gate.js:39-44)
//      spelled identically. The guardrail's _STATES are the same four names. Two gates that
//      read one wallet can disagree about timing; they must not disagree about meaning.
//   2. Nothing here caches a customer id or a wallet id. Both are resolved from the org uuid
//      on every pass, so there is no stored pointer that could belong to another tenant after
//      a re-provision — the exact hazard internal.ts:100-103 avoids by not caching at all.

const STATE = Object.freeze({
  available: 'available',
  exhausted: 'exhausted',
  negative: 'negative',
  unknown: 'unknown',
});

function headers(config) {
  const h = { 'x-api-key': config.flexprice.apiKey };
  if (config.flexprice.environmentId) h['X-Environment-ID'] = config.flexprice.environmentId;
  return h;
}

function list(res) {
  return res.items || res.customers || res.wallets || res.data || [];
}

function dial(config, path) {
  return fetchJson(`${config.flexprice.url}${path}`, {
    headers: headers(config),
    timeoutMs: config.timeoutMs,
  });
}

async function findCustomer(config, orgId) {
  // The org uuid IS the Flexprice external customer id — customerId() is the identity
  // function. Passing any other spelling turns this into a lookup that finds nothing and
  // reads as "balance unknown" forever.
  const res = await dial(config, `/v1/customers?external_id=${encodeURIComponent(orgId)}&limit=1`);
  return list(res)[0];
}

// The other direction of the same identity, needed only by `alerts` mode: an alert row names
// Flexprice's INTERNAL customer id (cust_...), which is not the org uuid. Everything downstream
// of candidate discovery speaks the org uuid, so an alert must be resolved before it can be
// acted on — and an alert that does not resolve is dropped, never guessed at. Whether
// /v1/customers/:id answers on this build is probe gate J.
async function customerById(config, customerId) {
  const res = await dial(config, `/v1/customers/${encodeURIComponent(customerId)}`);
  return res && res.id ? res : res && res.customer;
}

async function listWallets(config, customerId) {
  const res = await dial(config, `/v1/wallets?customer_id=${encodeURIComponent(customerId)}&limit=100`);
  // Flexprice accepts customer_id on /v1/wallets and IGNORES it: the response is every
  // wallet in the environment. Without this filter an org is handed whichever tenant's
  // wallet was created first — which here is not a mislabelled invoice but a hard block on
  // the wrong organisation, or the reverse.
  return list(res).filter((w) => w && w.customer_id === customerId);
}

async function walletBalance(config, walletId) {
  return dial(config, `/v1/wallets/${encodeURIComponent(walletId)}/balance/real-time`);
}

// The org's wallet verdict. `unknown` is returned — never guessed — for every state that is
// not a number: no customer, no wallet in the expected currency, an unreadable balance, or a
// Flexprice failure. A wallet that does not exist yet is a provisioning state, and blocking
// on it would stop every org that has not been onboarded.
async function verdict(config, orgId) {
  try {
    const customer = await findCustomer(config, orgId);
    if (!customer || !customer.id) return { state: STATE.unknown, balance: null, why: 'no_customer' };
    const wallets = await listWallets(config, customer.id);
    // Currency only, exactly as the control-plane read does: createWallet only ever makes
    // INR/PRE_PAID, so this normally selects the single wallet, and the filter is what keeps
    // a future currency from being read as this org's credit.
    const wallet = wallets.find((w) => String(w.currency || '').toUpperCase() === config.flexprice.currency);
    if (!wallet || !wallet.id) return { state: STATE.unknown, balance: null, why: 'no_wallet' };
    const body = await walletBalance(config, wallet.id);
    const raw = body && body.real_time_credit_balance;
    if (raw === undefined || raw === null || raw === '') return { state: STATE.unknown, balance: null, why: 'no_balance_field' };
    const credits = Number(raw);
    if (!Number.isFinite(credits)) return { state: STATE.unknown, balance: null, why: 'unreadable_balance' };
    // The three-way split mirrors gate.js:135-139 — a zero wallet is exhausted and an
    // overdrawn one is its own state, because only a manual debit can produce the second.
    const state = credits > 0 ? STATE.available : credits < 0 ? STATE.negative : STATE.exhausted;
    return { state, balance: credits, walletId: wallet.id, customerId: customer.id, why: '' };
  } catch (err) {
    // A read failure is "could not read", which is NOT "read, and there is nothing left".
    // Callers must not write on this in either direction.
    return { state: STATE.unknown, balance: null, why: isUnreachable(err) ? 'unreachable' : 'read_failed' };
  }
}

// Candidate discovery, from the state the EE wallet-alert worker already persists
// (internal/ee/service/wallet_balance_alert.go -> CheckWalletBalanceAlert -> LogAlert).
// This narrows the scan; it NEVER authorizes a block. Alert rows are written asynchronously,
// behind a 1 msg/s per-customer rate limit, and whether a wallet crossing zero lands one on
// this build is an open question (probe.js gate I) — so every candidate is re-read live
// through verdict() above before anything is written to LiteLLM.
async function inAlarmWallets(config) {
  const res = await fetchJson(`${config.flexprice.url}/v1/alerts/search`, {
    method: 'POST',
    headers: headers(config),
    timeoutMs: config.timeoutMs,
    body: { entity_type: 'wallet', alert_status: 'in_alarm', limit: 200 },
  });
  const rows = list(res);
  return rows
    .map((r) => ({ walletId: r.entity_id || r.entityId, customerId: r.customer_id || r.customerId }))
    .filter((r) => r.walletId || r.customerId);
}

// Which orgs exist is NOT asked of Flexprice: the tenant list comes from the common
// database's orgs table (src/db.js), which is the authority on what this fleet onboarded and
// already carries the lifecycle status this service must respect.

module.exports = { STATE, verdict, inAlarmWallets, findCustomer, customerById, listWallets, walletBalance };
