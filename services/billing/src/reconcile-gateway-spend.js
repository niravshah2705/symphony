'use strict';

/**
 * Operator-invoked one-shot: reconcile what the model gateway says a window cost
 * against what this platform metered for it, and print the difference. Run it
 * with `npm run billing:reconcile` (or `node services/billing/src/reconcile-gateway-spend.js`
 * against a hydrated store). It is deliberately Job-shaped — one selection pass,
 * one report per org, no server, no state — so a Cloud Run Job + scheduler can
 * wrap it without changing this file, but nothing schedules it yet: the
 * gateway-side read needs the per-org LiteLLM virtual key, and the `litellm`
 * mode is not shippable in GCP until the Cloud Run ↔ GKE path is proven
 * (docs/SUBSTRATE_INTEGRATION.md). A weekly scheduled job over a path that
 * answers `gateway_unreachable` for every org is a report nobody reads.
 *
 * READ-ONLY BY DESIGN. It writes no usage record, no ledger entry, and no
 * correction. An auto-inserted row would double-bill every record that landed
 * after a Pub/Sub retry — the sweep debits `costTokenCredits` at write time, so a
 * second row is a second debit. The report is evidence to investigate, never an
 * invoice to apply.
 *
 * WHY the join exists: a run that completes without a usage record is invisible
 * to a balance. That is exactly the substrate-unmetered defect (harness
 * `meterRun` silently returning when attribution was absent) — it was discovered
 * by reading code, and a gateway-vs-platform delta is how the *next* one gets
 * found by an operator instead of felt by a customer.
 *
 * WHAT THE DELTA MEANS, because both sides count different things:
 *   - the gateway counts every request it served, including retries and calls
 *     whose response never reached an agent;
 *   - the platform counts every run it metered, including `customer` (BYOK) rows
 *     whose `costTokenCredits` is deliberately 0 and whose real gateway spend is
 *     reported as `notionalCostTokenCredits`.
 * So `we_recorded.comparableTokenCredits` = managed cost + customer notional, and a
 * nonzero delta is expected noise unless it trends in one direction.
 *
 * Units: both sides count credits, which is what makes this join a comparison instead of a
 * conversion. `cost_margin_config` turns the gateway's USD cost map into credit-priced spend
 * before anything is logged, and LiteLLM accrues its own ledger from that SAME post-margin
 * number (`spend=kwargs.get("response_cost")`,
 * proxy/spend_tracking/spend_tracking_utils.py:851), so `/global/spend/logs` answers credits
 * (100 = ₹1) — the unit `token_credits` holds, times the multiplier constant. No FX row is
 * consulted, and none may be added back: a `spend` accrued before the margin config is still
 * USD, so a window that straddles that deploy compares two units and reports a delta of
 * exactly the multiplier.
 *
 * Same unit is not the same PRICE, in two ways. Structurally: the gateway sells at cost × ~100
 * (the margin, which is where the fee lives) while this card's rows are stated at the
 * `fx.usd_to_inr` basis, so identical tokens price ~15-21% apart before anything is broken. That
 * is why the platform leg's band is asymmetric — see `bandFor`. A symmetric band tight enough to
 * catch card drift would report every org as `platform_ahead` for as long as the margin is
 * configured.
 *
 * And historically: these card rows are the list prices from when the table was written, and the
 * gateway's cost map has moved since (claude $3/$15 then, $2/$10 as served; luna $0.20/$1.20).
 * That gap is larger than the structural one and runs BOTH ways, so real dispersion is roughly
 * -91% to +283% depending on which family dominated the window. Until the rows are re-based to the
 * map or the cloud debits from the gateway's own number — the two options the card's `reconcile`
 * block states, both of which are money decisions — treat a platform-leg breach as this known
 * offset rather than a finding, and the FlexPrice leg as the only half with signal.
 *
 * THREE ALARMS, deliberately not one, each catching what the others cannot:
 *   - the outbox read-back catches DELIVERY LOSS — an event that never arrived;
 *   - this job's FlexPrice leg carries a ZERO band: meter SUM over `token_credits` against
 *     summed `costTokenCredits` is our number against our number, so any delta is a defect;
 *   - this job's platform leg catches PRICING ERROR — a missing model row priced from
 *     `defaults`, transposed input/output, a rate card that has drifted from the gateway's
 *     cost map by more than the published margin, or enough un-metered requests that the
 *     gateway's figure clears `base + gateway_margin_bps` above ours. Remediation is to
 *     edit `deploy/billing/credit-rates.yaml` and redeploy; there is no currency row left to
 *     rotate, and a breach of this band is never one.
 *
 * Keys come from the org's own vault entry (the per-org LiteLLM virtual key),
 * NEVER the gateway master key: a per-org report assembled from master-key
 * telemetry would carry other tenants' spend into this tenant's numbers.
 *
 * Local/dev reachability note: the gateway is `INGRESS_TRAFFIC_INTERNAL_ONLY`,
 * so outside VPC-connected compute this job needs `gcloud run services proxy`
 * (see docs/LLM_GATEWAY.md). Unreachable is a reported state, not a crash.
 */

