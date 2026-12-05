import { config } from '../../config.ts';
import { flexprice } from '../../clients/flexprice.ts';
import type { StepExecutor } from '../machine.ts';

// Diagram 10 (global): ensure the ONE shared billing plan exists in Flexprice, keyed by
// name. Flexprice mints a fresh plan id per database, so an id pinned in boot config goes
// stale (the wizard's step 5 404s on POST /v1/subscriptions). Resolving by name here makes
// every environment converge on the same plan: the first onboarding creates it, later ones
// — and scripts/seed-flexprice.sh, which uses the same name lookup — reuse it.
//
// The subscription needs an INR/MONTHLY price on the plan or Flexprice answers
// "No prices match the subscription criteria", so this step also ensures the money-carrier
// row: the token-credits meter + its usage price. The USD per-token price rows stay the
// seed script's job.
//
// Bodies mirror deploy/flexprice/{meters,prices-plan}.json row-for-row; the guard test in
// test/plan-step.test.ts fails if either side drifts, which would split the fleet across
// two look-alike plans.

export const CREDITS_METER_NAME = 'ai-llm-token-credits';
export const CREDITS_PRICE_NAME = 'LLM Token Credits (INR)';
// Same backdate epoch as the seed's PRICE_START default, so usage periods line up no
// matter which path created the price.
export const PRICE_START = '2026-01-01T00:00:00Z';

export const creditsMeterBody = {
  name: CREDITS_METER_NAME,
  event_name: 'ai.usage',
  aggregation: { type: 'SUM', field: 'token_credits' },
  reset_usage: 'BILLING_PERIOD',
};

export const planBody = (name: string) => ({
  name,
  description: 'Org-level pass-through + token billing for LiteLLM gateway usage',
  currency: 'USD',
  interval: 'monthly',
  interval_count: 1,
});

export const creditsPriceBody = (planId: string, meterId: string) => ({
  display_name: CREDITS_PRICE_NAME,
  amount: '0',
  currency: 'INR',
  entity_type: 'PLAN',
  entity_id: planId,
  type: 'USAGE',
  price_unit_type: 'FIAT',
  billing_period: 'MONTHLY',
  billing_period_count: 1,
  billing_model: 'PACKAGE',
  meter_id: meterId,
  invoice_cadence: 'ARREAR',
  transform_quantity: { divide_by: 1 },
  start_date: PRICE_START,
});

export const planStep: StepExecutor = async () => {
  const planName = config.flexpricePlanName;

  const meter = (await flexprice.findMeterByName(CREDITS_METER_NAME)) ?? (await flexprice.createMeter(creditsMeterBody));
  // Plan names are not unique in Flexprice: two orgs whose FIRST onboarding races here can
  // each miss the lookup and mint a duplicate. The machine is per-org with no cross-org
  // lock, so the duplicate is tolerated and the list's first match wins on every later run
  // — identical to the seed script's behavior.
  const plan = (await flexprice.findPlanByName(planName)) ?? (await flexprice.createPlan(planBody(planName)));

  const prices = await flexprice.listPrices(plan.id);
  if (!prices.some((p) => p.display_name === CREDITS_PRICE_NAME)) {
    await flexprice.createPrice(creditsPriceBody(plan.id, meter.id));
  }

  return { planId: plan.id, planName, meterId: meter.id };
};
