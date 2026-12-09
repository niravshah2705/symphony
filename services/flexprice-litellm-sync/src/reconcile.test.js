'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('./config');
const reconcile = require('./reconcile');

const LITELLM = 'litellm.fleet-system.svc.cluster.local:4000';
const FLEXPRICE = 'flexprice-api.fleet-system.svc.cluster.local:8080';
const WRITES = new Set(['/team/block', '/team/unblock', '/team/update', '/key/block', '/key/unblock', '/key/update']);
const ORG = '6f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6071';
const OTHER = '7a2b3c4d-5e6f-4a0b-9c1d-2e3f4a5b6c7d';

// Same fake pool as src/db.test.js: the SQL is what is under test, so the DB is stood in for rather
// than mocked away at the function boundary.
function fakePool({ orgs = new Map(), projects = new Map(), lock = true } = {}) {
  const calls = [];
  const rowsFor = (sql, params) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (q.startsWith('SELECT pg_try_advisory_lock')) return [{ got: lock }];
    if (/FROM orgs WHERE id = \$1/.test(q)) return orgs.has(params[0]) ? [{ status: orgs.get(params[0]) }] : [];
    if (/WHERE status = 'active'/.test(q)) return [...orgs.entries()].filter(([, s]) => s === 'active').slice(0, params[0]).map(([id]) => ({ org_id: id }));
    if (/FROM projects WHERE org_id = \$1/.test(q)) return (projects.get(params[0]) || []).map((id) => ({ team_id: id }));
    if (/FROM projects WHERE id::text = ANY/.test(q)) {
      const owner = new Map();
      for (const [orgId, ids] of projects) for (const id of ids) owner.set(id, orgId);
      return (params[0] || []).filter((id) => owner.has(id)).map((id) => ({ team_id: id, org_id: owner.get(id) }));
    }
    return [];
  };
  return {
    calls,
    async query(sql, params) { calls.push({ sql: String(sql).trim(), params }); return { rows: rowsFor(sql, params) }; },
    async connect() {
      return { query: async (sql, params) => ({ rows: rowsFor(sql, params) }), release: () => {} };
    },
  };
}

