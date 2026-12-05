#!/usr/bin/env node
'use strict';

// Phase 3 verification: usage → outbox → FlexPrice ingest → gate, against the LIVE
// stack.
//
// The unit suites stub the transport, so between them they can prove that a row is
// written, that a batch is sent, and that a mismatch is reported. What none of them
// can prove is the claim the whole phase rests on: that the number FlexPrice sums
// for a meter equals the number we computed for the run, at zero tolerance — because
// a 202 proves nothing (findings §3), an event naming no meter contributes nothing
// silently, and `value` is omitted when it is 0 (findings §12). This script reads the
// answers back out of the engine.
//
// It deliberately does NOT assert that the wallet balance falls. findings §2 measured
// that consumption does not debit at ingest: events accumulate into meter usage and
// the balance moves when an invoice finalizes. So the money-correct assertion is on
// the METER sum, and the credit balance is asserted NOT to have moved *by ingest* — the
// only thing allowed to move it is a windowed debit from `usage-debit-job.js`, which this
// script never runs for real (step 9 runs it `--validate` and then checks no `llm-usage:`
// transaction landed). A balance that falls on ingest alone means FlexPrice grew a second
// billing authority behind the meter, and every number in this file is then wrong.
// The other half of that
// expectation, that the real-time projection's `current_period_usage` would show the
// accrued amount, measured FALSE (§14): it answers "0" on every wallet in this
// stack, even one a manual debit drove to −2900, because it is anchored to the
// invoice cycle. Step 6 asserts that it is still zero and that the gate therefore
// carries no usage number at all.
//
// Nothing here reaches Cashfree or Razorpay, and no container is restarted: the ingest
// outage is a closed port, which produces the same connection-refused the api
// container produces when it is down. `--keep` leaves the temp store so the rows can
// be re-read.
//
// Usage:
//   npm run billing:usage:verify
//   npm run billing:usage:verify -- --keep
//   npm run billing:usage:verify -- --base-url=http://127.0.0.1:18080

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, 'deploy', 'flexprice', '.env');
const SEED_ENVIRONMENT_ID = '00000000-0000-0000-0000-000000000001';
const SUPPLIER_STATE = '24';
// Must be 24-prefixed: the boot check treats the state code and the GSTIN as one fact
// stated twice. A stack fixture, not the shipped supplier (27).
const SUPPLIER_GSTIN = '24AAMCM4148E1ZB';

// Funding is one of the card's offers, because that is the only thing a customer can
// buy: ₹2,000 collects ₹2,360 and credits 3,500 spendable credits (2,000 prepaid +
// 1,500 expiring bonus). Every balance check below compares against that number.
const PACKAGE_ID = 'credits-3500';
const PACKAGE_PRICE_INR = 2000;
const FUNDED_CREDITS = 3500;
const FUNDED_TOKEN_CREDITS = FUNDED_CREDITS * 100;

// The fixture, in the two units the money path actually speaks. Every expected figure
// is tokens × the card's claude rows (₹261 in / ₹1,305 out per 1M), so each one is a
// multiplication a human can check: 100k in + 20k out = ₹52.20 = 5,220 token credits.
// `costUsd` stays on the fixture for the opposite reason — it is PROVENANCE now, so
// run 3 deliberately reports a USD number that does not match its debit, and the
// assertions below prove the card's number is what reached the meter.
const RUNS = [
  { label: 'planner triage', provider: 'claude', costUsd: 0.10, inputTokens: 100000, outputTokens: 20000, expectTokenCredits: 5220 },
  { label: 'coder build', provider: 'claude', costUsd: 0.25, inputTokens: 250000, outputTokens: 50000, expectTokenCredits: 13050 },
  // 5k in + 500 out = ₹1.9575 = 195.75 token credits, so this run is also the proof
  // that a run rounds ONCE at the credit boundary rather than per component.
  { label: 'tiny run', provider: 'claude', costUsd: 0.005, inputTokens: 5000, outputTokens: 500, expectTokenCredits: 196 },
  // A BYOK run: recorded, worth money to the org, and charged nothing (usage.js sets
  // costTokenCredits 0 and the outbox queues no zero).
  { label: 'on the org’s own key', provider: 'claude', costUsd: 0.40, inputTokens: 400000, outputTokens: 80000, expectTokenCredits: 0, providerSource: 'customer' },
];
const EXPECTED_TOKEN_CREDITS = RUNS.reduce((sum, r) => sum + r.expectTokenCredits, 0); // 18,466 tc = ₹184.66

