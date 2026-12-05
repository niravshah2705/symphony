'use strict';

/**
 * The persisted credit-exhaustion flag: what the org row says, how this process caches
 * it, and what that does to admission.
 *
 * The cases worth pinning are the ones where being wrong costs a customer: an outage
 * must not read as `defunct` (a refusal invented from silence locks a solvent org out),
 * a `defunct` must not be invented as `active` on a value this code does not know, and
 * the two spellings of the pair — here and in the Python org service — must stay equal,
 * since one side validating a literal the other side never writes is how a flag gets
 * stuck.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'org-status-'));
process.env.SOFTWARE_FACTORY_DATA_DIR = TMP_DIR;
process.env.STORE_BACKEND = 'file';
delete process.env.BILLING_GATE_POLICY;
test.after(() => { try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {} });

const orgStatus = require('./org-status');
const gate = require('./gate');

const ON = { gatePolicy: 'enforced' };
const ORG = '6f6c616e-6472-4a75-8000-000000000001';
const DEPS = { baseUrl: 'https://org.test', token: 's2s-token' };

/** A fake org service: answers billing-context / billing_status and records every call. */
function makeOrg({ status = 'active', fail = null, patchFail = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (init.method === 'PATCH') {
      if (patchFail) throw patchFail;
      return {
        status: 200,
        ok: true,
        json: async () => ({
          org_id: ORG,
          billing_status: JSON.parse(init.body).billing_status,
          billing_status_at: '2026-12-05T00:00:00Z',
          changed: true,
        }),
      };
    }
    if (fail) throw fail;
    return {
      status: 200,
      ok: true,
      json: async () => ({ id: ORG, name: 'Acme', billing_status: status, admins: [] }),
    };
  };
  return { calls, deps: { ...DEPS, fetchImpl } };
}

test.beforeEach(() => {
  orgStatus.invalidate(null);
  gate.invalidate(null);
});

