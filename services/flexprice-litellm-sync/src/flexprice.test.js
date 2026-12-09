'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('./config');
const flexprice = require('./flexprice');

const ORG = '6f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6071';
const API = 'http://flexprice-api.fleet-system.svc.cluster.local:8080';

function config(overrides = {}) {
  return loadConfig({
    FLEXPRICE_API_URL: API,
    FLEXPRICE_API_KEY: 'fp-secret-value',
    FLEET_DATABASE_URL: 'postgres://x/fleet_control',
    ...overrides,
  });
}

function stub(t, handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), path: new URL(String(url)).pathname, opts });
    return handler(new URL(String(url)), opts);
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, async text() { return JSON.stringify(body); } };
}

function wallet(overrides = {}) {
  return { id: 'wal_1', customer_id: 'cust_1', currency: 'INR', wallet_type: 'PRE_PAID', ...overrides };
}

// The state names are gate.js's (packages/shared-core/src/billing/gate.js:39-44) and the guardrail's
// _STATES. Two gates reading one wallet may disagree about timing; they may not disagree about
// meaning, or an org is `exhausted` to the proxy and `available` to the block.
test('the vocabulary is gate.js, spelled identically', () => {
  assert.deepEqual({ ...flexprice.STATE }, {
    available: 'available', exhausted: 'exhausted', negative: 'negative', unknown: 'unknown',
  });
});

test('the api key header is sent and the environment header only when configured', async (t) => {
  const calls = stub(t, async () => reply(200, { items: [] }));
  await flexprice.findCustomer(config(), ORG);
  assert.equal(calls[0].opts.headers['x-api-key'], 'fp-secret-value');
  assert.equal('X-Environment-ID' in calls[0].opts.headers, false);
  await flexprice.findCustomer(config({ FLEXPRICE_ENVIRONMENT_ID: 'env_1' }), ORG);
  assert.equal(calls[1].opts.headers['X-Environment-ID'], 'env_1');
});

// The org uuid IS the external customer id, because customerId() is the identity function. Any other
// spelling turns this into a lookup that finds nothing, which reads as "balance unknown" forever.
test('the customer lookup is by org uuid as external_id, verbatim', async (t) => {
  const calls = stub(t, async () => reply(200, { items: [{ id: 'cust_1', external_id: ORG }] }));
  const customer = await flexprice.findCustomer(config(), ORG);
  assert.equal(customer.id, 'cust_1');
  assert.equal(calls[0].url, `${API}/v1/customers?external_id=${ORG}&limit=1`);
});

// Flexprice accepts customer_id on /v1/wallets and ignores it. Without the client-side filter an org
// is handed whichever wallet in the environment was created first — which here is not a mislabelled
// invoice but a hard block on the wrong organisation.
test('the wallet list is filtered locally, because the server-side parameter is a lie', async (t) => {
  const calls = stub(t, async () => reply(200, {
    items: [
      wallet({ id: 'wal_other', customer_id: 'cust_other' }),
      wallet({ id: 'wal_1', customer_id: 'cust_1' }),
      wallet({ id: 'wal_also_other', customer_id: 'cust_2' }),
    ],
  }));
  const wallets = await flexprice.listWallets(config(), 'cust_1');
  assert.deepEqual(wallets.map((w) => w.id), ['wal_1']);
  assert.equal(calls[0].path, '/v1/wallets');
  assert.equal(new URL(calls[0].url).searchParams.get('customer_id'), 'cust_1');
});

test('the three-way balance split mirrors gate.js', async (t) => {
  const cases = [['500', 'available'], ['0', 'exhausted'], ['-12.5', 'negative'], [0, 'exhausted'], [null, 'unknown']];
  for (const [balance, state] of cases) {
    stub(t, async (url) => {
      if (url.pathname === '/v1/customers') return reply(200, { items: [{ id: 'cust_1' }] });
      if (url.pathname === '/v1/wallets') return reply(200, { items: [wallet()] });
      return reply(200, { real_time_credit_balance: balance });
    });
    const out = await flexprice.verdict(config(), ORG);
    assert.equal(out.state, state, String(balance));
  }
});

test('a healthy verdict carries the pointers a human needs', async (t) => {
  stub(t, async (url) => {
    if (url.pathname === '/v1/customers') return reply(200, { items: [{ id: 'cust_1', external_id: ORG }] });
    if (url.pathname === '/v1/wallets') return reply(200, { items: [wallet()] });
    return reply(200, { real_time_credit_balance: '42' });
  });
  const out = await flexprice.verdict(config(), ORG);
  assert.deepEqual(out, { state: 'available', balance: 42, walletId: 'wal_1', customerId: 'cust_1', why: '' });
});

// A wallet in a currency this service was not configured for must not be read as this org's credit —
// normally it selects the single INR/PRE_PAID wallet createWallet makes, and the filter is what stops
// a future USD wallet from answering for a zero INR one.
test('only the configured currency can decide', async (t) => {
  stub(t, async (url) => {
    if (url.pathname === '/v1/customers') return reply(200, { items: [{ id: 'cust_1' }] });
    if (url.pathname === '/v1/wallets') return reply(200, { items: [wallet({ currency: 'USD', id: 'wal_usd' })] });
    return reply(200, { real_time_credit_balance: '9999' });
  });
  const out = await flexprice.verdict(config(), ORG);
  assert.equal(out.state, 'unknown');
  assert.equal(out.why, 'no_wallet');

  stub(t, async (url) => {
    if (url.pathname === '/v1/customers') return reply(200, { items: [{ id: 'cust_1' }] });
    if (url.pathname === '/v1/wallets') return reply(200, {
      items: [wallet({ currency: 'USD', id: 'wal_usd' }), wallet({ currency: 'inr', id: 'wal_inr' })],
    });
    return reply(200, { real_time_credit_balance: '0' });
  });
  const both = await flexprice.verdict(config(), ORG);
  assert.equal(both.walletId, 'wal_inr');
  assert.equal(both.state, 'exhausted');
});

