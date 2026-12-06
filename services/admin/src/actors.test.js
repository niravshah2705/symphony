'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listen } = require('./test-http');
const { createActorCounter, createActorsRouter, withTimeout } = require('./actors');

test('withTimeout resolves in time and rejects past the deadline', async () => {
  assert.equal(await withTimeout(Promise.resolve('v'), 50), 'v');
  await assert.rejects(
    withTimeout(new Promise(() => {}), 10),
    /timed out after 10ms/,
  );
});

test('counter: per-org states degrade to unknown with an explicit reason', async () => {
  const orgs = [
    { id: 'o1', name: 'NoBinding', substrateAtespace: '' },
    { id: 'o2', name: 'Unconfigured', substrateAtespace: 'ate-2' },
    { id: 'o3', name: 'Ok', substrateAtespace: 'ate-3' },
    { id: 'o4', name: 'Fails', substrateAtespace: 'ate-4' },
  ];  const listActors = async ({ atespace }) => {
    if (atespace === 'ate-3') {
      return [
        { status: { state: 'RUNNING' } },
        { status: { state: 'RESUMING' } },
        { status: { state: 'SUSPENDED' } },
        { status: {} },
      ];
    }
    throw new Error('rpc down');
  };
  const counterA = createActorCounter({
    resolveUrl: async () => '',
    resolveToken: async () => '',
    listActors,
  });
  const viewA = await counterA(orgs.slice(0, 2));
  const byId = Object.fromEntries(viewA.orgs.map((r) => [r.orgId, r]));
  assert.equal(byId.o1.state, 'unknown');
  assert.equal(byId.o1.reason, 'no_atespace_binding');
  assert.equal(byId.o2.reason, 'substrate_unconfigured');

  const countActors = createActorCounter({
    resolveUrl: async () => 'https://ate.example',
    resolveToken: async () => 'tok',
    listActors,
  });
  const view = await countActors(orgs.slice(2));
  const okFails = Object.fromEntries(view.orgs.map((r) => [r.orgId, r]));
  assert.equal(okFails.o3.state, 'ok');
  assert.equal(okFails.o3.running, 2);
  assert.equal(okFails.o3.byState.RUNNING, 1);
  assert.equal(okFails.o3.byState.UNSPECIFIED, 1);
  assert.equal(okFails.o4.reason, 'lookup_failed');
  assert.deepEqual(view.totals, { running: 2, orgsKnown: 1, orgsUnknown: 1 });
  assert.ok(!Number.isNaN(Date.parse(view.generatedAt)));
});

test('counter: fan-out respects the concurrency cap and shares one url/token', async () => {
  let inflight = 0;
  let maxInflight = 0;
  let urlResolutions = 0;
  const countActors = createActorCounter({
    resolveUrl: async () => { urlResolutions += 1; return 'https://ate.example'; },
    resolveToken: async () => 'tok',
    listActors: async () => {
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight -= 1;
      return [{ status: { state: 'RUNNING' } }];
    },
    concurrency: 2,
  });
  const orgs = Array.from({ length: 7 }, (_, i) => ({ id: `o${i}`, name: `o${i}`, substrateAtespace: `ate-${i}` }));
  const view = await countActors(orgs);
  assert.equal(maxInflight, 2);
  assert.equal(urlResolutions, 1);
  assert.equal(view.totals.running, 7);
  assert.equal(view.orgs.length, 7);
});

test('actors router composes orgs + counts into one view', async () => {
  const app = express();
  app.use('/api/admin/actors', createActorsRouter({
    listOrgs: async () => [{ id: 'o1', name: 'One', substrateAtespace: 'ate-1' }],
    countActors: async (orgs) => ({
      generatedAt: new Date(0).toISOString(),
      totals: { running: 1, orgsKnown: 1, orgsUnknown: 0 },
      orgs: orgs.map((o) => ({ orgId: o.id, running: 1, state: 'ok' })),
    }),
  }));
  const server = await listen(app);
  try {
    const res = await fetch(`${server.url}/api/admin/actors`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.equal(body.orgs[0].orgId, 'o1');
    assert.equal(body.totals.running, 1);
  } finally {
    await server.close();
  }
});
