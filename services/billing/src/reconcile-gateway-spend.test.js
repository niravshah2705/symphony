'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const creditRates = require('@software-factory/shared-core/billing/credit-rates');
const { AI_USAGE } = require('@software-factory/shared-core/billing/billing-outbox');
const job = require('./reconcile-gateway-spend');

const ORG = '7e2ce8ba-57d3-4d80-bdba-ec18a8d2d348';
const OTHER = '11111111-2222-3333-4444-555555555555';

const records = [
  { orgId: ORG, createdAt: '2026-11-05T10:00:00.000Z', costTokenCredits: 4000, billingSource: 'managed', gatewayMode: 'litellm' },
  { orgId: ORG, createdAt: '2026-11-05T11:00:00.000Z', costTokenCredits: 0, notionalCostTokenCredits: 1500, billingSource: 'customer', gatewayMode: 'litellm' },
  // A run metered with no gateway mode: the gateway can never have a number for it, which is
  // why `gatewayModes` is reported instead of being silently excluded from the join.
  { orgId: ORG, createdAt: '2026-11-05T12:00:00.000Z', costTokenCredits: 250, gatewayMode: undefined },
  { orgId: OTHER, createdAt: '2026-11-05T12:30:00.000Z', costTokenCredits: 9999, billingSource: 'managed' },
  // Outside the window on both sides.
  { orgId: ORG, createdAt: '2026-11-01T00:00:00.000Z', costTokenCredits: 77, billingSource: 'managed' },
  { orgId: ORG, createdAt: '2026-11-07T00:00:00.000Z', costTokenCredits: 88, billingSource: 'managed' },
];

// The band a run is measured against, held in the fixture rather than read from
// deploy/billing/credit-rates.yaml: an operator editing the published card must not be able
// to move this file's verdict, and every number below is stated against it.
const BAND = 100;
// The gateway's markup over the card, in bps: the platform leg forgives this much MORE spend
// than we recorded, and none of it in the other direction. See `bandFor`.
const MARGIN = 1000;
const BAND_ROW = Object.freeze({
  toleranceBps: BAND,
  aheadToleranceBps: BAND + MARGIN,
  source: 'credit-rates.reconcile',
});
const BAND_HALF = Object.freeze({ toleranceBps: BAND, aheadToleranceBps: BAND + MARGIN });

function fakeStore(rows = records) {
  const called = [];
  return {
    called,
    listUsageRecords(filter = {}) {
      called.push(`listUsageRecords:${filter.orgId || '*'}`);
      let out = rows;
      if (filter.orgId) out = out.filter((r) => r.orgId === filter.orgId);
      if (filter.billingSource) out = out.filter((r) => (r.billingSource || 'managed') === filter.billingSource);
      return out;
    },
  };
}

const WINDOW = { since: '2026-11-04T00:00:00.000Z', until: '2026-11-06T00:00:00.000Z' };

test('the window is inclusive and the org filter is applied before slicing', () => {
  const inWindow = job.windowRecords(fakeStore(), { orgId: ORG, ...WINDOW });
  assert.deepEqual(inWindow.map((r) => r.costTokenCredits), [4000, 0, 250]);
  // An org-less sweep is allowed (it is how a stray record on an unknown org shows up).
  assert.equal(job.windowRecords(fakeStore(), { ...WINDOW }).length, 4);
});

test('recorded totals keep BYOK notional cost out of charged money', () => {
  const totals = job.recordedTotals(job.windowRecords(fakeStore(), { orgId: ORG, ...WINDOW }));
  assert.equal(totals.records, 3);
  assert.equal(totals.costTokenCredits, 4250, 'the sweep-debited field, unchanged by the report');
  assert.equal(totals.managedTokenCredits, 4250);
  assert.equal(totals.customerNotionalTokenCredits, 1500);
  assert.equal(totals.notionalCostTokenCredits, 1500);
  // Comparable = what the gateway could have also seen: managed cost + the
  // customer calls that really cost money at the gateway.
  assert.equal(totals.comparableTokenCredits, 5750);
  assert.deepEqual(totals.gatewayModes, { litellm: 2, direct: 1 });
});

test('the gateway leg is credits, so the join needs only the multiplier constant', () => {
  // 5,750 token credits IS 57.5 accrued credits, which is what a margin-configured gateway
  // writes to its own ledger for the same runs. Multiply by the constant and the two sides
  // agree; leave a USD assumption in place and every org reads `platform_ahead` at 100x.
  const recorded = job.recordedTotals([{ costTokenCredits: 5750 }]);
  const gateway = job.summarizeSpendLogs([{ spend: 50 }, { spend: 7.5 }]);
  assert.deepEqual(gateway, { available: true, requests: 2, spendCredits: '57.500000', tokenCredits: 5750 });
  assert.deepEqual(job.buildReport({ orgId: ORG, window: WINDOW, platform: gateway, recorded, band: { toleranceBps: 0 } }).delta,
    { tokenCredits: 0, bandTokenCredits: 1, bandAheadTokenCredits: 1, verdict: 'match' });
});

