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

// MEASURED 2026-12-10 against the deployed proxy (chart 1.109.1, tag lts): /team/info answers the
// WRAPPER, and the wrapper itself carries team_id. Choosing on `res.team_id` therefore selects an
// object with no blocked and no metadata — a blocked team reads as live, and the marker merge builds
// its metadata out of nothing.
test('/team/info prefers the nested record when the wrapper also carries team_id', async (t) => {
  stub(t, async () => reply(200, {
    team_id: 'proj-1',
    team_info: team({ blocked: true, metadata: { fleet_block_reason: 'org_wallet_zero', console_owner: 'ops' } }),
    keys: ['hash-1'],
    team_memberships: [],
  }));
  const info = await litellm.teamInfo(config(), 'proj-1');
  assert.equal(info.blocked, true);
  assert.equal(litellm.isOurBlock(info), true);
  assert.equal(info.metadata.console_owner, 'ops');
});

test('the marker merge reads metadata from the wrapper record, so it cannot erase it', async (t) => {
  const calls = stub(t, async (i) => (i === 0
    ? reply(200, { team_id: 'proj-1', team_info: team({ metadata: { console_owner: 'ops' } }), keys: [] })
    : reply(200, { ok: true })));
  await litellm.writeMarker(config(), 'proj-1', true);
  assert.deepEqual(calls[1].path, '/team/update');
  assert.deepEqual(calls[1].body.metadata, { console_owner: 'ops', fleet_block_reason: 'org_wallet_zero' });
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

// The default page size on this build is 10 and the default row is a bare hash. Inheriting either is
// a sweep that misses the keys past the tenth, or that cannot tell its own block from a human's.
test('the key reads ask for full objects and page through to a bound', async (t) => {
  const calls = stub(t, async (i) => {
    const page = Number(new URLSearchParams(calls[i].search).get('page'));
    return reply(200, { keys: [{ token: `hash-${page}`, blocked: false, metadata: {}, team_id: 'proj-1' }], total_count: 900, current_page: page, total_pages: 9 });
  });
  const scan = await litellm.listKeysForTeam(config(), 'proj-1');
  assert.equal(scan.keys.length, 5, 'a pathological team cannot hold the advisory lock past the page cap');
  assert.equal(scan.truncated, true, 'and it must not read as a complete sweep');
  assert.deepEqual(calls.map((c) => new URLSearchParams(c.search).get('page')), ['1', '2', '3', '4', '5']);
  for (const c of calls) {
    assert.match(c.search, /team_id=proj-1/);
    assert.match(c.search, /return_full_object=true/);
    assert.match(c.search, /size=100/);
  }
});

test('every row shape /key/list answers with keeps its blocked and metadata halves', async (t) => {
  for (const [payload, expected] of [
    [{ keys: ['hash-a', 'hash-b'] }, [['hash-a', false], ['hash-b', false]]],
    [{ keys: [{ token: 'hash-a', blocked: true, metadata: { fleet_block_reason: 'org_wallet_zero' }, team_id: 'proj-1' }] }, [['hash-a', true]]],
    [{ keys: [{ key: 'hash-c' }] }, [['hash-c', false]]],
    [{ keys: {} }, []],
    [{}, []],
    [[{ token: 'hash-d', blocked: true }], [['hash-d', true]]],
  ]) {
    stub(t, async () => reply(200, payload));
    const { keys } = await litellm.listKeysForTeam(config(), 'proj-1');
    assert.deepEqual(keys.map((k) => [k.token, k.blocked]), expected, JSON.stringify(payload));
  }
});

// The supplemental recovery index: blocked keys carrying our marker, across every team, in one read.
// A revoked key whose block nobody authored stays invisible to the sweep and stays blocked.
test('listMarkedKeys asks for revoked keys and keeps only the ones we authored', async (t) => {
  const calls = stub(t, async () => reply(200, { keys: [
    { token: 'hash-ours', blocked: true, team_id: 'proj-1', metadata: { fleet_block_reason: 'org_wallet_zero' } },
    { token: 'hash-human', blocked: true, team_id: 'proj-2', metadata: {} },
    { token: 'hash-fraud', blocked: true, team_id: 'proj-3', metadata: { fleet_block_reason: 'fraud' } },
    'bare-hash-string',
  ], total_pages: 1 }));
  const rows = await litellm.listMarkedKeys(config());
  assert.deepEqual(rows.map((r) => r.token), ['hash-ours']);
  assert.equal(rows[0].team, 'proj-1', 'the team is what turns a key back into an org');
  assert.match(calls[0].search, /status=revoked/);
  assert.equal(calls[0].path, '/key/list');
});

test('/key/info reads both envelope shapes, and 404 is absent rather than unreadable', async (t) => {
  stub(t, async () => reply(200, { blocked: true, metadata: { fleet_org: 'org-1' } }));
  const row = await litellm.keyInfo(config(), 'hash-a');
  assert.deepEqual([row.token, row.blocked, row.metadata.fleet_org], ['hash-a', true, 'org-1']);
  stub(t, async () => reply(200, { info: { token: 'hash-a', blocked: false, metadata: {} } }));
  assert.equal((await litellm.keyInfo(config(), 'hash-a')).blocked, false);
  stub(t, async () => reply(404, { error: 'This key does not exist.' }));
  assert.equal(await litellm.keyInfo(config(), 'hash-a'), undefined);
  stub(t, async () => { throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }); });
  await assert.rejects(() => litellm.keyInfo(config(), 'hash-a'));
});

