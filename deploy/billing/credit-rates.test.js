'use strict';

// The rate card is the author of every rupee-per-token price, so it has to agree with
// the remaining places a model name is authoritative: the in-cluster (GKE) LiteLLM
// catalog — the `agentgateway_models` allowlist of the substrate root, since the fleet
// deploy/litellm/config.yaml was removed (2026-12) — and the local dev gateway.
// Drift here is silent in both directions — a gateway model with no row gets priced from
// `defaults` (a wrong number that looks right), and a card row for a model nobody can
// call is a stale price an operator believes they are charging. So both are CI failures.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const YAML = require('yaml');

const rates = require('@software-factory/shared-core/billing/credit-rates');

const ROOT = path.resolve(__dirname, '..', '..');
const CARD_PATH = path.join(ROOT, 'deploy', 'billing', 'credit-rates.yaml');

const card = rates.loadCard({ file: CARD_PATH });

// The GKE in-cluster LiteLLM catalog, as the substrate root states it: the
// agentgateway allowlist example is the surviving name list for the gateway the
// billing reconciler now points at (var.litellm_url). The card rows themselves
// remain the pricing source of truth for kagent in-cluster model names.
const tfvars = fs.readFileSync(path.join(
  ROOT, 'deploy', 'gcp', 'terraform-substrate-gke', 'terraform.tfvars.example'), 'utf8');
