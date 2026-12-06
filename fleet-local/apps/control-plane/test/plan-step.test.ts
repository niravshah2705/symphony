import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  planStep,
  creditsMeterBody,
  computeMeterBody,
  platformFeePriceBody,
  creditsPriceBody,
  computePriceBody,
  planBody,
  PLATFORM_FEE_PRICE_NAME,
  CREDITS_PRICE_NAME,
  COMPUTE_PRICE_NAME,
  PRICE_START,
} from '../src/onboarding/steps/plan.ts';
import { flexpriceStep } from '../src/onboarding/steps/flexprice.ts';
import { config } from '../src/config.ts';

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

// Same stub shape as test/flexprice-wallet.test.ts: routes keyed by "METHOD /path"
// (POSTs) or "/path" (GETs); the recorded calls show whether the step re-created anything.
function stubApi(t: TestContext, routes: Record<string, unknown>): Call[] {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? (init?.body !== undefined ? 'POST' : 'GET');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, path: u.pathname, body });
    const matched = routes[method + ' ' + u.pathname] ?? routes[u.pathname] ?? {};
    return new Response(JSON.stringify(matched), { status: 200 });
  }) as typeof fetch;
  return calls;
}

const bothMeters = {
  meters: [
    { id: 'meter_1', name: creditsMeterBody.name },
    { id: 'meter_2', name: computeMeterBody.name },
  ],
};
const threePrices = {
  prices: [
    { id: 'price_fee', display_name: PLATFORM_FEE_PRICE_NAME },
    { id: 'price_credits', display_name: CREDITS_PRICE_NAME },
    { id: 'price_compute', display_name: COMPUTE_PRICE_NAME },
  ],
};

test('plan step is a no-op when meters, plan and all three price rows already exist', async (t) => {
  const calls = stubApi(t, {
    '/v1/meters': bothMeters,
    '/v1/plans': { plans: [{ id: 'plan_1', name: config.flexpricePlanName }] },
    '/v1/prices': threePrices,
  });
  const result = await planStep({ orgId: 'o', orgName: 'n', results: {} } as never);
  assert.equal(result.planId, 'plan_1');
  assert.deepEqual(
    calls.filter((c) => c.method === 'POST'),
    [],
    'an existing global plan must never be re-created (that is the new-plan-id bug)',
  );
});

test('plan step creates both meters, the plan and the three price rows on a fresh Flexprice database', async (t) => {
  const calls = stubApi(t, {
    '/v1/meters': { meters: [] },
    '/v1/plans': { plans: [] },
    '/v1/prices': { prices: [] },
    'POST /v1/meters': { id: 'meter_new' },
    'POST /v1/plans': { id: 'plan_new', name: config.flexpricePlanName },
    'POST /v1/prices': { id: 'price_new' },
  });
  const result = await planStep({ orgId: 'o', orgName: 'n', results: {} } as never);
  assert.equal(result.planId, 'plan_new');
  assert.equal(result.meterId, 'meter_new');
  assert.equal(result.computeMeterId, 'meter_new');

  const meterPosts = calls.filter((c) => c.path === '/v1/meters' && c.method === 'POST');
  assert.deepEqual(meterPosts.map((c) => c.body.name), [creditsMeterBody.name, computeMeterBody.name]);

  const planPost = calls.find((c) => c.path === '/v1/plans' && c.method === 'POST');
  assert.ok(planPost);
  assert.equal(planPost.body.name, config.flexpricePlanName);

  const pricePosts = calls.filter((c) => c.path === '/v1/prices' && c.method === 'POST');
  assert.deepEqual(pricePosts.map((c) => c.body.display_name), [CREDITS_PRICE_NAME, COMPUTE_PRICE_NAME, PLATFORM_FEE_PRICE_NAME]);
  for (const c of pricePosts) {
    assert.equal(c.body.entity_id, 'plan_new');
    assert.equal(c.body.currency, 'INR');
    assert.equal(c.body.billing_period, 'MONTHLY');
    assert.equal(c.body.start_date, PRICE_START);
  }
  const credits = pricePosts.find((c) => c.body.display_name === CREDITS_PRICE_NAME)!.body;
  assert.equal(credits.amount, '1');
  assert.equal(credits.meter_id, 'meter_new');
  assert.equal(credits.invoice_cadence, 'ARREAR');
  const compute = pricePosts.find((c) => c.body.display_name === COMPUTE_PRICE_NAME)!.body;
  assert.equal(compute.amount, '1');
  assert.equal(compute.billing_model, 'FLAT_FEE', 'PACKAGE would ceil fractional compute_credits to whole ₹1 packs');
  assert.equal(compute.transform_quantity, undefined, 'FLAT_FEE bills amount x quantity with no transform');
  assert.equal(compute.meter_id, 'meter_new');
  assert.equal(compute.invoice_cadence, 'ARREAR');
  const fee = pricePosts.find((c) => c.body.display_name === PLATFORM_FEE_PRICE_NAME)!.body;
  assert.equal(fee.amount, '0');
  assert.equal(fee.type, 'FIXED');
  assert.equal(fee.meter_id, undefined, 'the FIXED platform-fee row must not carry a meter');
});

