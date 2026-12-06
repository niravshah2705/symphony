#!/usr/bin/env node
// The disabled tier ladder: four subscription plans, their prices, and their credit grants.
//
// This script writes catalog rows and nothing else. It creates no customer, no subscription,
// and no wallet, so a tier it publishes cannot bill anyone: production keeps billing on
// `Software Factory Usage - Payg` (fleet-local/deploy/flexprice/prices-plan.json), which
// `FLEXPRICE_PLAN_NAME` still points at. Enabling a tier is a separate, deliberate change to
// onboarding config, not something that can happen as a side effect of running this.
//
// Dry run by default — unlike scripts/flexprice-provision.js, which writes unless told
// otherwise. Twelve catalog objects per run is a lot to undo by hand, and the point of the
// first run is to read the plan.
//
//   node scripts/flexprice-seed-tiers.js                        # dry run, prints the plan
//   node scripts/flexprice-seed-tiers.js --apply                # create everything, disabled
//   node scripts/flexprice-seed-tiers.js --apply --tiers=plus   # one tier only
//   node scripts/flexprice-seed-tiers.js --apply --enable plus  # clear the disabled stamp
//   node scripts/flexprice-seed-tiers.js --apply --apply-costs \
//     --cost-ai-inr-per-credit=0.4 --cost-actor-compute-inr-per-credit=0.55
//
// `--dry-run` is accepted as an explicit statement of the default, and an unrecognised flag aborts
// the run rather than being ignored. The two cost amounts also read
// FLEXPRICE_COST_AI_INR_PER_CREDIT / FLEXPRICE_COST_ACTOR_COMPUTE_INR_PER_CREDIT, where a secret
// manager can supply them without the rate card reaching a shell history.
//
// Idempotent by lookup, the same way seed-flexprice.sh is: read what exists, create only what
// is missing, and report created-vs-existing rather than "ok" for a 409. It never DELETEs —
// the house rule for a FlexPrice row that falls out of use is a metadata stamp under PUT
// (scripts/flexprice-provision.js:510-516), because a deletion assumes and a stamp reverses.
//
// The two USAGE price rows come from the live PAYG plan at run time and are never restated
// here, so a tier cannot quietly bill overage at a different rate than PAYG does. A meter name
// that the stack does not have is a hard failure, not a price created without a meter: a USAGE
// row with no meter matches nothing and reads as zero usage forever.

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { createFlexpriceClient } = require('../packages/shared-core/src/billing/flexprice-client');
const { DEFAULT_BASE_URL } = require('../packages/shared-core/src/billing/flexprice-config');
const { rowsOf } = require('../packages/shared-core/src/billing/flexprice-sdk');