const gatewayModels = [...(tfvars.match(/agentgateway_models = \[([\s\S]*?)\]/)[1]
  .matchAll(/"([^"]+)"/g))].map(([, name]) => name);

// fleet-local serves a different name set, and it is the one actually running in
// development: its own model_list, plus whatever the `openrouter/*` wildcard route is
// asked for. A gate over the platform config alone is what let live traffic price
// entirely from `defaults` while every test stayed green.
const localValues = YAML.parse(fs.readFileSync(
  path.join(ROOT, 'fleet-local', 'deploy', 'litellm', 'values-base.yaml'), 'utf8')).proxy_config;
const localModels = localValues.model_list.map((entry) => entry.model_name);

// Call names observed in FlexPrice via the wildcard route — legal requests that appear in
// no model_list. The `:free` and mock rows are explicit zeros because those calls genuinely
// cost nothing; pricing them from `defaults` would debit real credits for free traffic.
const wildcardModels = [
  'openrouter/anthropic/claude-sonnet-4',
  'openrouter/openai/gpt-4o-mini',
  'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  'openai/mock-gpt',
];

// The ONLY names that are allowed to cost nothing. A row outside this list that reads "0" is
// an unbilled route: the run appears on the cost page with zero spend and nothing ever warns,
// which is the mirror image of the free-mock-priced-at-claude bug below. Adding a name here is
// a statement that we pay nothing upstream for it.
//
// What this CANNOT check is the other direction — that a non-zero row still matches what the
// gateway is charging us. LiteLLM's cost map lives inside the pinned base image, not in this
// repo, so that comparison is `fleet-local/scripts/verify-e2e.sh` against `/model/info` on a
// running pod. The claude rows here are $3/$15-era list prices and the served map is now
// $2/$10, so a card row being non-zero is a floor on correctness, not a proof of it.
const freeRoutes = [
  'mock-gpt',
  'openai/mock-gpt',
  'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  'laya-decision',
];

test('the shipped card loads from the default path the loader computes', () => {
  assert.equal(rates.DEFAULT_CARD_PATH, CARD_PATH,
    'the Dockerfile COPY target, CREDIT_RATES_FILE and this default are one path');
  assert.equal(rates.rateCard({ file: CARD_PATH }).file, CARD_PATH);
});

// Names a caller can actually put in a request, across both gateway configs. A wildcard
// entry is a route pattern, not a priceable name, so it is not a card row.
const servedModels = [
  ...new Set([
    ...gatewayModels,
    ...localModels.filter((name) => !name.includes('*')),
    ...wildcardModels,
  ]),
];

test('every model the gateway can serve has its own price row', () => {
  const unpriced = servedModels.filter((name) => !card.models[name]);
  assert.deepEqual(unpriced, [], 'a gateway model with no row is priced from defaults — a guess');
});

test('the card prices nothing the gateway refuses to serve', () => {
  const stale = Object.keys(card.models).filter((name) => !servedModels.includes(name));
  assert.deepEqual(stale, [], 'a row for an uncallable model is a stale rate card');
});

test('every gateway model resolves by name, not by provider fallback', () => {
  for (const name of servedModels) {
    const price = rates.priceFor({ model: name }, { card });
    assert.equal(price.match, 'Card', `${name} must have an explicit row`);
    assert.ok(Number(price.input) >= 0 && Number(price.output) >= 0);
  }
});

test('the claude and gpt rows carry the numbers the provider table produced', () => {
  // The switch to a per-model INR card must not move an existing charge: these are the
  // old USD/1M list prices (claude 3 / 15, codex 2.5 / 10) at this card's own FX.
  const fx = Number(card.fx.usdToInr);
  for (const [family, usd] of [[/claude/, [3, 15]], [/gpt-/, [2.5, 10]]]) {
    for (const name of servedModels.filter((m) => family.test(m))) {
      const row = card.models[name];
      assert.equal(Number(row.input) / fx, usd[0], `${name} input rate`);
      assert.equal(Number(row.output) / fx, usd[1], `${name} output rate`);
    }
  }
});

test('the no-cost routes are priced at zero on purpose', () => {
  // These are the names the local stack actually serves. If they were ever left to
  // `defaults`, every mock round-trip in development would debit real credits, and a
  // `:free` upstream route would bill at the claude rate for a call we pay nothing for.
  // Iterated from `freeRoutes`, never a second copy of it: the list above is the one
  // place that states "we pay nothing for this", and a divergent literal here would
  // assert a claim the allowlist does not make.
  for (const name of freeRoutes) {
    const row = card.models[name];
    assert.ok(row, `${name} must have an explicit row, not fall through to defaults`);
    assert.equal(Number(row.input), 0, `${name} input rate`);
    assert.equal(Number(row.output), 0, `${name} output rate`);
    // Four zeros, not two. `flexprice_callback._card_is_free` calls a row explicitly free only when
    // every component is zero, so a cache rate added to a free route would reclassify its events out
    // of `ZeroSpend` — and a free route that priced cache tokens at all is a bug in the wrong direction.
    assert.equal(Number(row.cacheRead), 0, `${name} cache read rate`);
    assert.equal(Number(row.cacheWrite), 0, `${name} cache write rate`);
  }
});

// Workstream A (prompt caching) makes the cache components real traffic: the served BYOK rows now
// carry Anthropic breakpoints, so `prompt_tokens_details.cached_tokens` and
// `cache_creation_input_tokens` start arriving in usage on legs that previously only had input and
// output. The callback SUBTRACTS both from the priced input, which means a paid row with no cache
// rate does not bill those tokens at the input rate — it bills them at nothing. That failure is
// silent everywhere else: `verify-usage-gate.sh` sees a lower number and calls it a saving, the
// reconciler sees credits against credits, and no test goes red. So the ratio is asserted here, off
// the same list-price basis as the input rates above (claude $3/$15, gpt $2.50/$10 at this card's FX).
test('a paid row prices its cache legs, or a cached token is free', () => {
  const fx = Number(card.fx.usdToInr);
  const usd = (value) => Number(value) / fx;

  for (const name of servedModels.filter((m) => /claude/.test(m))) {
    const row = card.models[name];
    assert.equal(usd(row.cacheWrite), 3.75, `${name}: an Anthropic cache write is 1.25x the $3 input`);
    assert.equal(usd(row.cacheRead), 0.3, `${name}: an Anthropic cache read is 0.1x the $3 input`);
    assert.ok(Number(row.cacheRead) < Number(row.input), `${name}: a cache read must beat re-sending the prefix`);
  }

  // The OpenAI family caches automatically and charges nothing to write, so an absent
  // `cache_write_inr_per_mtok` is the answer (the loader normalizes it to "0"), not a gap. The read
  // is the $1.25 cached-input list price against the $2.50 the row already states.
  for (const name of servedModels.filter((m) => /gpt-/.test(m))) {
    const row = card.models[name];
    assert.equal(usd(row.cacheRead), 1.25, `${name}: a cached OpenAI input is half the $2.50 list`);
    assert.equal(Number(row.cacheWrite), 0, `${name}: the automatic cache has no write charge to price`);
  }

  // `defaults.model` is the claude row by construction ("mirror the most expensive priced family"),
  // and it is the one an unpriced router alias lands in — so it must carry the cache legs too, or the
  // fallback path gives away exactly the tokens workstream A created.
  const fallback = card.defaults.model;
  assert.equal(usd(fallback.cacheWrite), 3.75, 'defaults.model must not price a cache write at nothing');
  assert.equal(usd(fallback.cacheRead), 0.3, 'defaults.model must not price a cache read at nothing');
});

test('the offered packages are the offers, with the credit split the invoice will state', () => {
  const byId = Object.fromEntries(card.packages.map((p) => [p.id, p]));
  assert.deepEqual(
    {
      subtotalPaise: byId['credits-3500'].subtotalPaise,
      couponBps: byId['credits-3500'].couponBps,
      bonusTokenCredits: byId['credits-3500'].bonusTokenCredits,
      bonusValidDays: byId['credits-3500'].bonusValidDays,
      credits: byId['credits-3500'].credits,
    },
    { subtotalPaise: 200000, couponBps: 7500, bonusTokenCredits: 150000, bonusValidDays: 30, credits: 3500 },
  );
  assert.equal(byId['credits-10000'].couponBps, 15000, '₹4000 → 10,000 credits is a 150% bonus');
  assert.equal(byId['credits-10000'].bonusTokenCredits, 600000);
  assert.ok(card.packages.every((p) => p.enabled), 'the shipped card offers everything it lists');
  // 18% GST on the prepaid value only: the bonus is a grant, not a discount.
  assert.equal(rates.tokenCreditsFromTokens({ inputTokens: 1_000_000 }, card.models['claude-sonnet-5']),
    Number(card.models['claude-sonnet-5'].input) * 100,
    '1M input tokens cost exactly the card row, in token credits');
});

// Every image that can meter a run has to ship the card, and no Dockerfile in this repo
// copies anything else from deploy/. A missing COPY is the worst shape of failure here:
// the unit suites all pass because they read the card from the repo, and Cloud Run
// crash-loops the orchestrator on boot — or, if the boot gate were relaxed, prices every
// run from `defaults`. So the three paths that must agree are asserted to agree.
test('each image that meters a run bakes the card in, at the path its own ENV names', () => {
  const consumers = ['Dockerfile.billing', 'Dockerfile.orchestrator', 'Dockerfile.substrate-actor'];
  for (const name of consumers) {
    const dockerfile = fs.readFileSync(path.join(ROOT, 'deploy', 'gcp', name), 'utf8');
    const copy = /^COPY\s+deploy\/billing\/credit-rates\.yaml\s+(\S+)$/m.exec(dockerfile);
    assert.ok(copy, `${name} must COPY deploy/billing/credit-rates.yaml to a single target`);
    const inApp = path.relative(ROOT, CARD_PATH).split(path.sep).join('/');
    assert.equal(copy[1], `./${inApp}`, `${name}: COPY is relative to WORKDIR /app, like every other COPY here`);
    const declared = /^ENV\s+NODE_ENV=production[\s\S]*?CREDIT_RATES_FILE=(\S+)$/m.exec(dockerfile);
    assert.ok(declared, `${name}: the runtime ENV block must pin CREDIT_RATES_FILE, not rely on the default`);
    assert.equal(declared[1], `/app/${inApp}`,
      `${name}: that is the file the COPY just put there — and rates.DEFAULT_CARD_PATH under WORKDIR /app`);
    assert.equal(declared[1], path.resolve('/app', path.relative(ROOT, rates.DEFAULT_CARD_PATH)),
      `${name}: unset, the loader would look at this exact path`);
  }
});

test('the card says where its prices came from, or an editor cannot audit them', () => {
  const source = fs.readFileSync(CARD_PATH, 'utf8');
  assert.match(source, /FX is NOT on the cost path/);
  assert.match(source, /MONEY IS A STRING/);
  assert.match(source, /never reads this file/);
});

// Shipping the file is half of it: an image that never loads it discovers the absence as
// a run that priced to nothing, which reads as a cheap month rather than a broken deploy.
// `recordUsage` is deliberately fail-open, so the refusal has to happen at boot instead.
test('each metering process gates its own boot on the card', () => {
  for (const rel of [
    'services/billing/src/index.js',
    'services/orchestrator/src/index.js',
    'services/orchestrator/src/substrate-actor-entry.js',
  ]) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(source, /creditRates\.ensureLoaded\(\{ enabled: CONFIG\.FLEXPRICE\.enabled \}\)/,
      `${rel} must load the card before it serves, fatally when billing is on`);
  }
});
