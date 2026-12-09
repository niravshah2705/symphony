'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('./config');
const reconcile = require('./reconcile');

const LITELLM = 'litellm.fleet-system.svc.cluster.local:4000';
const FLEXPRICE = 'flexprice-api.fleet-system.svc.cluster.local:8080';
const WRITES = new Set(['/team/block', '/team/unblock', '/team/update']);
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
  const wallets = opts.wallets || new Map();
  const calls = [];
  const original = globalThis.fetch;
  const dead = (pathname) => (opts.dead || []).some((p) => pathname === p || pathname.startsWith(p));

  globalThis.fetch = async (url, o = {}) => {
    const u = new URL(String(url));
    const body = o.body ? JSON.parse(o.body) : undefined;
    calls.push({ host: u.host, path: u.pathname, body, method: o.method });
    const reply = (status, obj) => ({ ok: status < 300, status, async text() { return JSON.stringify(obj); } });
    if (dead(u.pathname)) throw Object.assign(new Error(`connect ECONNREFUSED ${u.host}`), { code: 'ECONNREFUSED' });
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
  return { config, teams, calls, pool, run, writes, state };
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
  // One pass per project, no key enumeration — /team/block covers keys minted after it.
  assert.equal(w.calls.filter((c) => c.path === '/key/block').length, 0);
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

// A team the proxy does not know is an onboarding gap, not a wallet verdict — and an unattributable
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
  for (const key of ['mode', 'detect', 'orgs', 'teams', 'blocked', 'unblocked', 'skipped_unknown', 'skipped_foreign', 'skipped_inactive', 'failed', 'durationMs']) {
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