test('plan step converges an existing plan that lacks price rows', async (t) => {
  const calls = stubApi(t, {
    '/v1/meters': bothMeters,
    '/v1/plans': { plans: [{ id: 'plan_1', name: config.flexpricePlanName }] },
    '/v1/prices': { prices: [{ id: 'price_credits', display_name: CREDITS_PRICE_NAME }] },
    'POST /v1/prices': { id: 'price_new' },
  });
  const result = await planStep({ orgId: 'o', orgName: 'n', results: {} } as never);
  assert.equal(result.planId, 'plan_1');
  assert.deepEqual(
    calls.filter((c) => c.method === 'POST').map((c) => c.body.display_name),
    [COMPUTE_PRICE_NAME, PLATFORM_FEE_PRICE_NAME],
    'only the missing rows are created; the existing credits line is left alone',
  );
});

// The subscription branch reads the plan id off the plan step's result — an org resumed
// without that result must fail loudly, not fall back to a boot-config literal.
test('flexprice step refuses to run without the plan step result', async (t) => {
  const calls = stubApi(t, {});
  await assert.rejects(
    flexpriceStep({ orgId: 'o', orgName: 'n', results: {} } as never),
    /plan step result missing/,
  );
  assert.deepEqual(calls, [], 'the guard must fire before any Flexprice call');
});

// --- drift guards: the embedded bodies must stay byte-identical to the seed files, or the
// name lookups split the fleet across two look-alike plans (code) and the one the seed finds.
const seedPlan = JSON.parse(readFileSync(new URL('../../../deploy/flexprice/prices-plan.json', import.meta.url), 'utf8')) as {
  plan: Record<string, unknown>;
  prices: Record<string, unknown>[];
};
const seedMeters = JSON.parse(readFileSync(new URL('../../../deploy/flexprice/meters.json', import.meta.url), 'utf8')) as Record<string, unknown>[];

test('embedded meter bodies match deploy/flexprice/meters.json', () => {
  for (const body of [creditsMeterBody, computeMeterBody]) {
    const row = seedMeters.find((m) => m.name === body.name);
    assert.ok(row, `meters.json lost the ${body.name} meter`);
    assert.deepEqual(body, row);
  }
});

test('embedded plan body matches prices-plan.json .plan (name included)', () => {
  assert.deepEqual(planBody(seedPlan.plan.name as string), seedPlan.plan);
  assert.equal(
    config.flexpricePlanName,
    seedPlan.plan.name,
    'FLEXPRICE_PLAN_NAME default drifted from the seed plan name',
  );
});

test('the seed plan carries exactly the three billing components', () => {
  assert.deepEqual(seedPlan.prices.map((p) => p.display_name), [
    PLATFORM_FEE_PRICE_NAME,
    CREDITS_PRICE_NAME,
    COMPUTE_PRICE_NAME,
  ]);
});

// Seed rows carry two fields the API request never sees: `meter_name` (how the shell
// resolves the meter id) and `description` (UI/docs). Strip them and inject the fields the
// seed substitutes, and the row must equal the embedded body.
const seedBody = (row: Record<string, unknown>, planId: string, meterId?: string) => {
  const { description: _desc, meter_name: _meterName, ...rest } = row;
  return { ...rest, ...(meterId ? { meter_id: meterId } : {}), entity_id: planId, start_date: PRICE_START };
};

test('embedded price bodies match prices-plan.json (modulo seed-injected fields)', () => {
  const feeRow = seedPlan.prices.find((p) => p.display_name === PLATFORM_FEE_PRICE_NAME);
  assert.ok(feeRow, 'prices-plan.json lost the platform-fee price row');
  assert.deepEqual(platformFeePriceBody('<P>'), seedBody(feeRow, '<P>'));

  const creditsRow = seedPlan.prices.find((p) => p.display_name === CREDITS_PRICE_NAME);
  assert.ok(creditsRow, 'prices-plan.json lost the AI-usage price row');
  assert.equal(creditsRow.meter_name, creditsMeterBody.name, 'the credits price must route to the token-credits meter');
  assert.deepEqual(creditsPriceBody('<P>', '<M>'), seedBody(creditsRow, '<P>', '<M>'));

  const computeRow = seedPlan.prices.find((p) => p.display_name === COMPUTE_PRICE_NAME);
  assert.ok(computeRow, 'prices-plan.json lost the fleet-compute price row');
  assert.equal(computeRow.meter_name, computeMeterBody.name, 'the compute price must route to the actor-compute-credits meter');
  assert.deepEqual(computePriceBody('<P>', '<M>'), seedBody(computeRow, '<P>', '<M>'));
});