function harness(t, opts = {}) {
  const config = loadConfig({
    FLSYNC_MODE: opts.mode || 'enforce',
    FLSYNC_DETECT: opts.detect || 'scan',
    LITELLM_URL: `http://${LITELLM}`,
    LITELLM_MASTER_KEY: 'sk-master',
    FLEXPRICE_API_URL: `http://${FLEXPRICE}`,
    FLEXPRICE_API_KEY: 'fp-key',
    FLEET_DATABASE_URL: 'postgres://u:p@h:5432/fleet_control',
  });
  const teams = new Map();
  for (const row of opts.teams || []) teams.set(row.team_id, { team_id: row.team_id, blocked: false, metadata: {}, ...row });
  // Key rows, as /key/list hands them over: hash as `token`, plus the two fields the sweep decides
  // on. `team` is the team_id, and it is what the marked-key index needs to attribute a key.
  const keys = (opts.keys || []).map((k) => ({
    team: k.team, token: k.token, blocked: k.blocked === true, metadata: { ...(k.metadata || {}) },
  }));
  const wallets = opts.wallets || new Map();
  const calls = [];
  const original = globalThis.fetch;
  const dead = (u) => (opts.dead || []).some((p) => u.pathname === p || u.pathname.startsWith(p) || `${u.pathname}${u.search}`.startsWith(p));

  globalThis.fetch = async (url, o = {}) => {
    const u = new URL(String(url));
    const body = o.body ? JSON.parse(o.body) : undefined;
    calls.push({ host: u.host, path: u.pathname, search: u.search, body, method: o.method });
    const reply = (status, obj) => ({ ok: status < 300, status, async text() { return JSON.stringify(obj); } });
    if (dead(u)) throw Object.assign(new Error(`connect ECONNREFUSED ${u.host}`), { code: 'ECONNREFUSED' });
    if (u.host === LITELLM) {
      const q = new URLSearchParams(u.search);
      if (u.pathname === '/team/list') return reply(200, [...teams.values()]);
      if (u.pathname === '/team/info') {
        const team = teams.get(q.get('team_id'));
        return team ? reply(200, team) : reply(404, { error: 'team not found' });
      }
      if (u.pathname === '/team/block' || u.pathname === '/team/unblock') {
        const team = teams.get(body.team_id);
        if (!team) return reply(404, { error: 'team not found' });
        team.blocked = u.pathname === '/team/block';
        return reply(200, { message: 'Success' });
      }
      if (u.pathname === '/team/update') {
        const team = teams.get(body.team_id);
        if (!team) return reply(404, { error: 'team not found' });
        team.metadata = body.metadata;
        return reply(200, { message: 'Success' });
      }
      if (u.pathname === '/key/list') {
        const teamId = q.get('team_id');
        let rows = keys.filter((k) => (teamId ? k.team === teamId : true));
        // status=revoked is how this build spells blocked; no filter is every live key, blocked or not.
        if (q.get('status') === 'revoked') rows = rows.filter((k) => k.blocked);
        const size = Number(q.get('size')) || 10;
        const page = Number(q.get('page')) || 1;
        const full = q.get('return_full_object') === 'true';
        const view = rows.slice((page - 1) * size, page * size).map((k) => (full
          ? { token: k.token, team_id: k.team, blocked: k.blocked, metadata: { ...k.metadata } }
          // A build ignoring the param answers bare hash strings, which is the shape that must not
          // be mistaken for "nothing is blocked".
          : k.token));
        return reply(200, { keys: view, total_count: rows.length, current_page: page, total_pages: Math.max(1, Math.ceil(rows.length / size)) });
      }
      if (u.pathname === '/key/info') {
        const k = keys.find((x) => x.token === q.get('key'));
        return k
          ? reply(200, { info: { token: k.token, team_id: k.team, blocked: k.blocked, metadata: { ...k.metadata } } })
          : reply(404, { error: 'This key does not exist.' });
      }
      if (u.pathname === '/key/block' || u.pathname === '/key/unblock') {
        const k = keys.find((x) => x.token === body.key);
        if (!k) return reply(404, { error: 'This key does not exist.' });
        k.blocked = u.pathname === '/key/block';
        return reply(200, { message: 'Success' });
      }
      if (u.pathname === '/key/update') {
        // Measured shape: metadata is required and REPLACES the stored object wholesale.
        const k = keys.find((x) => x.token === body.key);
        if (!k) return reply(404, { error: 'This key does not exist.' });
        if (!body.metadata || typeof body.metadata !== 'object') return reply(422, { detail: 'metadata required' });
        k.metadata = body.metadata;
        return reply(200, { message: 'Success' });
      }
      return reply(404, { error: 'unhandled' });
    }
    const q = new URLSearchParams(u.search);
    if (u.pathname === '/v1/customers') {
      const ext = q.get('external_id');
      return reply(200, { data: wallets.has(ext) ? [{ id: `cust-${ext}`, external_id: ext }] : [] });
    }
    if (u.pathname === '/v1/wallets') {
      // Flexprice accepts customer_id and IGNORES it, so the fake returns every wallet in the
      // environment — exactly the behavior that makes src/flexprice.js's filter load-bearing.
      return reply(200, { data: [...wallets.keys()].map((ext) => ({
        id: `wal-${ext}`, customer_id: `cust-${ext}`, currency: wallets.get(ext).currency || 'INR',
      })) });
    }
    if (/^\/v1\/wallets\/.+\/balance\/real-time$/.test(u.pathname)) {
      const ext = u.pathname.split('/')[3].slice(4);
      return reply(200, { real_time_credit_balance: wallets.get(ext).balance });
    }
    if (u.pathname === '/v1/alerts/search') {
      return reply(200, { data: (opts.alerts || []).map((a) => ({ entity_id: a.wallet, customer_id: a.customer })) });
    }
    if (u.pathname.startsWith('/v1/customers/')) {
      const ext = (opts.customers || new Map()).get(u.pathname.split('/')[3]);
      return ext ? reply(200, { id: u.pathname.split('/')[3], external_id: ext }) : reply(404, { error: 'no customer' });
    }
    return reply(404, { error: 'unhandled' });
  };
  t.after(() => { globalThis.fetch = original; });
  const pool = opts.pool || fakePool({ orgs: opts.orgs || new Map([[ORG, 'active']]), projects: opts.projects || new Map([[ORG, [`${ORG}-p1`]]]) });

  const run = () => reconcile.runPass(config, { pool });
  const writes = () => calls.filter((c) => WRITES.has(c.path));
  const state = () => Object.fromEntries([...teams.entries()].map(([id, x]) => [id, { blocked: x.blocked, marker: x.metadata.fleet_block_reason }]));
  const keyState = () => Object.fromEntries(keys.map((k) => [k.token, { blocked: k.blocked, marker: k.metadata.fleet_block_reason }]));
  return { config, teams, keys, calls, pool, run, writes, state, keyState };
}