const ROOT = path.resolve(__dirname, '..');
const TIERS_FILE = process.env.FLEXPRICE_TIERS_FILE || path.join(ROOT, 'deploy', 'flexprice', 'plans-tiers.json');
const PAYG_FILE = process.env.FLEXPRICE_PAYG_FILE || path.join(ROOT, 'fleet-local', 'deploy', 'flexprice', 'prices-plan.json');
const ENV_FILE = process.env.FLEXPRICE_ENV_FILE || path.join(ROOT, 'deploy', 'flexprice', '.env');
const SEED_ENVIRONMENT_ID = '00000000-0000-0000-0000-000000000001';
const DISABLED_KEY = 'fleet_disabled';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (flagName, fallback = '') => {
  const inline = args.find((a) => a.startsWith(`--${flagName}=`));
  if (inline) return inline.slice(flagName.length + 3);
  const i = args.indexOf(`--${flagName}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const APPLY = has('--apply');
const APPLY_COSTS = has('--apply-costs');
const QUIET_JSON = has('--json');
const ENABLE_TIER = val('enable');
const ONLY_TIERS = val('tiers').split(',').map((s) => s.trim()).filter(Boolean);

// An unrecognised flag is refused rather than ignored. `--aapl` would otherwise fall through to
// the default and print a dry run that reads like the writes were skipped on purpose, and a
// mis-spelled `--enable` would seed a tier the operator meant to switch on. The two cost amount
// flags are catalog-driven (costs[].amount_flag in deploy/flexprice/plans-tiers.json), so they are
// spelled out here by hand — add the third one to this list if a third meter ever gets a cost row.
const KNOWN_FLAGS = [
  '--apply', '--apply-costs', '--dry-run', '--json', '--enable', '--tiers', '--price-start',
  '--cost-ai-inr-per-credit', '--cost-actor-compute-inr-per-credit',
];
function assertKnownFlags() {
  const unknown = args.filter((a) => a.startsWith('--') && !KNOWN_FLAGS.includes(a.split('=')[0]));
  if (unknown.length) throw new Error(`unknown flag(s) ${unknown.join(' ')} — known: ${KNOWN_FLAGS.join(' ')}`);
  if (has('--dry-run') && APPLY) throw new Error('--dry-run and --apply contradict each other');
}

const rows = [];
function report(kind, name, outcome, detail = '') {
  rows.push({ kind, name, outcome, detail });
  if (!QUIET_JSON) console.log(`  ${outcome.padEnd(9)} ${kind.padEnd(11)} ${name}${detail ? `  (${detail})` : ''}`);
}
function section(title) {
  if (!QUIET_JSON) console.log(`\n== ${title}`);
}

function readEnvFile() {
  const out = {};
  const text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
  for (const line of text.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/**
 * The tier catalog plus the two USAGE rows lifted from the live PAYG plan.
 *
 * `start_date` is the one field the PAYG rows cannot be copied with: the plan readme is explicit
 * that usage windows clip to the period start rather than the price creation date, so a tier
 * created today with a stale start would bill from then. `PRICE_START` overrides it for a replay.
 */
function loadCatalog(now) {
  const catalog = JSON.parse(fs.readFileSync(TIERS_FILE, 'utf8'));
  const payg = JSON.parse(fs.readFileSync(PAYG_FILE, 'utf8'));
  const usage = payg.prices.filter((p) => p.type === 'USAGE');
  if (usage.length !== 2) {
    throw new Error(`expected the PAYG plan to carry exactly 2 USAGE rows, found ${usage.length} in ${path.relative(ROOT, PAYG_FILE)}`);
  }
  const missing = usage.filter((p) => !p.meter_name).map((p) => p.display_name);
  if (missing.length) throw new Error(`PAYG USAGE rows with no meter_name: ${missing.join(', ')}`);
  const startDate = val('price-start', process.env.PRICE_START || now.toISOString());
  return { catalog, usage, startDate };
}

function titleCase(id) {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

async function resolveMeters(client) {
  const res = await client.request({ plane: 'money', method: 'GET', route: '/v1/meters?limit=200' });
  const byName = new Map();
  for (const meter of rowsOf(res)) {
    if (meter.status && meter.status !== 'published') continue;
    byName.set(meter.name, meter.id);
  }
  return byName;
}

async function listPlans(client) {
  const res = await client.request({ plane: 'money', method: 'GET', route: '/v1/plans?limit=200' });
  return rowsOf(res);
}

/**
 * The plan row for a tier.
 *
 * `POST /v1/plans` takes no status field — the create API cannot express "disabled" — so the
 * stamp lives in metadata alongside the numbers a pricing page would otherwise have to retype,
 * and `--enable` is the only thing that clears it.
 */
function planBody(tier) {
  return {
    name: tier.plan.name,
    description: tier.plan.description,
    lookup_key: tier.plan.lookup_key,
    display_order: tier.plan.display_order,
    metadata: {
      // `--enable` has to reach the create, not only the repair: a fresh stack that is seeded with
      // the stamp set would need a second run to clear it, and an operator who ran one command
      // would find the tier still disabled with nothing saying so.
      [DISABLED_KEY]: (tier.enabled || ENABLE_TIER === tier.id) ? 'false' : 'true',
      fleet_tier: tier.id,
      fleet_tier_monthly_inr: String(tier.monthly_inr),
      fleet_tier_base_credits: String(tier.credits.base_monthly),
      // The ladder is a description, not an enforcement point: nothing in this repo creates or
      // reads FlexPrice features/entitlements, so gating on them is the day a tier goes live.
      fleet_tier_limits: JSON.stringify(tier.limits || {}),
    },
  };
}

function platformFeeBody(tier, planId, startDate, currency) {
  return {
    display_name: `Platform Fee (${titleCase(tier.id)})`,
    amount: String(tier.monthly_inr),
    // The catalog's currency, threaded from main: a ladder and a PAYG plan priced in different
    // currencies would otherwise look identical here and differ on the invoice.
    currency,
    entity_type: 'PLAN',
    entity_id: planId,
    type: 'FIXED',
    price_unit_type: 'FIAT',
    billing_period: 'MONTHLY',
    billing_period_count: 1,
    billing_model: 'FLAT_FEE',
    invoice_cadence: 'ADVANCE',
    start_date: startDate,
    description: `The ${titleCase(tier.id)} tier's fixed monthly charge, billed in advance.`,
  };
}

