#!/usr/bin/env node
// Phase 1 FlexPrice provisioning: two plane keys, the meter catalog, the price
// catalog, and (per org) customer + wallet + opening credit.
//
// Idempotent by lookup rather than by try-and-ignore: every step reads what
// exists first and reports created-vs-existing, because a provisioning run that
// prints "ok" for a 409 cannot tell an operator whether the resource it thinks
// it made is the one the stack is using.
//
// It never prints a secret. The two minted keys go into deploy/flexprice/.env
// (gitignored), the same place the bootstrap script puts the admin key.
//
//   node scripts/flexprice-provision.js --dry-run
//   node scripts/flexprice-provision.js --org acme --org-name "Acme Analytics" --state 27
//   node scripts/flexprice-provision.js --org acme --free-credit   # opening credit for a non-free-tier org
//   node scripts/flexprice-provision.js --rotate-keys   # revoke and re-mint both planes
//   node scripts/flexprice-provision.js --retire-rate-rows   # park the old published rate card
//   FLEET_ORG_ID=acme node scripts/flexprice-provision.js
//
// Order matters. Keys are minted with the admin key, so that step precedes the
// catalog, and the catalog precedes any wallet: a recharge can only be quoted
// against a customer that has an address (place of supply) and a wallet whose
// conversion_rate defines what a credit means.

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { createFlexpriceClient } = require('../packages/shared-core/src/billing/flexprice-client');
const { DEFAULT_BASE_URL } = require('../packages/shared-core/src/billing/flexprice-config');
const { decimalFromPaise, paiseFromDecimal } = require('../packages/shared-core/src/billing/money-wire');
// The package mirror reads the card that authors the offer. It is generated from the
// card rather than hand-listed here so a FlexPrice row can never state a deal the
// product does not sell.
const creditRates = require('../packages/shared-core/src/billing/credit-rates');
const CONFIG = require('../packages/shared-core/src/config').CONFIG;
// Reused rather than re-implemented: this is the org service's internal
// billing-context read, with its token and IAM-bearer handling already settled,
// and the same one the auto-recharge job trusts before it charges anyone.
const { fetchBillingContext } = require('../services/billing/src/auto-recharge-job');

const ROOT = path.resolve(__dirname, '..');
// Overridable, because the script WRITES here: a minted plane key replaces the line it
// matches. The contract test runs a full provisioning against a stub stack, and without
// this knob it would file stub credentials into the operator's real deploy/flexprice/.env.
const ENV_FILE = process.env.FLEXPRICE_ENV_FILE || path.join(ROOT, 'deploy', 'flexprice', '.env');

// The seeded Production environment (migrations/postgres/V1__seed.sql). Same
// constant the bootstrap and the spike use; it is seeded, not chosen.
const SEED_ENVIRONMENT_ID = '00000000-0000-0000-0000-000000000001';

const CURRENCY = 'INR';
const CATALOG_PLAN = 'fleet-catalog';

// `amount` is rupees per unit, and for these lines a unit is ₹1 of taxable value,
// so the amount is the rate: 9% is ₹0.09, i.e. 9 paise. A FIXED price of ₹45
// would be right for exactly one recharge size, and tax is not a size.
// `quantity` on the invoice line carries the taxable rupees.
const CATALOG_FLAT_PRICES = [
  { lookupKey: 'recharge-principal', displayName: 'Recharge value', unit_amount_paise: 100, rate_bps: null },
  { lookupKey: 'gst-cgst-9', displayName: 'CGST @ 9%', unit_amount_paise: 9, rate_bps: 900 },
  { lookupKey: 'gst-sgst-9', displayName: 'SGST @ 9%', unit_amount_paise: 9, rate_bps: 900 },
  { lookupKey: 'gst-igst-18', displayName: 'IGST @ 18%', unit_amount_paise: 18, rate_bps: 1800 },
];