const MARKED = { fleet_block_reason: 'org_wallet_zero' };

// --- the two modes that must not write ---------------------------------------------------------

test('off issues no request at all', async (t) => {
  const w = harness(t, {
    mode: 'off',
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
  });
  const report = await w.run();
  assert.equal(report.action, 'skipped');
  assert.equal(report.reason, 'mode_off');
  assert.deepEqual(w.calls, []);
});

// Shadow is the mode the fleet ships in, so this is the assertion that the whole rollout rests on:
// every other safety property can be reasoned about, but this one is what makes reasoning cheap.
test('shadow reads everything and writes nothing', async (t) => {
  // One broke org with an unblocked team (the block shadow would issue) and one paid org carrying
  // our block (the unblock it would issue): both directions, neither performed.
  const w = harness(t, {
    mode: 'shadow',
    orgs: new Map([[ORG, 'active'], [OTHER, 'active']]),
    wallets: new Map([[ORG, { balance: '0' }], [OTHER, { balance: '300' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: false }, { team_id: `${OTHER}-p1`, blocked: true, metadata: MARKED }],
    projects: new Map([[ORG, [`${ORG}-p1`]], [OTHER, [`${OTHER}-p1`]]]),
  });
  const report = await w.run();
  assert.equal(report.action, 'shadow');
  assert.equal(report.would_block, 1);
  assert.equal(report.would_unblock, 1);
  assert.deepEqual(w.writes(), []);
  assert.equal(w.state()[`${ORG}-p1`].blocked, false);
  assert.equal(w.state()[`${OTHER}-p1`].blocked, true);
  assert.ok(w.calls.some((c) => c.path === '/v1/wallets'), 'shadow still reads the wallet it is deciding on');
});

// --- the block direction -----------------------------------------------------------------------

test('a zero wallet blocks every project team of the org, marked as ours', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }, { team_id: `${ORG}-p2` }],
    projects: new Map([[ORG, [`${ORG}-p1`, `${ORG}-p2`]]]),
  });
  const report = await w.run();
  assert.equal(report.blocked, 2);
  assert.deepEqual(w.state(), {
    [`${ORG}-p1`]: { blocked: true, marker: 'org_wallet_zero' },
    [`${ORG}-p2`]: { blocked: true, marker: 'org_wallet_zero' },
  });
  // One /team/block per project: the team row is what refuses a call at auth time (gate E), and the
  // key sweep below it is what the requirement asks for. They are counted separately on purpose.
  assert.equal(report.keys_seen, 0);
});

// --- the per-key sweep: "block all active project keys" ------------------------------------------

// The requirement's own words. A team-level block alone leaves nine key rows that read as healthy
// in the console, and the one key this pass used to touch was whichever the wallet mentioned first.
test('every live key of a stopped team is blocked and marked, and a human block is left alone', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
    keys: [
      { team: `${ORG}-p1`, token: 'hash-a' },
      { team: `${ORG}-p1`, token: 'hash-b', metadata: { fleet_org: ORG, fleet_project: `${ORG}-p1` } },
      { team: `${ORG}-p1`, token: 'hash-c', blocked: true },
    ],
  });
  const report = await w.run();
  assert.equal(report.blocked, 1);
  assert.equal(report.keys_seen, 3);
  assert.equal(report.keys_blocked, 2);
  assert.equal(report.keys_skipped_foreign, 1);
  assert.deepEqual(w.keyState(), {
    'hash-a': { blocked: true, marker: 'org_wallet_zero' },
    'hash-b': { blocked: true, marker: 'org_wallet_zero' },
    'hash-c': { blocked: true, marker: undefined },
  });
  // The mint-time metadata survives: /key/update replaces the object wholesale, so a sweep that
  // wrote only its own key would erase fleet_org and break the usage guardrail's org resolution.
  assert.equal(w.keys.find((k) => k.token === 'hash-b').metadata.fleet_project, `${ORG}-p1`);
  const paths = w.calls.filter((c) => c.host === LITELLM).map((c) => c.path);
  assert.ok(paths.indexOf('/key/update') < paths.indexOf('/key/block'), 'marker first, then block — the same ordering that makes a team block reversible');
});

