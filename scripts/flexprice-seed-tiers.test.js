#!/usr/bin/env node
'use strict';

/**
 * scripts/flexprice-seed-tiers.js, against a stub FlexPrice that keeps what it is told.
 *
 * The point of this suite is that a disabled ladder stays a catalog entry. A tier is only inert
 * while nobody subscribes to it, so the shape of every POST is asserted here rather than assumed:
 * the `fleet_disabled` stamp that marks the row, the ARREAR/ADVANCE split that a real create is
 * refused without, and — because a tier is four plans rather than one — that a second run against
 * the same stack POSTs nothing at all. The stub is stateful so that last claim is tested by
 * running the script twice instead of by pre-seeding a response that flatters it.
 *
 * Like scripts/flexprice-provision.test.js, this spawns the script instead of requiring it: the
 * assertions are about the request log, and the ordering of a run is not readable from the source.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'flexprice-seed-tiers.js');
const PAYG_FILE = path.join(ROOT, 'fleet-local', 'deploy', 'flexprice', 'prices-plan.json');
const PLAN_NAMES = ['Software Factory Starter', 'Software Factory Standard', 'Software Factory Plus', 'Software Factory Max'];
const GRANT_NAMES = ['Base Credits', 'First Purchase Bonus', 'Renewal Bonus', '30-Day Check-in'];

/** A stack that has the two live meters, the live PAYG plan, and no tiers. */
function stubState(overrides = {}) {
  return {
    meters: [
      { id: 'meter_ai', name: 'ai-llm-token-credits', status: 'published' },
      { id: 'meter_compute', name: 'actor-compute-credits', status: 'published' },
    ],
    // The plan production actually bills on. It is seeded here so a run can be shown to leave it
    // alone: a tier ladder that repoints or edits the live plan is the one outcome this script
    // must never produce.
    plans: [{ id: 'plan_payg', name: 'Software Factory Usage - Payg', lookup_key: 'sf-usage-payg', metadata: {} }],
    prices: [],
    grants: [],
    costs: [],
    nextPlan: 1,
    nextPrice: 1,
    nextGrant: 1,
    ...overrides,
  };
}

