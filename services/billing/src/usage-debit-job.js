'use strict';

/**
 * The per-run LLM usage debit.
 *
 * This is the piece that makes a wallet actually move on gateway traffic, and
 * therefore the piece that makes the admission gate's `exhausted`/`negative` answer
 * mean something. Before it, the only debit site was `platform-charge-job.js` (one
 * monthly statement charge), so an org could consume ₹10,000 of tokens and see its
 * credit balance unchanged until a human invoiced it.
 *
 * The money comes from the `ai-llm-token-credits` meter — the sum of
 * `token_credits` over the org's `ai.usage` events, each one priced at the gateway by
 * `deploy/billing/credit-rates.yaml`. This job never re-computes a price and never sums
 * a usage record: it reads ONE aggregated number per window per org and turns token
 * credits into wallet credits. That keeps it out of the read path's business and keeps
 * the rate card as the single author of the rupee-per-token figure.
 *
 * WINDOWS, NOT RUNS. A meter SUM is the only quantity FlexPrice will give us for
 * gateway-posted events (the orchestrator no longer knows the per-run totals once the
 * callback owns ingestion), so the unit of billing is a time window. Each org carries a
 * cursor — the end of the last window it was debited for — and the idempotency key is
 * that window's `start--end`, so a replayed tick, a retried request, or a job that
 * crashes after the debit and before nothing else can only ever debit that window once.
 *
 * SHADOW BY DEFAULT. `USAGE_DEBIT_ENABLED` is false unless an operator sets it, and in
 * the shadow state the job computes the debit and logs it without touching the wallet.
 * That is not caution for its own sake: the ₹83 `LLM Passthrough Cost (INR)` price is
 * still published and still produces an invoice line, so a job that debits credits on
 * the same usage would bill the same tokens twice for every subscribed tenant. Enabling
 * this job and retiring the passthrough line are ONE cutover decision — flip both, and
 * `scripts/flexprice-usage-verify.js`'s double-charge check is what proves you took both
 * halves.
 */

const { CONFIG } = require('@software-factory/shared-core/config');
const log = require('@software-factory/shared-core/logger');
const store = require('@software-factory/shared-core/store');
const gate = require('@software-factory/shared-core/billing/gate');
const orgStatus = require('@software-factory/shared-core/billing/org-status');
const { AI_USAGE } = require('@software-factory/shared-core/billing/billing-outbox');
const { createFlexpriceClient, rowsOf } = require('@software-factory/shared-core/billing/flexprice-client');
// The meter parser is imported, not restated: an unreadable SUM must stay `null`
// (unreadable) rather than become `0` (free), and that rule has one author.
const { tokenCreditsFromMeter } = require('./flexprice-reads');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Token credits per wallet credit (1 credit = ₹1 = 100 token credits). A window's
// remainder below one credit is CARRIED, never rounded away: rounding down each tick
// would silently refund up to ₹0.99 per org per tick.
const TOKEN_CREDITS_PER_CREDIT = 100;
// Events arrive in batches (the gateway callback buffers, retries, and flushes on a
// timer), and the meter window is keyed on the event's own timestamp. Reading right up
// to `now` would therefore exclude rows that land a few seconds later with a timestamp
// inside the window we just closed — under-billing that is invisible because every
// number looks consistent. The window ends this far behind now to absorb that.
const DEFAULT_LAG_MS = Number(process.env.USAGE_DEBIT_LAG_MS || 5 * 60 * 1000);
// One window longer than this is a bug or an outage, and a single debit for a month of
// traffic will 409 forever. The cursor advances to `maxWindowMs` before the end instead,
// so the backlog is walked in bounded steps.
const DEFAULT_MAX_WINDOW_MS = Number(process.env.USAGE_DEBIT_MAX_WINDOW_MS || 7 * 24 * 60 * 60 * 1000);

const truthy = (value) => ['1', 'true', 'yes', 'on'].includes(String(value ?? '').toLowerCase());

/**
 * The debit window for one tick: `(cursor, now - lagMs]`, capped at `maxWindowMs`.
 *
 * Returns `null` when there is nothing to read yet — no cursor (a first run, which only
 * seeds), or the lag has not elapsed since the last window closed.
 */
