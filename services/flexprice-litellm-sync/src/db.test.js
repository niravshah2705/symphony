'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('./db');

function norm(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

// The same stand-in shape as packages/shared/src/agent/memory-store/postgres-backend.js:26-36: it
// records SQL and returns canned rows, so the queries themselves are what runs on every commit.
function fakePool({ orgs = new Map(), projects = new Map(), lock = true, unlockThrows = false } = {}) {
  const calls = [];
  const rowsFor = (sql, params) => {
    const q = norm(sql);
    if (q.startsWith('SELECT pg_try_advisory_lock')) return [{ got: lock }];
    if (q.startsWith('SELECT pg_advisory_unlock')) return [{ unlocked: true }];
    if (/FROM orgs WHERE id = \$1/.test(q)) {
      return orgs.has(params[0]) ? [{ status: orgs.get(params[0]) }] : [];
    }
    if (/WHERE status = 'active'/.test(q)) {
      return [...orgs.entries()].filter(([, s]) => s === 'active').slice(0, params[0]).map(([id]) => ({ org_id: id }));
    }
    if (/FROM projects WHERE org_id = \$1/.test(q)) {
      return (projects.get(params[0]) || []).map((id) => ({ team_id: id }));
    }
    if (/FROM projects WHERE id::text = ANY/.test(q)) {
      // Only ids that really are projects have an org: a hand-made LiteLLM team returns no row.
      const owner = new Map();
      for (const [orgId, ids] of projects) for (const id of ids) owner.set(id, orgId);
      return (params[0] || []).filter((id) => owner.has(id)).map((id) => ({ team_id: id, org_id: owner.get(id) }));
    }
    return [];
  };
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql: norm(sql), params });
      return { rows: rowsFor(sql, params) };
    },
    async connect() {
      calls.push({ sql: 'CONNECT' });
      return {
        query: async (sql, params) => {
          calls.push({ sql: norm(sql), params });
          if (unlockThrows && /pg_advisory_unlock/.test(norm(sql))) throw new Error('connection reset');
          return { rows: rowsFor(sql, params) };
        },
        release: (err) => calls.push({ sql: 'RELEASE', err: err && err.message }),
      };
    },
  };
}

const ORG = '6f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6071';

test('every read this service issues is a SELECT', async () => {
  const pool = fakePool({ orgs: new Map([[ORG, 'active']]), projects: new Map([[ORG, ['p1', 'p2']]]) });
  await db.orgStatus(pool, ORG);
  await db.teamIdsForOrg(pool, ORG);
  await db.activeOrgIds(pool, 10);
  await db.orgIdsForTeams(pool, ['p1']);
  const writes = pool.calls.filter((c) => !/^SELECT/i.test(c.sql));
  assert.deepEqual(writes, [], 'this service must not write to the common database');
});

test('org status distinguishes a suspended org from an unknown one', async () => {
  const pool = fakePool({ orgs: new Map([[ORG, 'disabled'], ['other', 'active']]) });
  assert.equal(await db.orgStatus(pool, ORG), 'disabled');
  assert.equal(await db.orgStatus(pool, '6f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f9999'), '');
});

// team_id IS projects.id, verbatim — an empty result is a fail-closed signal, not a mapping miss.
test('team ids are the project uuids in creation order', async () => {
  const pool = fakePool({ orgs: new Map([[ORG, 'active']]), projects: new Map([[ORG, ['p1', 'p2', 'p3']]]) });
  assert.deepEqual(await db.teamIdsForOrg(pool, ORG), ['p1', 'p2', 'p3']);
  assert.match(pool.calls[0].sql, /SELECT id::text AS team_id FROM projects WHERE org_id = \$1 ORDER BY created_at/);
  assert.deepEqual(await db.teamIdsForOrg(fakePool(), ORG), []);
});

test('the scan is bounded by the per-tick limit', async () => {
  const orgs = new Map();
  for (let i = 0; i < 30; i += 1) orgs.set(`org-${i}`, i % 2 ? 'disabled' : 'active');
  const pool = fakePool({ orgs });
  const ids = await db.activeOrgIds(pool, 5);
  assert.equal(ids.length, 5);
  assert.deepEqual(ids, ['org-0', 'org-2', 'org-4', 'org-6', 'org-8']);
  assert.equal(pool.calls[0].params[0], 5);
});