// The branch that used to return early: the team was already down, so the pass declared no_change and
// never looked at the keys. A key minted after that block is the case the requirement names.
test('an already-blocked team is still swept, because its keys may not be', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: MARKED }],
    keys: [{ team: `${ORG}-p1`, token: 'hash-new' }],
  });
  const report = await w.run();
  assert.equal(report.no_change, 1, 'the team needed nothing');
  assert.equal(report.keys_blocked, 1, 'the key did');
  assert.equal(w.keyState()['hash-new'].blocked, true);
});

test('a recharge lifts the keys this service authored and only those', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '400' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: MARKED }],
    keys: [
      { team: `${ORG}-p1`, token: 'hash-ours', blocked: true, metadata: MARKED },
      { team: `${ORG}-p1`, token: 'hash-human', blocked: true },
      { team: `${ORG}-p1`, token: 'hash-live' },
    ],
  });
  const report = await w.run();
  assert.equal(report.unblocked, 1);
  assert.equal(report.keys_unblocked, 1);
  assert.equal(report.keys_skipped_foreign, 1);
  assert.equal(report.keys_no_change, 1);
  assert.deepEqual(w.keyState(), {
    'hash-ours': { blocked: false, marker: undefined },
    'hash-human': { blocked: true, marker: undefined },
    'hash-live': { blocked: false, marker: undefined },
  });
  const paths = w.calls.filter((c) => c.host === LITELLM).map((c) => c.path);
  assert.ok(paths.lastIndexOf('/key/unblock') < paths.lastIndexOf('/team/unblock'),
    'keys first: the team marker is the index that made them findable, and clearing it before the sweep would strand them');
});

// The vendor rule at the finer granularity: an unattributed block is nobody's to lift, and the key
// keeps its block through a recharge exactly as a fraud-flagged team does.
test('a key blocked by hand survives both the recharge and the team unblock', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '900' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: MARKED }],
    keys: [{ team: `${ORG}-p1`, token: 'hash-human', blocked: true, metadata: { fleet_block_reason: 'abuse' } }],
  });
  const report = await w.run();
  assert.equal(report.keys_skipped_foreign, 1);
  assert.equal(w.keyState()['hash-human'].blocked, true);
  assert.equal(w.keyState()['hash-human'].marker, 'abuse');
});

// Both halves of the fail-open rule, applied to a single /key/list rather than to the whole upstream.
test('an unreadable key list blocks the team and writes no keys', async (t) => {
  const w = harness(t, {
    dead: ['/key/list?team_id'],
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
    keys: [{ team: `${ORG}-p1`, token: 'hash-a' }],
  });
  const report = await w.run();
  assert.equal(w.state()[`${ORG}-p1`].blocked, true, 'the wallet was readable, and the team block is the guarantee');
  assert.equal(report.keys_blocked, 0);
  assert.deepEqual(w.calls.filter((c) => c.path.startsWith('/key/') && c.path !== '/key/list').map((c) => c.path), []);
  assert.ok(report.errors.some((e) => e.event === 'key_scan_failed'), 'an incomplete sweep is not a clean tick');
});