/** The live PAYG row, re-homed under this plan. Everything economic stays byte-identical. */
function usagePriceBody(row, planId, meterId, startDate) {
  const body = { ...row };
  delete body.meter_name;
  body.entity_id = planId;
  body.entity_type = 'PLAN';
  body.meter_id = meterId;
  body.start_date = startDate;
  return body;
}

/**
 * The four grants behind the ladder's headline numbers.
 *
 * Base credits expire with the billing cycle, which is what "1,000 base Credits per month"
 * means and matches the meters' own `reset_usage: BILLING_PERIOD`. The bonuses are expiring
 * promotional credit rather than a price cut, so the taxable value of the month stays the full
 * platform fee — the rule deploy/billing/credit-rates.yaml:176-179 already applies to packages.
 * `credits` is denominated in credits and `conversion_rate` says what a credit is worth; both
 * are named rather than inferred, exactly as the wallet top-up does.
 */
function grantBodies(tier, catalog, planId, startDate, now) {
  const title = titleCase(tier.id);
  const expiry = catalog.grant_expiry;
  const rate = catalog.credit_conversion_rate;
  const common = { scope: 'PLAN', plan_id: planId, currency: catalog.currency, conversion_rate: rate };
  const label = (kind) => `${title} ${kind}`;
  return [
    {
      name: label('Base Credits'),
      ...common,
      cadence: 'RECURRING',
      period: 'MONTHLY',
      period_count: 1,
      credits: String(tier.credits.base_monthly),
      expiration_type: expiry.base.expiration_type,
      priority: 10,
    },
    {
      name: label('First Purchase Bonus'),
      ...common,
      cadence: 'ONETIME',
      credits: String(tier.credits.first_purchase_bonus),
      expiration_type: expiry.first_purchase_bonus.expiration_type,
      expiration_duration: expiry.first_purchase_bonus.expiration_duration,
      expiration_duration_unit: expiry.first_purchase_bonus.expiration_duration_unit,
      priority: 20,
    },
    {
      name: label('Renewal Bonus'),
      ...common,
      cadence: 'RECURRING',
      period: 'MONTHLY',
      period_count: 1,
      credits: String(tier.credits.renewal_bonus),
      expiration_type: expiry.renewal_bonus.expiration_type,
      expiration_duration: expiry.renewal_bonus.expiration_duration,
      expiration_duration_unit: expiry.renewal_bonus.expiration_duration_unit,
      priority: 20,
    },
    {
      name: label('30-Day Check-in'),
      ...common,
      cadence: 'ONETIME',
      credits: String(tier.credits.checkin),
      // The grant exists from day 30 of the subscription, not from the day it was seeded:
      // `start_date` is absolute, so a re-run against a live tier would need it re-derived.
      start_date: new Date(now.getTime() + expiry.checkin.start_offset_days * 86400000).toISOString(),
      expiration_type: expiry.checkin.expiration_type,
      expiration_duration: expiry.checkin.expiration_duration,
      expiration_duration_unit: expiry.checkin.expiration_duration_unit,
      priority: 30,
    },
  ];
}

