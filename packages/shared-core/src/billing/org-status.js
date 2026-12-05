'use strict';

/**
 * The persisted credit-exhaustion flag: `Organization.billing_status`, read by the
 * processes that refuse work.
 *
 * Why a cache and not a lookup: the flag lives on the org row, which is the Python
 * org service's document. It lives there because a workspace must not be creatable
 * by a tenant that cannot pay for one, and that check is in the org service — so the
 * row has to hold it, and the JS side consumes it over the same S2S read the billing
 * job already uses (`GET /internal/orgs/{id}/billing-context`). But admission is
 * synchronous, so the answer comes from a stale-while-revalidate cache exactly like
 * the balance does, with the refresh in the background.
 *
 * Why the flag needs to reach admission at all: the gate's live balance read fails
 * OPEN during a FlexPrice outage (`unknown` => runs allowed), so a state with money
 * consequences has to be persisted somewhere that survives that outage. This is that
 * place. The flag is the billing job's CONCLUSION, never a restatement of a number —
 * it is written when a debit the org owed was refused, and cleared when a top-up
 * settles.
 *
 * Fail-open direction, deliberately: an unreadable flag is `active`. The flag only
 * ever ADDS a refusal on top of the balance check, so guessing "defunct" during an
 * org-service blip would stop a solvent tenant's runs; guessing "active" costs at
 * most the runs the balance gate would refuse on its next good read. The one case
 * that must not be read as open is a response this code understood — a 200 whose
 * `billing_status` is not a known state falls through to `active` and logs, because
 * inventing a third state would be a way to lock a paying org out of its own work.
 */

const { CONFIG } = require('../config');
const log = require('../logger');
const { SHARED_ORG_ID } = require('./org-context');
const { orgInternalCall, target } = require('./org-client');

// The two states, spelled the same as `BILLING_STATUSES` in
// services/org/app/models/organization.py (that service validates writes against it),
// and pinned against it by tests/unit/test_models.py there plus
// packages/shared-core/src/billing/org-status.test.js here. A third literal on either
// side is a flag the other side reads as neither.
const BILLING_STATUS = Object.freeze({
  active: 'active',
  defunct: 'defunct',
});

// Same horizon as the balance cache: a refill should unblock within a tick, and one
// run should not see the flag change underneath it.
const DEFAULT_TTL_MS = 15000;
// After a failed read, keep the last known flag and retry no sooner than this.
const ERROR_RETRY_MS = 5000;

const flags = new Map();
const inflight = new Map();
const reported = new Set();

// Org ids are UUIDs (the org service scopes every document by one). Anything else —
// notably the shared stack's `__shared__` pseudo-org — has no org row to read, so a
// request would be a guaranteed 422 rather than an answer.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ttlMs(deps = {}) {
  if (Number.isFinite(deps.ttlMs)) return deps.ttlMs;
  // Reuse the gate's knob rather than inventing a second one: both caches exist to
  // bound how long a stale money answer may refuse a run, and an operator who
  // shortens one means to shorten both.
  const configured = CONFIG.BILLING && CONFIG.BILLING.gateTtlMs;
  return Number.isFinite(configured) ? configured : DEFAULT_TTL_MS;
}

function addressable(orgId) {
  const key = String(orgId || '').trim();
  if (!key || key === SHARED_ORG_ID) return null;
  return UUID_RE.test(key) ? key : null;
}

/** Whether this process can reach the org row at all — a deployment fact, not a tenant's. */
function configured(deps = {}) {
  const { baseUrl, token } = target(deps);
  return Boolean(baseUrl && token);
}

/**
 * Read the flag now. Never rejects: on any failure the previous entry stands,
 * marked `stale`, and the next attempt is deferred.
 */
