'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp, tokenAccepted, ORG_ID } = require('./app');
const { loadConfig } = require('./config');

const ORG = '6f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6071';

function config(overrides = {}) {
  return loadConfig({
    FLSYNC_MODE: 'enforce',
    FLSYNC_ADMIN_TOKEN: 'operator-token',
    LITELLM_URL: 'http://litellm:4000',
    LITELLM_MASTER_KEY: 'sk-master-value',
    FLEXPRICE_API_URL: 'http://flexprice:8080',
    FLEXPRICE_API_KEY: 'fp-key-value',
    FLEET_DATABASE_URL: 'postgres://u:p@h:5432/fleet_control',
    ...overrides,
  });
}

async function start(t, options = {}) {
  const app = createApp({ config: options.config || config(), ...options });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.close(); });
  const auth = options.authorization === undefined ? 'Bearer operator-token' : options.authorization;
  const headers = auth ? { authorization: auth } : {};
  return {
    base,
    server,
    get: (path, h = headers) => fetch(`${base}${path}`, { headers: h }),
    post: (path, h = headers) => fetch(`${base}${path}`, { method: 'POST', headers: h }),
  };
}

test('healthz answers without a token and says which mode it is in', async (t) => {
  const w = await start(t, { authorization: null });
  const res = await w.get('/healthz');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok', mode: 'enforce', detect: 'alerts' });
});

// The boot report's whole purpose: an operator must learn WHAT is unconfigured without the response
// ever carrying a credential.
test('readyz names the gaps and never echoes a value', async (t) => {
  const broken = config({ FLEXPRICE_API_KEY: '', LITELLM_URL: '' });
  const w = await start(t, { config: broken, authorization: null });
  const res = await w.get('/readyz');
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.status, 'not_ready');
  assert.ok(body.errors.includes('litellm_url'));
  assert.ok(body.errors.includes('flexprice_api_key'));
  assert.equal(JSON.stringify(body).includes('fp-key-value'), false);
  assert.equal(JSON.stringify(body).includes('sk-master-value'), false);
});

test('readyz is green when a complete config is present', async (t) => {
  const w = await start(t, { authorization: null });
  assert.equal((await w.get('/readyz')).status, 200);
});

// An unset admin token refuses with 503 rather than falling back to anything: fleet-local/apps/
// control-plane/src/routes/usage-gate.ts:32-33 is the same rule for the same reason — a fallback on
// the most privileged route in the service silently widens whatever credential it lands on.
test('every admin route refuses when no token is configured', async (t) => {
  const w = await start(t, { config: config({ FLSYNC_ADMIN_TOKEN: '' }) });
  for (const [method, path] of [['GET', '/admin/state'], ['POST', '/admin/tick'], ['POST', `/admin/sync/${ORG}`]]) {
    const res = await fetch(`${w.base}${path}`, { method, headers: { authorization: 'Bearer operator-token' } });
    assert.equal(res.status, 503, path);
    assert.equal((await res.json()).error, 'admin_token_unconfigured');
  }
});

test('a wrong or absent bearer is 401 and is not echoed back', async (t) => {
  const w = await start(t, { authorization: 'Bearer guessed-secret-value' });
  const res = await w.post('/admin/tick');
  assert.equal(res.status, 401);
  const text = await res.text();
  assert.equal(text.includes('guessed-secret-value'), false);

  const anon = await start(t, { authorization: null });
  assert.equal((await anon.get('/admin/state')).status, 401);

  const wrongScheme = await start(t, { authorization: 'operator-token' });
  assert.equal((await wrongScheme.post('/admin/tick')).status, 401);
});

test('token comparison is by digest, so a short token is not distinguishable by length', () => {
  const c = config();
  assert.equal(tokenAccepted(c, 'Bearer operator-token'), true);
  assert.equal(tokenAccepted(c, 'Bearer operator-toke'), false);
  assert.equal(tokenAccepted(c, 'Bearer operator-tokenX'), false);
  assert.equal(tokenAccepted(c, 'operator-token'), false);
  assert.equal(tokenAccepted(c, undefined), false);
  assert.equal(tokenAccepted(c, ''), false);
});

