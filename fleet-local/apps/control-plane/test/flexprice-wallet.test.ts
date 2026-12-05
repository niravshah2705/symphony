import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { flexprice } from '../src/clients/flexprice.ts';
import { flexpriceStep } from '../src/onboarding/steps/flexprice.ts';

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

// Flexprice's /v1/wallets accepts customer_id and ignores it, so a caller that trusts the
// query gets every wallet in the environment: the first INR one belongs to whichever tenant
// was onboarded first, and the opening top-up credits that tenant instead of this one.
// The client filters, and these tests pin that at both layers.
function stubWalletApi(t: TestContext, routes: Record<string, unknown>): Call[] {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? (init?.body !== undefined ? 'POST' : 'GET');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, path: `${u.pathname}${u.search}`, body });
    const matched = routes[method + ' ' + u.pathname] ?? routes[u.pathname] ?? {};
    return new Response(JSON.stringify(matched), { status: 200 });
  }) as typeof fetch;
  return calls;
}

const FOREIGN = { id: 'wallet_foreign', customer_id: 'cust_other', currency: 'inr', wallet_status: 'active' };
const MINE = { id: 'wallet_mine', customer_id: 'cust_new', currency: 'inr', wallet_status: 'active' };

test('listWallets drops wallets that belong to another customer', async (t) => {
  stubWalletApi(t, { '/v1/wallets': { items: [FOREIGN, MINE] } });
  const wallets = await flexprice.listWallets('cust_new');
  assert.deepEqual(
    wallets.map((w) => w.id),
    ['wallet_mine'],
  );
});

test('listWallets of a customer with no wallet is empty, not the environment default', async (t) => {
  stubWalletApi(t, { '/v1/wallets': { items: [FOREIGN] } });
  assert.deepEqual(await flexprice.listWallets('cust_new'), []);
});

test('flexpriceStep mints its own wallet when only foreign wallets are listed', async (t) => {
  const calls = stubWalletApi(t, {
    '/v1/customers': { items: [] },
    '/v1/wallets': { items: [FOREIGN] },
    '/v1/subscriptions': { items: [] },
    'POST /v1/customers': { id: 'cust_new', external_id: '36ed6f95-dd95-4f6d-a97a-52fcb8b09953' },
    'POST /v1/wallets': MINE,
    'POST /v1/subscriptions': { id: 'subs_new' },
  });

  const result = await flexpriceStep({
    orgId: '36ed6f95-dd95-4f6d-a97a-52fcb8b09953',
    orgName: 'sample-123',
    results: { plan: { planId: 'plan_named' } },
  } as never);

  assert.equal(result.walletId, 'wallet_mine');
  assert.equal(result.subscriptionId, 'subs_new');

  // The top-up must be addressed to the wallet this run created, never to the listed one.
  const topup = calls.find((c) => c.method === 'POST' && c.path.startsWith('/v1/wallets/wallet_'));
  assert.ok(topup, 'expected a top-up call');
  assert.equal(topup.path.split('/')[3], 'wallet_mine');
  assert.ok(!calls.some((c) => c.path.includes('wallet_foreign')), 'a foreign wallet was charged');

  // The plan id comes from the global plan step's result — resolved by name at run time,
  // never from a boot-config literal that goes stale when the Flexprice database is re-seeded.
  const sub = calls.find((c) => c.method === 'POST' && c.path === '/v1/subscriptions');
  assert.ok(sub, 'expected a subscription call');
  assert.equal(sub.body.plan_id, 'plan_named');
  assert.equal(sub.body.currency, 'INR');
  assert.equal(sub.body.billing_period, 'MONTHLY');
});