const { CONFIG } = require('@software-factory/shared-core/config');
const log = require('@software-factory/shared-core/logger');
const store = require('@software-factory/shared-core/store');
const creditRates = require('@software-factory/shared-core/billing/credit-rates');
const { AI_USAGE } = require('@software-factory/shared-core/billing/billing-outbox');
const {
  TOKEN_CREDITS_PER_CREDIT, decimalToScaled, formatScaled, roundDiv,
} = require('@software-factory/shared-core/billing/money-wire');
const { fetchS2sSecrets } = require('@software-factory/shared-core/secrets/s2s-resolver');
const { createFlexpriceClient, rowsOf } = require('@software-factory/shared-core/billing/flexprice-client');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_WINDOW_DAYS = 1;
// The floor under any band: a |delta| of one token credit is a rounding difference, not a
// discrepancy. It is a FLOOR and not a tolerance — the FlexPrice leg opts out of it.
const FLOOR_TOKEN_CREDITS = 1;
// The gateway answers a per-request `spend` as a float of credits. A window is held at 6 dp
// of credits — the precision the credit boundary itself rounds at, in scaled BigInts, with
// one rounding per window. Float addition here would put the report's own verdict within a
// few credits of a rounding accident on a large window (money-wire.js is the argument).
const CREDITS_DP = 6;

function isoWindow(days, now = new Date()) {
  const until = now.toISOString();
  const since = new Date(now.getTime() - Math.max(1, Number(days) || DEFAULT_WINDOW_DAYS) * 86400000).toISOString();
  return { since, until };
}

/** Slice usage records by org + creation time against the ISO window bounds. */
function windowRecords(storeApi, { orgId, since, until }) {
  return storeApi
    .listUsageRecords(orgId ? { orgId } : {})
    .filter((record) => {
      const at = String(record && record.createdAt || '');
      return at >= since && at <= until;
    });
}

/**
 * What we recorded, split so the gateway's definition can be matched to it.
 * `gatewayModes` is the reason a delta needs a third dimension: a `litellm` run
 * has a gateway-side number, a `direct` run can never have one, and summing both
 * against one gateway total guarantees a false alarm.
 *
 * Every figure here is already in token credits — the ledger's own integer unit — so this
 * function states our side and converts nothing. The FX row it used to read is gone: a rate
 * moves a USD figure, and there is no USD figure on either side of this join any more.
 */