test('the two spellings of the pair are one pair', () => {
  // services/org validates a PATCH body against its own tuple. If the literals drift, a
  // write from either side becomes a 422 nobody can see coming, so the pin is on the
  // source text, not on a copy of the constant.
  const py = fs.readFileSync(path.join(__dirname, '../../../../services/org/app/models/organization.py'), 'utf8');
  const declared = /BILLING_STATUSES = \(([^)]*)\)/.exec(py);
  assert.ok(declared, 'services/org no longer declares BILLING_STATUSES; this pin and that module must be reconciled');
  const python = declared[1].split(',').map((s) => s.trim().replace(/["']/g, '')).filter(Boolean);
  assert.deepEqual(Object.keys(orgStatus.BILLING_STATUS).sort(), [...python].sort());
  assert.deepEqual(gate.BILLING_STATUS, orgStatus.BILLING_STATUS, 'the gate re-export is the same object, not a restatement');
});

test('a defunct org is read from billing-context, with both guards on the request', async () => {
  const org = makeOrg({ status: 'defunct' });
  assert.equal(await orgStatus.ensureBillingStatus(ORG, org.deps), 'defunct');
  const [call] = org.calls;
  assert.match(call.url, /\/api\/v1\/internal\/orgs\/6f6c616e-6472-4a75-8000-000000000001\/billing-context$/);
  assert.equal(call.init.headers['x-internal-token'], 's2s-token');
  assert.equal(orgStatus.billingStatusOf(ORG, org.deps), 'defunct');
});

test('an unconfigured target asks nothing and reads open', async () => {
  // The local profile has no ORG_URL/internal token pair. Spending a failed request per
  // admission on a flag nobody can read would be a per-run tax for no enforcement.
  const saved = { ...process.env };
  delete process.env.ORG_INTERNAL_API_TOKEN;
  delete process.env.INTERNAL_API_TOKEN;
  try {
    assert.equal(orgStatus.configured({ fetchImpl: () => { throw new Error('must not fetch'); } }), false);
    assert.equal(await orgStatus.ensureBillingStatus(ORG, { fetchImpl: () => { throw new Error('must not fetch'); } }), null);
    assert.equal(orgStatus.isDefunct(ORG), false, 'unread is not defunct');
  } finally {
    for (const key of ['ORG_INTERNAL_API_TOKEN', 'INTERNAL_API_TOKEN']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('a read that fails keeps the last known flag instead of inventing open', async () => {
  const good = makeOrg({ status: 'defunct' });
  await orgStatus.ensureBillingStatus(ORG, good.deps);
  const bad = makeOrg({ fail: new Error('org service is down') });
  const entry = await orgStatus.refresh(ORG, { ...bad.deps, ttlMs: 0 });
  assert.equal(entry.status, 'defunct', 'an outage is not evidence that a marked org was refilled');
  assert.equal(entry.stale, true);
  assert.ok(entry.nextAttemptAt > Date.now(), 'a failed read cools down rather than retrying per admission');
  const before = bad.calls.length;
  assert.equal(orgStatus.billingStatusOf(ORG, bad.deps), 'defunct');
  assert.equal(bad.calls.length, before, 'the cooldown must cost no request');
});

test('only the known literals mean anything, and the flag is never invented from a typo', async () => {
  for (const value of ['defunct ', 'suspended', '', null, 0]) {
    orgStatus.invalidate(null);
    const org = makeOrg({ status: value });
    assert.equal(await orgStatus.ensureBillingStatus(ORG, org.deps), 'active', `${JSON.stringify(value)} is not a state this service knows`);
  }
});

test('a write goes to the billing_status route with the pair spelled exactly', async () => {
  const org = makeOrg();
  const res = await orgStatus.setBillingStatus(ORG, 'defunct', org.deps);
  const [call] = org.calls;
  assert.equal(call.init.method, 'PATCH');
  assert.match(call.url, /\/billing_status$/);
  assert.deepEqual(JSON.parse(call.init.body), { billing_status: 'defunct' });
  assert.equal(res.changed, true);
  assert.equal(orgStatus.billingStatusOf(ORG, org.deps), 'defunct', 'a write is an answer, not a guess to re-read');
  await assert.rejects(() => orgStatus.setBillingStatus(ORG, 'suspended', org.deps), /must be one of/);
  // An id with no org row behind it is not a failed write; reporting it as one would turn
  // every local settle into a spurious error line.
  assert.equal(await orgStatus.setBillingStatus('org-a', 'defunct', org.deps), null);
  assert.equal(await orgStatus.setBillingStatus('__shared__', 'defunct', org.deps), null);
  assert.equal(org.calls.length, 1, 'neither reached the org service');
});

test('a write that is refused throws rather than reporting a quiet false', async () => {
  const org = makeOrg({ patchFail: new Error('socket hang up') });
  await assert.rejects(() => orgStatus.setBillingStatus(ORG, 'defunct', org.deps), /socket hang up/);
  assert.equal(orgStatus.billingStatusOf(ORG, org.deps), null, 'a flag that never landed must not be cached as though it did');
});

test('the pseudo-org and a non-UUID never reach the org service', async () => {
  const org = makeOrg();
  for (const id of ['__shared__', 'org-gate-1', '', null]) {
    assert.equal(await orgStatus.ensureBillingStatus(id, org.deps), null);
    assert.equal(orgStatus.billingStatusOf(id, org.deps), null);
  }
  assert.deepEqual(org.calls, []);
});

// --- what the flag does to admission ------------------------------------------

test('defunct refuses admission even when the balance cannot be read', async () => {
  // This is the entire reason the flag exists: the gate's live read fails OPEN during a
  // FlexPrice outage, and an org the debit job already marked must not get a free run
  // from the outage that hid its balance.
  const org = makeOrg({ status: 'defunct' });
  await orgStatus.refresh(ORG, org.deps);
  const status = gate.getOrgFundStatus(ORG, { ...ON, client: { getCustomerByExternalId: async () => { throw new Error('flexprice down'); } } });
  assert.equal(status.fundsAvailable, false);
  assert.equal(status.code, 'org_defunct');
  assert.equal(status.sandboxCreationDisabled, true);
  assert.equal(status.scheduledCallsDisabled, true);
  assert.equal(status.orgBillingStatus, 'defunct');
  assert.equal(status.state, 'unknown', 'the balance is unread, and the view must not pretend otherwise');
  assert.match(status.reason, /out of credits/);
  assert.equal(gate.billingStatus({ orgId: ORG }, ON).blocked, true);
});

test('a fresh solvent balance outranks a stale flag, so the cure stays buyable', async () => {
  // The flag must never lock out its own cure: if the settle that clears it failed, the
  // wallet now reads positive and admission follows the money, with one loud line.
  const org = makeOrg({ status: 'defunct' });
  await orgStatus.refresh(ORG, org.deps);
  const flex = {
    getCustomerByExternalId: async (orgId) => ({ id: `cust_of_${orgId}`, externalId: orgId }),
    listWalletsByCustomer: async (customerId) => ({ items: [{ id: `wal_${customerId}`, currency: 'inr', walletType: 'PRE_PAID' }] }),
    walletRealTimeBalance: async (walletId) => ({
      id: walletId, realTimeCreditBalance: '500', unpaidInvoicesAmount: '0', isCachedFallback: false,
    }),
  };
  const status = await gate.ensureFundStatus(ORG, { ...ON, client: flex });
  assert.equal(status.fundsAvailable, true, 'a positive balance and a stale flag are not a refusal');
  assert.equal(status.orgBillingStatus, 'defunct', 'the flag is still reported, so the UI can say why it disagrees');
  assert.equal(status.code, null);
  assert.equal(status.balanceTokenCredits, 50000);
});

test('a gate that is off costs no org read', () => {
  const org = makeOrg({ status: 'defunct' });
  orgStatus.refresh(ORG, org.deps);
  const status = gate.getOrgFundStatus(ORG, { gatePolicy: 'off', client: {}, fetchImpl: org.deps.fetchImpl, baseUrl: DEPS.baseUrl, token: DEPS.token });
  assert.equal(status.fundsAvailable, true);
  assert.equal(status.orgBillingStatus, null);
});

test('a settle drops the flag this process cached, beside the balance', async () => {
  const org = makeOrg({ status: 'defunct' });
  await orgStatus.refresh(ORG, org.deps);
  assert.equal(orgStatus.billingStatusOf(ORG, org.deps), 'defunct');
  gate.invalidate(ORG);
  assert.equal(orgStatus.billingStatusOf(ORG, { ...org.deps, ttlMs: 0, fetchImpl: () => { throw new Error('no read yet'); } }), null);
});
