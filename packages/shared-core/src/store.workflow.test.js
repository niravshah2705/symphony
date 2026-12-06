'use strict';

// Isolate the store on a throwaway data dir BEFORE requiring it: the backend is
// bound at module load from CONFIG (file backend + SOFTWARE_FACTORY_DATA_DIR).
const os = require('node:os');
const fs = require('node:fs');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(os.tmpdir() + '/workflow-store-');

const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('./store.js');

test('normalizeStore seeds the workflow designer v2 collections', () => {
  const normalized = store.normalizeStore({});
  assert.deepEqual(normalized.workflows, []);
  assert.deepEqual(normalized.agents, []);
  assert.deepEqual(normalized.personaGrants, []);
  assert.deepEqual(normalized.globalWorkflows, []);
  assert.deepEqual(normalized.workflowBindings, []);
  assert.deepEqual(normalized.userProfiles, {});
  assert.equal(normalized.workflowGraphsSeededAt, null);
  assert.equal(normalized.globalWorkflowsSeededAt, null);
});

test('normalizeStore keeps stored workflow records and coerces junk to safe shapes', () => {
  const normalized = store.normalizeStore({
    workflows: [{ id: 'w1', name: 'Flow' }],
    agents: 'not-an-array',
    personaGrants: [{ id: 'grant-builder', persona: 'builder', allowedCategories: ['Coding'] }],
    userProfiles: {
      'uid-1': { persona: 'builder', displayName: 'Nirav', extra: 'dropped?' },
      'uid-2': 'junk',
      '': { persona: 'sre' },
    },
  });
  assert.deepEqual(normalized.workflows, [{ id: 'w1', name: 'Flow' }]);
  assert.deepEqual(normalized.agents, []);
  assert.equal(normalized.personaGrants.length, 1);
  assert.deepEqual(normalized.userProfiles, { 'uid-1': { persona: 'builder', displayName: 'Nirav' } });
});

test('normalizeStore seeds and coerces the anonymous gallery collections', () => {
  const empty = store.normalizeStore({});
  assert.deepEqual(empty.workflowCards, []);
  assert.deepEqual(empty.atespaceAgents, []);
  assert.equal(empty.workflowCardsSeededAt, null);
  assert.equal(empty.atespaceAgentsSeededAt, null);
  const kept = store.normalizeStore({
    workflowCards: [{ id: 'card-planning' }],
    atespaceAgents: 'not-an-array',
    workflowCardsSeededAt: 42,
    atespaceAgentsSeededAt: '2026-12-06T00:00:00.000Z',
  });
  assert.deepEqual(kept.workflowCards, [{ id: 'card-planning' }]);
  assert.deepEqual(kept.atespaceAgents, []);
  assert.equal(kept.workflowCardsSeededAt, null);
  assert.equal(kept.atespaceAgentsSeededAt, '2026-12-06T00:00:00.000Z');
});

test('workflow collections shard per-record like the other collection keys', () => {
  for (const key of ['workflows', 'agents', 'personaGrants', 'globalWorkflows', 'workflowBindings', 'workflowCards', 'atespaceAgents', 'workflowRuns']) {
    assert.ok(store.STORE_COLLECTION_KEYS.includes(key), `${key} must be a collection key`);
  }
  assert.ok(store.STORE_MAIN_KEYS.includes('userProfiles'));
  // The seed marker lives in the main document: a key the backend does not
  // list is a key that silently never persists, and every tenant would
  // re-seed on the next deploy.
  assert.ok(store.STORE_MAIN_KEYS.includes('workflowGraphsSeededAt'));
  assert.ok(store.STORE_MAIN_KEYS.includes('globalWorkflowsSeededAt'));
  assert.ok(store.STORE_MAIN_KEYS.includes('workflowCardsSeededAt'));
  assert.ok(store.STORE_MAIN_KEYS.includes('atespaceAgentsSeededAt'));
});

// A key listed in neither list is written to a document the backend never reads
// back (prod-only data loss, green in file-backend tests); a key listed in both
// is written twice and whichever mirror last wins decides what a read returns.
// Neither is visible from any test that only exercises one of the two backends,
// so the partition is asserted structurally instead.
test('every persisted collection is a main key xor a collection key', () => {
  const keys = Object.keys(store.normalizeStore({}));
  assert.ok(keys.length > 20, 'normalizeStore must enumerate the whole store shape');
  for (const key of keys) {
    const main = store.STORE_MAIN_KEYS.includes(key);
    const collection = store.STORE_COLLECTION_KEYS.includes(key);
    assert.notEqual(main, collection, `${key} must be in exactly one of STORE_MAIN_KEYS / STORE_COLLECTION_KEYS (main=${main} collection=${collection})`);
  }
  for (const key of [...store.STORE_MAIN_KEYS, ...store.STORE_COLLECTION_KEYS]) {
    assert.ok(keys.includes(key), `${key} is a routed key that normalizeStore does not produce`);
  }
});

test('the global graph and project binding collections round-trip', () => {
  const normalized = store.normalizeStore({
    globalWorkflows: [{ id: 'full-lifecycle', name: 'Full lifecycle - Ideation to Deploy', scope: 'global' }],
    workflowBindings: [{ id: 'p1', projectId: 'p1', workflowId: 'full-lifecycle', locked: true }],
  });
  assert.equal(normalized.globalWorkflows.length, 1);
  assert.equal(normalized.workflowBindings[0].workflowId, 'full-lifecycle');
  assert.deepEqual(store.normalizeStore({ globalWorkflows: 'junk', workflowBindings: null }).globalWorkflows, []);
  assert.deepEqual(store.normalizeStore({ globalWorkflows: 'junk', workflowBindings: null }).workflowBindings, []);
});

test('the seed marker survives a round trip and junk reads as never-seeded', () => {
  const stamp = '2026-11-18T00:00:00.000Z';
  assert.equal(store.normalizeStore({ workflowGraphsSeededAt: stamp }).workflowGraphsSeededAt, stamp);
  assert.equal(store.normalizeStore({ workflowGraphsSeededAt: 1731859200000 }).workflowGraphsSeededAt, null);
  assert.equal(store.normalizeStore({ workflowGraphsSeededAt: {} }).workflowGraphsSeededAt, null);
  assert.equal(store.normalizeStore({ globalWorkflowsSeededAt: stamp }).globalWorkflowsSeededAt, stamp);
  assert.equal(store.normalizeStore({ globalWorkflowsSeededAt: 1731859200000 }).globalWorkflowsSeededAt, null);
});