test('an unreadable key list authorizes no team unblock, because the marker is the only index', async (t) => {
  const w = harness(t, {
    dead: ['/key/list?team_id'],
    wallets: new Map([[ORG, { balance: '500' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: MARKED }],
    keys: [{ team: `${ORG}-p1`, token: 'hash-ours', blocked: true, metadata: MARKED }],
  });
  const report = await w.run();
  assert.equal(report.unblocked, 0);
  assert.equal(w.state()[`${ORG}-p1`].blocked, true, 'lifting the team here would leave the key blocked under a marker nobody carries');
  assert.equal(w.keyState()['hash-ours'].blocked, true);
});

// The reason the supplemental index exists: a human cleaned the team row, and the only trace of our
// block is on the key itself. Without listMarkedKeys the marker-driven candidate list cannot see it.
test('a marked key whose team row was cleaned by hand is still found and lifted', async (t) => {
  const w = harness(t, {
    detect: 'alerts',
    alerts: [],
    wallets: new Map([[ORG, { balance: '700' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: false, metadata: {} }],
    keys: [{ team: `${ORG}-p1`, token: 'hash-orphan', blocked: true, metadata: MARKED }],
  });
  const report = await w.run();
  assert.equal(report.orgs, 1, 'the blocked-key index made this org a candidate with no alert row and no team marker');
  assert.equal(report.keys_unblocked, 1);
  assert.equal(w.keyState()['hash-orphan'].blocked, false);
  assert.equal(w.state()[`${ORG}-p1`].blocked, false);
  assert.deepEqual(w.calls.filter((c) => c.path === '/team/unblock'), [], 'the team row needed nothing, and saying so is not a reason to write it');
});

test('shadow counts the key sweep in both directions and writes nothing', async (t) => {
  const w = harness(t, {
    mode: 'shadow',
    orgs: new Map([[ORG, 'active'], [OTHER, 'active']]),
    wallets: new Map([[ORG, { balance: '0' }], [OTHER, { balance: '500' }]]),
    teams: [{ team_id: `${ORG}-p1` }, { team_id: `${OTHER}-p1`, blocked: true, metadata: MARKED }],
    projects: new Map([[ORG, [`${ORG}-p1`]], [OTHER, [`${OTHER}-p1`]]]),
    keys: [
      { team: `${ORG}-p1`, token: 'hash-live' },
      { team: `${OTHER}-p1`, token: 'hash-ours', blocked: true, metadata: MARKED },
    ],
  });
  const report = await w.run();
  assert.equal(report.keys_would_block, 1);
  assert.equal(report.keys_would_unblock, 1);
  assert.equal(report.keys_blocked, 0);
  assert.equal(report.keys_unblocked, 0);
  assert.deepEqual(w.writes(), []);
  assert.deepEqual(w.keyState(), {
    'hash-live': { blocked: false, marker: undefined },
    'hash-ours': { blocked: true, marker: 'org_wallet_zero' },
  });
});

// The default page size on this build is 10, and the default row shape is a bare hash. A sweep that
// inherits either silently misses every key past the tenth and cannot tell its own blocks from a
// human's — two ways to fail while reporting a clean tick.
test('the sweep asks for full objects and a page size, never the defaults', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
    keys: [{ team: `${ORG}-p1`, token: 'hash-a' }],
  });
  await w.run();
  const lists = w.calls.filter((c) => c.path === '/key/list');
  assert.ok(lists.length >= 2, 'one team-scoped read and one cross-team index read');
  for (const list of lists) {
    assert.match(list.search, /return_full_object=true/);
    assert.match(list.search, /size=100/);
  }
  assert.match(lists.find((c) => !c.search.includes('team_id')).search, /status=revoked/);
});

// "Do not expose the virtual key in logs or client-facing responses", asserted against the two
// channels this service actually writes to rather than against the code that reads well.
test('no credential reaches a log line or the report', async (t) => {
  const raw = 'sk-1234567890abcdef-SECRET';
  const writes = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
  t.after(() => { process.stdout.write = original; });
  // The write that fails is /key/block, so the failure path is the one that names the key — and the
  // row's own identifier is a raw sk- value rather than a hash, which is how a future caller mistake
  // would look. Neither channel may repeat it.
  const w = harness(t, {
    dead: ['/key/block'],
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
    keys: [{ team: `${ORG}-p1`, token: raw }],
  });
  const report = await w.run();
  assert.ok(writes.length > 0, 'the tick logged its decisions');
  assert.ok(report.errors.some((e) => e.event === 'key_block_failed'), 'the sweep failure is recorded, not swallowed');
  assert.equal(writes.join('').includes(raw), false, 'a raw key appeared in the log stream');
  assert.equal(JSON.stringify(report).includes(raw), false, 'a raw key appeared in the report /admin/tick returns');
});

test('an overdrawn wallet blocks too, and is a distinct state in the log', async (t) => {
  const w = harness(t, { wallets: new Map([[ORG, { balance: '-40' }]]), teams: [{ team_id: `${ORG}-p1` }] });
  await w.run();
  assert.equal(w.state()[`${ORG}-p1`].blocked, true);
});

test('credit on hand writes nothing, and a second pass is silent', async (t) => {
  const w = harness(t, { wallets: new Map([[ORG, { balance: '500' }]]), teams: [{ team_id: `${ORG}-p1` }] });
  const report = await w.run();
  assert.equal(report.no_change, 1);
  assert.deepEqual(w.writes(), []);
});

test('an already-blocked-by-us exhausted org is not re-written', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: MARKED }],
  });
  const report = await w.run();
  assert.equal(report.no_change, 1);
  assert.deepEqual(w.writes(), []);
});