test('a gateway response is summed whatever its shape, and never guessed at', () => {
  assert.deepEqual(
    job.summarizeSpendLogs([{ spend: 0.01 }, { spend: 0.02 }, { note: 'no spend field' }]),
    { available: true, requests: 2, spendCredits: '0.030000', tokenCredits: 3 },
  );
  // One rounding per window, from decimal strings — 0.1 + 0.02 is 0.12000000000000001 in
  // float, and a verdict must not rest on the difference.
  assert.deepEqual(
    job.summarizeSpendLogs([{ spend: 0.1 }, { spend: 0.02 }]),
    { available: true, requests: 2, spendCredits: '0.120000', tokenCredits: 12 },
  );
  assert.equal(job.summarizeSpendLogs({ results: [{ spend: 1 }] }).tokenCredits, 100);
  // Neither rows nor a wrapped list: say so, rather than reporting a free window.
  assert.deepEqual(job.summarizeSpendLogs('nonsense'), { available: false, reason: 'gateway_response_unshapeled' });
  assert.deepEqual(job.summarizeSpendLogs({ total: 12 }), { available: false, reason: 'gateway_response_unshapeled' });
  assert.deepEqual(job.summarizeSpendLogs([]), { available: true, requests: 0, spendCredits: '0.000000', tokenCredits: 0 });
});

test('the gateway read degrades to a reason, and never leaks the key', async () => {
  assert.deepEqual(await job.fetchGatewaySpend({ baseUrl: '', key: 'k', ...WINDOW }), {
    available: false, reason: 'gateway_url_unconfigured',
  });
  assert.deepEqual(await job.fetchGatewaySpend({ baseUrl: 'https://gw.internal', key: '', ...WINDOW }), {
    available: false, reason: 'gateway_key_unavailable',
  });

  const seen = {};
  const fetchImpl = async (url, init) => {
    seen.url = url;
    seen.headers = init.headers;
    return { ok: true, status: 200, json: async () => [{ spend: 0.5 }] };
  };
  const spend = await job.fetchGatewaySpend({
    baseUrl: 'https://gw.internal/', key: 'sk-litellm-secret', fetchImpl, ...WINDOW,
  });
  assert.equal(spend.available, true);
  assert.equal(spend.requests, 1);
  assert.equal(spend.spendCredits, '0.500000');
  assert.equal(spend.tokenCredits, 50);
  assert.match(seen.url, /\/global\/spend\/logs\?start_date=2026-11-04&end_date=2026-11-06$/);
  assert.equal(seen.headers.authorization, 'Bearer sk-litellm-secret');
  // The returned record is what reaches the log line — the key must not ride in it.
  assert.doesNotMatch(JSON.stringify(spend), /sk-litellm-secret/);

  const rejected = await job.fetchGatewaySpend({
    baseUrl: 'https://gw.internal', key: 'k', fetchImpl: async () => ({ ok: false, status: 403 }),
    ...WINDOW,
  });
  assert.deepEqual(rejected, { available: false, reason: 'gateway_key_rejected: 403' });

  const down = await job.fetchGatewaySpend({
    baseUrl: 'https://gw.internal',
    key: 'k',
    fetchImpl: async () => { throw new Error('fetch failed'); },
    ...WINDOW,
  });
  assert.equal(down.available, false);
  assert.match(down.reason, /^gateway_unreachable/);
});

test('the verdict says which side is ahead, and abstains when the gateway is silent', () => {
  const recorded = job.recordedTotals([{ costTokenCredits: 5750 }]);
  const report = (tokenCredits) => job.buildReport({
    orgId: ORG, window: WINDOW, platform: { available: true, requests: 1, tokenCredits }, recorded, band: { toleranceBps: 0 },
  }).delta;
  assert.deepEqual(report(undefined), { tokenCredits: null, verdict: 'platform_unavailable' },
    'a gateway that was never reached is never read as a free window');
  assert.deepEqual(job.buildReport({
    orgId: ORG, window: WINDOW, platform: { available: false, reason: 'gateway_url_unconfigured' }, recorded, band: { toleranceBps: 0 },
  }).delta, { tokenCredits: null, verdict: 'platform_unavailable' });
  assert.deepEqual(report(5750), { tokenCredits: 0, bandTokenCredits: 1, bandAheadTokenCredits: 1, verdict: 'match' });
  assert.deepEqual(report(5751), { tokenCredits: 1, bandTokenCredits: 1, bandAheadTokenCredits: 1, verdict: 'match' },
    'one token credit is a rounding step, not a discrepancy');
  assert.equal(report(6000).verdict, 'platform_ahead');
  assert.equal(report(1000).verdict, 'we_are_ahead');
});

