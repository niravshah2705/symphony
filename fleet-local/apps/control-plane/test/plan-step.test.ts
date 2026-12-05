import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { planStep, creditsMeterBody, creditsPriceBody, planBody, CREDITS_PRICE_NAME, PRICE_START } from '../src/onboarding/steps/plan.ts';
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

test('plan step is a no-op when meter, plan and credits price already exist', async (t) => {
  const calls = stubApi(t, {
    '/v1/meters': { meters: [{ id: 'meter_1', name: 'ai-llm-token-credits' }] },
    '/v1/plans': { plans: [{ id: 'plan_1', name: 'LiteLLM AI Usage — Payg' }] },
    '/v1/prices': { prices: [{ id: 'price_1', display_name: CREDITS_PRICE_NAME }] },
  });
  const result = await planStep({ orgId: 'o', orgName: 'n', results: {} } as never);
  assert.equal(result.planId, 'plan_1');
  assert.deepEqual(
    calls.filter((c) => c.method === 'POST'),
    [],
    'an existing global plan must never be re-created (that is the new-plan-id bug)',
  );
});

test('plan step creates meter, plan and price on a fresh Flexprice database', async (t) => {
  const calls = stubApi(t, {
    '/v1/meters': { meters: [] },
    '/v1/plans': { plans: [] },
    '/v1/prices': { prices: [] },
    'POST /v1/meters': { id: 'meter_new', name: creditsMeterBody.name },
    'POST /v1/plans': { id: 'plan_new', name: config.flexpricePlanName },
    'POST /v1/prices': { id: 'price_new', display_name: CREDITS_PRICE_NAME },
  });
  const result = await planStep({ orgId: 'o', orgName: 'n', results: {} } as never);
  assert.equal(result.planId, 'plan_new');
  assert.equal(result.meterId, 'meter_new');

  const planPost = calls.find((c) => c.path === '/v1/plans' && c.method === 'POST');
  assert.ok(planPost);
  assert.equal(planPost.body.name, config.flexpricePlanName);

  const pricePost = calls.find((c) => c.path === '/v1/prices' && c.method === 'POST');
  assert.ok(pricePost);
  assert.equal(pricePost.body.entity_id, 'plan_new');
  assert.equal(pricePost.body.meter_id, 'meter_new');
  assert.equal(pricePost.body.currency, 'INR');
  assert.equal(pricePost.body.start_date, PRICE_START);
});

test('plan step only adds the credits price to an existing plan that lacks it', async (t) => {
  const calls = stubApi(t, {
    '/v1/meters': { meters: [{ id: 'meter_1', name: 'ai-llm-token-credits' }] },
    '/v1/plans': { plans: [{ id: 'plan_1', name: config.flexpricePlanName }] },
    '/v1/prices': { prices: [{ id: 'price_usd', display_name: 'LLM Input Tokens (untagged)' }] },
    'POST /v1/prices': { id: 'price_new', display_name: CREDITS_PRICE_NAME },
  });
  const result = await planStep({ orgId: 'o', orgName: 'n', results: {} } as never);
  assert.equal(result.planId, 'plan_1');
  assert.deepEqual(
    calls.filter((c) => c.method === 'POST').map((c) => c.path),
    ['/v1/prices'],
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

test('embedded meter body matches deploy/flexprice/meters.json', () => {
  const row = seedMeters.find((m) => m.name === creditsMeterBody.name);
  assert.ok(row, 'meters.json lost the token-credits meter');
  assert.deepEqual(creditsMeterBody, row);
});

test('embedded plan body matches prices-plan.json .plan (name included)', () => {
  assert.deepEqual(planBody(seedPlan.plan.name as string), seedPlan.plan);
  assert.equal(
    config.flexpricePlanName,
    seedPlan.plan.name,
    'FLEXPRICE_PLAN_NAME default drifted from the seed plan name',
  );
});

test('embedded credits price body matches prices-plan.json (modulo seed-injected fields)', () => {
  const row = seedPlan.prices.find((p) => p.display_name === CREDITS_PRICE_NAME);
  assert.ok(row, 'prices-plan.json lost the token-credits price row');
  const { description: _desc, ...withoutDescription } = row;
  assert.deepEqual(creditsPriceBody('<P>', '<M>'), {
    ...withoutDescription,
    entity_id: '<P>',
    meter_id: '<M>',
    start_date: PRICE_START,
  });
});
