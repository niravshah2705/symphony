import { config } from '../../config.ts';
import { flexprice } from '../../clients/flexprice.ts';
import type { StepExecutor } from '../machine.ts';

// Diagram 10 (global): ensure the ONE shared billing plan exists in Flexprice, keyed by
// name. Flexprice mints a fresh plan id per database, so an id pinned in boot config goes
// stale (the wizard's step 5 404s on POST /v1/subscriptions). Resolving by name here makes
// every environment converge on the same plan: the first onboarding creates it, later ones
// — and scripts/seed-flexprice.sh, which uses the same name lookup — reuse it.
//
// The plan carries the three components the product bills for, all INR/MONTHLY (Flexprice
// refuses a subscription whose plan has no INR/MONTHLY price — "No prices match the
// subscription criteria"): a FIXED platform fee of 0 for the launch month, the AI Usage
// credit line (1 token credit = 1 credit = ₹1 on meter ai-llm-token-credits), and Fleet
// Compute at ₹1 per compute credit on meter actor-compute-credits (the sweeper posts
// compute_credits = stream-seconds/100 as a fraction, so a 23s turn pays ₹0.23 and the
// rate stays ₹0.01/second = 36 credits per actor-hour). That fractional billing is why
// the compute row is FLAT_FEE, not PACKAGE: a PACKAGE price bills whole packs, ceiling
// any partial credit up (quantity 2.5 charged as ₹3, measured live). The meter is a
// distinct NAME, not a re-created `actor-compute`: PUT /v1/meters/:id only edits
// filters, so the old seconds-summing row can never be pointed at the new property —
// and a same-name reuse with the old field would bill ₹1/second, 100x the intent.
// Every row must exist
// BEFORE the subscription: Flexprice snapshots the plan's prices into the subscription's
// line items at create time, and a usage event whose meter has no line item on the sub
// makes every usage-invoice call answer 404 — "No subscription line items found for
// matched prices". This step therefore ensures both meters and all three price rows on
// every run, converging a plan created by an earlier shape of this file.
//
// Bodies mirror deploy/flexprice/{meters,prices-plan}.json row-for-row; the guard test in
// test/plan-step.test.ts fails if either side drifts, which would split the fleet across
// two look-alike plans.

export const CREDITS_METER_NAME = 'ai-llm-token-credits';
export const COMPUTE_METER_NAME = 'actor-compute-credits';
export const PLATFORM_FEE_PRICE_NAME = 'Platform Fee (Credits)';
export const CREDITS_PRICE_NAME = 'AI Usage (Credits)';
export const COMPUTE_PRICE_NAME = 'Fleet Compute (Credits)';
// Same backdate epoch as the seed's PRICE_START default, so usage periods line up no
// matter which path created the price.
export const PRICE_START = '2026-01-01T00:00:00Z';

export const creditsMeterBody = {
  name: CREDITS_METER_NAME,
  event_name: 'ai.usage',
  aggregation: { type: 'SUM', field: 'token_credits' },
  reset_usage: 'BILLING_PERIOD',
};

export const computeMeterBody = {
  name: COMPUTE_METER_NAME,
  event_name: 'fleet.actor_compute',
  aggregation: { type: 'SUM', field: 'compute_credits' },
  reset_usage: 'BILLING_PERIOD',
};

export const planBody = (name: string) => ({
  name,
  description: 'Org-level platform fee + AI usage + fleet compute, billed in credits (1 credit = ₹1)',
  currency: 'INR',
  interval: 'monthly',
  interval_count: 1,
});

export const platformFeePriceBody = (planId: string) => ({
  display_name: PLATFORM_FEE_PRICE_NAME,
  amount: '0',
  currency: 'INR',
  entity_type: 'PLAN',
  entity_id: planId,
  type: 'FIXED',
  price_unit_type: 'FIAT',
  billing_period: 'MONTHLY',
  billing_period_count: 1,
  billing_model: 'FLAT_FEE',
  invoice_cadence: 'ADVANCE',
  start_date: PRICE_START,
});

export const creditsPriceBody = (planId: string, meterId: string) => ({
  display_name: CREDITS_PRICE_NAME,
  amount: '1',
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

export const computePriceBody = (planId: string, meterId: string) => ({
  display_name: COMPUTE_PRICE_NAME,
  amount: '1',
  currency: 'INR',
  entity_type: 'PLAN',
  entity_id: planId,
  type: 'USAGE',
  price_unit_type: 'FIAT',
  billing_period: 'MONTHLY',
  billing_period_count: 1,
  billing_model: 'FLAT_FEE',
  meter_id: meterId,
  invoice_cadence: 'ARREAR',
  start_date: PRICE_START,
});

export const planStep: StepExecutor = async () => {
  const planName = config.flexpricePlanName;

  const creditsMeter = (await flexprice.findMeterByName(CREDITS_METER_NAME)) ?? (await flexprice.createMeter(creditsMeterBody));
  const computeMeter = (await flexprice.findMeterByName(COMPUTE_METER_NAME)) ?? (await flexprice.createMeter(computeMeterBody));
  // Plan names are not unique in Flexprice: two orgs whose FIRST onboarding races here can
  // each miss the lookup and mint a duplicate. The machine is per-org with no cross-org
  // lock, so the duplicate is tolerated and the list's first match wins on every later run
  // — identical to the seed script's behavior.
  const plan = (await flexprice.findPlanByName(planName)) ?? (await flexprice.createPlan(planBody(planName)));

  const prices = await flexprice.listPrices(plan.id);
  const has = (name: string) => prices.some((p) => p.display_name === name);
  if (!has(CREDITS_PRICE_NAME)) await flexprice.createPrice(creditsPriceBody(plan.id, creditsMeter.id));
  if (!has(COMPUTE_PRICE_NAME)) await flexprice.createPrice(computePriceBody(plan.id, computeMeter.id));
  if (!has(PLATFORM_FEE_PRICE_NAME)) await flexprice.createPrice(platformFeePriceBody(plan.id));

  return { planId: plan.id, planName, meterId: creditsMeter.id, computeMeterId: computeMeter.id };
};