test('the band is asymmetric, because the margin is a price and not a finding', () => {
  // 100 bps of drift either way, plus 1,000 bps of headroom ABOVE. `cost_margin_config` means the
  // gateway sells at cost + fee while the card's rows are stated at cost, so its figure is
  // SUPPOSED to sit above a card-priced record — a symmetric band tight enough to catch card
  // drift would report every org as `platform_ahead` for as long as the margin is configured.
  const recorded = job.recordedTotals([{ costTokenCredits: 10000 }]);
  const verdict = (tokenCredits) => job.buildReport({
    orgId: ORG, window: WINDOW, platform: { available: true, requests: 1, tokenCredits }, recorded, band: BAND_HALF,
  });
  assert.equal(verdict(11100).delta.verdict, 'match', 'the whole of the published margin is forgiven');
  assert.equal(verdict(11101).delta.verdict, 'platform_ahead', 'one credit past it is spend nothing ever recorded');
  assert.equal(verdict(9900).delta.verdict, 'match');
  assert.equal(verdict(9899).delta.verdict, 'we_are_ahead', 'the margin never runs downward: over-billing gets no excuse');
  assert.deepEqual(verdict(11101).band, BAND_ROW, 'both halves of the band travel with the verdict');
  assert.deepEqual(verdict(11101).delta, {
    tokenCredits: 1101, bandTokenCredits: 100, bandAheadTokenCredits: 1100, verdict: 'platform_ahead',
  });
});

test('a band with no declared margin stays symmetric', () => {
  const recorded = job.recordedTotals([{ costTokenCredits: 10000 }]);
  const report = job.buildReport({
    orgId: ORG, window: WINDOW,
    platform: { available: true, requests: 1, tokenCredits: 10500 },
    flexprice: { available: true, meterId: 'm', spendTokenCredits: 9999 },
    recorded, band: { toleranceBps: 1000 },
  });
  assert.equal(report.delta.verdict, 'match', '1,000 bps is a 1,000 credit band on the pricing leg');
  assert.equal(report.delta.bandAheadTokenCredits, report.delta.bandTokenCredits);
  // The FlexPrice leg is our number against our number, so it names the dropped event instead
  // of hiding it behind whatever the card happened to authorise.
  assert.equal(report.flexprice_delta.verdict, 'we_are_ahead');
});

test('the FlexPrice leg has no band: one credit of drift is a defect', () => {
  const recorded = job.recordedTotals([{ costTokenCredits: 1000 }]);
  const leg = (value) => job.buildReport({
    orgId: ORG, window: WINDOW,
    platform: { available: false, reason: 'gateway_key_unavailable' },
    flexprice: { available: true, meterId: 'm', spendTokenCredits: value },
    recorded, band: BAND_HALF,
  }).flexprice_delta;
  assert.deepEqual(leg(1000), { tokenCredits: 0, bandTokenCredits: 0, bandAheadTokenCredits: 0, verdict: 'match' });
  assert.deepEqual(leg(999), { tokenCredits: -1, bandTokenCredits: 0, bandAheadTokenCredits: 0, verdict: 'we_are_ahead' },
    'a meter one credit short is an event that never arrived, not rounding');
  assert.deepEqual(leg(1001), { tokenCredits: 1, bandTokenCredits: 0, bandAheadTokenCredits: 0, verdict: 'platform_ahead' });
});