function parseEnvFile(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

const argv = process.argv.slice(2);
const flags = {
  keep: argv.includes('--keep'),
  baseUrl: (argv.find((a) => a.startsWith('--base-url=')) || '').split('=')[1] || '',
  gateOff: argv.includes('--gate-off-boot'),
};

const stack = parseEnvFile(ENV_FILE);
const ingestKey = process.env.FLEXPRICE_API_KEY_INGEST || stack.FLEXPRICE_API_KEY_INGEST || '';
const moneyKey = process.env.FLEXPRICE_API_KEY_MONEY || stack.FLEXPRICE_API_KEY_MONEY || '';
const baseUrl = flags.baseUrl || process.env.FLEXPRICE_BASE_URL || stack.FLEXPRICE_BASE_URL || 'http://127.0.0.1:18080';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  [${ok ? 'ok  ' : 'FAIL'}] ${name}${detail === undefined || detail === '' ? '' : ` — ${detail}`}`);
  return Boolean(ok);
}
function section(title) { console.log(`\n${title}`); }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One JSON request to the in-process app, with the context headers the gateway stamps. */
function request(port, method, urlPath, { body, orgId, admin = true } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: {
        ...(payload === undefined ? {} : {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        }),
        ...(orgId ? {
          'x-ai-fleet-billing-org-id': orgId,
          'x-ai-fleet-billing-user-id': `verify@${orgId}`,
          'x-ai-fleet-billing-org-role': admin ? 'ORG_ADMIN' : 'ORG_MEMBER',
        } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// Every FlexPrice read that can lag the write is polled rather than slept on once:
// ingest goes through Kafka and the clickhouse writer, so "eventually" is the contract.
async function until(read, want, { tries = 40, gapMs = 750 } = {}) {
  let last;
  for (let i = 0; i < tries; i += 1) {
    last = await read();
    if (String(last) === String(want)) return { value: last, attempts: i + 1 };
    await sleep(gapMs);
  }
  return { value: last, attempts: tries, timedOut: true };
}

/**
 * The one check that needs a second process: with every FLEXPRICE_* unset, does the
 * fleet boot and SAY that nothing is enforced? `CONFIG` is a require-time snapshot, so
 * in-process is not a clean environment — hence a child with a scrubbed env.
 */
function bootWithNoFlexprice() {
  return new Promise((resolve) => {
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (name.startsWith('FLEXPRICE_')) delete env[name];
    }
    // The point is the DEFAULT following the money source, so an operator's explicit
    // choice in the shell would be answering a different question.
    delete env.BILLING_GATE_POLICY;
    env.LOG_FORMAT = 'json';
    const child = spawn(process.execPath, [__filename, '--gate-off-boot'], {
      env, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('close', (code) => resolve({ code, out }));
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 30000);
  });
}

// The child half of the above: require the gate with no FlexPrice and print what boot
// would log. Nothing else runs, so no port is opened and no service is disturbed.
async function gateOffBootProbe() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-gate-off-'));
  process.env.NODE_ENV = 'test';
  process.env.STORE_BACKEND = 'file';
  process.env.SOFTWARE_FACTORY_DATA_DIR = dataDir;
  try {
    const gate = require(path.join(ROOT, 'packages/shared-core/src/billing/gate'));
    const policy = gate.reportBoot();
    const fund = await gate.ensureFundStatus('org-gate-off-probe');
    console.log(`PROBE policy=${policy} balanceTokenCredits=${String(fund.balanceTokenCredits)} `
      + `fundsAvailable=${fund.fundsAvailable} state=${fund.state} gatePolicy=${fund.gatePolicy}`);
    return 0;
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main() {
  if (flags.gateOff) {
    process.exitCode = await gateOffBootProbe();
    return;
  }
  if (!ingestKey || !moneyKey) {
    console.error(`no plane keys in ${ENV_FILE} — run npm run billing:flexprice:provision first`);
    process.exitCode = 1;
    return;
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-usage-verify-'));
  process.env.NODE_ENV = 'test';
  process.env.STORE_BACKEND = 'file';
  process.env.SOFTWARE_FACTORY_DATA_DIR = dataDir;
  process.env.FLEXPRICE_ENABLED = 'true';
  process.env.FLEXPRICE_BASE_URL = baseUrl;
  process.env.FLEXPRICE_ENVIRONMENT_ID = process.env.FLEXPRICE_ENVIRONMENT_ID || stack.FLEXPRICE_ENVIRONMENT_ID || SEED_ENVIRONMENT_ID;
  process.env.FLEXPRICE_API_KEY_INGEST = ingestKey;
  process.env.FLEXPRICE_API_KEY_MONEY = moneyKey;
  process.env.FLEXPRICE_SUPPLIER_STATE_CODE = SUPPLIER_STATE;
  process.env.FLEXPRICE_SUPPLIER_GSTIN = SUPPLIER_GSTIN;
  process.env.BILLING_ALLOW_MOCK_PAYMENTS = 'true';
  process.env.LOG_FORMAT = 'json';
  for (const name of ['CASHFREE_APP_ID', 'CASHFREE_SECRET_KEY', 'CASHFREE_ENV',
    'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_BASE_URL']) delete process.env[name];

  const { createApp } = require(path.join(ROOT, 'services/billing/src/app.js'));
  const store = require('@software-factory/shared-core/store');
  const flexpriceConfig = require('@software-factory/shared-core/billing/flexprice-config');
  const { createFlexpriceClient } = require('@software-factory/shared-core/billing/flexprice-client');
  const outbox = require('@software-factory/shared-core/billing/billing-outbox');
  const drain = require('@software-factory/shared-core/billing/outbox-drain');
  const gate = require('@software-factory/shared-core/billing/gate');
  const { recordUsage } = require('@software-factory/shared-core/billing/usage');
  const usageDebit = require(path.join(ROOT, 'services/billing/src/usage-debit-job.js'));
  const { FLEXPRICE } = flexpriceConfig;
  const client = createFlexpriceClient({ config: FLEXPRICE });

  const stamp = Date.now().toString(36);
  const orgId = `org-usage-verify-${stamp}`;
  const typoOrg = `org-usage-typo-${stamp}`;

  console.log('Software Factory — Phase 3 usage→outbox→gate, verified against the live FlexPrice stack');
  console.log(`  flexprice ${flexpriceConfig.describe(FLEXPRICE)}`);
  console.log(`  org        ${orgId}`);
  console.log(`  fixture    ${RUNS.length} runs, ${EXPECTED_TOKEN_CREDITS}tc hand-computed from the rate card`);
  console.log(`  store dir  ${dataDir}`);

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = (urlPath, body) => request(port, 'POST', urlPath, { body, orgId });
  const rowById = (id) => store.listBillingOutboxRows({}).find((row) => row.id === id) || { status: '(gone)' };

  try {
    section('boot');
    const boot = flexpriceConfig.validateForBoot(FLEXPRICE, flexpriceConfig.configMapKeyValues(ENV_FILE));
    check('validateForBoot accepts this config', boot.mode === 'enforced', `mode=${boot.mode}`);
    check('the gate boots enforced when FlexPrice is configured', gate.reportBoot() === 'enforced');
    const health = await client.getHealth().catch((err) => ({ error: err.message }));
    check('FlexPrice API answers /health', Boolean(health) && !health.error, JSON.stringify(health).slice(0, 120));
    const meterIds = await drain.resolveMeterIds(client);
    // The OUTBOX meter is what these steps deliver to; the credit number the cost page
    // reads is `ai-llm-token-credits` on `ai.usage`, written by the gateway callback. A
    // stack provisioned before that feed existed has the second name missing, and every
    // money read then resolves nothing — a healthy customer with an empty usage series,
    // which looks like a quiet month rather than a broken provision. So both are checked.
    check('the outbox meters and the live credit meter exist', [outbox.METERS.llmTokenCredits.meter,
      outbox.METERS.actorCompute.meter, outbox.METERS.deploymentMinutes.meter, outbox.AI_USAGE.meter]
      .every((name) => meterIds.has(name)),
    `${[...meterIds.keys()].join(',')} — missing ${outbox.AI_USAGE.meter}: run scripts/flexprice-provision.js`);

    // 1. Fund the org through the real spine, so there is a customer, a wallet and a
    //    known credit total. The ₹2,000 package's 3,500 credits (2,000 prepaid + 1,500
    //    bonus) is the denominator for everything below.
    section(`1. fund ${PACKAGE_ID} (₹${PACKAGE_PRICE_INR} → ${FUNDED_CREDITS} credits) through settle()`);
    const order = await call('/recharge/create-order', { packageId: PACKAGE_ID });
    check('create-order wrote an intent', order.status === 200 && Boolean(order.body?.orderId),
      `status=${order.status} ${order.text.slice(0, 160)}`);
    const settleRes = await call('/cashfree/verify-order', { orderId: order.body?.orderId });
    const intent = store.getRechargeIntent(order.body?.orderId) || {};
    const walletId = intent.flexprice_settlement?.walletId || '';
    check('settled into a wallet', settleRes.status === 200 && Boolean(walletId),
      `status=${settleRes.status} wallet=${walletId || '(none)'}`);
    const fundedCredits = await until(async () => Number((await client.walletRealTimeBalance(walletId)).realTimeCreditBalance), FUNDED_CREDITS);
    check(`wallet holds exactly ${FUNDED_CREDITS} credits`, fundedCredits.value === FUNDED_CREDITS,
      `real_time_credit_balance=${fundedCredits.value} after ${fundedCredits.attempts} reads`);

    // 2. The fixed event set, recorded through the one function a run calls.
    section('2. recordUsage → outbox rows (nothing on the network yet)');
    const occurredAt = new Date().toISOString();
    const records = RUNS.map((run) => recordUsage({
      orgId,
      projectId: `proj-${stamp}`,
      userId: `verify-user-${stamp}`,
      taskId: `task-${stamp}`,
      source: 'coder',
      runId: `run-${run.label.replace(/[^a-z0-9]/gi, '-')}-${stamp}`,
      providerSource: run.providerSource || 'managed',
    }, {
      usage: { inputTokens: run.inputTokens, outputTokens: run.outputTokens, totalTokens: run.inputTokens + run.outputTokens },
      costUsd: run.costUsd,
    }, { provider: run.provider, model: 'verify-fixture' }));
    check('every run produced a usage record', records.every((r) => r && r.id),
      `${records.filter(Boolean).length}/${RUNS.length}`);
    const pairs = RUNS.map((run, i) => ({ run, record: records[i] }));
    check('each run’s token credits equal the hand figure',
      pairs.every(({ run, record }) => record && record.costTokenCredits === run.expectTokenCredits),
      pairs.map(({ run, record }) => `${run.costUsd}USD→${record && record.costTokenCredits}tc(want ${run.expectTokenCredits})`).join(' '));
    check('the BYOK run charged nothing and kept its notional value',
      records[3].costTokenCredits === 0 && records[3].notionalCostTokenCredits === 20880,
      `costTokenCredits=${records[3].costTokenCredits} notional=${records[3].notionalCostTokenCredits}`);
    const rows = store.listBillingOutboxRows({ orgId });
    check('three outbox rows, the BYOK run queued nothing', rows.length === 3,
      `rows=${rows.length} statuses=${[...new Set(rows.map((r) => r.status))].join(',')}`);
    check('every row is pending and keyed ev:{org}:{run}:{meter}',
      rows.every((r) => r.status === 'pending' && r.idempotencyKey === `ev:${orgId}:${r.runId}:llm-token-credits`),
      rows.map((r) => r.idempotencyKey).join(' | '));
    const queuedTokenCredits = rows.reduce((sum, r) => sum + r.quantityTokenCredits, 0);
    check('the queued quantity is the hand total, no more and no less', queuedTokenCredits === EXPECTED_TOKEN_CREDITS,
      `${queuedTokenCredits}tc vs ${EXPECTED_TOKEN_CREDITS}tc`);
    // The first row is the 100k-in/20k-out run, and its SDK said $0.10. The meter gets
    // ₹52.20, so this payload is the live proof that a reported cost is provenance and
    // the card is the debit — the two numbers differing by 6x is the assertion working.
    const provProps = outbox.toEvent(rows[0]).properties;
    check('the event carries its provenance beside the one aggregated field',
      provProps.token_credits === 5220 && provProps.input_tokens === 100000 && provProps.output_tokens === 20000
      && provProps.provider_cost === '0.1' && provProps.provider_currency === 'USD'
      && provProps.fx_rate_to_inr === '87.00' && provProps.inr_cost === '52.20',
      JSON.stringify(provProps));
    check('no event reached FlexPrice while the outbox filled',
      Number((await meterRead(client, meterIds, orgId, occurredAt)).value) === 0,
      'the meter is still empty — recording a run never calls the network');

    // 3. The outage first, because that is the case the outbox exists for.
    section('3. ingest outage (a closed port, the same failure a stopped api container gives)');
    const dead = createFlexpriceClient({
      config: { ...FLEXPRICE, baseUrl: 'http://127.0.0.1:1' },
      fetchImpl: (url, init) => { throw new Error(`connect ECONNREFUSED ${url}`); },
    });
    const outcome = await drain.drainOnce({ client: dead, meterIds, now: new Date().toISOString() });
    check('the drain failed without throwing', outcome.stopped && !outcome.skipped, String(outcome.stopped).slice(0, 80));
    check('every row stayed pending, so nothing is believed delivered',
      outbox.counts().pending === 3 && outbox.counts().sent === 0,
      JSON.stringify(outbox.counts()));
    check('a failed attempt did not consume the retry ceiling',
      store.listBillingOutboxRows({ orgId }).every((r) => r.attempts === 1),
      `attempts=${store.listBillingOutboxRows({ orgId }).map((r) => r.attempts).join(',')}`);
    check('the runs themselves are untouched', store.listUsageRecords({ orgId }).length === 4,
      `records=${store.listUsageRecords({ orgId }).length}`);

    // 4. Now the real drain: deliver, then prove it by reading the meter back.
    section('4. drain to the live stack, with the meter read-back');
    const drained = await drain.drainOnce({ client, meterIds, now: new Date().toISOString() });
    check('all three rows delivered', drained.delivered === 3 && !drained.stopped,
      `delivered=${drained.delivered} batches=${drained.batches} stopped=${drained.stopped}`);
    check('delivery moved them to sent, which is all a 202 earns',
      outbox.counts().pending === 0 && (outbox.counts().sent + outbox.counts().verified) === 3,
      JSON.stringify(outbox.counts()));
    // The read-back is a query against ClickHouse, and ingest reaches it through
    // Kafka, so the proof normally lands on a LATER pass than the send. Counting the
    // passes is the operator-relevant number: it is how long a tenant's usage is
    // unaccounted for after FlexPrice has already said 202.
    let lastPass = drained;
    let passes = 1;
    while (passes < 12 && (outbox.counts().verified || 0) < 3) {
      await sleep(1500);
      passes += 1;
      lastPass = await drain.drainOnce({ client, meterIds, now: new Date().toISOString() });
    }
    check(`the read-back verified all three (after ${passes} pass${passes === 1 ? '' : 'es'})`,
      outbox.counts().verified === 3, `verified=${outbox.counts().verified} drift=${JSON.stringify(lastPass.drift)}`);
    check('nothing is left believed-but-unproved',
      outbox.counts().sent === 0 && outbox.counts().failed === 0, JSON.stringify(outbox.counts()));
    const meter = await until(async () => (await meterRead(client, meterIds, orgId, occurredAt)).value, EXPECTED_TOKEN_CREDITS);
    check(`the meter holds exactly ${EXPECTED_TOKEN_CREDITS}tc`, Number(meter.value) === EXPECTED_TOKEN_CREDITS,
      `value=${meter.value} after ${meter.attempts} reads`);

    // 5. A blind retry of the same batch is the operation that would double-bill if
    //    FlexPrice did not dedup first-wins on event_id (findings §3).
    section('5. a blind retry is safe');
    await client.eventsBulk(rows.map((row) => outbox.toEvent(row)));
    await client.eventsBulk(rows.map((row) => outbox.toEvent(row)));
    const afterRetry = await until(async () => (await meterRead(client, meterIds, orgId, occurredAt)).value, EXPECTED_TOKEN_CREDITS, { tries: 8 });
    check('two re-sends of the same event ids did not move the total',
      Number(afterRetry.value) === EXPECTED_TOKEN_CREDITS, `value=${afterRetry.value}`);

    // 6. What the gate sees. findings §2: usage does not debit at ingest, so the
    //    credit balance is expected NOT to have moved. The other half of that
    //    expectation — that the projection's `current_period_usage` would carry the
    //    accrued ₹184.66 — measured FALSE: it reads 0.00 for every wallet in this
    //    stack, including one that really has been debited, because it is anchored
    //    to the invoice cycle that Phase 5 creates. So the meter sum asserted above
    //    is the only usage authority, and the gate exposes no usage number at all.
    //    Both halves are checked here so the finding is embodied, not remembered.
    section('6. the gate reads the wallet, not the store');
    const projection = await client.walletRealTimeBalance(walletId);
    check('the wallet projection still reports no period usage',
      Number(projection.currentPeriodUsage || 0) === 0,
      `current_period_usage=${projection.currentPeriodUsage} with ${EXPECTED_TOKEN_CREDITS}tc metered`);
    const afterUsage = Number((await client.walletRealTimeBalance(walletId)).realTimeCreditBalance);
    check('the credit balance has NOT moved (ingest bills nothing; step 9 owns the debit path)', afterUsage === FUNDED_CREDITS,
      `real_time_credit_balance=${afterUsage}`);
    const fund = await gate.ensureFundStatus(orgId);
    check('the gate reports the wallet in token credits', fund.balanceTokenCredits === FUNDED_TOKEN_CREDITS && fund.state === 'available',
      `balanceTokenCredits=${fund.balanceTokenCredits} state=${fund.state} wallet=${fund.walletId}`);
    check('and reports money only — no usage figure a caller could read as accrued spend',
      !('currentPeriodUsageTokenCredits' in fund), `view keys=${Object.keys(fund).join(',')}`);
    const sync = gate.getOrgFundStatus(orgId);
    check('the synchronous accessor serves the cached view', Boolean(sync) && sync.balanceTokenCredits === FUNDED_TOKEN_CREDITS,
      sync ? `balanceTokenCredits=${sync.balanceTokenCredits} gatePolicy=${sync.gatePolicy}` : 'null — nothing was ever read');
    check('nothing in the store holds a balance any more',
      !Object.keys(store.getBillingAccount(orgId) || {}).includes('balanceTokenCredits'),
      `account keys=${Object.keys(store.getBillingAccount(orgId) || {}).join(',')}`);
    check('an unknown org is unknown, not zero',
      (await gate.ensureFundStatus(`org-never-provisioned-${stamp}`)).balanceTokenCredits === null);

    // 7. The silent-freeze case: an event_name that no meter aggregates. Delivered
    //    under a second org so its window stays alone, exactly as a bad build would
    //    do it — the row exists, the payload is wrong, the 202 says nothing.
    section('7. a typo’d event_name complains instead of freezing');
    const typoRow = outbox.enqueue({
      kind: 'llmTokenCredits', orgId: typoOrg, runId: `run-typo-${stamp}`, quantity: 700, occurredAt: new Date().toISOString(),
    });
    check('a row for the typo org queued', Boolean(typoRow) && typoRow.quantityTokenCredits === 700, typoRow && typoRow.idempotencyKey);
    const broken = { ...outbox.toEvent(typoRow), event_name: 'fleet.llm_cost_typo' };
    await client.eventsBulk([broken]);
    outbox.markSent(typoRow);
    const proof = await drain.verify({ client, meterIds, nowIso: new Date().toISOString() });
    check('the read-back reports the group as drift', proof.drift.length === 1
      && proof.drift[0].orgId === typoOrg && proof.drift[0].expected === 700 && proof.drift[0].observed === 0,
      JSON.stringify(proof.drift));
    check('the row stays sent — delivered, but never believed',
      rowById(typoRow.id).status === 'sent', `status=${rowById(typoRow.id).status}`);
    // Pretending the clock moved 31 minutes, because the alternative is an operator
    // waiting half an hour to learn that an alarm fires. The threshold is the drain's
    // own STALE_SENT_MS: six ticks, long enough that ingest lag has resolved itself.
    const stale = drain.staleSent(Date.now() + 31 * 60 * 1000, 30 * 60 * 1000);
    check('and is old enough to be the standing alarm', stale.length === 1, `stale rows=${stale.length}`);
    // Re-sending it correctly is the repair, and the loop has to close on its own.
    await client.eventsBulk([outbox.toEvent(rowById(typoRow.id))]);
    const repaired = await until(async () => (await meterRead(client, meterIds, typoOrg, typoRow.occurredAt)).value, 700);
    check('the correct event_name is aggregated', Number(repaired.value) === 700, `value=${repaired.value}`);
    let afterRepair;
    const repairProof = await until(async () => {
      afterRepair = await drain.drainOnce({ client, meterIds, now: new Date().toISOString() });
      return rowById(typoRow.id).status;
    }, 'verified');
    check('a subsequent pass verifies it and the drift clears',
      repairProof.value === 'verified' && !afterRepair.drift.length,
      `status=${repairProof.value} passes=${repairProof.attempts} drift=${JSON.stringify(afterRepair.drift)}`);

    section('8. a fleet with no FlexPrice at all');
    const off = await bootWithNoFlexprice();
    const offLine = off.out.split('\n').find((line) => line.includes('PROBE policy=')) || '';
    check('boot with every FLEXPRICE_* unset reports the gate as off',
      off.code === 0 && /policy=off/.test(offLine), offLine.trim() || `exit ${off.code}`);
    check('and says where the decision came from', /"policy":"off"/.test(off.out)
      && /flexprice_disabled|BILLING_GATE_POLICY=off/.test(off.out),
      (off.out.match(/billing_gate_policy.*/) || [''])[0].slice(0, 160));
    check('the unconfigured gate admits rather than blocking',
      /balanceTokenCredits=null fundsAvailable=true/.test(offLine), offLine.trim());

    // 9. The cutover evidence. Two channels can charge an org for the same tokens: the
    //    ₹83 `LLM Passthrough Cost (INR)` price (a per-`reported_cost` invoice line) and the
    //    per-window credit debit `usage-debit-job.js` posts. They are meant to be mutually
    //    exclusive, and the day one is enabled without the other being retired is the day
    //    every subscribed tenant pays twice — so the decision needs a number, not an intention.
    //    Nothing here moves money: the debit runs `--validate`, and the price scan is a read.
    section('9. only one LLM channel may carry money per period');
    const cursorIso = new Date(Date.parse(occurredAt) - 60_000).toISOString();
    const dry = await usageDebit.debitAccount(
      { id: orgId, flexprice: { ...(store.getBillingAccount(orgId) || {}).flexprice, walletId, usageDebitCursor: cursorIso } },
      {
        client,
        // The meter THIS fixture writes to is the outbox one; production money is drawn from
        // `ai-llm-token-credits` (existence asserted in boot above — the gateway callback owns
        // that feed, so this script cannot fabricate it). What is proven here is the
        // derivation: window read → parse → floor/carry, with no side effect.
        meterId: meterIds.get(outbox.METERS.llmTokenCredits.meter),
        nowMs: Date.now() + 10 * 60_000,
        enabled: true,
        dryRun: true,
        storeApi: store,
        gateApi: { invalidate: () => {} },
        logImpl: { warn: () => {}, error: () => {}, info: () => {} },
        lagMs: 0,
        maxWindowMs: 24 * 3600 * 1000,
      },
    );
    check('a dry-run debit derives the card figure from the meter sum',
      dry.status === 'validated' && dry.tokenCredits === EXPECTED_TOKEN_CREDITS,
      `status=${dry.status} tokenCredits=${dry.tokenCredits} of ${EXPECTED_TOKEN_CREDITS}`);
    check('as whole credits with the remainder carried, never rounded away',
      dry.credits === Math.floor(EXPECTED_TOKEN_CREDITS / 100) && dry.carryOutTokenCredits === EXPECTED_TOKEN_CREDITS % 100,
      `credits=${dry.credits} carry=${dry.carryOutTokenCredits}`);
    check('and committed nothing', (store.getBillingAccount(orgId).flexprice || {}).usageDebitCursor === cursorIso,
      `cursor=${(store.getBillingAccount(orgId).flexprice || {}).usageDebitCursor}`);

    const idemKeyOf = (row) => String((row && (row.idempotency_key || row.idempotencyKey)) || (row && row.metadata && row.metadata.idempotency_key) || '');
    const txns = (await client.walletTransactionsSearch({ id: walletId, type: 'debit', limit: 50 }).catch(() => ({ items: [] }))).items || [];
    const usageDebits = txns.filter((row) => idemKeyOf(row).startsWith('llm-usage:'));
    check('a shadow or dry pass left no usage debit on the wallet', usageDebits.length === 0,
      usageDebits.map((row) => idemKeyOf(row)).join(','));

    const retired = (price) => String((price.metadata || {}).fleet_retired || '').toLowerCase() === 'true';
    // Two shapes, measured live against this stack: `prices/search` comes back through the
    // SDK's camelCase models (`meterId`, `displayName`), while `GET /v1/meters` is a raw
    // route and stays snake_case (`event_name`). A filter spelled against the other one
    // matches nothing, and a check that matches nothing does not fail — it passes. So read
    // both spellings, and assert below that the scan actually saw the shadow line.
    const priceMeter = (price) => String(price.meterId || price.meter_id || '');
    const priceName = (price) => `${price.displayName || price.display_name || ''} ${price.lookupKey || price.lookup_key || ''}`;
    const billable = (price) => Number(price.amount) > 0 && !retired(price)
      && !/archived|inactive|draft/i.test(String(price.status || ''));
    const live = [];
    for (let offset = 0, guard = 0; offset < 5000; offset += 200) {
      const page = await client.searchPrices({ limit: 200, offset });
      const items = page.items || [];
      guard += 1;
      live.push(...items);
      if (items.length < 200 || guard > 40) break;
    }
    const creditMeterId = meterIds.get(outbox.AI_USAGE.meter);
    const onCreditMeter = live.filter((price) => priceMeter(price) === creditMeterId);
    check('the price scan can see the credit meter at all', onCreditMeter.length > 0,
      `${live.length} prices scanned, none on meter ${creditMeterId} — field shape changed, the checks below are blind`);

    // Every meter that sums the SAME `ai.usage` event is a potential second charge for the
    // same tokens, not just the ₹83 line. Measured on the local stack: seven legacy meters
    // aggregate `ai.usage` (the untagged input/output/passthrough trio plus the tag-filtered
    // MCP, Skill and Planning pair), so retiring the passthrough price alone leaves the credit
    // debit billing tokens that are still invoiced elsewhere.
    const meterRows = (await client.listMeters().catch(() => null));
    const meters = (meterRows && (meterRows.items || meterRows.data)) || [];
    const metersReadable = Array.isArray(meters) && meters.length > 0;
    check('the meter list is readable by this plane key', metersReadable,
      'listMeters failed, so the ai.usage double-charge scan is blind');
    const sameEvent = (m) => (m.eventName || m.event_name) === outbox.AI_USAGE.eventName
      && String(m.id) !== String(creditMeterId);
    const otherAiUsageMeters = new Set(meters.filter(sameEvent).map((m) => String(m.id)));
    const otherCarriers = live.filter((price) => otherAiUsageMeters.has(priceMeter(price)) && billable(price));

    // One money carrier, and it is the credit line. `gateway_spend_credits` is the audit copy of
    // what the gateway accrued for the same run (credits, at 1/100 the unit of `token_credits`)
    // and `reported_cost` was the USD figure before markup pricing: a meter over either one is a
    // second charge for tokens the credit meter already priced.
    const aggField = (m) => String((m.aggregation && (m.aggregation.field || m.aggregation.Field)) || '');
    const meterLabel = (m) => `${m.name || m.displayName || '(unnamed)'}#${m.id}`;
    const creditCarriers = meters.filter((m) => (m.eventName || m.event_name) === outbox.AI_USAGE.eventName
      && aggField(m) === outbox.AI_USAGE.field);
    check('exactly one meter sums the billable field',
      creditCarriers.length === 1 && String(creditCarriers[0].id) === String(creditMeterId),
      `${creditCarriers.map(meterLabel).join(',') || 'none'} sum ${outbox.AI_USAGE.field} on ${outbox.AI_USAGE.eventName}`);
    const auditCarriers = meters.filter((m) => ['gateway_spend_credits', 'reported_cost'].includes(aggField(m)));
    check('no meter prices an audit field', auditCarriers.length === 0,
      auditCarriers.map((m) => `${meterLabel(m)} → ${aggField(m)}`).join(',') || 'none');

    const passthrough = live.filter((price) => /passthrough/i.test(priceName(price)) && billable(price));
    const creditLine = onCreditMeter.filter(billable);
    check('the credit line is still the shadow price it was provisioned as', creditLine.length === 0,
      `${creditLine.map((p) => `${priceName(p).trim()}=${p.amount}`).join(',')} — non-zero means the debit line is live`);
    // The invariant: the rupee lines and the credit debit are two ways of charging for one
    // thing. A stack may have the legacy ai.usage prices live, or the credit debit, never both.
    const debitOn = ['1', 'true', 'yes', 'on'].includes(String(process.env.USAGE_DEBIT_ENABLED || '').toLowerCase());
    const creditLive = creditLine.length > 0 || debitOn;
    check('at most one LLM channel carries money',
      !(creditLive && (passthrough.length || otherCarriers.length)),
      `passthrough=${passthrough.map((p) => `${priceName(p).trim()} ₹${p.amount}`).join(',') || 'none'} `
      + `other ai.usage prices=${otherCarriers.map((p) => `${priceName(p).trim()} ₹${p.amount}`).join(',') || 'none'} `
      + `credit line=${creditLine.map((p) => `${priceName(p).trim()}=${p.amount}`).join(',') || '₹0 (shadow)'} `
      + `USAGE_DEBIT_ENABLED=${process.env.USAGE_DEBIT_ENABLED || '(unset)'}`);
    console.log(`  note: ${passthrough.length ? 'the ₹ passthrough line is live' : 'no passthrough line on this stack'};`
      + ` ${otherCarriers.length} other priced meter(s) also sum ${outbox.AI_USAGE.eventName}`
      + ` [${[...new Set(otherCarriers.map((p) => priceName(p).trim()))].join(', ') || 'none'}].`
      + ' docs/BILLING_FLEXPRICE.md §12 lists what must be retired with the credit debit.');

    section('summary');
    for (const r of results) if (!r.ok) console.log(`  FAIL ${r.name} — ${r.detail}`);
    const failed = results.filter((r) => !r.ok).length;
    console.log(`  ${results.length - failed}/${results.length} checks passed`);
    console.log(`  org ${orgId} · wallet ${walletId || '(none)'} · meter ${meterIds.get('llm-token-credits') || '(none)'}`);
    console.log(`  re-read: node scripts/flexprice-inspect.js balance ${walletId || '<wallet>'}`);
    console.log(`           node scripts/flexprice-inspect.js usage --meter ${meterIds.get('llm-token-credits') || '<meter>'} --customer ${orgId} --hours 1`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (!flags.keep) fs.rmSync(dataDir, { recursive: true, force: true });
    else console.log(`\n  kept ${dataDir}`);
  }
}

/** The meter sum FlexPrice computed for one org, or 0 when the route omits `value`. */
async function meterRead(client, meterIds, orgId, fromIso) {
  const end = new Date(Date.now() + 60_000).toISOString();
  const out = await client.eventsUsageMeter({
    meterId: meterIds.get('llm-token-credits'),
    externalCustomerId: orgId,
    startTime: fromIso,
    endTime: end,
  });
  const value = Number(out && out.value !== undefined ? out.value : 0);
  const rows = out && out.results ? out.results : undefined;
  return { value, raw: rows === undefined ? out : rows };
}

main().catch((err) => {
  console.error(`\nusage verify crashed: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 1;
});