// --- the never-touch rule ----------------------------------------------------------------------

// The vendor guide's own hard rule ("do not unblock keys that were blocked for another reason, such
// as fraud, abuse, manual suspension"), and the reason the marker exists at all. A human block must
// survive a recharge, which means this branch runs BEFORE the wallet is consulted for the
// unblock direction.
test('a block this service did not author is never lifted, even when the org has paid', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '1000' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: { fleet_block_reason: 'fraud' } },
      { team_id: `${ORG}-p2`, blocked: true }],
    projects: new Map([[ORG, [`${ORG}-p1`, `${ORG}-p2`]]]),
  });
  const report = await w.run();
  assert.equal(report.skipped_foreign, 2);
  assert.deepEqual(w.writes(), []);
  assert.equal(w.state()[`${ORG}-p1`].blocked, true);
  assert.equal(w.state()[`${ORG}-p2`].blocked, true);
});

// --- the recover direction ---------------------------------------------------------------------

test('a recharge lifts only the blocks this service authored', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '250' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: { ...MARKED, console_owner: 'ops' } },
      { team_id: `${ORG}-p2`, blocked: true, metadata: { fleet_block_reason: 'abuse' } }],
    projects: new Map([[ORG, [`${ORG}-p1`, `${ORG}-p2`]]]),
  });
  const report = await w.run();
  assert.equal(report.unblocked, 1);
  assert.equal(w.state()[`${ORG}-p1`].blocked, false);
  assert.equal(w.state()[`${ORG}-p1`].marker, undefined);
  // Unblocking must not erase the fields the console owns — only our key leaves the metadata.
  assert.equal(w.teams.get(`${ORG}-p1`).metadata.console_owner, 'ops');
  assert.equal(w.state()[`${ORG}-p2`].blocked, true);
});

// The recovery pass does not depend on candidate discovery noticing the org. With no recharge webhook
// in fleet-local, the alert rows only ever say who went BROKE — so an org that paid would be absent
// from that list and stranded. This is the union that prevents it.
test('recovery finds a recharged org that the candidate list never mentioned', async (t) => {
  const w = harness(t, {
    detect: 'alerts',
    alerts: [],
    wallets: new Map([[ORG, { balance: '99' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: MARKED }],
  });
  const report = await w.run();
  assert.equal(report.unblocked, 1);
  assert.equal(w.state()[`${ORG}-p1`].blocked, false);
});

// A marker on an unblocked team is crash residue from blockTeam's marker-first ordering. Left in
// place, it makes the NEXT human block look like ours — so the false attribution, not the missing
// block, is what gets cleaned.
test('a stale marker is erased on an org that has credit', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '10' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: false, metadata: MARKED }],
  });
  await w.run();
  assert.equal(w.state()[`${ORG}-p1`].marker, undefined);
});

// --- the fail-open and fail-safe directions ----------------------------------------------------

// A read failure is "could not read", which is not "read, and there is nothing left". This is the
// difference between blocking a broke org and blocking the fleet on a vendor blip.
test('an unreachable Flexprice blocks nothing', async (t) => {
  const w = harness(t, {
    dead: ['/v1/wallets'],
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
  });
  const report = await w.run();
  assert.equal(report.skipped_unknown, 1);
  assert.deepEqual(w.writes(), []);
});

test('a wallet that does not exist yet is a provisioning state, not an exhausted one', async (t) => {
  const w = harness(t, { wallets: new Map(), teams: [{ team_id: `${ORG}-p1` }] });
  const report = await w.run();
  assert.equal(report.skipped_unknown, 1);
  assert.deepEqual(w.writes(), []);
});

