'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { AI_USAGE } = require('@software-factory/shared-core/billing/billing-outbox');
const job = require('./usage-debit-job');

const ORG = '482f3225-0000-4000-8000-000000000000';
const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

/** An account whose last window closed `agoMs` before NOW, with an optional carry. */
function account(over = {}) {
  return {
    id: ORG,
    flexprice: {
      customerId: 'cust_1',
      walletId: 'wal_1',
      conversionRate: 1,
      usageDebitCursor: new Date(NOW - 2 * HOUR).toISOString(),
      ...over,
    },
  };
}

/**
 * A FlexPrice that records what it was asked for. `value` is the meter SUM; `fail`
 * raises (an `err.status` is what the money paths branch on, so a 409 is built that way).
 */
function fakeClient({ value = 5220, raw, fail = null, meterName = AI_USAGE.meter } = {}) {
  const calls = { usage: [], debit: [], meters: 0 };
  return {
    calls,
    listMeters: async () => {
      calls.meters += 1;
      return { items: [{ id: 'meter_credits', name: meterName }, { id: 'meter_actor', name: 'actor-compute' }] };
    },
    eventsUsageMeter: async (query) => {
      calls.usage.push(query);
      if (fail && fail.stage === 'usage') throw fail.error();
      // `raw` is a payload the parser cannot read; an omitted `value` is NOT one — FlexPrice
      // answers a window with no events as `{}`, and that is a true zero, not an outage.
      if (raw !== undefined) return raw;
      return value === null ? {} : { value };
    },
    debitWallet: async (walletId, body) => {
      calls.debit.push({ walletId, ...body });
      if (fail && fail.stage === 'debit') throw fail.error();
      return { id: 'txn_1', alreadyExists: Boolean(fail && fail.alreadyExists) };
    },
  };
}

function fakeStore(accts = [account()]) {
  const rows = accts.map((a) => ({ ...a, flexprice: { ...a.flexprice } }));
  const patches = [];
  return {
    patches,
    listBillingAccounts: () => rows,
    upsertBillingAccount: (orgId, patch) => {
      patches.push({ orgId, patch });
      const row = rows.find((r) => r.id === orgId);
      Object.assign(row, patch, { id: orgId });
      return row;
    },
  };
}

function run(options = {}) {
  const invalidations = [];
  const marks = [];
  const logs = [];
  const storeApi = options.storeApi || fakeStore();
  const client = options.client || fakeClient();
  const orgStatusApi = options.orgStatusApi || {
    BILLING_STATUS: { active: 'active', defunct: 'defunct' },
    setBillingStatus: async (orgId, status) => {
      marks.push({ orgId, status });
      if (options.markFails) throw new Error('org service is down');
      return { org_id: orgId, billing_status: status, billing_status_at: '2026-12-04T12:00:00Z', changed: true };
    },
  };
  const deps = {
    client,
    storeApi,
    gateApi: { invalidate: (orgId) => invalidations.push(orgId) },
    orgStatusApi,
    logImpl: {
      warn: (event, fields) => logs.push({ level: 'warn', event, ...fields }),
      error: (event, fields) => logs.push({ level: 'error', event, ...fields }),
      info: (event, fields) => logs.push({ level: 'info', event, ...fields }),
    },
    nowMs: NOW,
    enabled: options.enabled ?? true,
    dryRun: options.dryRun ?? false,
    meterId: 'meter_credits',
    lagMs: options.lagMs ?? job.DEFAULT_LAG_MS,
    maxWindowMs: options.maxWindowMs ?? job.DEFAULT_MAX_WINDOW_MS,
  };
  return { deps, invalidations, marks, logs, storeApi, client };
}

test('windowFor reads (cursor, now - lag] and never a future or empty window', () => {
  const cursor = new Date(NOW - HOUR).toISOString();
  assert.deepEqual(job.windowFor({ cursorIso: cursor, nowMs: NOW, lagMs: 5 * 60 * 1000, maxWindowMs: 24 * HOUR }),
    { startIso: cursor, endIso: new Date(NOW - 5 * 60 * 1000).toISOString(), truncated: false });
  // The lag has not elapsed since the last window closed: nothing is readable yet.
  assert.equal(job.windowFor({ cursorIso: new Date(NOW - 60 * 1000).toISOString(), nowMs: NOW, lagMs: 5 * 60 * 1000 }), null);
  assert.equal(job.windowFor({ cursorIso: null, nowMs: NOW, lagMs: 0 }), null, 'a first run has no window to bill');
});

