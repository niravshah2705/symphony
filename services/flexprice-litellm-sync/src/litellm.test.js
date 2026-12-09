'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('./config');
const litellm = require('./litellm');

const BASE = 'http://litellm.fleet-system.svc.cluster.local:4000';

function config() {
  return loadConfig({ LITELLM_URL: BASE, LITELLM_MASTER_KEY: 'sk-master' });
}

function stub(t, handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ path: new URL(String(url)).pathname, search: new URL(String(url)).search, method: opts.method, body });
    return handler(calls.length - 1, body);
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, async text() { return JSON.stringify(body); } };
}

function team(overrides = {}) {
  return { team_id: 'proj-1', blocked: false, metadata: {}, ...overrides };
}

test('every call is dialed with the master key as a bearer', async (t) => {
  const original = globalThis.fetch;
  let header;
  globalThis.fetch = async (url, opts) => {
    header = opts.headers.authorization;
    return reply(200, []);
  };
  t.after(() => { globalThis.fetch = original; });
  await litellm.listTeams(config());
  assert.equal(header, 'Bearer sk-master');
});

// Attribution is the whole reason a block is reversible. A team blocked by a human for fraud is
// blocked:true with no marker of ours, and must never satisfy isOurBlock — that predicate is what
// stands between a reconcile and lifting someone else's suspension.
test('our block needs both the flag and our marker', () => {
  assert.equal(litellm.isOurBlock(team({ blocked: true, metadata: { fleet_block_reason: 'org_wallet_zero' } })), true);
  assert.equal(litellm.isOurBlock(team({ blocked: true, metadata: { fleet_block_reason: 'fraud' } })), false);
  assert.equal(litellm.isOurBlock(team({ blocked: true })), false);
  assert.equal(litellm.isOurBlock(team({ blocked: false, metadata: { fleet_block_reason: 'org_wallet_zero' } })), false);
  assert.equal(litellm.isOurBlock(undefined), false);
  assert.equal(litellm.isOurBlock(team({ blocked: true, metadata: 'not-an-object' })), false);
});

// The residue case: marked but not blocked. Inert as a state, dangerous as an attribution — while it
// stands, the NEXT human block reads as ours and a reconcile lifts it.
test('hasMarker is the residue detector, distinct from isOurBlock', () => {
  assert.equal(litellm.hasMarker(team({ metadata: { fleet_block_reason: 'org_wallet_zero' } })), true);
  assert.equal(litellm.hasMarker(team({ blocked: true, metadata: { fleet_block_reason: 'org_wallet_zero' } })), true);
  assert.equal(litellm.hasMarker(team()), false);
  assert.equal(litellm.hasMarker(null), false);
  assert.equal(litellm.isBlocked(team({ blocked: true })), true);
  assert.equal(litellm.isBlocked(team({ blocked: 'true' })), false);
});

test('/team/list tolerates both envelope shapes and drops rows without an id', async (t) => {
  for (const payload of [[team()], { teams: [team()] }, { items: [team({ teamId: 'proj-2' })] }]) {
    stub(t, async () => reply(200, payload));
    await litellm.listTeams(config());
  }
  stub(t, async () => reply(200, [{ blocked: true }, team(), null]));
  assert.deepEqual((await litellm.listTeams(config())).map((r) => r.team_id), ['proj-1']);
});

test('/team/info reads back a single team, both nesting shapes, and 404 as absent', async (t) => {
  stub(t, async () => reply(200, team({ blocked: true })));
  assert.equal((await litellm.teamInfo(config(), 'proj-1')).blocked, true);
  stub(t, async () => reply(200, { team_info: team({ blocked: true }) }));
  assert.equal((await litellm.teamInfo(config(), 'proj-1')).blocked, true);
  stub(t, async () => reply(404, { error: 'team not found' }));
  assert.equal(await litellm.teamInfo(config(), 'proj-1'), undefined);
  // A 503 must NOT read as absent — that is the difference between "nothing to unblock" and "could
  // not ask", and src/http.js:22-34 exists to keep them apart.
  stub(t, async () => { throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }); });
  await assert.rejects(() => litellm.teamInfo(config(), 'proj-1'));
});