// The same crash-safe ordering as the team half, one level down: a marked-but-unblocked key is inert
// and the next sweep erases it; a blocked key with no author is indistinguishable from an operator's.
test('blockKey marks BEFORE it blocks, and merges the metadata it read', async (t) => {
  const calls = stub(t, async (i) => (i === 0
    ? reply(200, { token: 'hash-a', blocked: false, metadata: { fleet_org: 'org-1', fleet_project: 'proj-1' } })
    : reply(200, { message: 'Success' })));
  await litellm.blockKey(config(), { token: 'hash-a', blocked: false, metadata: {} });
  assert.deepEqual(calls.map((c) => c.path), ['/key/info', '/key/update', '/key/block']);
  assert.deepEqual(calls[1].body, { key: 'hash-a', metadata: { fleet_org: 'org-1', fleet_project: 'proj-1', fleet_block_reason: 'org_wallet_zero' } });
});

test('unblockKey lifts the block BEFORE clearing the marker, and keeps the fields it does not own', async (t) => {
  const calls = stub(t, async (i) => (i === 1
    ? reply(200, { token: 'hash-a', blocked: false, metadata: { fleet_org: 'org-1', fleet_block_reason: 'org_wallet_zero' } })
    : reply(200, { message: 'Success' })));
  await litellm.unblockKey(config(), { token: 'hash-a', blocked: true, metadata: { fleet_block_reason: 'org_wallet_zero' } });
  assert.deepEqual(calls.map((c) => c.path), ['/key/unblock', '/key/info', '/key/update']);
  assert.deepEqual(calls[2].body, { key: 'hash-a', metadata: { fleet_org: 'org-1' } });
});

// /key/update REPLACES the metadata object. Merging from a read that failed would erase fleet_org /
// fleet_project — the fields the usage guardrail resolves an org from (deploy/litellm/usage_guardrail.py:297).
test('a marker write with an unreadable key writes nothing', async (t) => {
  const calls = stub(t, async (i) => (i === 0 ? reply(404, { error: 'This key does not exist.' }) : reply(200, {})));
  await assert.rejects(() => litellm.writeKeyMarker(config(), 'hash-a', true));
  assert.deepEqual(calls.map((c) => c.path), ['/key/info'], 'no /key/update after a failed read');
});

test('keyRef is an identifier, never a credential', () => {
  assert.equal(litellm.keyRef('sk-99328741530c3105'), 'sk-••••');
  assert.equal(litellm.keyRef('99328741530c3105dc813d91'), '99328741');
  assert.equal(litellm.keyRef(''), '');
  assert.equal(litellm.keyRef(undefined), '');
});

test('a failed key block is reported, not swallowed', async (t) => {
  stub(t, async (i) => (i < 2 ? reply(200, { token: 'hash-a', metadata: {} }) : reply(403, { error: 'Enterprise license required' })));
  const err = await litellm.blockKey(config(), { token: 'hash-a', blocked: false, metadata: {} }).catch((e) => e);
  assert.equal(err.status, 403);
  assert.match(err.body, /Enterprise/);
});