// Every one of these is a state that is NOT a number. Blocking on a wallet that does not exist yet
// would stop every org that has not finished onboarding, so none of them may be guessed at.
test('unknown is returned, never guessed, for every non-answer', async (t) => {
  const rows = [
    [{ items: [] }, 'no_customer'],
    [{ items: [{ id: 'cust_1' }] }, 'no_wallet'],
  ];
  for (const [customers, why] of rows) {
    stub(t, async (url) => {
      if (url.pathname === '/v1/customers') return reply(200, customers);
      if (url.pathname === '/v1/wallets') return reply(200, { items: why === 'no_wallet' ? [wallet({ customer_id: 'nope' })] : [] });
      return reply(200, {});
    });
    const out = await flexprice.verdict(config(), ORG);
    assert.equal(out.state, 'unknown', why);
    assert.equal(out.why, why);
    assert.equal(out.balance, null);
  }

  stub(t, async (url) => {
    if (url.pathname === '/v1/customers') return reply(200, { items: [{ id: 'cust_1' }] });
    if (url.pathname === '/v1/wallets') return reply(200, { items: [wallet()] });
    return reply(200, { balance: '100' });
  });
  assert.equal((await flexprice.verdict(config(), ORG)).why, 'no_balance_field');

  stub(t, async (url) => {
    if (url.pathname === '/v1/customers') return reply(200, { items: [{ id: 'cust_1' }] });
    if (url.pathname === '/v1/wallets') return reply(200, { items: [wallet()] });
    return reply(200, { real_time_credit_balance: 'lots' });
  });
  assert.equal((await flexprice.verdict(config(), ORG)).why, 'unreadable_balance');
});

// A read failure is "could not read", which is NOT "read, and there is nothing left". Callers must
// not write on this in either direction, which is why the two are separate reasons.
test('a failed read says which kind of failure it was', async (t) => {
  const route = (status) => async (url) => {
    if (url.pathname === '/v1/customers') return reply(status, { error: 'unavailable' });
    return reply(200, { items: [] });
  };
  stub(t, route(503));
  assert.equal((await flexprice.verdict(config(), ORG)).why, 'unreachable');
  stub(t, route(400));
  assert.equal((await flexprice.verdict(config(), ORG)).why, 'read_failed');
  stub(t, () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); });
  assert.equal((await flexprice.verdict(config(), ORG)).why, 'unreachable');
});

// Nothing here caches a customer id or a wallet id, so there is no stored pointer that could belong
// to another tenant after a re-provision — the hazard internal.ts:100-103 avoids by not caching.
test('every verdict re-resolves from the org uuid', async (t) => {
  let balance = 100;
  const calls = stub(t, async (url) => {
    if (url.pathname === '/v1/customers') return reply(200, { items: [{ id: 'cust_1' }] });
    if (url.pathname === '/v1/wallets') return reply(200, { items: [wallet()] });
    return reply(200, { real_time_credit_balance: String(balance) });
  });
  assert.equal((await flexprice.verdict(config(), ORG)).state, 'available');
  balance = 0;
  assert.equal((await flexprice.verdict(config(), ORG)).state, 'exhausted');
  assert.equal(calls.filter((c) => c.path === '/v1/customers').length, 2);
  assert.equal(calls.filter((c) => c.path.endsWith('/balance/real-time')).length, 2);
});

test('the real-time balance endpoint is the one that moves', async (t) => {
  const calls = stub(t, async () => reply(200, { real_time_credit_balance: '1' }));
  await flexprice.walletBalance(config(), 'wal/1');
  assert.equal(calls[0].path, '/v1/wallets/wal%2F1/balance/real-time');
});

test('in-alarm candidates come from the alert search POST, and rows without either id are dropped', async (t) => {
  const calls = stub(t, async () => reply(200, {
    data: [
      { entity_id: 'wal_1', customer_id: 'cust_1' },
      { entityId: 'wal_2', customerId: 'cust_2' },
      { customer_id: 'cust_3' },
      { unrelated: true },
    ],
  }));
  const rows = await flexprice.inAlarmWallets(config());
  assert.deepEqual(rows, [
    { walletId: 'wal_1', customerId: 'cust_1' },
    { walletId: 'wal_2', customerId: 'cust_2' },
    { walletId: undefined, customerId: 'cust_3' },
  ]);
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].opts.body), { entity_type: 'wallet', alert_status: 'in_alarm', limit: 200 });
});

// An alert row names Flexprice's internal customer id; only external_id is an org. A row that does
// not resolve is dropped by the caller, never guessed at.
test('a customer id resolves back to the external id the rest of the service speaks', async (t) => {
  const calls = stub(t, async (url) => (url.pathname === '/v1/customers/cust_1'
    ? reply(200, { id: 'cust_1', external_id: ORG })
    : reply(200, { customer: { id: 'cust_1', externalId: ORG } })));
  assert.equal((await flexprice.customerById(config(), 'cust_1')).external_id, ORG);
  assert.equal((await flexprice.customerById(config(), 'cust_2')).externalId, ORG);
  assert.equal(calls[0].path, '/v1/customers/cust_1');
});

test('a malformed answer is an unknown, not a crash', async (t) => {
  stub(t, async () => reply(200, 'this should have been json'));
  const out = await flexprice.verdict(config(), ORG);
  assert.equal(out.state, 'unknown');
});