test('the band comes from the published card, and fails closed without it', () => {
  assert.deepEqual(job.bandFor({ baseToleranceBps: 100, gatewayMarginBps: 2200, maxToleranceBps: 2500 }),
    { toleranceBps: 100, aheadToleranceBps: 2300 });
  assert.deepEqual(job.bandFor({ baseToleranceBps: 100, maxToleranceBps: 1000 }),
    { toleranceBps: 100, aheadToleranceBps: 100 },
    'a card that declares no margin is a card claiming the gateway prices exactly like it');
  assert.deepEqual(job.bandFor(null), { toleranceBps: 0, aheadToleranceBps: 0 },
    'no reconcile block means no band, which is the fail-closed direction');
  assert.deepEqual(job.bandFor({ maxToleranceBps: 1000 }), { toleranceBps: 0, aheadToleranceBps: 0 },
    'a block with no base bandises nothing');
  assert.deepEqual(job.bandFor({ baseToleranceBps: 'ten' }), { toleranceBps: 0, aheadToleranceBps: 0 });

  // The published card is what a real sweep reads: if `reconcile` stops existing in
  // deploy/billing/credit-rates.yaml, this line is where it shows.
  const reconcile = creditRates.rateCard().reconcile;
  assert.ok(Number.isInteger(reconcile.baseToleranceBps) && reconcile.baseToleranceBps <= reconcile.maxToleranceBps,
    `card band is ${reconcile.baseToleranceBps}..${reconcile.maxToleranceBps}`);
  assert.ok(Number.isInteger(reconcile.gatewayMarginBps)
      && reconcile.baseToleranceBps + reconcile.gatewayMarginBps <= reconcile.maxToleranceBps,
    `card headroom is ${reconcile.baseToleranceBps}+${reconcile.gatewayMarginBps} against a cap of ${reconcile.maxToleranceBps}`);
  assert.deepEqual(job.bandFor(), {
    toleranceBps: reconcile.baseToleranceBps,
    aheadToleranceBps: reconcile.baseToleranceBps + reconcile.gatewayMarginBps,
  });
});

test('a band breach on the pricing leg is a rate-card question', () => {
  // Both sides count credits, so a gap past the band means the card row or the gateway cost map
  // is wrong by more than the card allows. Editing the YAML and redeploying fixes it; there is
  // no currency row left to rotate, and the report no longer reads one.
  const recorded = job.recordedTotals([{ costTokenCredits: 100000 }]);
  const breach = job.buildReport({
    orgId: ORG, window: WINDOW, recorded, band: { toleranceBps: 700 },
    platform: job.summarizeSpendLogs([{ spend: 1030 }]),
  });
  assert.equal(breach.delta.bandTokenCredits, 7000, '700 bps of the 100,000 credits in the window');
  assert.equal(breach.delta.tokenCredits, 3000);
  assert.equal(breach.delta.verdict, 'match', 'a 3,000 credit gap is inside what the card authorises');
  assert.equal(job.buildReport({
    orgId: ORG, window: WINDOW, recorded, band: { toleranceBps: 700 },
    platform: job.summarizeSpendLogs([{ spend: 1080 }]),
  }).delta.verdict, 'platform_ahead', '8,000 credits is past the band, so the card is the finding');
});

test('org selection: a targeted sweep wins, otherwise every real org with usage', () => {
  assert.deepEqual(job.selectOrgs(fakeStore(), { RECONCILE_ORG_IDS: `${OTHER}, ${ORG},${ORG}` }), [OTHER, ORG]);
  assert.deepEqual(job.selectOrgs(fakeStore(), {}), [ORG, OTHER]);
  // The shared-stack pseudo-org has no vault and no tenant report to make.
  assert.deepEqual(job.selectOrgs(fakeStore([{ orgId: '__shared__', createdAt: '2026-11-05T00:00:00.000Z' }]), {}), []);
});

