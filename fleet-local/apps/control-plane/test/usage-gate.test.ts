import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import Fastify from 'fastify';
import { config } from '../src/config.ts';
import { usageGateRoutes } from '../src/routes/usage-gate.ts';

// /internal/usage-gate/:orgId is the read side of the wallet gate: usage_guardrail.py asks it,
// on every model call, whether the org that owns the virtual key may still spend. Two things make
// it worth its own file rather than a few lines in flexprice-wallet.test.ts. First, it is the only
// internal route whose caller is a pod that model-generated code can reach, so the credential
// behaviour is a security boundary and not a detail. Second, its body is a two-process contract —
// the four state names are usage_guardrail.py's _STATES and gate.js's STATE, and a fifth value or a
// renamed field makes the guardrail treat a paying org as `unknown`, or a broke one as `available`.

const ORG = '36ed6f95-dd95-4f6d-a97a-52fcb8b09953';
const GATE_TOKEN = 'usage-gate-token-not-a-real-secret-0123456789-ab';
// Some other bearer an attacker might guess is wired in: the gate must not accept anything but
// its own token, and it used to have a sibling secret (FLEET_PROVISIONER_TOKEN) whose routes
// Phase 3 retired.
const OTHER_TOKEN = 'some-other-internal-token-not-a-real-secret-0123';

const cfg = config as { usageGateToken: string; flexpriceApiUrl: string };

function withConfig(t: TestContext, next: Partial<typeof cfg>): void {
  const prev = { usageGateToken: cfg.usageGateToken, flexpriceApiUrl: cfg.flexpriceApiUrl };
  Object.assign(cfg, next);
  t.after(() => Object.assign(cfg, prev));
}

interface FlexStub {
  customers?: unknown[];
  wallets?: unknown[];
  balance?: unknown;
  /** A path prefix that refuses instead of answering, standing in for a Flexprice outage. */
  failOn?: string;
}

