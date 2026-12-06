'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createRechargeReader,
  buildRechargeView,
  billingHeaders,
  SUMMARY_PATH,
  OVERVIEW_PATH,
  LOG_PATH,
} = require('./recharge');

const SUMMARY = {
  unit: 'credits',
  balanceCredits: 1234,
  balanceTokenCredits: 99,
  fundState: 'healthy',
  fundStatus: 'active',
  billingStatus: 'active',
  spend: { totalCredits: 10 },
  paymentInfo: { lastPayment: null },
  autoRecharge: { enabled: true, mode: 'credits', thresholdCredits: 100, amountCredits: 500 },
};
const OVERVIEW = {
  walletResolved: true,
  degraded: false,
  planCredits: { plan: 'pro', credits: 5000 },
  addOnCredits: [],
  creditPacks: [{ id: 'p1' }],
};
const LOG = {
  rows: [{ id: 'e1', reason: 'recharge', credit_amount: 3500, status: 'captured', created: '2026-12-01' }],
  note: 'last 50',
};

test('billingHeaders carry the org identity the trusted-caller proof expects', () => {
  assert.deepEqual(billingHeaders('org-9'), {
    'x-ai-fleet-billing-org-id': 'org-9',
    'x-ai-fleet-billing-org-role': 'ORG_ADMIN',
  });
});

test('reader issues only GETs to the three billing reads and composes the view', async () => {
  const calls = [];
  const deps = {
    billingUrl: 'https://billing.example',
    s2s: async (base, path, opts = {}) => {
      calls.push({ base, path, method: opts.method || 'GET', headers: opts.headers });
      if (path === SUMMARY_PATH) return { status: 200, data: SUMMARY };
      if (path === OVERVIEW_PATH) return { status: 200, data: OVERVIEW };
      if (path === LOG_PATH) return { status: 200, data: LOG };
      return { status: 404, data: null };
    },
  };
  const view = await createRechargeReader(deps)({ orgId: 'org-9' });

  assert.deepEqual(calls.map((c) => c.path).sort(), [LOG_PATH, OVERVIEW_PATH, SUMMARY_PATH].sort());
  assert.deepEqual([...new Set(calls.map((c) => c.method))], ['GET'], 'recharge panel must never POST to billing');
  for (const c of calls) assert.equal(c.headers['x-ai-fleet-billing-org-id'], 'org-9');

  assert.equal(view.orgId, 'org-9');
  assert.equal(view.balanceCredits, 1234);
  assert.deepEqual(view.autoRecharge, { enabled: true, mode: 'credits', thresholdCredits: 100, amountCredits: 500 });
  assert.deepEqual(view.tier.planCredits, { plan: 'pro', credits: 5000 });
  assert.deepEqual(view.history, [
    { id: 'e1', reason: 'recharge', creditAmount: 3500, status: 'captured', createdAt: '2026-12-01' },
  ]);
  assert.equal(view.historyNote, 'last 50');
});

test('partial upstream failures degrade independently; a missing summary is a 502', async () => {
  const deps = {
    billingUrl: 'https://billing.example',
    s2s: async (_base, path) => {
      if (path === SUMMARY_PATH) return { status: 200, data: SUMMARY };
      if (path === OVERVIEW_PATH) return { status: 503, data: null };
      throw new Error('flexprice down');
    },
  };
  const view = await createRechargeReader(deps)({ orgId: 'org-9' });
  assert.equal(view.tier, null, 'FlexPrice outage turns the tier into null, not a crash');
  assert.deepEqual(view.history, []);
  assert.equal(view.balanceCredits, 1234, 'the wallet balance still renders');

  const noSummary = {
    billingUrl: 'https://billing.example',
    s2s: async () => ({ status: 500, data: null }),
  };
  await assert.rejects(
    createRechargeReader(noSummary)({ orgId: 'org-9' }),
    (err) => err.status === 502 && err.code === 'upstream_error',
  );
});

test('buildRechargeView returns null without a summary (pure guard)', () => {
  assert.equal(buildRechargeView('o', null, null, null), null);
});