test('a window longer than the cap is walked in bounded steps and says so', () => {
  const span = job.windowFor({
    cursorIso: new Date(NOW - 30 * 24 * HOUR).toISOString(),
    nowMs: NOW,
    lagMs: 0,
    maxWindowMs: 7 * 24 * HOUR,
  });
  assert.equal(span.truncated, true);
  assert.equal(Date.parse(span.endIso) - Date.parse(span.startIso), 7 * 24 * HOUR);
});

test('a meter SUM is debited as whole credits and the remainder is carried', async () => {
  const { deps, client, storeApi, invalidations } = run({ client: fakeClient({ value: 12_345 }) });
  const result = await job.debitAccount(account(), deps);
  assert.equal(result.status, 'debited');
  assert.equal(result.credits, 123, '12,345 token credits is 123 credits and 45 left over');
  assert.equal(result.carryOutTokenCredits, 45);
  assert.equal(client.calls.debit[0].credits, '123');
  assert.equal(client.calls.debit[0].walletId, 'wal_1');
  assert.deepEqual(invalidations, [ORG], 'a debit that does not invalidate the gate is a free run');
  const committed = storeApi.patches[0].patch.flexprice;
  assert.equal(committed.usageDebitCarryTokenCredits, 45);
  assert.equal(committed.walletId, 'wal_1', 'the whole flexprice subdoc is written back, not a partial patch');
  assert.equal(committed.customerId, 'cust_1');
});

test('the carry is added to the next window so sub-credit usage is never refunded', async () => {
  const first = run({ client: fakeClient({ value: 60 }) });
  const a = account();
  const r1 = await job.debitAccount(a, first.deps);
  assert.equal(r1.status, 'below_one_credit');
  assert.equal(first.client.calls.debit.length, 0, 'a sub-credit window must not post a zero debit');

  a.flexprice = first.storeApi.patches[0].patch.flexprice;
  const second = run({ client: fakeClient({ value: 50 }), lagMs: 0 });
  const r2 = await job.debitAccount(a, second.deps);
  assert.equal(r2.status, 'debited', '60 + 50 token credits is one credit once carried');
  assert.equal(r2.credits, 1);
  assert.equal(r2.carryOutTokenCredits, 10);
});

test('the idempotency key is the window, so a replayed tick cannot debit twice', async () => {
  const { deps, client } = run();
  await job.debitAccount(account(), deps);
  const key = client.calls.debit[0].idempotencyKey;
  assert.match(key, new RegExp(`^llm-usage:${ORG}:`));
  const { startIso, endIso } = job.windowFor({
    cursorIso: account().flexprice.usageDebitCursor, nowMs: NOW, lagMs: job.DEFAULT_LAG_MS,
  });
  assert.equal(key, job.debitKey({ orgId: ORG, startIso, endIso }));

  // A tick that dies after the debit (cursor never committed) replays the SAME key, and
  // FlexPrice's first-wins dedup is what makes that safe rather than a second charge.
  const replay = run({ client: fakeClient({ value: 5220, fail: { alreadyExists: true } }) });
  const again = await job.debitAccount(account(), replay.deps);
  assert.equal(again.status, 'already_debited');
  assert.equal(replay.client.calls.debit[0].idempotencyKey, key);
});

test('an unreadable meter skips the tick without advancing the cursor', async () => {
  const { deps, logs, storeApi, client } = run({ client: fakeClient({ raw: 'flexprice returned a non-JSON body' }) });
  const result = await job.debitAccount(account(), deps);
  assert.equal(result.status, 'usage_unreadable');
  assert.equal(client.calls.debit.length, 0);
  assert.deepEqual(storeApi.patches, [], 'advancing past an unreadable window converts an outage into a discount');

  // The shape that IS readable-and-empty must advance, or a quiet org never closes a window.
  const empty = run({ client: fakeClient({ value: null }) });
  const quiet = await job.debitAccount(account(), empty.deps);
  assert.equal(quiet.status, 'no_usage');
  assert.equal(empty.storeApi.patches.length, 1);

  const throwing = run({
    client: fakeClient({ fail: { stage: 'usage', error: () => Object.assign(new Error('flexprice 503'), { status: 503 }) } }),
  });
  await assert.rejects(() => job.debitAccount(account(), throwing.deps), /503/);
});