// The org id doubles as the Flexprice external customer id, so a vendor-guide spelling like
// `litellm-org:<uuid>` must be rejected at the door rather than turned into a lookup that 404s and
// reads as "balance unknown" forever.
test('the sync route pins the org id shape', async (t) => {
  assert.equal(ORG_ID.test(ORG), true);
  assert.equal(ORG_ID.test(`litellm-org:${ORG}`), false);
  const w = await start(t);
  for (const bad of ['litellm-org:x', 'not-a-uuid', '../etc/passwd', '𝑢𝑢𝑢']) {
    const res = await w.post(`/admin/sync/${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, bad);
  }
});

test('a tick through the route runs the same engine and answers with its report', async (t) => {
  let ran = 0;
  const w = await start(t, {
    runTick: async () => { ran += 1; return { mode: 'enforce', action: 'applied', blocked: 2, unblocked: 0 }; },
  });
  const res = await w.post('/admin/tick');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).blocked, 2);
  assert.equal(ran, 1);
});

test('a tick refuses to start when the config is incomplete', async (t) => {
  let ran = false;
  const w = await start(t, {
    config: config({ LITELLM_MASTER_KEY: '' }),
    runTick: async () => { ran = true; return {}; },
  });
  const res = await w.post('/admin/tick');
  assert.equal(res.status, 503);
  assert.ok((await res.json()).missing.includes('litellm_master_key'));
  assert.equal(ran, false);
});

test('two concurrent ticks: the second is refused rather than queued behind it', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const w = await start(t, { runTick: async () => { await gate; return { action: 'applied' }; } });
  const first = w.post('/admin/tick');
  await new Promise((r) => setTimeout(r, 25));
  const second = await w.post('/admin/tick');
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error, 'tick_in_progress');
  release();
  assert.equal((await first).status, 200);
});

test('a single-org sync reports what it decided for that org only', async (t) => {
  const seen = [];
  const w = await start(t, { syncOrg: async (cfg, orgId) => { seen.push(orgId); return { org: orgId, action: 'applied', blocked: 1 }; } });
  const res = await w.post(`/admin/sync/${ORG}`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).blocked, 1);
  assert.deepEqual(seen, [ORG]);
});

// The operator's question after a tick is "what is blocked now, and who said so". The answer is read
// from LiteLLM plus a live wallet — the payload must not carry a key, since this is the route whose
// output gets pasted into a ticket.
test('admin state shows attribution, not credentials', async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return original(url, opts);
    const body = u.pathname === '/team/list'
      ? [
        { team_id: `${ORG}-p1`, blocked: true, metadata: { fleet_block_reason: 'org_wallet_zero' }, key_hash: 'secret-hash-value' },
        { team_id: 'other-team', blocked: true, metadata: {} },
        { team_id: 'live-team', blocked: false, metadata: {} },
      ]
      : u.pathname === '/key/list'
        // Two revoked keys, one of them ours: the count is the answer this route gives, never the
        // identifiers behind it.
        ? { keys: [
          { token: 'hash-ours', team_id: `${ORG}-p1`, blocked: true, metadata: { fleet_block_reason: 'org_wallet_zero' } },
          { token: 'hash-human', team_id: 'other-team', blocked: true, metadata: {} },
        ], total_pages: 1 }
        : u.pathname === '/v1/customers'
        ? { data: [{ id: 'cust_1', external_id: ORG, api_key: 'fp-secret-value' }] }
        : u.pathname === '/v1/wallets'
          ? { data: [{ id: 'wal_1', customer_id: 'cust_1', currency: 'INR' }] }
          : { real_time_credit_balance: '0' };
    return { ok: true, status: 200, async text() { return JSON.stringify(body); } };
  };
  t.after(() => { globalThis.fetch = original; });
  const w = await start(t, { pool: { async query() { return { rows: [{ team_id: `${ORG}-p1`, org_id: ORG }] }; }, async connect() { throw new Error('no lock needed'); } } });
  const res = await w.get('/admin/state');
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(json.blocked_teams, [{ team: `${ORG}-p1`, org: ORG }]);
  assert.equal(json.foreign_blocked, 1);
  assert.deepEqual(json.wallets, [{ org: ORG, state: 'exhausted', balance: 0, why: '' }]);
  // The key level of the same block, counted: an operator reading this payload needs to know whether
  // nine project keys are down as well as the team row, and the identifiers are none of their business.
  assert.equal(json.blocked_keys, 1);
  assert.equal(JSON.stringify(json).includes('hash-ours'), false);
  assert.equal(JSON.stringify(json).includes('secret-hash-value'), false);
  assert.equal(JSON.stringify(json).includes('fp-secret-value'), false);
  assert.equal(JSON.stringify(json).includes('sk-master-value'), false);
});

test('an unreachable upstream on the state route answers 502 without leaking the body', async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => (new URL(String(url)).hostname === '127.0.0.1'
    ? original(url, opts)
    : { ok: false, status: 503, async text() { return 'postgres connection string in the error page'; } });
  t.after(() => { globalThis.fetch = original; });
  const w = await start(t, { pool: { async query() { return { rows: [] }; }, async connect() { throw new Error('unused'); } } });
  const res = await w.get('/admin/state');
  assert.equal(res.status, 502);
  const text = await res.text();
  assert.equal(text.includes('postgres connection string'), false);
  assert.equal(JSON.parse(text).reason, 'upstream');
});