// A blocked team an operator created by hand in the LiteLLM UI has no projects row. That must be a
// missing mapping, not a query error: comparing on text is what keeps one foreign team id from
// failing the whole recovery pass.
test('the team-to-org join returns nothing for a team that is not a project', async () => {
  const pool = fakePool({ projects: new Map([[ORG, ['p1']]]) });
  const map = await db.orgIdsForTeams(pool, ['p1', 'not-a-uuid']);
  assert.deepEqual([...map.entries()], [['p1', ORG]]);
  assert.equal(map.get('not-a-uuid'), undefined);
  assert.match(pool.calls[0].sql, /WHERE id::text = ANY\(\$1::text\[\]\)/);
});

test('an empty team list costs no query', async () => {
  const pool = fakePool();
  assert.equal((await db.orgIdsForTeams(pool, [])).size, 0);
  assert.deepEqual(pool.calls, []);
});

// An advisory lock is owned by a SESSION and pool.query returns its connection immediately, so the
// lock must be taken on a dedicated client held for the whole critical section
// (fleet-local/apps/control-plane/src/db/advisory.ts:3-11).
test('the lock holds one client for the whole pass and releases it after', async () => {
  const pool = fakePool({ lock: true });
  const order = [];
  const out = await db.withLock(pool, 725, async () => {
    order.push('fn');
    return 'value';
  });
  order.push('done');
  assert.deepEqual(out, { acquired: true, value: 'value' });
  assert.deepEqual(order, ['fn', 'done']);
  assert.deepEqual(pool.calls.map((c) => c.sql), ['CONNECT', 'SELECT pg_try_advisory_lock($1::bigint) AS got', 'SELECT pg_advisory_unlock($1::bigint)', 'RELEASE']);
  assert.equal(pool.calls[1].params[0], 725);
  assert.equal(pool.calls[3].err, undefined);
});

// Two replicas, or a manual tick beside a scheduled one: the loser does nothing at all. A pass that
// starts late runs on the next tick; a pass that runs twice is two writers on live tenant keys.
test('a held lock skips the pass rather than waiting for it', async () => {
  const pool = fakePool({ lock: false });
  let ran = false;
  const out = await db.withLock(pool, 725, async () => { ran = true; });
  assert.deepEqual(out, { acquired: false });
  assert.equal(ran, false);
  assert.equal(pool.calls.some((c) => /pg_advisory_unlock/.test(c.sql)), false);
  assert.equal(pool.calls.map((c) => c.sql).includes('RELEASE'), true);
});

test('a pass that throws still unlocks and still returns its client', async () => {
  const pool = fakePool({ lock: true });
  await assert.rejects(() => db.withLock(pool, 725, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(pool.calls.some((c) => /pg_advisory_unlock/.test(c.sql)), true);
  assert.equal(pool.calls.filter((c) => c.sql === 'RELEASE').length, 1);
});

// pg destroys a connection released with an error rather than returning a session whose lock state
// is unknown to the next borrower.
test('an unlock failure is passed to release() so the connection is destroyed', async () => {
  const pool = fakePool({ lock: true, unlockThrows: true });
  await assert.rejects(() => db.withLock(pool, 725, async () => 'value'), /connection reset/);
  assert.equal(pool.calls.find((c) => c.sql === 'RELEASE').err, 'connection reset');
});

// The shape exists because a uuid column answers a non-uuid with error 22P02, not with no rows.
test('isOrgUuid accepts only what the uuid column will accept', () => {
  assert.equal(db.isOrgUuid('6174fbea-89cb-4c94-bf82-c9081cff54d7'), true);
  assert.equal(db.isOrgUuid('6174FBEA-89CB-4C94-BF82-C9081CFF54D7'), true);
  for (const bad of ['verify-wallet-tmp', 'litellm-org:6174fbea-89cb-4c94-bf82-c9081cff54d7', '', null, undefined, '6174fbea-89cb-4c94-bf82-c9081cff54d7; drop table orgs']) {
    assert.equal(db.isOrgUuid(bad), false, JSON.stringify(bad));
  }
});