test('a reconcile run writes one report per org and touches no money API', async () => {
  const storeApi = fakeStore();
  const lines = [];
  const meterCalls = [];
  const summary = await job.main({
    env: { RECONCILE_ORG_IDS: ORG, RECONCILE_WINDOW_DAYS: '2' },
    initStoreImpl: async () => {},
    write: (line) => lines.push(line),
    logImpl: { info() {}, warn() {}, error() {} },
    now: new Date('2026-11-06T00:00:00.000Z'),
    deps: {
      storeApi,
      band: BAND_HALF,
      baseUrl: 'https://gw.internal',
      fetchS2sSecrets: async () => ({ litellmApiKey: 'virtual-key' }),
      fetchGatewaySpend: async () => ({ available: true, requests: 2, spendCredits: '10.000000', tokenCredits: 1000 }),
      flexpriceClient: {
        listMeters: async () => ({ items: [{ id: 'meter_llm', name: AI_USAGE.meter }] }),
        eventsUsageMeter: async (query) => {
          meterCalls.push(query);
          return { value: 4250 };
        },
      },
    },
  });

  assert.equal(lines.length, 1);
  const report = JSON.parse(lines[0]);
  assert.equal(report.orgId, ORG);
  assert.equal(report.platform_says.spendCredits, '10.000000');
  assert.equal(report.we_recorded.comparableTokenCredits, 5750);
  assert.equal(report.delta.verdict, 'we_are_ahead');
  assert.equal(report.flexprice_says.spendTokenCredits, 4250);
  assert.equal(report.flexprice_delta.verdict, 'match');
  // Both halves of the verdict travel on the line: the band it used, and the card it came from.
  assert.deepEqual(report.band, BAND_ROW);
  assert.deepEqual(meterCalls, [{
    meterId: 'meter_llm',
    externalCustomerId: ORG,
    startTime: '2026-11-04T00:00:00.000Z',
    endTime: '2026-11-06T00:00:00.000Z',
  }]);
  assert.deepEqual(summary.window, { since: '2026-11-04T00:00:00.000Z', until: '2026-11-06T00:00:00.000Z' });
  // The summary line of a scheduled job carries the band too: 100 orgs agreeing on a card
  // that is 10% off the gateway is one finding, and it is invisible without it.
  assert.deepEqual(summary.band, BAND_ROW);

  // The whole point of the read-only claim: nothing but reads happened.
  assert.deepEqual(storeApi.called, ['listUsageRecords:' + ORG]);
  assert.equal(storeApi.addUsageRecord, undefined);
  const source = require('node:fs')
    .readFileSync(require('node:path').join(__dirname, 'reconcile-gateway-spend.js'), 'utf8')
    // Prose may name the money APIs it refuses to call; code may not.
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // The wallet ops are named, not substringed: this job reads the RATE card, and a bare
  // /credit/ would ban the module it is allowed to import while a future `.credit(` call
  // spelled differently would slip through. Same list services/billing/src/
  // balance-authority.test.js holds for the repo-wide scan.
  assert.doesNotMatch(source, /addUsageRecord|updateUsageRecord|recordLedgerEntry|postLedger|topUpWallet|grantPromo|debitWallet|balanceTokenCredits\s*=/);
});

test('a dropped FlexPrice event diverges independently while LiteLLM remains intact', async () => {
  let meterLists = 0;
  const lines = [];
  await job.main({
    env: { RECONCILE_ORG_IDS: ORG },
    initStoreImpl: async () => {},
    write: (line) => lines.push(line),
    logImpl: { info() {}, warn() {}, error() {} },
    now: new Date('2026-11-06T00:00:00.000Z'),
    deps: {
      storeApi: fakeStore(),
      band: BAND_HALF,
      baseUrl: 'https://gw.internal',
      fetchS2sSecrets: async () => ({ litellmApiKey: 'virtual-key' }),
      // Exactly what this window's own rows say they cost, in the unit the gateway accrues:
      // the pricing leg has no delta left over once both sides are credits.
      fetchGatewaySpend: async () => ({ available: true, requests: 3, spendCredits: '57.500000', tokenCredits: 5750 }),
      flexpriceClient: {
        listMeters: async () => {
          meterLists += 1;
          return { items: [{ id: 'meter_llm', name: AI_USAGE.meter }] };
        },
        eventsUsageMeter: async () => ({ value: 4000 }),
      },
    },
  });

  const report = JSON.parse(lines[0]);
  assert.equal(meterLists, 1);
  assert.equal(report.delta.verdict, 'match');
  assert.equal(report.flexprice_delta.tokenCredits, -250);
  assert.equal(report.flexprice_delta.verdict, 'we_are_ahead');
  assert.equal(report.we_recorded.costTokenCredits, 4250);
  assert.equal(report.we_recorded.comparableTokenCredits, 5750);
});

test('a per-org failure is reported, not swallowed or fatal', async () => {
  const lines = [];
  const summary = await job.main({
    env: { RECONCILE_ORG_IDS: `${ORG},${OTHER}` },
    initStoreImpl: async () => {},
    write: (line) => lines.push(line),
    logImpl: { info() {}, warn() {}, error() {} },
    deps: {
      storeApi: fakeStore(),
      band: BAND_HALF,
      baseUrl: 'https://gw.internal',
      fetchS2sSecrets: async ({ organizationId }) => {
        if (organizationId === OTHER) throw new Error('settings s2s timeout');
        return { litellmApiKey: 'virtual-key' };
      },
      fetchGatewaySpend: async () => ({ available: true, requests: 1, spendCredits: '0.000000', tokenCredits: 0 }),
    },
  });
  assert.equal(lines.length, 2, 'the healthy org is still answered');
  const failedGateway = JSON.parse(lines[1]);
  assert.equal(failedGateway.delta.verdict, 'platform_unavailable');
  assert.match(failedGateway.platform_says.reason, /^gateway_secrets_unavailable/);
  assert.equal(failedGateway.flexprice_delta.verdict, 'flexprice_unavailable');
  assert.equal(summary.orgs, 2);
  assert.equal(summary.unavailable, 1);
});