function recordedTotals(records) {
  const out = {
    records: records.length,
    managedTokenCredits: 0,
    customerNotionalTokenCredits: 0,
    costTokenCredits: 0,
    notionalCostTokenCredits: 0,
    gatewayModes: {},
    comparableTokenCredits: 0,
  };
  for (const record of records) {
    const cost = Number(record.costTokenCredits) || 0;
    const notional = Number(record.notionalCostTokenCredits) || 0;
    const isCustomer = (record.billingSource || 'managed') === 'customer';
    out.costTokenCredits += cost;
    out.notionalCostTokenCredits += notional;
    if (isCustomer) out.customerNotionalTokenCredits += notional;
    else out.managedTokenCredits += cost;
    // Comparable = what the gateway could also have seen: the managed charge, or what a
    // BYOK run really cost the customer's key.
    out.comparableTokenCredits += isCustomer ? notional : cost;
    const mode = String(record.gatewayMode || 'direct');
    out.gatewayModes[mode] = (out.gatewayModes[mode] || 0) + 1;
  }
  return out;
}

/**
 * Sum one gateway spend-log response. LiteLLM returns a JSON array of per-request rows whose
 * `spend` is the marked-up amount it accrued (credits, 100 = ₹1, on a `cost_margin_config`
 * gateway — see the header); `{results: […]}` is accepted because a paginated response wraps
 * the same rows. Anything else is reported as unshapeled — an empty list here would read as
 * "the gateway served nothing", which is the exact false negative this job exists to catch.
 */
function summarizeSpendLogs(payload) {
  let rows = null;
  if (Array.isArray(payload)) rows = payload;
  else if (payload && typeof payload === 'object' && Array.isArray(payload.results)) rows = payload.results;
  if (rows === null) return { available: false, reason: 'gateway_response_unshapeled' };
  let requests = 0;
  let scaled = 0n;
  for (const row of rows) {
    const spend = Number(row && row.spend);
    if (!Number.isFinite(spend)) continue;
    // Per row through its decimal string, then pooled: `decimalToScaled` refuses a
    // non-integer number, and float addition over ten thousand small runs drifts by more
    // than the one-credit floor this report compares against.
    scaled += decimalToScaled(spend.toFixed(CREDITS_DP), CREDITS_DP);
    requests += 1;
  }
  // Credits in, token credits out, with only the multiplier constant between them: 52.2
  // credits of accrued spend is the 5220 `token_credits` the event carries for the same run.
  return {
    available: true,
    requests,
    spendCredits: formatScaled(scaled, CREDITS_DP),
    tokenCredits: Number(roundDiv(scaled * BigInt(TOKEN_CREDITS_PER_CREDIT), 10n ** BigInt(CREDITS_DP))),
  };
}

/**
 * How far the two pricing authorities may sit apart before the gap is worth an operator's
 * time. Both figures come from the card's own `reconcile` block: `base_tolerance_bps` is
 * measurement drift, and `gateway_margin_bps` is the PRICE gap the gateway's
 * `cost_margin_config` puts between its marked-up spend and this card's rows — ~14.9% on a
 * direct route, ~21.3% on openrouter. The two sides are the same unit and different prices,
 * so the band is asymmetric: headroom of `base + margin` above our records (the gateway may
 * legitimately bill the fee) and `base` below them (recording MORE than the gateway served is
 * customer-facing harm and earns no margin excuse). A missing block answers zeros, which is the
 * fail-closed direction: every delta becomes a finding. The block is a parameter only so that
 * half is testable without editing the published card.
 */
function bandFor(reconcile = creditRates.rateCard().reconcile) {
  const base = Number(reconcile && reconcile.baseToleranceBps);
  if (!Number.isFinite(base)) return { toleranceBps: 0, aheadToleranceBps: 0 };
  const margin = Number(reconcile && reconcile.gatewayMarginBps);
  return {
    toleranceBps: base,
    aheadToleranceBps: base + (Number.isFinite(margin) ? margin : 0),
  };
}

/**
 * The verdict for one leg, in token credits.
 *
 * `toleranceBps` is the band BELOW the expected figure and `aheadToleranceBps` the band ABOVE
 * it (defaults to the same value, so a leg with no structural price gap stays symmetric);
 * `floorTokenCredits` is the least either band may be, so a zero window still forgives a
 * rounding step. Pass `{ toleranceBps: 0, floorTokenCredits: 0 }` for a leg where any delta is
 * a defect.
 */