async function ensurePlan(client, tier, existingPlans) {
  const body = planBody(tier);
  const found = existingPlans.find((p) => (p.lookupKey || p.lookup_key) === body.lookup_key)
    || existingPlans.find((p) => p.name === body.name);
  if (!found) {
    if (!APPLY) {
      report('plan', body.name, 'dry-run', `${body.lookup_key} · ${body.metadata[DISABLED_KEY] === 'true' ? 'disabled' : 'enabled'}`);
      return { id: null, body };
    }
    const created = await client.request({ plane: 'money', method: 'POST', route: '/v1/plans', body });
    const id = created && (created.id || (created.plan && created.plan.id));
    if (!id) throw new Error(`plan create returned no id for ${body.name}`);
    report('plan', body.name, 'created', id);
    return { id, body };
  }
  if (ENABLE_TIER === tier.id) {
    const enabled = { ...body, metadata: { ...body.metadata, [DISABLED_KEY]: 'false' } };
    if (APPLY) {
      // The whole metadata map, not just the flipped key: a PUT that replaces rather than
      // merges would otherwise drop the tier numbers this row carries.
      await client.request({ plane: 'money', method: 'PUT', route: `/v1/plans/${encodeURIComponent(found.id)}`, body: { metadata: enabled.metadata } });
      report('plan', body.name, 'updated', `${found.id} · fleet_disabled=false`);
    } else {
      report('plan', body.name, 'dry-run', `would clear ${DISABLED_KEY} on ${found.id}`);
    }
    return { id: found.id, body };
  }
  report('plan', body.name, 'existing', found.id);
  return { id: found.id, body };
}

async function ensurePrices(client, tier, planId, catalog, meterIds, startDate) {
  if (!planId) {
    for (const row of catalog.usage) report('price', row.display_name, 'dry-run', `under ${tier.plan.name}`);
    report('price', platformFeeBody(tier, 'pending', startDate, catalog.currency).display_name, 'dry-run', `₹${tier.monthly_inr}/month`);
    return;
  }
  const res = await client.request({
    plane: 'money', method: 'GET',
    route: `/v1/prices?entity_type=PLAN&entity_id=${encodeURIComponent(planId)}&limit=200`,
  });
  const live = new Set(rowsOf(res).map((p) => p.display_name || p.displayName));
  const wanted = [
    platformFeeBody(tier, planId, startDate, catalog.currency),
    ...catalog.usage.map((row) => {
      const meterId = meterIds.get(row.meter_name);
      if (!meterId) throw new Error(`meter "${row.meter_name}" is not published on this stack; refusing to create "${row.display_name}" unbound`);
      return usagePriceBody(row, planId, meterId, startDate);
    }),
  ];
  for (const body of wanted) {
    if (live.has(body.display_name)) {
      report('price', body.display_name, 'existing', `${tier.id} · already on plan`);
      continue;
    }
    if (!APPLY) {
      report('price', body.display_name, 'dry-run', `${tier.id} · ${body.type}/${body.billing_model}/${body.invoice_cadence}`);
      continue;
    }
    await client.request({ plane: 'money', method: 'POST', route: '/v1/prices', body });
    report('price', body.display_name, 'created', `${tier.id} · ${body.invoice_cadence}`);
  }
}

async function ensureGrants(client, tier, catalog, planId, startDate, now) {
  if (!planId) {
    for (const g of grantBodies(tier, catalog, 'pending', startDate, now)) report('grant', g.name, 'dry-run', `${g.cadence} ${g.credits}`);
    return;
  }
  const res = await client.request({
    plane: 'money', method: 'GET', route: `/v1/plans/${encodeURIComponent(planId)}/creditgrants`,
  });
  const live = new Set(rowsOf(res).map((g) => g.name));
  for (const body of grantBodies(tier, catalog, planId, startDate, now)) {
    if (live.has(body.name)) {
      report('grant', body.name, 'existing', tier.id);
      continue;
    }
    if (!APPLY) {
      report('grant', body.name, 'dry-run', `${body.cadence}${body.period ? `/${body.period}` : ''} · ${body.credits} credits`);
      continue;
    }
    await client.request({ plane: 'money', method: 'POST', route: '/v1/creditgrants', body });
    report('grant', body.name, 'created', `${tier.id} · ${body.credits} credits`);
  }
}