function startStub(state) {
  const log = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch (_) { body = raw; }
      const url = new URL(req.url, 'http://flexprice.stub');
      const route = `${req.method} ${url.pathname}`;
      log.push({ method: req.method, path: url.pathname, search: url.search, route, body });
      const send = (status, payload) => {
        const text = JSON.stringify(payload);
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      };

      if (route === 'GET /health') return send(200, { status: 'OK' });
      if (route === 'GET /v1/meters') return send(200, { items: state.meters });
      if (route === 'GET /v1/plans') return send(200, { items: state.plans });
      if (route === 'POST /v1/plans') {
        const id = `plan_${state.nextPlan++}`;
        // Stored as the stack would report it: camelCase out, lookup_key included, so the next
        // run finds the row by the same field this run wrote it with.
        state.plans.push({ id, name: body.name, lookup_key: body.lookup_key, metadata: body.metadata });
        return send(201, { id });
      }
      if (req.method === 'PUT' && url.pathname.startsWith('/v1/plans/')) {
        const stored = state.plans.find((p) => `/v1/plans/${p.id}` === url.pathname);
        if (!stored) return send(404, { message: `stub: no plan at ${url.pathname}` });
        if (body.metadata) stored.metadata = body.metadata;
        return send(200, { id: stored.id });
      }
      if (route === 'GET /v1/prices') {
        const entityId = url.searchParams.get('entity_id');
        return send(200, { items: state.prices.filter((p) => p.entity_id === entityId) });
      }
      if (route === 'POST /v1/prices') {
        const id = `price_${state.nextPrice++}`;
        state.prices.push({ ...body, id });
        return send(201, { id });
      }
      if (req.method === 'GET' && /^\/v1\/plans\/[^/]+\/creditgrants$/.test(url.pathname)) {
        const planId = url.pathname.split('/')[3];
        return send(200, { items: state.grants.filter((g) => g.plan_id === planId) });
      }
      if (route === 'POST /v1/creditgrants') {
        const id = `grant_${state.nextGrant++}`;
        state.grants.push({ ...body, id });
        return send(201, { id });
      }
      if (route === 'GET /v1/costs') return send(200, { items: state.costs });
      if (route === 'POST /v1/costs') {
        const id = 'costsheet_1';
        state.costs.push({ ...body, id });
        return send(201, { id });
      }
      return send(501, { message: `stub: unhandled ${route}${body ? ` body=${JSON.stringify(body)}` : ''}` });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      log,
      // Callers pass a bare path; the log keys each row by "METHOD /path".
      posts: (route) => log.filter((row) => row.route === `POST ${route}`),
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

/** One seeding run: a throwaway .env, the stub as the base url, and the JSON summary on stdout. */
async function run(args, state = stubState(), extraEnv = {}) {
  const stub = await startStub(state);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flexprice-tiers-'));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'FLEXPRICE_API_KEY=stub-admin\n', { mode: 0o600 });
  try {
    const child = spawn(process.execPath, [SCRIPT, '--json', ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...extraEnv,
        FLEXPRICE_ENV_FILE: envFile,
        FLEXPRICE_BASE_URL: stub.baseUrl,
        FLEXPRICE_API_KEY: 'stub-admin',
        // Never inherited: a tier seed writes catalog rows only, and an ambient org id would
        // make this suite depend on the developer's shell.
        FLEET_ORG_ID: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const code = await new Promise((resolve) => { child.once('exit', resolve); });
    let summary = null;
    try { summary = JSON.parse(out); } catch (_) { summary = null; }
    return { out, err, code, ok: code === 0, summary, stub };
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const rowsOf = (payload, kind) => payload.summary.rows.filter((r) => r.kind === kind);

test('a dry run reads the catalog and issues no write at all', async () => {
  const r = await run(['--dry-run']);
  assert.equal(r.ok, true, r.err);
  assert.equal(r.summary.apply, false, 'the default is a dry run, and --dry-run says so out loud');
  // Nothing is created, and nothing is even looked up past the read-only halves: the ladder is
  // printed from the file, so a dry run costs the stack zero writes.
  assert.deepEqual(r.stub.log.filter((row) => row.method !== 'GET'), [], `a dry run wrote: ${JSON.stringify(r.stub.log.filter((row) => row.method !== 'GET'))}`);
  assert.equal(rowsOf(r, 'plan').length, 4, 'all four tiers are reported even when nothing is written');
  assert.ok(rowsOf(r, 'plan').every((row) => row.outcome === 'dry-run'));
  assert.ok(rowsOf(r, 'price').length >= 4, 'the price rows are printed too');
  assert.ok(rowsOf(r, 'grant').length >= 4, 'the grant rows are printed too');
  assert.ok(rowsOf(r, 'costsheet').every((row) => row.outcome === 'skipped'), 'costs need an explicit --apply-costs');
});

test('--apply creates the ladder in plan, price, grant order, with every disabled stamp set', async () => {
  const state = stubState();
  const r = await run(['--apply'], state);
  assert.equal(r.ok, true, r.err);

  const planPosts = r.stub.posts('/v1/plans');
  assert.equal(planPosts.length, 4, 'one POST per tier');
  assert.deepEqual(planPosts.map((p) => p.body.name), PLAN_NAMES, 'the tiers go in display order');
  for (const post of planPosts) {
    // POST /v1/plans accepts no status field, so the disabled state is a metadata stamp and the
    // absence of any subscriber. Both halves are asserted here: the stamp, and no binding route.
    assert.equal(post.body.metadata.fleet_disabled, 'true', `${post.body.name} must be stamped disabled`);
    // The API surface this run depends on: POST /v1/plans carries no status field, which is why
    // "disabled" here is a metadata stamp plus the absence of a subscriber rather than a flag.
    assert.deepEqual(Object.keys(post.body).sort(), ['description', 'display_order', 'lookup_key', 'metadata', 'name']);
    assert.ok(['sf-tier-starter', 'sf-tier-standard', 'sf-tier-plus', 'sf-tier-max'].includes(post.body.lookup_key));
    assert.ok(JSON.parse(post.body.metadata.fleet_tier_limits).concurrent_agents, 'the ladder rides along as plan metadata');
  }
  assert.equal(r.stub.log.filter((x) => /^(POST|PUT|DELETE) \/v1\/(subscriptions|customers|features|entitlements)/.test(x.route)).length, 0,
    'a tier that was subscribed to, or an entitlement that was invented, would make this billing');
  // The plan production bills on is a row in the same list this script reads, so it is asserted
  // untouched: no write against its id, and its metadata is still the empty object it started as.
  assert.equal(state.plans.length, 5, 'four tiers added, the PAYG plan still there');
  assert.equal(r.stub.log.filter((x) => x.method !== 'GET' && /\/v1\/(plans|prices)\/plan_payg/.test(x.path)).length, 0,
    'nothing was written against the live plan');
  assert.deepEqual(state.plans[0].metadata, {}, 'the live plan metadata is untouched');

  // One run, interleaved per tier: plan first, then its rows, because a price needs an entity_id.
  const order = r.stub.log.filter((x) => x.method === 'POST').map((x) => x.path);
  assert.deepEqual(order.slice(0, 4), ['/v1/plans', '/v1/prices', '/v1/prices', '/v1/prices'], JSON.stringify(order.slice(0, 4)));
  assert.deepEqual(order.slice(4, 8), ['/v1/creditgrants', '/v1/creditgrants', '/v1/creditgrants', '/v1/creditgrants'], JSON.stringify(order.slice(4, 8)));
  assert.equal(order.filter((x) => x === '/v1/plans').length, 4);
  assert.equal(order.filter((x) => x === '/v1/prices').length, 12, '3 price rows per tier: a FIXED fee and the two USAGE rows');
  assert.equal(order.filter((x) => x === '/v1/creditgrants').length, 16, '4 grants per tier');
  assert.equal(order.filter((x) => x === '/v1/costs').length, 0, 'costs stay behind --apply-costs');

  const pricePosts = r.stub.posts('/v1/prices');
  for (const tier of ['Starter', 'Standard', 'Plus', 'Max']) {
    const fee = pricePosts.find((p) => p.body.display_name === `Platform Fee (${tier})`);
    assert.equal(fee.body.type, 'FIXED', 'the monthly fee is a fixed line');
    assert.equal(fee.body.billing_model, 'FLAT_FEE');
    assert.equal(fee.body.invoice_cadence, 'ADVANCE', 'a subscription fee is billed up front');
    assert.equal(fee.body.currency, 'INR');
    const usage = pricePosts.filter((p) => p.body.type === 'USAGE' && p.body.entity_id === fee.body.entity_id);
    assert.equal(usage.length, 2, `${tier} must carry both overage rows`);
    for (const u of usage) {
      // USAGE on ADVANCE is refused 400 by the live service (flexprice-provision.js:366-367);
      // the PAYG rows this copies are ARREAR, and a tier that drifted would fail on create.
      assert.equal(u.body.invoice_cadence, 'ARREAR', `${u.body.display_name} is a USAGE row`);
      assert.equal(u.body.billing_model, 'PACKAGE');
      assert.deepEqual(u.body.transform_quantity, { divide_by: 1 }, 'per-unit pricing on a SUM meter');
      assert.equal(u.body.meter_name, undefined, 'meter_name is the file-local join key, never a wire field');
      assert.ok(u.body.meter_id, `${u.body.display_name} must be bound to a meter id`);
    }
  }

  const grantPosts = r.stub.posts('/v1/creditgrants');
  assert.equal(new Set(grantPosts.map((g) => g.body.plan_id)).size, 4, 'a grant hangs on its own plan');
  assert.ok(grantPosts.every((g) => g.body.scope === 'PLAN' && g.body.currency === 'INR' && g.body.conversion_rate === '1'));
  for (const suffix of GRANT_NAMES) {
    const matching = grantPosts.filter((g) => g.body.name.endsWith(suffix));
    assert.equal(matching.length, 4, `every tier gets a ${suffix}`);
    assert.equal(new Set(matching.map((g) => g.body.plan_id)).size, 4);
  }
  assert.deepEqual(rowsOf(r, 'plan').map((x) => x.outcome), ['created', 'created', 'created', 'created']);
  assert.equal(rowsOf(r, 'meter').every((x) => x.outcome === 'ok'), true);
});

test('an unmigrated stack aborts the run before it creates anything', async () => {
  const state = stubState({ meters: [{ id: 'meter_ai', name: 'ai-llm-token-credits', status: 'published' }] });
  const r = await run(['--apply'], state);
  assert.equal(r.ok, false, 'a tier whose overage row would dangle must not be seeded');
  assert.match(r.err, /meter\(s\) not published on this stack: actor-compute-credits/);
  assert.equal(r.stub.posts('/v1/plans').length, 0, 'nothing was written');
  assert.equal(r.stub.posts('/v1/prices').length, 0, 'no price can be bound to the missing meter');
});

test('the second run finds everything and POSTs nothing', async () => {
  const state = stubState();
  const first = await run(['--apply'], state);
  assert.equal(first.ok, true, first.err);
  const second = await run(['--apply'], state);
  assert.equal(second.ok, true, second.err);
  assert.deepEqual(second.stub.log.filter((x) => x.method === 'POST'), [], 'every row was found by lookup_key, name, or display_name');
  const outcomes = new Set(second.summary.rows.map((x) => x.outcome));
  assert.ok(outcomes.has('existing'), JSON.stringify(second.summary.rows));
  assert.equal(state.plans.length, 5, 'four tiers and the PAYG plan, with no duplicates');
  assert.equal(state.prices.length, 12, 'the run added no duplicate price rows');
  assert.equal(state.grants.length, 16, 'the run added no duplicate grants');
});

test('--enable reaches the create, and repairs a seeded tier with the full metadata map', async () => {
  // A fresh stack: the stamp is set on the POST, so one command is enough to seed a live tier.
  const fresh = stubState();
  const created = await run(['--apply', '--enable', 'starter'], fresh);
  assert.equal(created.ok, true, created.err);
  assert.deepEqual(created.stub.log.filter((x) => x.method === 'PUT'), [], 'nothing existed to repair');
  const stamp = (key) => fresh.plans.find((x) => x.lookup_key === key).metadata.fleet_disabled;
  assert.equal(stamp('sf-tier-starter'), 'false', 'the named tier is created enabled');
  assert.equal(stamp('sf-tier-standard'), 'true', 'the other three stay disabled');

  // A seeded stack: --enable is a repair, and a PUT replaces the whole map.
  const r = await run(['--apply', '--enable', 'starter'], fresh);
  assert.equal(r.ok, true, r.err);
  const puts = r.stub.log.filter((x) => x.method === 'PUT');
  assert.equal(puts.length, 1, 'exactly one plan was repaired: the one named');
  assert.match(puts[0].route, /^PUT \/v1\/plans\/plan_\d+$/);
  // A PUT replaces the map, so the tier numbers have to ride along or the row is left a bare name.
  assert.equal(puts[0].body.metadata.fleet_disabled, 'false');
  assert.equal(puts[0].body.metadata.fleet_tier, 'starter');
  assert.equal(puts[0].body.metadata.fleet_tier_monthly_inr, '999');
  assert.ok(puts[0].body.metadata.fleet_tier_limits);

  const bogus = await run(['--apply', '--enable', 'enterprise'], stubState());
  assert.equal(bogus.ok, false, 'a tier the catalog does not have is refused, not ignored');
  assert.match(bogus.err, /--enable names no tier/);
});

test('cost rows need --apply-costs and a rate the operator actually supplied', async () => {
  const state = stubState();
  const noCosts = await run(['--apply'], state);
  assert.equal(noCosts.ok, true, noCosts.err);
  assert.deepEqual(noCosts.stub.posts('/v1/costs'), [], 'the margin feed is opt-in, not a side effect of seeding tiers');

  const bare = await run(['--apply', '--apply-costs'], state);
  assert.equal(bare.ok, false, 'an absent COGS rate must abort, never default to a number');
  assert.match(bare.err, /needs a rupees-per-credit amount/);
  assert.deepEqual(bare.stub.posts('/v1/costs'), [], 'a partially-specified rate card writes nothing');

  const priced = await run([
    '--apply', '--apply-costs',
    '--cost-ai-inr-per-credit=0.40',
    '--cost-actor-compute-inr-per-credit=0.55',
  ], state);
  assert.equal(priced.ok, true, priced.err);
  const sheet = priced.stub.posts('/v1/costs');
  assert.equal(sheet.length, 1, 'one costsheet for the whole ladder');
  assert.equal(sheet[0].body.lookup_key, 'sf-cogs');
  const costPrices = priced.stub.posts('/v1/prices').filter((p) => p.body.entity_type === 'COSTSHEET');
  assert.equal(costPrices.length, 2, 'one cost row per meter');
  assert.deepEqual(costPrices.map((p) => p.body.amount), ['0.40', '0.55']);
  for (const p of costPrices) {
    assert.equal(p.body.entity_id, 'costsheet_1', 'a cost price hangs on the costsheet, never on a plan');
    assert.equal(p.body.type, 'USAGE', 'an input cost re-prices the metered quantity');
    assert.equal(p.body.invoice_cadence, 'ARREAR', 'a cost is unknown until the usage is known');
  }

  // The same amounts arrive from the environment, so a rate card can come from a secret store.
  const fromEnv = await run(['--apply', '--apply-costs'], stubState(), {
    FLEXPRICE_COST_AI_INR_PER_CREDIT: '0.40',
    FLEXPRICE_COST_ACTOR_COMPUTE_INR_PER_CREDIT: '0.55',
  });
  assert.equal(fromEnv.ok, true, fromEnv.err);
  assert.equal(fromEnv.stub.posts('/v1/prices').filter((p) => p.body.entity_type === 'COSTSHEET').length, 2);

  const again = await run([
    '--apply', '--apply-costs',
    '--cost-ai-inr-per-credit=0.40',
    '--cost-actor-compute-inr-per-credit=0.55',
  ], state);
  assert.equal(again.ok, true, again.err);
  assert.deepEqual(again.stub.posts('/v1/costs'), [], 'the costsheet is found by lookup_key on a re-run');
});

test('a mistyped flag aborts instead of silently seeding nothing', async () => {
  const r = await run(['--aapl']);
  assert.equal(r.ok, false);
  assert.match(r.err, /unknown flag\(s\) --aapl/);
});

test('--tiers selects one tier and leaves the rest of the catalog alone', async () => {
  const r = await run(['--apply', '--tiers=plus'], stubState());
  assert.equal(r.ok, true, r.err);
  assert.deepEqual(r.stub.posts('/v1/plans').map((p) => p.body.name), ['Software Factory Plus']);
  assert.equal(r.stub.posts('/v1/prices').length, 3);
  assert.equal(r.stub.posts('/v1/creditgrants').length, 4);
});

test('a tier bills overage at exactly the rate the live PAYG plan charges', () => {
  const { loadCatalog, usagePriceBody } = require(SCRIPT);
  const usage = JSON.parse(fs.readFileSync(PAYG_FILE, 'utf8')).prices.filter((p) => p.type === 'USAGE');
  assert.equal(usage.length, 2, 'the PAYG plan is the rate card a tier inherits');
  const { catalog } = loadCatalog(new Date());
  for (const live of usage) {
    const body = usagePriceBody(live, 'plan_x', 'meter_x', '2026-01-01T00:00:00.000Z');
    // Everything economic is copied, so a tier can never drift to a different overage rate; only
    // the entity it bills under, the meter it resolves to, and the window start are its own. The
    // PAYG file carries '<PLAN_ID>' placeholders for exactly those fields.
    const { entity_id: _e, entity_type: _t, meter_id: _m, start_date: _s, ...economic } = body;
    const { meter_name: _n, entity_id: _pe, entity_type: _pt, ...liveWithoutName } = live;
    assert.deepEqual(economic, liveWithoutName, `${live.display_name} drifted from the PAYG row`);
    assert.equal(body.start_date, '2026-01-01T00:00:00.000Z', 'a stale start would bill before the plan existed');
    assert.equal(body.entity_type, 'PLAN', 'a tier price binds to the plan, not to a subscription');
  }
  assert.equal(catalog.tiers.length, 4, 'the ladder has four rungs');
  assert.equal(catalog.tiers.every((t) => t.enabled === false), true, 'nothing here is enabled by default');
});