const METERS = [
  // The LIVE credit meter: it sums `token_credits` on the `ai.usage` events the LiteLLM
  // cost callback posts (fleet-local/deploy/litellm/flexprice_callback.py), priced from
  // deploy/billing/credit-rates.yaml. `services/billing/src/flexprice-reads.js` resolves
  // the money view by this NAME, so fleet-local/deploy/flexprice/meters.json carries the
  // identical string — a meter the read side cannot find reads as zero usage.
  { name: 'ai-llm-token-credits', event_name: 'ai.usage', field: 'token_credits' },
  // The outbox's meter, now legacy-write: `fleet.llm_cost` events stopped being the
  // ingestion path when the gateway callback took over, but the history this meter holds
  // is what a pre-cutover window is read from.
  { name: 'llm-token-credits', event_name: 'fleet.llm_cost', field: 'token_credits' },
  // Retired, kept readable for the history it already holds. It binds to the property
  // name the pre-rename events carried — which the stack reports, so this row does not
  // restate it — and that binding is why the rename needed a NEW meter rather than an
  // edit: a deployed meter's aggregation cannot be repointed.
  { name: 'llm-cost', event_name: 'fleet.llm_cost', retired: true },
  { name: 'actor-compute', event_name: 'fleet.actor_compute', field: 'duration_seconds' },
  // Created and deliberately never emitted (decision D8): there is no
  // deployment-duration source yet, and inventing a quantity is worse than
  // showing an inert meter.
  { name: 'deployment-minutes', event_name: 'fleet.deployment_minutes', field: 'minutes' },
];

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (flagName, fallback = '') => {
  const inline = args.find((a) => a.startsWith(`--${flagName}=`));
  if (inline) return inline.slice(flagName.length + 3);
  const i = args.indexOf(`--${flagName}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const all = (flagName) => args.reduce((out, a, i) => (a === `--${flagName}` && args[i + 1] ? out.concat(args[i + 1]) : out), []);

const DRY = has('--dry-run');
const QUIET_JSON = has('--json');
// Explicit operator grant for an org the org service does not report as a
// default (free-tier) organization — a promotion, a pilot, a support goodwill
// credit. It exists so the free credit is a decision someone made, in the
// command line, rather than a side effect of a name.
const FREE_CREDIT_OVERRIDE = has('--free-credit');
// After `npm run billing:flexprice:down` the database is new but the .env is not:
// the stored plane keys authenticate as service accounts that no longer exist,
// and a key that only ever 401s is worse than a missing one because every later
// step looks like a permissions bug. `--rotate-keys` discards the stored values
// and mints fresh ones.
const ROTATE_KEYS = has('--rotate-keys');
// The 14 `rate-{provider}-{direction}` prices this script used to publish were a copy of
// a table nothing read. They are no longer created, but a stack provisioned before Stage 4
// still carries them and `ensurePrice` never deletes, so a flag is the only way to clear
// them. Opt-in rather than part of every run: it writes rows this script no longer owns,
// and an operator should decide when the audit catalog changes shape.
const RETIRE_RATE_ROWS = has('--retire-rate-rows');

function readEnvFile() {
  const out = {};
  const text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
  for (const line of text.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Write/replace one KEY=value line in the stack's .env without touching the rest. */
function upsertEnvFile(updates) {
  const lines = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/) : [];
  const remaining = { ...updates };
  const next = lines.map((line) => {
    const m = /^([A-Z0-9_]+)=/.exec(line.trim());
    if (m && remaining[m[1]] !== undefined) {
      const value = remaining[m[1]];
      delete remaining[m[1]];
      return `${m[1]}=${value}`;
    }
    return line;
  });
  for (const [key, value] of Object.entries(remaining)) next.push(`${key}=${value}`);
  fs.writeFileSync(ENV_FILE, `${next.join('\n').replace(/\n*$/, '')}\n`, { mode: 0o600 });
}

const rows = [];
function report(kind, name, outcome, detail = '') {
  rows.push({ kind, name, outcome, detail });
  if (!QUIET_JSON) console.log(`  ${outcome.padEnd(9)} ${kind.padEnd(9)} ${name}${detail ? `  (${detail})` : ''}`);
}
function section(title) {
  if (!QUIET_JSON) console.log(`\n== ${title}`);
}

/**
 * The two plane keys, minted as service accounts.
 *
 * `AllowedRoles()` for a service account is super_admin | all_reader |
 * event_ingestor | event_reader — there is no writer role for a machine
 * principal, so the money plane takes super_admin. That is less frightening
 * than it reads: `IsSuperAdminUser()` returns false for any service account, so
 * a leaked money key can move wallet balances but cannot mint or enumerate
 * credentials. The ingest plane gets the narrow role, which the Phase 0 spike
 * measured as refusing meter creation while accepting events.
 */
async function ensureKeys(admin) {
  const wanted = [
    { env: 'FLEXPRICE_API_KEY_INGEST', name: 'fleet ingest plane', role: 'event_ingestor' },
    { env: 'FLEXPRICE_API_KEY_MONEY', name: 'fleet money plane', role: 'super_admin' },
  ];
  if (ROTATE_KEYS && !DRY) {
    upsertEnvFile(Object.fromEntries(wanted.map((spec) => [spec.env, ''])));
    report('key', '(both planes)', 'rotated', 'discarded the stored values before minting');
  }
  const existing = ROTATE_KEYS ? {} : readEnvFile();
  const found = await admin.request({ plane: 'money', method: 'POST', route: '/v1/users/search', body: { limit: 200 } });
  const users = found.items || [];
  const keys = await admin.request({ plane: 'money', method: 'GET', route: '/v1/secrets/api/keys?limit=200' });
  const written = {};

  for (const spec of wanted) {
    if (existing[spec.env]) {
      report('key', spec.env, 'existing', 'already in deploy/flexprice/.env');
      continue;
    }
    let account = users.find((u) => u.name === spec.name && u.type === 'service_account');
    if (!account) {
      if (DRY) {
        report('user', spec.name, 'dry-run', `service_account roles=[${spec.role}]`);
        continue;
      }
      account = await admin.request({
        plane: 'money', method: 'POST', route: '/v1/users',
        body: { name: spec.name, type: 'service_account', roles: [spec.role] },
      });
      report('user', spec.name, 'created', spec.role);
    } else {
      report('user', spec.name, 'existing', spec.role);
    }
    const live = (keys.items || []).find((k) => k.name === `${spec.name} key`);
    if (live && ROTATE_KEYS) {
      // Revoking first is what makes `--rotate-keys` a rotation and not a second
      // live key: two credentials for one plane means the one nobody is using
      // still authenticates.
      await admin.request({ plane: 'money', method: 'DELETE', route: `/v1/secrets/api/keys/${encodeURIComponent(live.id)}` });
      report('key', live.name || live.id, 'rotated', 'previous key revoked');
    } else if (live) {
      // Their display_id is masked (`sk_01***G3`) and the raw secret is returned
      // exactly once, at mint. A key that exists but whose value was lost is an
      // operator problem, not something this script can recover by re-minting:
      // two live keys for one plane is how a rotation silently fails.
      report('key', spec.env, 'failed', `minted key "${spec.name} key" exists but its value is not in .env; rerun with --rotate-keys to revoke and re-mint`);
      continue;
    }
    if (DRY) {
      report('key', spec.env, 'dry-run', `private_key for ${account.id}`);
      continue;
    }
    const minted = await admin.request({
      plane: 'money', method: 'POST', route: '/v1/secrets/api/keys',
      body: { name: `${spec.name} key`, type: 'private_key', service_account_id: account.id },
    });
    if (!minted.api_key) {
      report('key', spec.env, 'failed', 'no api_key in response');
      continue;
    }
    written[spec.env] = minted.api_key;
    report('key', spec.env, 'created', minted.secret?.display_id || 'minted');
  }

  if (!DRY && Object.keys(written).length) upsertEnvFile(written);
  return written;
}

/**
 * Live meters, excluding archived ones.
 *
 * DELETE /v1/meters/:id is an archive: the row keeps `status:"archived"`, still
 * comes back in GET /v1/meters, and still resolves by id. An idempotency check
 * that counts archived meters as present would call a retired one live, ingest
 * against it, and get the measured silent-zero — 202 accepted, nothing
 * aggregated. Matching is by NAME rather than event name for the same reason: two
 * published meters legitimately share `fleet.llm_cost` (the rename's old and new
 * aggregation property), so an event-name match would resolve the wrong one.
 */
async function liveMeters(client) {
  const res = await client.request({ plane: 'money', method: 'GET', route: '/v1/meters' });
  return (res.items || []).filter((m) => !m.status || m.status === 'published');
}

async function ensureMeters(client) {
  const existing = await liveMeters(client);
  const byName = new Map(existing.map((m) => [m.name, m]));
  const out = {};
  for (const meter of METERS) {
    const hit = byName.get(meter.name);
    if (hit) {
      out[meter.name] = hit.id;
      // For a retired meter, print what the stack actually aggregates rather than what
      // this file remembers it used to: the two differ exactly when the rename happened,
      // and this line is how an operator finds that out.
      const aggregates = meter.retired ? `SUM ${hit.aggregation && hit.aggregation.field}` : hit.id;
      report('meter', `${meter.name} (${meter.event_name})`, meter.retired ? 'existing (retired)' : 'existing', aggregates);
      continue;
    }
    // A retired meter is read-only history: it exists on a stack that ran the old
    // events, and on a fresh one there is nothing to preserve, so it is not created.
    if (meter.retired) {
      report('meter', `${meter.name} (${meter.event_name})`, 'retired', 'not created');
      continue;
    }
    if (DRY) {
      report('meter', `${meter.name} (${meter.event_name})`, 'dry-run', `SUM ${meter.field}`);
      continue;
    }
    const created = await client.createMeter({
      name: meter.name,
      event_name: meter.event_name,
      // `field` names a key inside event.properties. Omitting it on a SUM meter
      // is a 400 ("Please specify a field or expression"), and a misspelled one
      // is not: the meter is created and aggregates nothing.
      aggregation: { type: 'SUM', field: meter.field },
      reset_usage: 'DAILY',
    });
    out[meter.name] = created.id;
    report('meter', `${meter.name} (${meter.event_name})`, 'created', created.id);
  }
  return out;
}

async function ensurePlan(client) {
  const res = await client.request({ plane: 'money', method: 'GET', route: '/v1/plans' });
  const hit = (res.items || []).find((p) => p.name === CATALOG_PLAN);
  if (hit) {
    report('plan', CATALOG_PLAN, 'existing', hit.id);
    return hit.id;
  }
  if (DRY) {
    report('plan', CATALOG_PLAN, 'dry-run', 'holds the GST and rate-card prices');
    return 'DRY';
  }
  const created = await client.request({ plane: 'money', method: 'POST', route: '/v1/plans', body: { name: CATALOG_PLAN, description: 'Software Factory rate card and GST lines' } });
  report('plan', CATALOG_PLAN, 'created', created.id);
  return created.id;
}

/**
 * Prices hang off an entity: `entity_type:"PRICE"` is refused as unsupported and
 * `"SUBSCRIPTION"` needs an existing subscription, so the catalog hangs off a
 * plan and every lookup_key below is unique within the environment.
 */
async function ensurePrice(client, planId, spec) {
  try {
    const hit = await client.request({ plane: 'money', method: 'GET', route: `/v1/prices/lookup/${encodeURIComponent(spec.lookupKey)}` });
    if (hit && hit.id) {
      // Converge rather than skip. A price that exists with the wrong amount is
      // the failure this catches: the first run of this script minted CGST at
      // ₹9.00 per rupee instead of ₹0.09, and a check that only matched on
      // lookup_key would have reported "existing" forever and billed 100x tax.
      const stored = paiseFromDecimal(String(hit.amount ?? '0'));
      const want = paiseFromDecimal(spec.amount);
      // Metadata converges alongside the amount, and MERGED: `PUT /v1/prices/:id`
      // takes the whole document, so a body that carried only the fields of a fresh
      // catalog spec would drop `fleet_meter` from a row that had it. That key is how
      // anyone reading the FlexPrice UI knows which meter the line bills.
      const storedMeta = hit.metadata && typeof hit.metadata === 'object' ? hit.metadata : {};
      const metadata = { ...storedMeta, ...(spec.metadata || {}) };
      const drifted = Object.keys(metadata).filter((key) => String(storedMeta[key] ?? '') !== String(metadata[key] ?? ''));
      const changes = [];
      if (stored !== want) changes.push(`amount ${hit.amount} -> ${spec.amount}`);
      if (drifted.length) changes.push(`metadata ${drifted.join(',')}`);
      if (changes.length) {
        if (DRY) {
          report('price', spec.lookupKey, 'dry-run', changes.join(', '));
          return hit.id;
        }
        await client.request({ plane: 'money', method: 'PUT', route: `/v1/prices/${encodeURIComponent(hit.id)}`, body: { amount: spec.amount, metadata } });
        report('price', spec.lookupKey, 'updated', `${changes.join(', ')} (${hit.id})`);
      } else {
        report('price', spec.lookupKey, 'existing', hit.id);
      }
      return hit.id;
    }
  } catch (err) {
    if (err.status !== 404) throw err;
  }
  // A row that only ever existed on a stack that ran the old events. Creating it here
  // would put the line back on a stack that never had it, which is the opposite of what
  // `retired` means: on a fresh stack there is nothing to converge.
  if (spec.existingOnly) {
    report('price', spec.lookupKey, 'absent', 'retired row, and this stack never had it');
    return null;
  }
  if (DRY) {
    report('price', spec.lookupKey, 'dry-run', `amount ${spec.amount}`);
    return 'DRY';
  }
  const created = await client.createPrice({
    ...spec,
    entityType: 'PLAN',
    entityId: planId,
    currency: CURRENCY,
    billingPeriodCount: 1,
    // USAGE prices must be ARREAR or the create is refused 400; FIXED catalog
    // lines carry ADVANCE, which is what a prepaid recharge statement wants.
    invoiceCadence: spec.type === 'USAGE' ? 'ARREAR' : 'ADVANCE',
  });
  report('price', spec.lookupKey, 'created', created.id);
  return created.id;
}

async function ensurePrices(client, planId, meterIds) {
  const ids = {};
  for (const flat of CATALOG_FLAT_PRICES) {
    ids[flat.lookupKey] = await ensurePrice(client, planId, {
      lookupKey: flat.lookupKey,
      displayName: flat.displayName,
      type: 'FIXED',
      priceUnitType: 'FIAT',
      billingModel: 'FLAT_FEE',
      billingPeriod: 'ONETIME',
      amount: decimalFromPaise(flat.unit_amount_paise),
      metadata: {
        fleet_gst: flat.rate_bps ? 'true' : 'false',
        ...(flat.rate_bps ? { gst_rate_bps: String(flat.rate_bps) } : {}),
        // Written on the price so whoever reads the catalog in the FlexPrice UI
        // knows what the quantity column is supposed to mean.
        fleet_quantity: 'taxable rupees',
        fleet_unit: 'rupees per rupee of taxable value',
      },
    });
  }

  // One price per purchasable package, generated from the rate card.
  //
  // This is a RECORD of the offer, never its author. Two measured reasons: the invoice
  // total is copied from the header we send and `price_id` on a line is decoration
  // (probe C, §4 of the findings), and `settle()` re-derives every rupee from the frozen
  // intent rather than from anything the stack holds. So nothing may read a package price
  // here to decide what a recharge costs. What it buys is NAMING: an invoice line, a
  // subscription, or an analytics group can point at `package-credits-3500` instead of an
  // unlabelled quantity of rupees on `recharge-principal`.
  //
  // The amount is the TAXABLE subtotal, not the ₹2,360 Cashfree collects: GST is a
  // separate line by construction, and a price row that baked tax in would disagree with
  // both the `gst-*` rows and our own invoice renderer.
  for (const pkg of creditRates.rateCard().packages) {
    ids[`package:${pkg.id}`] = await ensurePrice(client, planId, {
      lookupKey: `package-${pkg.id}`,
      displayName: `Credit package ${pkg.id} for ₹${pkg.priceInr}`,
      type: 'FIXED',
      priceUnitType: 'FIAT',
      billingModel: 'FLAT_FEE',
      billingPeriod: 'ONETIME',
      amount: decimalFromPaise(pkg.subtotalPaise),
      metadata: {
        fleet_package_id: pkg.id,
        fleet_package_price_inr: String(pkg.priceInr),
        fleet_package_credits: String(pkg.credits),
        fleet_package_base_credits: String(pkg.prepaidCredits),
        fleet_package_bonus_credits: String(pkg.bonusCredits),
        fleet_bonus_valid_days: String(pkg.bonusValidDays),
        fleet_coupon_bps: String(pkg.couponBps),
        fleet_rate_card: 'deploy/billing/credit-rates.yaml',
        fleet_quantity: 'one package',
        fleet_unit: 'rupees of taxable value per package',
        // A package retired in the card is retired here and KEPT: an order quoted at it
        // can still settle for days afterwards, and `PUT`, never `DELETE`, is the rule the
        // rate rows follow for the same reason.
        ...(pkg.enabled ? {} : { fleet_retired: 'true' }),
      },
    });
  }

  // One usage price per meter, so every meter is billable in principle. Per-unit
  // pricing on a SUM meter is PACKAGE + transform_quantity{divide_by:1}: bare
  // FLAT_FEE charges once per window regardless of quantity, and PER_UNIT is not
  // in the allowed list for a SUM aggregation (measured 400).
  const meterPrice = {
    // Zero on purpose, and the same reason for the live meter: a per-unit price on a SUM
    // meter is what an invoice line is computed from, and the debit for a run comes from
    // the rate card through the usage record — so a live price here would charge the same
    // usage twice for any tenant ever attached to a subscription. The meter exists to be
    // aggregated. Moving `ai-llm-token-credits` off zero IS the cutover decision, and it
    // has to be taken together with the per-run debit job or the spend double-counts.
    'ai-llm-token-credits': { unit_paise: 0, note: 'shadow line: the rate card + the per-run debit job charge the run; this meter only aggregates it' },
    'llm-token-credits': { unit_paise: 0, note: 'the rate card prices the run; this meter only aggregates it' },
    // The retired meter's price is converged too rather than left as first minted:
    // early runs published it at ₹0.01 per token credit, and a live 0.01 line on any
    // subscription would bill the same usage a second time on top of the debit the rate
    // card already made. `existing_only` because a fresh stack never creates this meter,
    // so there is no row to zero — and writing one would resurrect a line nothing emits.
    'llm-cost': {
      unit_paise: 0,
      existing_only: true,
      note: 'retired meter: kept readable for the history it holds; the debit comes from the usage records priced by deploy/billing/credit-rates.yaml',
    },
    'actor-compute': { unit_paise: 0, note: 'D4: actor compute is metered and priced at zero for now' },
    'deployment-minutes': { unit_paise: 0, note: 'D8: no emitter; price exists so the meter is not orphaned' },
  };
  for (const meter of METERS) {
    const spec = meterPrice[meter.name];
    if (!spec) continue;
    ids[`meter:${meter.name}`] = await ensurePrice(client, planId, {
      lookupKey: `meter-${meter.name}`,
      displayName: `Software Factory ${meter.name}`,
      type: 'USAGE',
      meterId: meterIds[meter.name],
      priceUnitType: 'FIAT',
      billingModel: 'PACKAGE',
      transformQuantity: { divideBy: 1, round: 'down' },
      billingPeriod: 'MONTHLY',
      amount: decimalFromPaise(spec.unit_paise),
      existingOnly: spec.existing_only,
      metadata: {
        fleet_meter: meter.name,
        fleet_meter_id: String(meterIds[meter.name] || ''),
        fleet_note: spec.note,
        ...(meter.retired ? { fleet_retired: 'true' } : {}),
      },
    });
  }

  // There used to be a second rate card here: 14 `rate-{provider}-{direction}` prices
  // generated from `pricing.js` × `USD_TO_INR`. Nothing ever read them, and their own
  // comment said they were a record rather than the money path. The card at
  // deploy/billing/credit-rates.yaml IS the money path now, so publishing a stale copy
  // of it into the one place an auditor looks would be worse than publishing none.
  // (Any rows a live stack still carries are retired by name in Stage 8's
  // `--retire-rate-rows`, not silently left behind.)
  return ids;
}

// The old published rate card, by the name this script gave it. Nothing else in the
// catalog matches: flat lines are `recharge-principal`/`gst-*`, package lines are
// `package-*`, meter lines are `meter-*`. A `package-*` row is converged from the card on
// every run, and a package DELETED from the card rather than disabled is deliberately left
// alone: the card is the author, and an id nobody can quote any more is a git question, not
// a state this script can assert.
const RATE_ROW = /^rate-[a-z]+-(input|output)$/;
const PRICE_PAGE = 200;
// A ceiling on how many prices the scan will read, not a page count: `POST
// /v1/prices/search` is unverified for a server-side filter on this build, so the retire
// step pages the whole catalog and matches by name. If a stack ever exceeds this, the run
// says so instead of reporting "no rows to retire".
const PRICE_SCAN_CAP = 5000;

/**
 * Park the old rate rows: `fleet_retired=true`, and the FX pair that went stale with
 * Stage 4 (the rate now lives in `credit-rates.yaml` with its own `as_of`).
 *
 * `PUT`, never `DELETE`. The façade exposes no price delete and no probe has established
 * what one does to a price attached to `fleet-catalog`; a row in a catalog an invoice line
 * may still point at is not mine to destroy. Retiring is reversible, assuming is not.
 */
async function retireRatePrices(client) {
  const found = [];
  let scanned = 0;
  for (let offset = 0; offset < PRICE_SCAN_CAP; offset += PRICE_PAGE) {
    const page = await client.searchPrices({ limit: PRICE_PAGE, offset });
    const items = page.items || [];
    scanned += items.length;
    found.push(...items.filter((price) => RATE_ROW.test(String(price.lookupKey || ''))));
    if (items.length < PRICE_PAGE) break;
  }
  if (!found.length) {
    report('price', 'rate-*', scanned >= PRICE_SCAN_CAP ? 'failed' : 'existing',
      scanned >= PRICE_SCAN_CAP
        ? `scan hit the ${PRICE_SCAN_CAP}-price cap without matching a rate row; raise PRICE_SCAN_CAP`
        : `no rate rows among the ${scanned} prices on this stack`);
    return;
  }
  for (const price of found) {
    if (price.metadata && price.metadata.fleet_retired === 'true') {
      report('price', price.lookupKey, 'existing (retired)', price.id);
      continue;
    }
    if (DRY) {
      report('price', price.lookupKey, 'dry-run', 'metadata fleet_retired=true, drop fx_usd_inr/fx_captured_on');
      continue;
    }
    const metadata = { ...(price.metadata || {}) };
    delete metadata.fx_usd_inr;
    delete metadata.fx_captured_on;
    metadata.fleet_retired = 'true';
    metadata.fleet_retired_on = new Date().toISOString().slice(0, 10);
    await client.request({
      plane: 'money', method: 'PUT', route: `/v1/prices/${encodeURIComponent(price.id)}`, body: { metadata },
    });
    report('price', price.lookupKey, 'retired', `${price.id} (kept, not deleted)`);
  }
}

/**
 * Is this org the free tier? The answer is the org service's `is_default` flag,
 * which onboarding writes and no request body can. Name and tag equality are
 * not acceptable inputs here: `PUT /orgs/current` edits the name and the tag
 * editor edits the tag, so either one would let a paying org claim ₹500 of free
 * credit — or a free org make itself unchargeable by renaming away from
 * "default".
 *
 * `isDefault: null` means no answer (org service not configured, the id is not a
 * tenant UUID, or the call failed). Callers must treat that as *not* proven,
 * which is why the free credit then needs `--free-credit`.
 */
async function freeTierStatus(orgId) {
  let context;
  try {
    context = await fetchBillingContext(orgId, { baseUrl: val('org-url', '') || undefined });
  } catch (err) {
    return { isDefault: null, why: err.message };
  }
  if (context === null) return { isDefault: null, why: 'the org service has no such organization' };
  return { isDefault: context.is_default === true };
}

/**
 * The opening-credit decision, in one place so the dry run and the real run
 * cannot disagree about it. Free money needs a reason: either the org service
 * says this is the onboarding free tier, or an operator said `--free-credit`.
 */
function openingCreditDecision(tier, opening, already) {
  if (opening <= 0) return { grant: false, why: `opening credit is ${opening}` };
  if (already > 0) return { grant: false, why: `balance ${already}, opening ${opening}` };
  if (tier.isDefault === true || FREE_CREDIT_OVERRIDE) {
    return { grant: true, why: `${opening} credits${FREE_CREDIT_OVERRIDE && tier.isDefault !== true ? ' by --free-credit' : ''}` };
  }
  return {
    grant: false,
    why: tier.isDefault === false
      ? 'not a default (free-tier) org per the org service; pass --free-credit to grant it as a deliberate exception'
      : `free tier unverified (${tier.why}); pass --free-credit to grant it without the org service`,
  };
}

async function ensureOrg(client, orgId, opts) {
  const name = opts.name || orgId;
  const opening = Number(opts.initialCredits) || 0;
  // Asked before anything is written, and itself read-only: a dry run has to
  // show the same free-tier verdict the real run will act on.
  const tier = opening > 0 ? await freeTierStatus(orgId) : { isDefault: null, why: 'opening credit is 0' };
  let customer = null;
  try {
    customer = await client.getCustomerByExternalId(orgId);
    report('customer', orgId, 'existing', customer.id);
  } catch (err) {
    if (err.status !== 404) throw err;
    if (DRY) {
      report('customer', orgId, 'dry-run', `${opts.city}, ${opts.state}`);
      const decision = openingCreditDecision(tier, opening, 0);
      report('credit', orgId, 'dry-run', decision.grant ? `would ${decision.why.toLowerCase()}` : decision.why);
      return { orgId, walletId: 'DRY' };
    }
    // Flat `address*` names — the SDK's `CreateCustomerRequest` shape. The nested
    // `billing_address` object is accepted at 201 and silently drops every field,
    // and place of supply is read from this address, so a dropped state means the
    // wrong tax split on every invoice.
    customer = await client.createCustomer({
      externalId: orgId,
      name,
      addressLine1: opts.line1,
      addressCity: opts.city,
      addressState: opts.stateName,
      addressPostalCode: opts.postal,
      addressCountry: 'IN',
    });
    if (customer.addressCountry !== 'IN') {
      throw new Error(`customer ${orgId}: address did not round-trip (${JSON.stringify(customer).slice(0, 160)})`);
    }
    report('customer', orgId, 'created', customer.id);
  }

  const wallets = await client.listWalletsByCustomer(customer.id);
  // The wallets route reports `currency` lower-case ('inr'), so an exact match on
  // 'INR' would re-create a wallet on every run and report the 409 as a new id.
  let wallet = (wallets.items || []).find(
    (w) => String(w.currency || '').toUpperCase() === CURRENCY && String(w.walletType || '').toUpperCase() === 'PRE_PAID',
  );
  if (!wallet) {
    if (DRY) {
      report('wallet', orgId, 'dry-run', 'INR PRE_PAID conversion_rate 1');
      const decision = openingCreditDecision(tier, opening, 0);
      report('credit', orgId, 'dry-run', decision.grant ? `would ${decision.why.toLowerCase()}` : decision.why);
      return { orgId, walletId: 'DRY' };
    }
    wallet = await client.createWallet({
      externalCustomerId: orgId,
      currency: CURRENCY,
      walletType: 'PRE_PAID',
      // `CreateWalletRequest` has no `name`; `description` is the label the UI shows.
      description: `${name} wallet`,
      // Measured, from TopUpWalletRequest: amount = credits_to_add *
      // conversion_rate. At 1, one credit is one rupee (decision D6), which is
      // what money-wire's TOKEN_CREDITS_PER_CREDIT assumes.
      conversionRate: '1',
      alertSettings: {
        alertEnabled: true,
        // Conditions are lower-case (`above`|`below`); 'BELOW' is refused 400.
        critical: { threshold: '100', condition: 'below' },
        warning: { threshold: '500', condition: 'below' },
        info: { threshold: '1000', condition: 'below' },
      },
    });
    report('wallet', orgId, 'created', wallet.id);
  } else {
    report('wallet', orgId, 'existing', wallet.id);
  }

  const balance = await client.walletRealTimeBalance(wallet.id);
  const already = Number(balance.realTimeCreditBalance || 0);
  const decision = openingCreditDecision(tier, opening, already);
  if (!decision.grant) {
    report('credit', orgId, 'skipped', decision.why);
  } else {
    // FREE_CREDIT_GRANT, never bonus_credits_to_add: a PURCHASED_CREDIT_BONUS row
    // poisons credits_available_breakdown while returning 200.
    const grant = await client.grantPromo(wallet.id, {
      credits: opening,
      idempotencyKey: `initial-credit:${orgId}`,
      description: FREE_CREDIT_OVERRIDE && tier.isDefault !== true
        ? 'Software Factory opening credit (operator --free-credit)'
        : 'Software Factory opening credit',
    });
    report('credit', orgId, grant.alreadyExists ? 'existing' : 'created', `${opening} credits`);
  }
  return { orgId, walletId: wallet.id, customerId: customer.id };
}

async function main() {
  const stackEnv = readEnvFile();
  const adminKey = process.env.FLEXPRICE_API_KEY || stackEnv.FLEXPRICE_API_KEY || '';
  if (!adminKey) {
    throw new Error('no FLEXPRICE_API_KEY in the environment or deploy/flexprice/.env — run npm run billing:flexprice:bootstrap first');
  }
  const baseUrl = (process.env.FLEXPRICE_BASE_URL || stackEnv.FLEXPRICE_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const environmentId = process.env.FLEXPRICE_ENVIRONMENT_ID || stackEnv.FLEXPRICE_ENVIRONMENT_ID || SEED_ENVIRONMENT_ID;

  const adminConfig = { baseUrl, environmentId, timeoutMs: 15000, keys: { money: adminKey, ingest: adminKey } };
  const admin = createFlexpriceClient({ config: adminConfig });
  const health = await admin.getHealth();
  if (!QUIET_JSON) console.log(`stack ${baseUrl} health=${JSON.stringify(health).slice(0, 60)}`);

  section('plane keys (minted with the admin key; the admin key is then left alone)');
  const minted = await ensureKeys(admin);

  // Catalog writes go through a client whose money plane is the DB-minted key,
  // not the config-map one. If the mint produced nothing (both planes already in
  // .env), read them back so the run exercises the same key the services will.
  const envNow = { ...readEnvFile(), ...minted };
  // In a dry run nothing is written, so the admin key answering the reads is
  // honest; in a real run a missing plane key is a failure, not a fallback.
  const moneyKey = process.env.FLEXPRICE_API_KEY_MONEY || envNow.FLEXPRICE_API_KEY_MONEY;
  const ingestKey = process.env.FLEXPRICE_API_KEY_INGEST || envNow.FLEXPRICE_API_KEY_INGEST;
  if (!DRY && !(moneyKey && ingestKey)) {
    throw new Error('plane keys are missing after the mint step; the catalog must not be written with the config-map key');
  }
  const client = createFlexpriceClient({
    config: { ...adminConfig, keys: { money: moneyKey || adminKey, ingest: ingestKey || adminKey } },
  });

  section('meters');
  const meterIds = await ensureMeters(client);

  section('prices');
  const planId = await ensurePlan(client);
  const priceIds = await ensurePrices(client, planId, meterIds);
  if (RETIRE_RATE_ROWS) {
    section('retiring the old rate card rows');
    await retireRatePrices(client);
  }

  const orgIds = all('org');
  if (!orgIds.length && CONFIG.BILLING.orgId) orgIds.push(CONFIG.BILLING.orgId);
  const orgs = [];
  if (orgIds.length) {
    section('customers, wallets and opening credit');
    for (const orgId of orgIds) {
      orgs.push(await ensureOrg(client, orgId, {
        name: val('org-name'),
        line1: val('address-line1', '1 Software Factory Road'),
        city: val('city', 'Bengaluru'),
        stateName: val('state-name', 'Karnataka'),
        postal: val('postal', '560001'),
        state: val('state', CONFIG.FLEXPRICE.supplierStateCode || '29'),
        initialCredits: Number(val('initial-credits', CONFIG.BILLING.initialCreditTokenCredits / 100)),
      }));
    }
  } else {
    section('customers');
    report('customer', '(none)', 'skipped', 'pass --org <id> or set FLEET_ORG_ID');
  }

  const failed = rows.filter((r) => r.outcome === 'failed');
  if (QUIET_JSON) {
    console.log(JSON.stringify({ dryRun: DRY, baseUrl, environmentId, meterIds, priceIds, orgs, rows, failed: failed.length }, null, 2));
  } else {
    console.log(`\n${rows.filter((r) => r.outcome === 'created').length} created, ${rows.filter((r) => r.outcome === 'existing').length} existing, ${failed.length} failed${DRY ? ' (dry run: nothing written)' : ''}`);
    if (failed.length) console.log(failed.map((f) => `  FAILED ${f.kind} ${f.name}: ${f.detail}`).join('\n'));
  }
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error(`\nprovision aborted: ${err.message}`);
  if (err.body) console.error(JSON.stringify(err.body).slice(0, 400));
  process.exitCode = 1;
});