function windowFor({ cursorIso, nowMs, lagMs = DEFAULT_LAG_MS, maxWindowMs = DEFAULT_MAX_WINDOW_MS }) {
  const endMs = nowMs - lagMs;
  if (!cursorIso) return null;
  const startMs = Date.parse(cursorIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const clampedStart = Math.max(startMs, endMs - maxWindowMs);
  return {
    startIso: new Date(clampedStart).toISOString(),
    endIso: new Date(endMs).toISOString(),
    // True when the cap dropped part of the backlog: the cursor moves to the window end,
    // so the skipped span is never read and is reported rather than silently lost.
    truncated: clampedStart > startMs,
  };
}

/** The replay key for one org's one window. */
function debitKey({ orgId, startIso, endIso }) {
  return `llm-usage:${orgId}:${startIso}--${endIso}`;
}

/**
 * The credit meter's id, resolved by name.
 *
 * A stack provisioned before the gateway feed existed has no such meter, and
 * `eventsUsageMeter` against a guessed id is worse than not running: it answers zero for
 * an org that is spending. So an absent meter is a hard stop for the tick.
 */
async function resolveCreditMeter(client) {
  const matches = rowsOf(await client.listMeters())
    .filter((meter) => meter && meter.name === AI_USAGE.meter);
  if (matches.length !== 1 || !matches[0].id) {
    throw new Error(`usage debit: meter '${AI_USAGE.meter}' ${matches.length ? 'is ambiguous' : 'does not exist'} — run scripts/flexprice-provision.js`);
  }
  return matches[0].id;
}

function selectAccounts(storeApi) {
  return storeApi.listBillingAccounts()
    // A non-UUID org id has no customer row either, so there is nothing to debit; this is
    // the same filter the platform charge applies, and the shared plane org is not a tenant.
    .filter((account) => account && UUID_RE.test(String(account.id || '')))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/**
 * Debit one org's newest window.
 *
 * Never partially advances: the cursor, the carry, and the debit are committed together,
 * and a skipped tick leaves the cursor where it was so the same window is read again.
 */
async function debitAccount(account, options) {
  const { client, meterId, nowMs, enabled, dryRun, gateApi, orgStatusApi, logImpl, lagMs, maxWindowMs } = options;
  const orgId = account.id;
  const flexprice = account.flexprice || {};
  if (!flexprice.walletId) return { orgId, status: 'wallet_unresolved' };
  if (Number(flexprice.conversionRate ?? 1) !== 1) {
    // The debit is in wallet credits, derived from token credits at 100:1. An org on a
    // different rate would be debited the wrong number of rupees, so it is skipped.
    return { orgId, status: 'conversion_rate_mismatch' };
  }

  const carry = Number.isInteger(flexprice.usageDebitCarryTokenCredits)
    ? flexprice.usageDebitCarryTokenCredits
    : 0;
  const span = windowFor({
    cursorIso: flexprice.usageDebitCursor || null,
    nowMs,
    lagMs,
    maxWindowMs,
  });
  if (!span) {
    if (!flexprice.usageDebitCursor) {
      // Seeding costs nothing and is the only safe first action: a window opened at the
      // org's creation would debit usage that was already billed through the passthrough
      // line, which is exactly the double charge this job is shadow by default to avoid.
      if (!dryRun) {
        commitCursor({ storeApi: options.storeApi, orgId, flexprice, cursorIso: new Date(nowMs - lagMs).toISOString(), carry });
      }
      return { orgId, status: 'cursor_seeded' };
    }
    return { orgId, status: 'window_pending' };
  }

  const meterOut = await client.eventsUsageMeter({
    externalCustomerId: orgId,
    meterId,
    startTime: span.startIso,
    endTime: span.endIso,
  });
  const window = { start: span.startIso, end: span.endIso };
  const tokenCredits = tokenCreditsFromMeter(meterOut);
  if (tokenCredits === null) {
    // Unreadable, not zero. Advancing the cursor here would convert a FlexPrice problem
    // into a permanent discount, so the next tick re-reads this window. (A window with no
    // events is NOT this shape: the parser answers `0` for that, and `0` is a true no-usage.)
    return { orgId, status: 'usage_unreadable', window };
  }

  const totalTokenCredits = tokenCredits + carry;
  const credits = Math.floor(totalTokenCredits / TOKEN_CREDITS_PER_CREDIT);
  const remainder = totalTokenCredits - credits * TOKEN_CREDITS_PER_CREDIT;
  const key = debitKey({ orgId, startIso: span.startIso, endIso: span.endIso });

  const advance = (over) => {
    if (!dryRun) {
      commitCursor({
        storeApi: options.storeApi,
        orgId,
        flexprice,
        cursorIso: span.endIso,
        carry: remainder,
      });
    }
    return {
      orgId,
      window: { start: span.startIso, end: span.endIso },
      tokenCredits,
      credits,
      carryInTokenCredits: carry,
      carryOutTokenCredits: remainder,
      ...over,
    };
  };

  if (credits <= 0) {
    return advance({ status: totalTokenCredits > 0 ? 'below_one_credit' : 'no_usage' });
  }
  if (dryRun) {
    // `--validate`: what this tick WOULD move, with no side effect at all. Neither the
    // wallet nor the cursor is touched, so the real run reads the same window afterwards.
    logImpl.info('usage_debit_dry_run', {
      orgId,
      credits,
      tokenCredits: totalTokenCredits,
      windowStart: span.startIso,
      windowEnd: span.endIso,
      idempotencyKey: key,
    });
    return { orgId, status: 'validated', window, credits, tokenCredits, carryInTokenCredits: carry, carryOutTokenCredits: remainder };
  }
  if (!enabled) {
    // The shadow half of the cutover: the number that WOULD move, on the log line, with
    // no wallet call. Diff these against the passthrough invoice lines to decide the flip.
    logImpl.warn('usage_debit_shadow', {
      orgId,
      credits,
      tokenCredits: totalTokenCredits,
      windowStart: span.startIso,
      windowEnd: span.endIso,
      idempotencyKey: key,
    });
    return advance({ status: 'shadowed' });
  }

  try {
    const debit = await client.debitWallet(flexprice.walletId, {
      credits: String(credits),
      idempotencyKey: key,
      description: `LLM usage ${span.startIso.slice(0, 10)}–${span.endIso.slice(0, 10)}`,
      metadata: {
        source: AI_USAGE.eventName,
        meter: AI_USAGE.meter,
        window_start: span.startIso,
        window_end: span.endIso,
        token_credits: String(totalTokenCredits),
      },
    });
    // A debit changes the balance the gate answers from, and the gate caches. Without this
    // the 402 arrives one cache TTL late, which is the difference between "out of credits"
    // and "several more free runs".
    gateApi.invalidate(orgId);
    return advance({
      status: debit && debit.alreadyExists ? 'already_debited' : 'debited',
      truncatedWindow: span.truncated || undefined,
    });
  } catch (err) {
    if (err && err.status === 409) {
      // The wallet is short. The window's credits stay owing: the cursor advances (so the
      // usage is never counted twice) and the whole `totalTokenCredits` carries into the
      // next tick, where it is retried against whatever balance exists then. The gate is
      // what stops the org earning more debt, so the carry is bounded by the runs that
      // were already in flight.
      if (!dryRun) {
        commitCursor({
          storeApi: options.storeApi,
          orgId,
          flexprice,
          cursorIso: span.endIso,
          carry: totalTokenCredits,
        });
      }
      logImpl.warn('usage_debit_overdrawn', {
        orgId, credits, carryOutTokenCredits: totalTokenCredits, error: err.message,
      });
      // The wallet refused a debit it owed, so this org is out of credit — and that
      // conclusion is written on the org row, not just inferred from the number that
      // refused. The gate's balance read fails OPEN during the outage that follows, and the
      // org service needs the flag natively to refuse a new workspace; both read this row.
      const marked = await markDefunct(orgId, { orgStatusApi, logImpl });
      return {
        orgId,
        status: 'overdrawn',
        window,
        credits,
        carryOutTokenCredits: totalTokenCredits,
        billingStatusMarked: marked,
      };
    }
    throw err;
  }
}

/**
 * Persist credit exhaustion on the org. Returns true only when the write landed.
 *
 * A failure does NOT fail the tick: the wallet already holds the truth (the debit was
 * refused), the cursor already advanced, and the next tick re-derives the same conclusion.
 * What is lost is the state that survives a FlexPrice outage, so it is an error line, not
 * a warn — an org whose flag never lands is enforced by the live balance alone.
 */
async function markDefunct(orgId, { orgStatusApi, logImpl }) {
  try {
    const res = await orgStatusApi.setBillingStatus(orgId, orgStatusApi.BILLING_STATUS.defunct);
    if (!res) {
      // An id with no org row behind it (the shared pseudo-org, a legacy non-UUID
      // account): nothing was refused, there is simply nowhere to mark, and its runs are
      // governed by the live balance alone.
      logImpl.warn('org_billing_status_mark_skipped', { orgId, because: 'no_org_row' });
      return false;
    }
    logImpl.warn('org_billing_status_marked', {
      orgId,
      billingStatus: orgStatusApi.BILLING_STATUS.defunct,
      changed: Boolean(res && res.changed),
      billingStatusAt: (res && res.billing_status_at) || null,
    });
    return true;
  } catch (err) {
    logImpl.error('org_billing_status_mark_failed', {
      orgId,
      error: String(err && err.message ? err.message : err).slice(0, 200),
    });
    return false;
  }
}

/**
 * Persist the window cursor.
 *
 * `upsertBillingAccount` shallow-merges its patch, so the WHOLE `flexprice` subdoc is
 * written back with the two cursor fields changed — a partial subdoc patch would drop
 * `customerId`/`walletId`, and an account without a wallet id resolves nothing forever.
 */
function commitCursor({ storeApi, orgId, flexprice, cursorIso, carry }) {
  storeApi.upsertBillingAccount(orgId, {
    flexprice: { ...flexprice, usageDebitCursor: cursorIso, usageDebitCarryTokenCredits: carry },
  });
}

async function main({
  env = process.env,
  argv = process.argv.slice(2),
  now = new Date(),
  initStoreImpl = store.initStore,
  deps = {},
  logImpl = log,
  write = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new TypeError('usage debit needs a valid clock');
  // Off unless an operator says otherwise, because the passthrough price is still live.
  const enabled = truthy(env.USAGE_DEBIT_ENABLED);
  const dryRun = argv.includes('--validate') || truthy(env.BILLING_JOB_DRY_RUN);
  const flexpriceConfig = deps.flexpriceConfig || CONFIG.FLEXPRICE;
  // The same cutover gate `reconcile-gateway-spend.js` applies. With FlexPrice off there is
  // no wallet to debit, and a scheduled Job whose only output is a stack trace teaches
  // nobody that the stack is off — so it reports the reason instead of failing.
  const client = deps.client || (flexpriceConfig.enabled ? createFlexpriceClient({ config: flexpriceConfig }) : null);
  const storeApi = deps.storeApi || store;
  const gateApi = deps.gateApi || gate;
  const orgStatusApi = deps.orgStatusApi || orgStatus;
  if (!client) {
    const summary = { enabled: false, dryRun, reason: 'flexprice_disabled', accounts: 0, failed: 0, debited: 0, validated: 0, shadowed: 0, overdrawn: 0, skipped: 0, debitCredits: 0, results: [] };
    write(JSON.stringify(summary));
    return summary;
  }
  await initStoreImpl();

  const meterId = await resolveCreditMeter(client);
  const accounts = selectAccounts(storeApi);
  const results = [];
  let failed = 0;
  for (const account of accounts) {
    try {
      results.push(await debitAccount(account, {
        client,
        meterId,
        nowMs,
        enabled,
        dryRun,
        gateApi,
        orgStatusApi,
        storeApi,
        logImpl,
        lagMs: Number(env.USAGE_DEBIT_LAG_MS || DEFAULT_LAG_MS),
        maxWindowMs: Number(env.USAGE_DEBIT_MAX_WINDOW_MS || DEFAULT_MAX_WINDOW_MS),
      }));
    } catch (err) {
      failed += 1;
      const result = { orgId: account.id, status: 'failed', error: err && err.message ? err.message : String(err) };
      results.push(result);
      // One org's failure must not end the tick: the others have windows waiting.
      logImpl.error('usage_debit_failed', result);
    }
  }
  const summary = {
    enabled,
    dryRun,
    meterId,
    accounts: accounts.length,
    failed,
    debited: results.filter((r) => r.status === 'debited').length,
    validated: results.filter((r) => r.status === 'validated').length,
    shadowed: results.filter((r) => r.status === 'shadowed').length,
    overdrawn: results.filter((r) => r.status === 'overdrawn').length,
    // Of the orgs that ran out, how many have the flag on their row. `overdrawn` minus
    // `marked` is the number whose refusal rests on the live balance alone, so it is the
    // count an operator reads as "the outage-proof half did not land".
    marked: results.filter((r) => r.billingStatusMarked === true).length,
    skipped: results.filter((r) => !['debited', 'already_debited', 'shadowed', 'overdrawn', 'validated', 'failed'].includes(r.status)).length,
    debitCredits: results.reduce((sum, r) => sum + (r.status === 'debited' ? Number(r.credits) || 0 : 0), 0),
    results,
  };
  write(JSON.stringify(summary));
  return summary;
}

if (require.main === module) void main().catch((err) => {
  log.error('usage_debit_job_failed', { error: err && err.message ? err.message : String(err) });
  process.exitCode = 1;
});

module.exports = {
  TOKEN_CREDITS_PER_CREDIT,
  DEFAULT_LAG_MS,
  DEFAULT_MAX_WINDOW_MS,
  windowFor,
  debitKey,
  resolveCreditMeter,
  selectAccounts,
  debitAccount,
  main,
};
