'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listen } = require('./test-http');
const {
  toAdminOrg,
  splitOrganizations,
  fetchOrganizations,
  createOrgsRouter,
} = require('./orgs');

test('toAdminOrg maps the snake_case row and defaults safely', () => {
  const row = toAdminOrg({
    id: 'org-1',
    name: 'Acme',
    is_default: true,
    substrate_atespace: 'ate-acme',
  });
  assert.equal(row.isDefault, true);
  assert.equal(row.substrateAtespace, 'ate-acme');
  assert.equal(row.billingStatus, 'active');
  assert.equal(row.billingStatusAt, null);
  assert.equal(toAdminOrg({ id: 'x' }).isDefault, false);
});

test('splitOrganizations partitions on is_default with counts', () => {
  const split = splitOrganizations([
    { id: 'a', isDefault: true },
    { id: 'b', isDefault: false },
    { id: 'c', isDefault: true },
  ]);
  assert.deepEqual(split.default.map((o) => o.id), ['a', 'c']);
  assert.deepEqual(split.normal.map((o) => o.id), ['b']);
  assert.deepEqual(split.counts, { total: 3, default: 2, normal: 1 });
});

test('fetchOrganizations walks pages and stops at total', async () => {
  const pages = [
    { status: 200, data: { data: Array.from({ length: 100 }, (_, i) => ({ id: `o${i}` })), meta: { total: 101 } } },
    { status: 200, data: { data: [{ id: 'tail' }], meta: { total: 101 } } },
  ];
  const seen = [];
  const deps = {
    orgUrl: 'https://org.example',
    s2s: async (_base, path) => { seen.push(path); return pages[seen.length - 1]; },
  };
  const orgs = await fetchOrganizations(deps);
  assert.equal(orgs.length, 101);
  assert.equal(seen.length, 2);
  assert.ok(seen[0].includes('page=1'));
  assert.equal(orgs[100].id, 'tail');
});

test('fetchOrganizations maps a non-200 upstream to a 502', async () => {
  const deps = { orgUrl: 'https://org.example', s2s: async () => ({ status: 500, data: null }) };
  await assert.rejects(fetchOrganizations(deps), (err) => err.status === 502 && err.code === 'upstream_error');
});

test('orgs router: GET / splits; GET /:orgId/recharge validates id and delegates', async () => {
  const app = express();
  app.use('/api/admin/organizations', createOrgsRouter({
    orgUrl: 'https://org.example',
    s2s: async () => ({
      status: 200,
      data: {
        data: [
          { id: 'free-1', name: 'Free', is_default: true },
          { id: 'paid-1', name: 'Paid', is_default: false },
        ],
        meta: { total: 2 },
      },
    }),
    getRecharge: async ({ orgId }) => ({ orgId, balanceCredits: 42 }),
  }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message, code: err.code }));

  const server = await listen(app);
  try {
    const list = await fetch(`${server.url}/api/admin/organizations`);
    assert.equal(list.status, 200);
    const body = await list.json();
    assert.deepEqual(body.counts, { total: 2, default: 1, normal: 1 });
    assert.equal(body.default[0].id, 'free-1');

    const ok = await fetch(`${server.url}/api/admin/organizations/paid-1/recharge`);
    assert.deepEqual(await ok.json(), { orgId: 'paid-1', balanceCredits: 42 });

    const bad = await fetch(`${server.url}/api/admin/organizations/bad%20id%21/recharge`);
    assert.equal(bad.status, 400);
  } finally {
    await server.close();
  }
});