/**
 * The margin half the Analytics tab is missing.
 *
 * A costsheet re-prices the SAME metered quantity that the billing price charges, which is why
 * Cost reads ₹0.00 today: nothing ever published one. The amounts are operator-supplied and
 * never defaulted — an invented unit cost puts "a plausible, wrong, otherwise invisible number"
 * (deploy/billing/credit-rates.yaml:170-173) into the margin someone then quotes externally.
 * Nothing has to be deployed for these rows to take effect: the Analytics cost figure is computed
 * at read time over `meter_usage` by the newest published costsheet (docs/FLEXPRICE_FINDINGS.md
 * §17), so it is retroactive over existing usage and appears on the next reload after a 5 m cache.
 */
function costEnv(flagName) {
  // --cost-ai-inr-per-credit is read from FLEXPRICE_COST_AI_INR_PER_CREDIT as well, so a rate
  // card can come from a secret manager instead of a shell history line.
  return process.env[`FLEXPRICE_${flagName.replace(/-/g, '_').toUpperCase()}`] || '';
}

async function ensureCosts(client, catalog, meterIds) {
  section('costs (COGS — margin needs these, and nothing else in this repo publishes them)');
  if (!APPLY_COSTS) {
    report('costsheet', catalog.costs.costsheet.name, 'skipped', 'pass --apply-costs with both --cost-*-inr-per-credit amounts');
    return;
  }
  const specs = catalog.costs.prices.map((spec) => ({
    ...spec,
    amount: String(val(spec.amount_flag, costEnv(spec.amount_flag) || '')).trim(),
  }));
  const missing = specs.filter((s) => !s.amount).map((s) => `--${s.amount_flag}`);
  if (missing.length) {
    throw new Error(`--apply-costs needs a rupees-per-credit amount for each meter; missing ${missing.join(' ')}`);
  }

  const listed = rowsOf(await client.request({ plane: 'money', method: 'GET', route: '/v1/costs?limit=100' }));
  let sheet = listed.find((c) => (c.lookupKey || c.lookup_key) === catalog.costs.costsheet.lookup_key)
    || listed.find((c) => c.name === catalog.costs.costsheet.name);
  if (!sheet) {
    if (!APPLY) {
      report('costsheet', catalog.costs.costsheet.name, 'dry-run', catalog.costs.costsheet.lookup_key);
    } else {
      const created = await client.request({ plane: 'money', method: 'POST', route: '/v1/costs', body: catalog.costs.costsheet });
      const id = created && (created.id || (created.costsheet && created.costsheet.id));
      if (!id) throw new Error('costsheet create returned no id');
      sheet = { id };
      report('costsheet', catalog.costs.costsheet.name, 'created', id);
    }
  } else {
    report('costsheet', catalog.costs.costsheet.name, 'existing', sheet.id);
  }
  if (!sheet || !sheet.id) return;

  const live = rowsOf(await client.request({
    plane: 'money', method: 'GET',
    route: `/v1/prices?entity_type=COSTSHEET&entity_id=${encodeURIComponent(sheet.id)}&limit=200`,
  }));
  const have = new Set(live.map((p) => p.display_name || p.displayName));
  for (const spec of specs) {
    if (have.has(spec.display_name)) {
      report('cost-price', spec.display_name, 'existing', spec.amount);
      continue;
    }
    const meterId = meterIds.get(spec.meter_name);
    if (!meterId) throw new Error(`meter "${spec.meter_name}" is not published on this stack; refusing to create a cost row without it`);
    const body = {
      display_name: spec.display_name,
      lookup_key: spec.lookup_key,
      amount: String(spec.amount),
      currency: catalog.currency,
      entity_type: 'COSTSHEET',
      entity_id: sheet.id,
      meter_id: meterId,
      type: 'USAGE',
      price_unit_type: 'FIAT',
      billing_period: 'MONTHLY',
      billing_period_count: 1,
      billing_model: 'PACKAGE',
      invoice_cadence: 'ARREAR',
      transform_quantity: { divide_by: 1 },
      description: `Input cost per credit on ${spec.meter_name}. Operator-supplied; margin is (revenue - cost) / revenue.`,
    };
    if (!APPLY) {
      report('cost-price', spec.display_name, 'dry-run', `${spec.amount}/credit`);
      continue;
    }
    await client.request({ plane: 'money', method: 'POST', route: '/v1/prices', body });
    report('cost-price', spec.display_name, 'created', `${spec.amount}/credit`);
  }
}