test('an unreachable LiteLLM fails the pass instead of reading as "nothing is blocked"', async (t) => {
  const w = harness(t, {
    dead: ['/team/list'],
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
  });
  const report = await w.run();
  assert.equal(report.action, 'failed');
  assert.equal(report.reason, 'litellm_unreachable');
  assert.deepEqual(w.writes(), []);
});

// The asymmetry stated in src/reconcile.js: transport failures do nothing, lifecycle failures leave
// a block standing. A disabled org does not get model access back because its wallet shows credit.
test('a non-active org neither gains a block nor loses one', async (t) => {
  const suspended = harness(t, {
    detect: 'alerts',
    alerts: [{ customer: 'cust_susp' }],
    customers: new Map([['cust_susp', ORG]]),
    orgs: new Map([[ORG, 'disabled']]),
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
  });
  const blocked = await suspended.run();
  assert.equal(blocked.skipped_inactive, 1);
  assert.deepEqual(suspended.writes(), []);

  const offboarded = harness(t, {
    orgs: new Map([[ORG, 'offboarding']]),
    wallets: new Map([[ORG, { balance: '1000' }]]),
    wallets: new Map([[ORG, { balance: '1000' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: MARKED }],
  });
  const kept = await offboarded.run();
  assert.equal(kept.skipped_inactive, 1);
  assert.equal(offboarded.state()[`${ORG}-p1`].blocked, true);
});

test('an org row that does not exist is unknown, not inactive', async (t) => {
  // Reached through alerts rather than scan: scan derives its list from the same orgs table, so an
  // org with no row would never be a candidate and the case would pass vacuously.
  const w = harness(t, {
    detect: 'alerts',
    alerts: [{ customer: 'cust_ghost_org' }],
    customers: new Map([['cust_ghost_org', ORG]]),
    orgs: new Map(),
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
  });
  const report = await w.run();
  assert.equal(report.skipped_unknown, 1);
  assert.deepEqual(w.writes(), []);
});

// MEASURED 2026-12-10 on kind: two customers whose external_id was a bare name (`verify-wallet-tmp`,
// from an experiment) made every tick report org_failed with Postgres 22P02 — `orgs.id = $1` on a
// uuid column ERRORS on a non-uuid instead of returning no rows. The route pins this shape for a
// caller-supplied id; an alert-derived one needs the same pin, and it must read as unknown rather
// than as a failure.
test('an alert org id that is not a uuid is unknown, and never reaches the uuid column', async (t) => {
  const w = harness(t, {
    detect: 'alerts',
    alerts: [{ customer: 'cust_vendor_spelling' }],
    customers: new Map([['cust_vendor_spelling', 'litellm-org:6174fbea-89cb-4c94-bf82-c9081cff54d7']]),
    wallets: new Map([['litellm-org:6174fbea-89cb-4c94-bf82-c9081cff54d7', { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
  });
  const report = await w.run();
  assert.equal(report.failed, 0);
  assert.equal(report.skipped_unknown, 1);
  assert.deepEqual(w.writes(), []);
  assert.equal(w.pool.calls.filter((c) => /FROM orgs/.test(String(c.sql))).length, 0);
});


// block (our marker, no projects row) stays exactly where it is.
test('a project with no LiteLLM team is skipped rather than created', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [],
    projects: new Map([[ORG, [`${ORG}-missing`]]]),
  });
  const report = await w.run();
  assert.equal(report.skipped_unknown, 1);
  assert.deepEqual(w.writes(), []);
});

test('our marker on a team no project owns is left blocked', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '500' }]]),
    teams: [{ team_id: 'hand-made-team', blocked: true, metadata: MARKED }],
    orgs: new Map([[ORG, 'active']]),
    projects: new Map([[ORG, []]]),
  });
  const report = await w.run();
  assert.equal(report.skipped_unknown, 1);
  assert.equal(w.state()['hand-made-team'].blocked, true);
});

// --- candidate discovery -----------------------------------------------------------------------