function compare(actual, expected, {
  toleranceBps = 0,
  aheadToleranceBps = toleranceBps,
  floorTokenCredits = FLOOR_TOKEN_CREDITS,
  unavailable = 'unavailable',
} = {}) {
  if (!Number.isFinite(actual)) return { tokenCredits: null, verdict: unavailable };
  const tokenCredits = Math.round(actual - expected);
  const below = Math.max(floorTokenCredits, Math.ceil((expected * toleranceBps) / 10000));
  const above = Math.max(floorTokenCredits, Math.ceil((expected * aheadToleranceBps) / 10000));
  if (tokenCredits >= -below && tokenCredits <= above) {
    return { tokenCredits, bandTokenCredits: below, bandAheadTokenCredits: above, verdict: 'match' };
  }
  return {
    tokenCredits,
    bandTokenCredits: below,
    bandAheadTokenCredits: above,
    verdict: tokenCredits > 0 ? 'platform_ahead' : 'we_are_ahead',
  };
}

async function resolveLlmCostMeter(client) {
  if (!client) return { available: false, reason: 'flexprice_unconfigured' };
  try {
    // The outbox module's own table, not a literal: a FlexPrice meter binds to one
    // aggregation property at creation, so the retired `llm-token-credits` meter answers a
    // real zero for every post-cutover window — which this job would then report as
    // `we_are_ahead` forever. The gateway's `ai.usage` feed is the number to reconcile
    // against, and this resolves by NAME, so a stack where the meter was never created
    // reports `flexprice_meter_unavailable` rather than a false agreement.
    const matches = rowsOf(await client.listMeters())
      .filter((meter) => meter && meter.name === AI_USAGE.meter);
    if (matches.length !== 1 || !matches[0].id) {
      return { available: false, reason: matches.length ? 'flexprice_meter_ambiguous' : 'flexprice_meter_unavailable' };
    }
    return { available: true, meterId: matches[0].id };
  } catch (err) {
    return { available: false, reason: `flexprice_meter_unreachable: ${err && err.message ? err.message : err}` };
  }
}

async function fetchFlexpriceSpend({ client, meter, orgId, since, until }) {
  if (!meter || !meter.available) return meter || { available: false, reason: 'flexprice_meter_unavailable' };
  try {
    const usage = await client.eventsUsageMeter({
      meterId: meter.meterId,
      externalCustomerId: orgId,
      startTime: since,
      endTime: until,
    });
    // `listMeters` is a raw-seam read, so its rows keep the wire spelling (`name`);
    // `value` here is the model's number, not a decimal string.
    const value = Number(usage && usage.value);
    if (!Number.isFinite(value)) return { available: false, reason: 'flexprice_usage_unshapeled' };
    return { available: true, meterId: meter.meterId, spendTokenCredits: Math.round(value) };
  } catch (err) {
    return { available: false, reason: `flexprice_usage_unreachable: ${err && err.message ? err.message : err}` };
  }
}

/**
 * `GET /global/spend/logs` for one org's virtual key. The key scopes the response
 * to that org — which is why the plan requires per-org, model-scoped virtual keys
 * rather than the master key: a shared key would return every tenant's spend.
 */