async function refresh(orgId, deps = {}) {
  const key = addressable(orgId);
  if (!key) return null;
  if (inflight.has(key)) return inflight.get(key);
  const { baseUrl, token } = target(deps);
  if (!baseUrl || !token) {
    // No org service to ask, or no token to ask it with — a local profile, or a
    // deployment that never wired the pair. Report once per process instead of
    // spending a failed request per admission: the balance gate is unaffected, and
    // the workspace refusal in the org service still applies to a tenant that has
    // been marked.
    if (!reported.has('unconfigured')) {
      reported.add('unconfigured');
      log.warn('billing_org_status_unconfigured', {
        because: !baseUrl ? 'ORG_URL_unset' : 'internal_token_unset',
        note: 'the defunct flag cannot be read, so JS-side admission rests on the balance alone',
      });
    }
    return null;
  }
  const previous = flags.get(key) || null;
  const promise = orgInternalCall({
    path: `/api/v1/internal/orgs/${encodeURIComponent(key)}/billing-context`,
    deps,
  }).then((res) => {
    if (res.notFound) {
      // An org row that does not exist cannot be defunct; the billing account is an
      // orphan, and the debit job reports that on its own path.
      flags.set(key, { status: BILLING_STATUS.active, at: Date.now(), nextAttemptAt: 0, stale: false });
      return flags.get(key);
    }
    if (!res.ok) throw new Error(`org billing-context → ${res.status}`);
    const raw = res.body && res.body.billing_status;
    const status = raw === BILLING_STATUS.defunct ? BILLING_STATUS.defunct : BILLING_STATUS.active;
    if (raw && status !== raw && !reported.has(`${key}:unknown`)) {
      reported.add(`${key}:unknown`);
      log.warn('billing_org_status_unknown_value', { orgId: key, value: String(raw).slice(0, 32) });
    }
    flags.set(key, { status, at: Date.now(), nextAttemptAt: 0, stale: false });
    return flags.get(key);
  }).catch((err) => {
    const at = Date.now();
    flags.set(key, {
      ...(previous || { status: BILLING_STATUS.active }),
      at: previous ? previous.at : at,
      nextAttemptAt: at + ERROR_RETRY_MS,
      stale: true,
      error: (err && err.message ? err.message : String(err)).slice(0, 200),
    });
    // Fail-open, and loud once per condition: the balance gate is still the primary
    // refusal, so an org-service blip narrows enforcement rather than halting the fleet.
    log.warn('billing_org_status_read_failed', {
      orgId: key,
      holding: previous ? previous.status : null,
      error: (err && err.message ? err.message : String(err)).slice(0, 200),
    });
    return flags.get(key);
  }).finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

/**
 * The synchronous admission read: cached flag, with a background refresh if it is
 * due. Returns `'active' | 'defunct' | null`, where `null` means "this process has
 * never read this org" — a first admission passes on the balance alone, exactly as
 * the gate does with an unread wallet.
 */
function billingStatusOf(orgId, deps = {}) {
  const key = addressable(orgId);
  if (!key) return null;
  const now = Date.now();
  const entry = flags.get(key);
  const fresh = entry && (now - entry.at) < ttlMs(deps);
  const cooling = entry && entry.nextAttemptAt > now;
  if (!fresh && !cooling) void refresh(key, deps);
  return entry ? entry.status : null;
}

function isDefunct(orgId, deps = {}) {
  return billingStatusOf(orgId, deps) === BILLING_STATUS.defunct;
}

/** The awaiting form, for the money page and any caller that must not render a guess. */
async function ensureBillingStatus(orgId, deps = {}) {
  const key = addressable(orgId);
  if (!key) return null;
  const entry = await refresh(key, deps);
  return entry ? entry.status : null;
}

/**
 * Write the flag. The org service is the only writer of consequence here (the debit
 * job marks, a settle clears), and this returns what it answered so the caller's log
 * line carries the transition timestamp rather than a local clock.
 *
 * A failed write THROWS rather than returning false: the debit job's whole point is
 * that the conclusion outlives the outage, so a refused write is the finding, not a
 * no-op. The caller logs and continues — the wallet state is already correct and the
 * next tick re-derives the same conclusion.
 */
async function setBillingStatus(orgId, status, deps = {}) {
  const key = addressable(orgId);
  const value = String(status || '').trim();
  if (value !== BILLING_STATUS.active && value !== BILLING_STATUS.defunct) {
    throw new Error(`billing status must be one of ${Object.keys(BILLING_STATUS).join(', ')}`);
  }
  // A pseudo-org or a legacy non-UUID id has no org row to mark, so there is nothing to
  // write and nothing was refused: `null` says "not applicable", which is a different
  // answer from a failed write and must not be logged as one. For such an id the live
  // balance is the only authority, which is what it was before the flag existed.
  if (!key) return null;
  const res = await orgInternalCall({
    path: `/api/v1/internal/orgs/${encodeURIComponent(key)}/billing_status`,
    method: 'PATCH',
    body: { billing_status: value },
    deps,
  });
  if (res.notFound) throw new Error('org not found');
  if (!res.ok) throw new Error(`org billing_status → ${res.status}`);
  flags.set(key, { status: value, at: Date.now(), nextAttemptAt: 0, stale: false });
  reported.delete(`${key}:unknown`);
  return res.body;
}

/**
 * Drop what this process believes about one org (or all). A settle calls it beside
 * `gate.invalidate`: after money arrives, `BILLING_GATE_TTL_MS` of cached "defunct"
 * is the same indefensible answer as cached "zero".
 */
function invalidate(orgId = null) {
  if (orgId === null) {
    flags.clear();
    inflight.clear();
    reported.clear();
    return { cleared: 'all' };
  }
  const key = String(orgId).trim();
  const had = flags.delete(key);
  reported.delete(`${key}:unknown`);
  return { cleared: key, had };
}

module.exports = {
  BILLING_STATUS,
  DEFAULT_TTL_MS,
  billingStatusOf,
  configured,
  ensureBillingStatus,
  isDefunct,
  invalidate,
  refresh,
  setBillingStatus,
};