/** An operator amount: flag first, then the upper-snake env name, and never a default. */
function costAmount(flagName) {
  return String(val(flagName, process.env[flagName.replace(/-/g, '_').toUpperCase()] || '')).trim();
}

async function main() {
  assertKnownFlags();
  const now = new Date();
  const { catalog, usage, startDate } = loadCatalog(now);

  const stackEnv = readEnvFile();
  const key = process.env.FLEXPRICE_API_KEY || stackEnv.FLEXPRICE_API_KEY || '';
  if (!key) throw new Error('no FLEXPRICE_API_KEY in the environment or deploy/flexprice/.env — run npm run billing:flexprice:bootstrap first');
  const baseUrl = (process.env.FLEXPRICE_BASE_URL || stackEnv.FLEXPRICE_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const environmentId = process.env.FLEXPRICE_ENVIRONMENT_ID || stackEnv.FLEXPRICE_ENVIRONMENT_ID || SEED_ENVIRONMENT_ID;
  const client = createFlexpriceClient({
    config: { baseUrl, environmentId, timeoutMs: 15000, keys: { money: key, ingest: key } },
  });

  const health = await client.getHealth();
  if (!QUIET_JSON) {
    console.log(`stack ${baseUrl} health=${JSON.stringify(health).slice(0, 60)} — ${APPLY ? 'APPLY' : 'dry run (nothing written)'}`);
  }

  section('meters (read only — a tier bills overage through the same two meters)');
  const meterIds = await resolveMeters(client);
  const unbound = usage.filter((row) => !meterIds.get(row.meter_name));
  for (const row of usage) {
    report('meter', row.meter_name, meterIds.get(row.meter_name) ? 'ok' : 'MISSING', meterIds.get(row.meter_name) || '');
  }
  // Abort before the first write. A USAGE row whose meter_id points at nothing binds no event,
  // so it reads as zero usage forever instead of failing loudly — and four plans of those rows
  // are worse to undo by hand than a run that refused to start.
  if (unbound.length) {
    throw new Error(`meter(s) not published on this stack: ${unbound.map((r) => r.meter_name).join(', ')} — nothing was created`);
  }

  const tiers = catalog.tiers.filter((t) => !ONLY_TIERS.length || ONLY_TIERS.includes(t.id));
  if (!tiers.length) throw new Error(`--tiers matched nothing in the catalog; known: ${catalog.tiers.map((t) => t.id).join(', ')}`);
  if (ENABLE_TIER && !catalog.tiers.some((t) => t.id === ENABLE_TIER)) {
    throw new Error(`--enable names no tier; known: ${catalog.tiers.map((t) => t.id).join(', ')}`);
  }

  const existingPlans = await listPlans(client);
  for (const tier of tiers) {
    section(`${tier.id} — ₹${tier.monthly_inr}/month, ${tier.credits.base_monthly} base credits${tier.enabled ? '' : ' (disabled)'}`);
    const { id: planId } = await ensurePlan(client, tier, existingPlans);
    await ensurePrices(client, tier, planId, { ...catalog, usage }, meterIds, startDate);
    await ensureGrants(client, tier, catalog, planId, startDate, now);
  }

  await ensureCosts(client, catalog, meterIds);

  const failed = rows.filter((r) => r.outcome === 'failed' || r.outcome === 'MISSING');
  if (QUIET_JSON) {
    console.log(JSON.stringify({ apply: APPLY, baseUrl, environmentId, startDate, tiers: tiers.map((t) => t.id), rows, failed: failed.length }, null, 2));
  } else {
    console.log(`\n${rows.filter((r) => r.outcome === 'created').length} created, ${rows.filter((r) => r.outcome === 'existing').length} existing, ${failed.length} failed${APPLY ? '' : ' (dry run: nothing written)'}`);
    if (failed.length) console.log(failed.map((f) => `  FAILED ${f.kind} ${f.name}: ${f.detail}`).join('\n'));
  }
  process.exitCode = failed.length ? 1 : 0;
}

module.exports = {
  loadCatalog, planBody, platformFeeBody, usagePriceBody, grantBodies,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(`\ntier seed aborted: ${err.message}`);
    process.exitCode = 1;
  });
}