async function fetchGatewaySpend({ orgId, since, until, baseUrl, key, fetchImpl, timeoutMs }) {
  if (!baseUrl) return { available: false, reason: 'gateway_url_unconfigured' };
  if (!key) return { available: false, reason: 'gateway_key_unavailable' };
  const doFetch = fetchImpl || globalThis.fetch;
  const url = `${String(baseUrl).replace(/\/+$/, '')}/global/spend/logs`
    + `?start_date=${encodeURIComponent(since.slice(0, 10))}`
    + `&end_date=${encodeURIComponent(until.slice(0, 10))}`;
  let response;
  try {
    response = await doFetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs || 15_000),
    });
  } catch (err) {
    // Internal-only ingress, a cold gateway, an expired virtual key: all of them
    // mean "no platform number for this window", never "the window was free".
    return { available: false, reason: `gateway_unreachable: ${err && err.message ? err.message : err}` };
  }
  if (response.status === 401 || response.status === 403) {
    return { available: false, reason: `gateway_key_rejected: ${response.status}` };
  }
  if (!response.ok) return { available: false, reason: `gateway_error: ${response.status}` };
  // The spend figure is read, logged and compared; the rows themselves (which
  // carry request metadata) are never written anywhere.
  const body = await response.json().catch(() => null);
  if (body === null) return { available: false, reason: 'gateway_response_unparseable' };
  return summarizeSpendLogs(body);
}

/**
 * The one line an operator reads. Named for the two sides so a reviewer cannot
 * mistake `delta.tokenCredits` for an amount owed.
 */
function buildReport({ orgId, window, platform, flexprice, recorded, band }) {
  const report = {
    orgId,
    window,
    // The band the verdict was reached with and the card block that authorised it: a `match`
    // earned by a wide band is a different window from a `match` at zero, and the reader
    // cannot tell without this. `aheadToleranceBps` is the wider, upward side — see `bandFor`.
    band: { ...band, source: 'credit-rates.reconcile' },
    platform_says: platform,
    we_recorded: recorded,
    delta: compare(
      platform.available ? Number(platform.tokenCredits) : NaN,
      recorded.comparableTokenCredits,
      {
        toleranceBps: band.toleranceBps,
        aheadToleranceBps: band.aheadToleranceBps,
        unavailable: 'platform_unavailable',
      },
    ),
  };
  if (flexprice) {
    report.flexprice_says = flexprice;
    // The meter sums the same integers this list holds, so any delta is a dropped or
    // duplicated event: no band and no rounding floor.
    report.flexprice_delta = compare(
      flexprice.available ? flexprice.spendTokenCredits : NaN,
      recorded.costTokenCredits,
      { toleranceBps: 0, floorTokenCredits: 0, unavailable: 'flexprice_unavailable' },
    );
  }
  return report;
}

/**
 * Orgs to check: the ones with usage in the window. Not the org list — an org
 * with no metered activity and a nonzero gateway number is precisely the finding
 * this job exists to make, so its records are pulled even when empty… but an org
 * with NO records at all cannot be discovered from the usage collection alone,
 * which is why `RECONCILE_ORG_IDS` exists for a targeted sweep.
 */