test('a 409 keeps the whole window owing and still closes it', async () => {
  const insufficient = Object.assign(new Error('flexprice POST wallets/{id}/debit -> 409 insufficient_balance'),
    { status: 409, code: 'insufficient_balance' });
  const { deps, logs, storeApi, invalidations, marks } = run({ client: fakeClient({ fail: { stage: 'debit', error: () => insufficient } }) });
  const result = await job.debitAccount(account(), deps);
  assert.equal(result.status, 'overdrawn');
  assert.equal(result.carryOutTokenCredits, 5220, 'the debit was refused, so all of it is still owed');
  assert.equal(logs.filter((l) => l.event === 'usage_debit_overdrawn').length, 1);
  assert.equal(storeApi.patches[0].patch.flexprice.usageDebitCarryTokenCredits, 5220);
  assert.equal(storeApi.patches[0].patch.flexprice.usageDebitCursor, result.window.end);
  assert.deepEqual(invalidations, [], 'nothing moved, so the gate has nothing to re-read');
  // The FlexPrice hook the org row is marked by: a refused debit is the conclusion that
  // has to outlive the outage, not just a line in this job's stdout.
  assert.equal(result.billingStatusMarked, true);
  assert.deepEqual(marks, [{ orgId: ORG, status: 'defunct' }]);
  const marked = logs.find((l) => l.event === 'org_billing_status_marked');
  assert.equal(marked.changed, true, 'the transition the org service reports, not a local clock');
  assert.ok(marked.billingStatusAt);
});

test('a mark that cannot be written fails the tick for nothing, and says so loudly', async () => {
  // The wallet already holds the truth (the debit was refused) and the cursor already
  // advanced, so the tick still reports `overdrawn`. What is lost is the state that
  // survives an outage, and that is an error line rather than a warn.
  const insufficient = Object.assign(new Error('insufficient_balance'), { status: 409 });
  const { deps, logs, marks } = run({
    markFails: true,
    client: fakeClient({ fail: { stage: 'debit', error: () => insufficient } }),
  });
  const result = await job.debitAccount(account(), deps);
  assert.equal(result.status, 'overdrawn');
  assert.equal(result.billingStatusMarked, false);
  assert.equal(marks.length, 1, 'one attempt, then the finding is logged');
  assert.equal(logs.filter((l) => l.event === 'org_billing_status_mark_failed' && l.level === 'error').length, 1);
});

test('nothing marks a defunct org but a refused debit', async () => {
  // The three other endings must not write the flag: a shadow tick has moved no money, a
  // dry run writes nothing at all, and a successful debit that leaves a positive balance
  // is the opposite of the conclusion.
  for (const options of [{ enabled: false }, { dryRun: true }]) {
    const { deps, marks } = run(options);
    await job.debitAccount(account(), deps);
    assert.deepEqual(marks, [], `${JSON.stringify(options)} must not touch the org row`);
  }
  const paid = run({});
  const ok = await job.debitAccount(account(), paid.deps);
  assert.equal(ok.status, 'debited');
  assert.deepEqual(paid.marks, [], 'a debit that landed is not credit exhaustion');
  assert.deepEqual(paid.invalidations, [ORG], 'but the balance moved, so the gate must re-read');
});

test('a non-409 debit failure throws so the cursor stays put', async () => {
  const boom = Object.assign(new Error('flexprice POST wallets/{id}/debit -> 500'), { status: 500 });
  const { deps, storeApi } = run({ client: fakeClient({ fail: { stage: 'debit', error: () => boom } }) });
  await assert.rejects(() => job.debitAccount(account(), deps), /500/);
  assert.deepEqual(storeApi.patches, [], 'the same window is retried, not written off');
});

test('shadow mode logs the debit it would have made and never calls the wallet', async () => {
  const { deps, logs, client, storeApi } = run({ enabled: false });
  const result = await job.debitAccount(account(), deps);
  assert.equal(result.status, 'shadowed');
  assert.equal(result.credits, 52);
  assert.deepEqual(client.calls.debit, []);
  const shadow = logs.find((l) => l.event === 'usage_debit_shadow');
  assert.equal(shadow.credits, 52);
  assert.equal(shadow.idempotencyKey, `llm-usage:${ORG}:${result.window.start}--${result.window.end}`);
  assert.equal(storeApi.patches.length, 1, 'shadow windows still advance the clock so enabling the job cannot bill the past twice');
});