// BLOCK ORDER: marker first, then block. A crash in between leaves a marked-but-unblocked team —
// ignored by recovery (it only lifts teams that ARE blocked) and re-blocked by the next pass. The
// reverse order leaves a blocked team with no author, indistinguishable from an operator's manual
// block and therefore stranded for good.
test('blockTeam writes the marker BEFORE the block', async (t) => {
  const calls = stub(t, async (i) => (i === 0
    ? reply(200, { team_id: 'proj-1', blocked: false, metadata: {} })
    : reply(200, { ok: true })));
  await litellm.blockTeam(config(), 'proj-1');
  assert.deepEqual(calls.map((c) => c.path), ['/team/info', '/team/update', '/team/block']);
  assert.deepEqual(calls[1].body, { team_id: 'proj-1', metadata: { fleet_block_reason: 'org_wallet_zero' } });
  assert.deepEqual(calls[2].body, { team_id: 'proj-1' });
});

// Metadata is written whole by /team/update, so sending only our key would erase whatever another
// writer stamped on the team — on the unblock path that is a silent regression on a live tenant.
test('the marker merge preserves every foreign metadata field', async (t) => {
  const calls = stub(t, async (i) => (i === 0
    ? reply(200, { team_id: 'proj-1', metadata: { console_owner: 'ops', max_budget: 100 } })
    : reply(200, { ok: true })));
  await litellm.writeMarker(config(), 'proj-1', true);
  assert.deepEqual(calls[1].body.metadata, { console_owner: 'ops', max_budget: 100, fleet_block_reason: 'org_wallet_zero' });
});

test('clearing the marker deletes only our key', async (t) => {
  const calls = stub(t, async () => reply(200, { team_id: 'proj-1', metadata: { console_owner: 'ops', fleet_block_reason: 'org_wallet_zero' } }));
  await litellm.writeMarker(config(), 'proj-1', false);
  assert.deepEqual(calls[1].body, { team_id: 'proj-1', metadata: { console_owner: 'ops' } });
});

// UNBLOCK ORDER: unblock first, then clear the marker. A crash in between leaves an unblocked team
// still marked ours, which is inert; the reverse leaves a live block nobody owns.
test('unblockTeam lifts the block BEFORE clearing the marker', async (t) => {
  const calls = stub(t, async (i) => (i === 1
    ? reply(200, { team_id: 'proj-1', blocked: false, metadata: { fleet_block_reason: 'org_wallet_zero' } })
    : reply(200, { ok: true })));
  await litellm.unblockTeam(config(), 'proj-1');
  assert.deepEqual(calls.map((c) => c.path), ['/team/unblock', '/team/info', '/team/update']);
  assert.deepEqual(calls[2].body, { team_id: 'proj-1', metadata: {} });
});

test('a failed block is reported, not swallowed', async (t) => {
  stub(t, async (i) => (i === 0 ? reply(200, { team_id: 'proj-1', metadata: {} }) : reply(403, { error: 'Enterprise license required' })));
  const err = await litellm.blockTeam(config(), 'proj-1').catch((e) => e);
  assert.equal(err.status, 403);
  // The body is what tells an operator this build gates the endpoint on a license — probe gate A.
  assert.match(err.body, /Enterprise/);
});

test('the per-key fallback maps every shape /key/list returns', async (t) => {
  for (const [payload, expected] of [
    [{ keys: ['sk-a', 'sk-b'] }, ['sk-a', 'sk-b']],
    [{ keys: [{ token: 'hashed-a' }, { key: 'sk-b' }] }, ['hashed-a', 'sk-b']],
    [{ keys: {} }, []],
    [{}, []],
  ]) {
    stub(t, async () => reply(200, payload));
    assert.deepEqual(await litellm.listKeysForTeam(config(), 'proj-1'), expected, JSON.stringify(payload));
  }
  const calls = stub(t, async () => reply(200, { ok: true }));
  await litellm.blockKey(config(), 'hashed-a');
  await litellm.unblockKey(config(), 'hashed-a');
  assert.deepEqual(calls.map((c) => c.path), ['/key/block', '/key/unblock']);
  assert.deepEqual(calls[0].body, { key: 'hashed-a' });
});