function selectOrgs(storeApi, env) {
  const pinned = String(env.RECONCILE_ORG_IDS || '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => UUID_RE.test(value));
  if (pinned.length) return [...new Set(pinned)];
  return [...new Set(storeApi.listUsageRecords().map((record) => record.orgId).filter((id) => UUID_RE.test(id)))];
}

async function reconcileOrg(orgId, options) {
  const { deps, window } = options;
  const recorded = recordedTotals(windowRecords(deps.storeApi, { orgId, ...window }));
  const gatewayPromise = (async () => {
    if (!deps.baseUrl) return deps.fetchGatewaySpend({ orgId, ...window, baseUrl: '' });
    try {
      const secrets = await deps.fetchS2sSecrets({ organizationId: orgId });
      // Literal vault key: the fleet `litellm` per-request mode left
      // CONFIG.LLM_GATEWAY_MODES, but reconciliation still reads the per-org
      // virtual key (now for the GKE deployment) under this name.
      const secretKey = 'litellmApiKey';
      return deps.fetchGatewaySpend({
        orgId,
        ...window,
        baseUrl: deps.baseUrl,
        key: secrets[secretKey] || '',
        fetchImpl: deps.fetchImpl,
        timeoutMs: deps.timeoutMs,
      });
    } catch (err) {
      return { available: false, reason: `gateway_secrets_unavailable: ${err && err.message ? err.message : err}` };
    }
  })();
  const flexpricePromise = deps.fetchFlexpriceSpend({
    client: deps.flexpriceClient,
    meter: deps.flexpriceMeter,
    orgId,
    ...window,
  });
  const [platform, flexprice] = await Promise.all([gatewayPromise, flexpricePromise]);
  return buildReport({ orgId, window, platform, flexprice, recorded, band: deps.band });
}

async function main({
  env = process.env,
  initStoreImpl = store.initStore,
  deps = {},
  now = new Date(),
  logImpl = log,
  write = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  const days = Number(env.RECONCILE_WINDOW_DAYS) || DEFAULT_WINDOW_DAYS;
  const window = isoWindow(days, now);
  const flexpriceClient = Object.hasOwn(deps, 'flexpriceClient')
    ? deps.flexpriceClient
    : (CONFIG.FLEXPRICE.enabled ? createFlexpriceClient({ config: CONFIG.FLEXPRICE }) : null);
  const resolved = {
    storeApi: deps.storeApi || store,
    fetchS2sSecrets: deps.fetchS2sSecrets || fetchS2sSecrets,
    fetchGatewaySpend: deps.fetchGatewaySpend || fetchGatewaySpend,
    fetchFlexpriceSpend: deps.fetchFlexpriceSpend || fetchFlexpriceSpend,
    // One band for the whole sweep. Re-reading the card per org would let a single run answer
    // two different questions, and every verdict has to be reachable from one figure.
    band: deps.band ?? bandFor(),
    flexpriceClient,
    fetchImpl: deps.fetchImpl,
    baseUrl: deps.baseUrl ?? (CONFIG.LITELLM.url || String(env.LITELLM_URL || '').trim()),
    timeoutMs: deps.timeoutMs,
  };

  await initStoreImpl();
  resolved.flexpriceMeter = deps.flexpriceMeter || await resolveLlmCostMeter(flexpriceClient);
  const orgs = selectOrgs(resolved.storeApi, env);
  logImpl.info(`gateway spend reconcile: ${orgs.length} org(s) over ${window.since.slice(0, 10)}..${window.until.slice(0, 10)}`, {
    gateway: resolved.baseUrl ? 'configured' : 'not configured',
  });

  let unavailable = 0;
  let flexpriceUnavailable = 0;
  for (const orgId of orgs) {
    try {
      const report = await reconcileOrg(orgId, { deps: resolved, window });
      if (!report.platform_says.available) unavailable += 1;
      if (!report.flexprice_says.available) flexpriceUnavailable += 1;
      write(JSON.stringify(report));
    } catch (err) {
      unavailable += 1;
      flexpriceUnavailable += 1;
      const reason = `reconcile_failed: ${err && err.message ? err.message : err}`;
      write(JSON.stringify({
        orgId,
        window,
        platform_says: { available: false, reason },
        flexprice_says: { available: false, reason },
        we_recorded: null,
        delta: { tokenCredits: null, verdict: 'reconcile_failed' },
        flexprice_delta: { tokenCredits: null, verdict: 'reconcile_failed' },
      }));
    }
  }

  return {
    orgs: orgs.length,
    unavailable,
    flexpriceUnavailable,
    window,
    days,
    // The band the whole sweep answered with, on the summary line too: a scheduled job that
    // prints only counts is unreadable once a match was earned by 100 bps rather than by an
    // exact agreement.
    band: { ...resolved.band, source: 'credit-rates.reconcile' },
  };
}

if (require.main === module) {
  main().then((summary) => {
    process.stdout.write(`${JSON.stringify({ summary })}\n`);
  }).catch((err) => {
    log.error(`gateway spend reconcile failed: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  reconcileOrg,
  selectOrgs,
  windowRecords,
  recordedTotals,
  summarizeSpendLogs,
  bandFor,
  compare,
  resolveLlmCostMeter,
  fetchFlexpriceSpend,
  fetchGatewaySpend,
  buildReport,
  isoWindow,
  FLOOR_TOKEN_CREDITS,
  DEFAULT_WINDOW_DAYS,
};