test('a dry run makes no money call and writes nothing at all', async () => {
  const { deps, logs, client, storeApi } = run({ dryRun: true });
  const result = await job.debitAccount(account(), deps);
  assert.equal(result.status, 'validated');
  assert.equal(result.credits, 52, 'the number is still reported, which is the point of the mode');
  assert.deepEqual(client.calls.debit, [], 'dry run means no money call');
  assert.deepEqual(storeApi.patches, [], 'and no cursor commit, so the real run reads the same window');
  assert.equal(logs.filter((l) => l.event === 'usage_debit_dry_run').length, 1);
});

test('an org without a wallet, or on a different conversion rate, is skipped', async () => {
  const noWallet = run();
  assert.equal((await job.debitAccount(account({ walletId: '' }), noWallet.deps)).status, 'wallet_unresolved');
  assert.deepEqual(noWallet.client.calls.usage, [], 'no wallet means no read either');

  const otherRate = run();
  assert.equal((await job.debitAccount(account({ conversionRate: 100 }), otherRate.deps)).status, 'conversion_rate_mismatch');

  const legacy = run();
  assert.equal((await job.debitAccount({ id: 'not-a-uuid' }, legacy.deps)).status, 'wallet_unresolved');
});

test('a first tick seeds the cursor and bills nothing', async () => {
  const { deps, client, storeApi } = run();
  const fresh = { id: ORG, flexprice: { walletId: 'wal_1', customerId: 'cust_1' } };
  const result = await job.debitAccount(fresh, deps);
  assert.equal(result.status, 'cursor_seeded');
  assert.deepEqual(client.calls.usage, [], 'retro-billing the whole history is the double charge the shadow default exists to prevent');
  assert.deepEqual(client.calls.debit, []);
  assert.equal(Date.parse(storeApi.patches[0].patch.flexprice.usageDebitCursor), NOW - job.DEFAULT_LAG_MS);
});

test('the credit meter is resolved by name and an absent meter stops the tick', async () => {
  const client = fakeClient();
  assert.equal(await job.resolveCreditMeter(client), 'meter_credits');
  await assert.rejects(() => job.resolveCreditMeter(fakeClient({ meterName: 'something-else' })),
    new RegExp(AI_USAGE.meter));
});

test('with FlexPrice switched off the tick reports the reason and touches nothing', async () => {
  const lines = [];
  const summary = await job.main({
    env: { USAGE_DEBIT_ENABLED: 'true' },
    argv: [],
    now: new Date(NOW),
    // No `deps.client`: this is the deployed shape, where the client comes from the config.
    deps: { flexpriceConfig: { enabled: false }, storeApi: fakeStore(), gateApi: { invalidate: () => {} } },
    initStoreImpl: async () => { throw new Error('store must not be opened for a tick that will not run'); },
    logImpl: { warn: () => {}, error: () => {}, info: () => {} },
    write: (line) => lines.push(line),
  });
  assert.equal(summary.reason, 'flexprice_disabled');
  assert.equal(summary.debited, 0);
  assert.equal(JSON.parse(lines[0]).reason, 'flexprice_disabled');
});

test('main runs one bounded pass per account and never lets one org end the tick', async () => {
  const second = { id: '9a8b7c6d-0000-4000-8000-000000000000', flexprice: { walletId: 'wal_2', usageDebitCursor: new Date(NOW - HOUR).toISOString() } };
  const storeApi = fakeStore([account(), second]);
  const client = fakeClient({ value: 5220 });
  const lines = [];
  const summary = await job.main({
    env: { USAGE_DEBIT_ENABLED: 'true', USAGE_DEBIT_LAG_MS: '0' },
    argv: [],
    now: new Date(NOW),
    initStoreImpl: async () => {},
    deps: { client, storeApi, gateApi: { invalidate: () => {} } },
    logImpl: { warn: () => {}, error: () => {}, info: () => {} },
    write: (line) => lines.push(line),
  });
  assert.equal(summary.debited, 2);
  assert.equal(summary.debitCredits, 104, '52 credits each, and the shared plane org is not billed');
  assert.equal(JSON.parse(lines[0]).enabled, true);
  assert.equal(client.calls.meters, 1, 'the meter list is read once per tick, not per org');
});