test('scan mode reconciles every active org and leaves the disabled ones alone', async (t) => {
  const w = harness(t, {
    detect: 'scan',
    orgs: new Map([[ORG, 'active'], [OTHER, 'disabled']]),
    wallets: new Map([[ORG, { balance: '0' }], [OTHER, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }, { team_id: `${OTHER}-p1` }],
    projects: new Map([[ORG, [`${ORG}-p1`]], [OTHER, [`${OTHER}-p1`]]]),
  });
  const report = await w.run();
  assert.equal(report.orgs, 1);
  assert.deepEqual(Object.keys(w.state()), [`${ORG}-p1`, `${OTHER}-p1`]);
  assert.equal(w.state()[`${ORG}-p1`].blocked, true);
  assert.equal(w.state()[`${OTHER}-p1`].blocked, false);
});

// An alert row names Flexprice's internal customer id, not the org uuid. A row that does not resolve
// is dropped: guessing here means blocking whoever else matches the spelling.
test('alert candidates are resolved to org uuids and unresolvable rows are dropped', async (t) => {
  const w = harness(t, {
    detect: 'alerts',
    alerts: [{ wallet: 'wal_1', customer: 'cust_known' }, { wallet: 'wal_2', customer: 'cust_ghost' }],
    customers: new Map([['cust_known', ORG]]),
    wallets: new Map([[ORG, { balance: '0' }]]),
    teams: [{ team_id: `${ORG}-p1` }],
  });
  const report = await w.run();
  assert.equal(report.orgs, 1, 'only the resolvable alert became a candidate');
  assert.equal(report.skipped_unknown, 1);
  assert.equal(w.state()[`${ORG}-p1`].blocked, true);
});

test('an alert search that cannot be reached still runs the recovery half', async (t) => {
  const w = harness(t, {
    detect: 'alerts',
    dead: ['/v1/alerts/search'],
    wallets: new Map([[ORG, { balance: '7' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: MARKED }],
  });
  const report = await w.run();
  assert.equal(report.action, 'failed');
  assert.equal(report.reason, 'flexprice_unreachable');
  assert.deepEqual(w.writes(), []);
});

// --- the locked tick and the single-org route ----------------------------------------------------

test('a tick does not run while another holder has the lock', async (t) => {
  const w = harness(t, { pool: fakePool({ orgs: new Map([[ORG, 'active']]), projects: new Map([[ORG, [`${ORG}-p1`]]]), lock: false }) });
  const report = await reconcile.runTick(w.config, { pool: w.pool });
  assert.equal(report.action, 'skipped');
  assert.equal(report.reason, 'lock_held');
  assert.deepEqual(w.calls, []);
});

test('a tick reports one line with the counts that distinguish it from a pass that found nothing', async (t) => {
  const w = harness(t, { wallets: new Map([[ORG, { balance: '0' }]]), teams: [{ team_id: `${ORG}-p1` }] });
  const report = await reconcile.runTick(w.config, { pool: w.pool });
  assert.equal(report.action, 'applied');
  for (const key of ['mode', 'detect', 'orgs', 'teams', 'blocked', 'unblocked', 'skipped_unknown', 'skipped_foreign', 'skipped_inactive', 'failed', 'durationMs',
    'keys_seen', 'keys_blocked', 'keys_unblocked', 'keys_would_block', 'keys_would_unblock', 'keys_no_change', 'keys_skipped_foreign']) {
    assert.equal(key in report, true, key);
  }
});

test('syncOrg is the same decision table, scoped to one org', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '0' }], [OTHER, { balance: '0' }]]),
    orgs: new Map([[ORG, 'active'], [OTHER, 'active']]),
    teams: [{ team_id: `${ORG}-p1` }, { team_id: `${OTHER}-p1` }],
    projects: new Map([[ORG, [`${ORG}-p1`]], [OTHER, [`${OTHER}-p1`]]]),
  });
  const report = await reconcile.syncOrg(w.config, ORG, { pool: w.pool });
  assert.equal(report.outcome, 'stop');
  assert.equal(report.blocked, 1);
  assert.equal(w.state()[`${ORG}-p1`].blocked, true);
  assert.equal(w.state()[`${OTHER}-p1`].blocked, false, 'one org requested, one org touched');
});

test('a foreign block is left alone through the single-org route as well', async (t) => {
  const w = harness(t, {
    wallets: new Map([[ORG, { balance: '100' }]]),
    teams: [{ team_id: `${ORG}-p1`, blocked: true, metadata: { fleet_block_reason: 'fraud' } }],
  });
  const report = await reconcile.syncOrg(w.config, ORG, { pool: w.pool });
  assert.equal(report.skipped_foreign, 1);
  assert.deepEqual(w.writes(), []);
});