/** A stand-in for the Flexprice API that records every path it was dialed. */
function stubFlexprice(t: TestContext, stub: FlexStub): string[] {
  const dialed: string[] = [];
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async (input: URL | string) => {
    const u = new URL(String(input));
    const path = `${u.pathname}${u.search}`;
    dialed.push(path);
    if (stub.failOn && u.pathname.startsWith(stub.failOn)) {
      return new Response('{"error":"upstream unavailable"}', { status: 503 });
    }
    if (u.pathname === '/v1/customers') return new Response(JSON.stringify({ items: stub.customers ?? [] }), { status: 200 });
    if (u.pathname === '/v1/wallets') return new Response(JSON.stringify({ items: stub.wallets ?? [] }), { status: 200 });
    if (u.pathname.endsWith('/balance/real-time')) {
      return new Response(JSON.stringify(stub.balance ?? {}), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return dialed;
}

async function gate(t: TestContext, stub: FlexStub, tokens: Partial<typeof cfg> = {}) {
  withConfig(t, { usageGateToken: GATE_TOKEN, flexpriceApiUrl: 'http://flexprice.test', ...tokens });
  const dialed = stubFlexprice(t, stub);
  const app = Fastify({ logger: false });
  // The gate is a plugin of its own, exactly as server.ts mounts it: after Phase 3 there is
  // no sibling /internal route left to compose with.
  await app.register(usageGateRoutes);
  t.after(() => app.close());
  const ask = (orgId: string, bearer = GATE_TOKEN) => app.inject({
    method: 'GET',
    url: `/internal/usage-gate/${orgId}`,
    headers: bearer === '' ? {} : { authorization: `Bearer ${bearer}` },
  });
  return { ask, dialed };
}

// A wallet is keyed on the Flexprice customer id, which is not the org uuid: listWallets filters
// on it, so a fixture that carries the org uuid here is a fixture whose wallet is never found —
// and every "unknown" below would then be true for the wrong reason.
const CUST = 'cust_1';
const OWN = { id: 'wallet_own', customer_id: CUST, currency: 'inr' };

// ---------------------------------------------------------------------------
// The credential
// ---------------------------------------------------------------------------

test('the wallet route answers no bearer, a wrong bearer, and another secret alike', async (t) => {
  const { ask, dialed } = await gate(t, { customers: [{ id: CUST, external_id: ORG }], wallets: [OWN], balance: { real_time_credit_balance: '9' } });
  for (const [label, bearer] of [['none', ''], ['wrong', 'not-the-token'], ['another internal token', OTHER_TOKEN]] as const) {
    const res = await ask(ORG, bearer);
    assert.equal(res.statusCode, 401, label);
    assert.equal(res.json().error, 'usage_gate_unauthorized', `${label}: the gate's own reason string, so a 401 in a log says which route refused`);
  }
  assert.deepEqual(dialed, [], 'a refused request must not spend a Flexprice read');
});

test('an unset gate token refuses rather than falling back to the provisioner credential', async (t) => {
  // The failure this pins is the silent one: an operator who never sets FLEET_USAGE_GATE_TOKEN and
  // assumes the sidecar is covered, while the pod is in fact handing out the kube-mutating bearer to
  // the busiest reachable process.
  const { ask, dialed } = await gate(t, { balance: { real_time_credit_balance: '9' } }, { usageGateToken: '' });
  assert.equal((await ask(ORG, OTHER_TOKEN)).statusCode, 401, 'no other bearer substitutes');
  assert.equal((await ask(ORG)).statusCode, 401);
  assert.deepEqual(dialed, []);
});

test('the cluster-exec route is gone, and the gate credential buys nothing else', async (t) => {
  // Phase 3's negative half, as an assertion rather than a deletion: /internal/cluster/exec was
  // the only way a caller of this process could reach kubectl or helm, and it existed so a
  // hosted edge holding no kube credential could ask the in-cluster provisioner to act for it.
  // With one process on GKE there is nobody to delegate to. A bearer that IS valid for the gate
  // must therefore find nothing: 401 would mean the route is still mounted and merely
  // authenticated, which is the failure mode this guards.
  withConfig(t, { usageGateToken: GATE_TOKEN, flexpriceApiUrl: 'http://flexprice.test' });
  stubFlexprice(t, {});
  const app = Fastify({ logger: false });
  await app.register(usageGateRoutes);
  t.after(() => app.close());
  assert.equal((await app.inject({
    method: 'POST',
    url: '/internal/cluster/exec',
    headers: { authorization: `Bearer ${GATE_TOKEN}` },
    payload: { cmd: 'kubectl', args: ['get', 'pods'] },
  })).statusCode, 404, 'the gate does not carry an exec route with it');
  assert.equal((await app.inject({
    method: 'POST',
    url: '/internal/cluster/a2a',
    headers: { authorization: `Bearer ${GATE_TOKEN}` },
    payload: {},
  })).statusCode, 404, 'and the a2a relay went with it');
});

// ---------------------------------------------------------------------------
// The org id
// ---------------------------------------------------------------------------

test('orgId must be a bare org uuid, and nothing is dialed for anything else', async (t) => {
  const { ask, dialed } = await gate(t, { customers: [{ id: CUST, external_id: ORG }], wallets: [OWN], balance: { real_time_credit_balance: '9' } });
  const rejectedIds = [
    'org-a',
    'ORG-A',
    '   ',
    `${ORG};DROP`,
    '36ed6f95-dd95-4f6d-a97a-52fcb8b0995',
    '36ed6f95dd954f6da97a52fcb8b09953',
    '%2e%2e%2fetc%2fpasswd',
  ];
  const before = dialed.length;
  for (const orgId of rejectedIds) {
    const res = await ask(orgId);
    assert.equal(res.statusCode, 400, orgId);
    assert.match(String(res.json().error), /bare org uuid/, `${orgId}: the reason names the rule`);
  }
  assert.equal(dialed.length, before, 'not one rejected id was looked up');

  const ok = await ask(ORG);
  assert.equal(ok.statusCode, 200);
  assert.ok(dialed.some((p) => p.includes(`external_id=${ORG}`)), 'the uuid reaches Flexprice verbatim, with no re-spelling');
});

// ---------------------------------------------------------------------------
// The verdicts
// ---------------------------------------------------------------------------

test('the four state names are the guardrail and the orchestrator\'s, spelled the same', async (t) => {
  const cases: [unknown, string][] = [
    ['12.5', 'available'],
    ['0', 'exhausted'],
    ['-3', 'negative'],
    [1, 'available'],
    [0, 'exhausted'],
    [-0.5, 'negative'],
    // Flexprice returns credit balances as decimal strings; a numeric one is what the stored
    // balance field looks like, and both must resolve rather than fall through to unknown.
  ];
  for (const [raw, state] of cases) {
    const { ask } = await gate(t, {
      customers: [{ id: CUST, external_id: ORG }],
      wallets: [OWN],
      balance: { real_time_credit_balance: raw },
    });
    const res = await ask(ORG);
    assert.equal(res.json().state, state, `${String(raw)} -> ${state}`);
    assert.notEqual(res.json().balance, null, `${String(raw)}: the number travels for the decision record`);
  }
});

test('anything that is not a number is unknown, and never available', async (t) => {
  const unreadable: [FlexStub, string][] = [
    [{ customers: [] }, 'no customer yet: an org that has not been provisioned is not an org that owes money'],
    [{ customers: [{ external_id: ORG }], wallets: [OWN], balance: { real_time_credit_balance: '5' } }, 'a customer row with no id'],
    [{ customers: [{ id: CUST, external_id: ORG }], wallets: [] }, 'a customer with no wallet'],
    [{ customers: [{ id: CUST, external_id: ORG }], wallets: [{ id: 'w_usd', customer_id: CUST, currency: 'usd' }] }, 'a wallet in another currency'],
    [{ customers: [{ id: CUST, external_id: ORG }], wallets: [OWN], balance: {} }, 'a balance body without the field'],
    [{ customers: [{ id: CUST, external_id: ORG }], wallets: [OWN], balance: { real_time_credit_balance: '' } }, 'an empty string'],
    [{ customers: [{ id: CUST, external_id: ORG }], wallets: [OWN], balance: { real_time_credit_balance: 'NaN' } }, 'a non-number'],
    [{ customers: [{ id: CUST, external_id: ORG }], wallets: [OWN], balance: { real_time_credit_balance: null } }, 'an explicit null'],
  ];
  for (const [stub, label] of unreadable) {
    const { ask, dialed } = await gate(t, stub);
    const res = await ask(ORG);
    assert.equal(res.statusCode, 200, label);
    assert.deepEqual({ ...res.json(), asOf: '', ttlMs: 0 }, { state: 'unknown', balance: null, asOf: '', ttlMs: 0 }, label);
    void dialed;
  }
});

test('a balance is never read from a wallet that is not this customer\'s', async (t) => {
  // /v1/wallets accepts customer_id and ignores it, so the environment's whole wallet list comes
  // back and the first INR entry is whichever tenant was onboarded first. listWallets filters; this
  // asserts the gate is on the receiving end of that filter, because the alternative is one org's
  // exhaustion blocking a solvent org — or the reverse.
  const { ask, dialed } = await gate(t, {
    customers: [{ id: CUST, external_id: ORG }],
    wallets: [
      { id: 'wallet_first_tenant', customer_id: 'cust_other', currency: 'inr' },
      { id: 'wallet_second_tenant', customer_id: 'cust_other', currency: 'INR' },
      OWN,
    ],
    balance: { real_time_credit_balance: '0' },
  });
  const res = await ask(ORG);
  assert.equal(res.json().state, 'exhausted');
  const balancePath = dialed.find((p) => p.endsWith('/balance/real-time'));
  assert.equal(balancePath?.split('/')[3], 'wallet_own', `the balance was read from ${balancePath}`);
});

// ---------------------------------------------------------------------------
// The failure mode and the envelope
// ---------------------------------------------------------------------------

test('a Flexprice failure answers 200 + unknown, and does not name the host', async (t) => {
  // 5xx would collapse "could not read" into a transport error, and under a closed fail mode that
  // is the difference between backing off on a blip and locking out every solvent org in the fleet.
  const { ask } = await gate(t, {
    customers: [{ id: CUST, external_id: ORG }],
    wallets: [OWN],
    failOn: '/v1/wallets',
  });
  const res = await ask(ORG);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().state, 'unknown');
  assert.equal(res.json().balance, null);
  // HttpError's message is `${url} -> ${status}: ${body}`, so an echoed error would put the
  // in-cluster Flexprice address in the LiteLLM pod's log — and this pod's stdout is shared with
  // whatever the agent prints.
  assert.ok(!res.body.includes('flexprice.test'), res.body);
  assert.ok(!res.body.includes('503'), res.body);
});

test('the body is exactly the envelope the guardrail parses', async (t) => {
  const { ask } = await gate(t, {
    customers: [{ id: CUST, external_id: ORG }],
    wallets: [OWN],
    balance: { real_time_credit_balance: '4' },
  });
  const body = ask(ORG).then((res) => res.json() as Record<string, unknown>);
  assert.equal((await body).state, 'available', 'a funded wallet, so the shape is asserted on a real verdict and not on the error one');
  assert.equal((await body).balance, 4);
  assert.deepEqual(Object.keys(await body).sort(), ['asOf', 'balance', 'state', 'ttlMs']);
  assert.equal((await body).ttlMs, 5000, 'ttlMs is the guardrail-aligned cache hint, not its own number');
  assert.ok(!Number.isNaN(Date.parse(String((await body).asOf))), 'asOf is a timestamp, for the decision record');
  // The counterpart lives in test_usage_guardrail.py: _fetch rejects any state outside the four, so
  // a rename on this side surfaces as `unknown` there rather than as a silent allow.
});

test('the gate answers the wallet read on its own, with no cluster API behind it', async (t) => {
  // Why the route is its own plugin, which outlives the role split it was written for: kind's
  // single Deployment and terraform-fleet's in-cluster control plane are what
  // USAGE_GUARDRAIL_API_URL dials, and if the gate were part of a larger mount the name in the
  // values file could resolve to a Deployment no installer applies — the read would 404, the
  // guardrail would report `unknown`, and in shadow mode, where nothing is blocked, a gate that
  // never answers is invisible.
  withConfig(t, { usageGateToken: GATE_TOKEN, flexpriceApiUrl: 'http://flexprice.test' });
  const dialed = stubFlexprice(t, {
    customers: [{ id: CUST, external_id: ORG }],
    wallets: [OWN],
    balance: { real_time_credit_balance: '0' },
  });
  const app = Fastify({ logger: false });
  await app.register(usageGateRoutes);
  t.after(() => app.close());

  const res = await app.inject({
    method: 'GET',
    url: `/internal/usage-gate/${ORG}`,
    headers: { authorization: `Bearer ${GATE_TOKEN}` },
  });
  assert.equal(res.statusCode, 200, 'the gate is mounted on its own, with nothing else registered');
  assert.equal(res.json().state, 'exhausted', 'a zero wallet is `exhausted`, which blocks in enforce mode');
  assert.ok(dialed.length, 'the read reached Flexprice, so the 200 is a verdict and not a stub');
});

test('the file that registers the gate also imports it, and imports nothing back', () => {
  // The failure this pins shipped in #510 and was invisible to every check on the PR: server.ts
  // called servesUsageGate(config.role) and registered usageGateRoutes while importing neither.
  // `node --test` strips types rather than checking them, and nothing imports server.ts because
  // it self-starts at module scope, so the first thing to notice was tsc inside the build job —
  // running on push to main, after merge. The shape changed in Phase 3 (no roles.ts, the gate in
  // its own file) and the check is now one-sided for the same reason: a registration that names a
  // symbol server.ts does not import is a runtime ReferenceError, not a test failure.
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(
    server,
    /^import \{[^}]*\busageGateRoutes\b[^}]*\} from '\.\/routes\/usage-gate\.ts';/m,
    'the plugin has to be imported, not merely assumed');
  assert.match(server, /await app\.register\(usageGateRoutes\)/, 'and registered');
  // Phase 3, in source form: the edge\'s transport must stay deleted rather than merely
  // unmounted, because a routes file that still defines /internal/cluster/exec is a file some
  // later server.ts can import back.
  assert.doesNotMatch(server, /\binternalRoutes\b/, 'no cluster-exec routes left to mount');
  assert.doesNotMatch(server, /from '\.\/roles\.ts'/, 'and no role predicates left to read');
});
