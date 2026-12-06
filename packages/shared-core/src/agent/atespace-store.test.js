'use strict';

// Isolate the store on a throwaway data dir BEFORE requiring it (see
// global-store.test.js for the rationale).
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-atespace-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../store.js');
const store = require('./atespace-store.js');
const defaults = require('../workflow-defaults.js');
const { DEFAULT_ATESPACE } = require('./substrate.js');

function resetLegacy() {
  core.writeLegacyStore({ ...core.normalizeStore({}), atespaceAgents: [], atespaceAgentsSeededAt: null });
}

test('normalize requires id + agentId and defaults the atespace', () => {
  assert.equal(store.normalizeAtespaceAgent({ id: '', agentId: 'planning' }), null);
  assert.equal(store.normalizeAtespaceAgent({ id: 'a', agentId: '' }), null);
  const agent = store.normalizeAtespaceAgent({ id: 'atespace-planning', agentId: 'planning', name: 'Planning Agent' });
  assert.ok(agent);
  assert.equal(agent.atespace, DEFAULT_ATESPACE);
  assert.equal(agent.listed, true);
});

test('the seed mirrors the platform profiles once and never resurrects a deletion', () => {
  resetLegacy();
  const first = store.seedAtespaceAgents();
  assert.equal(first.seeded, true);
  assert.equal(first.agents, defaults.cloneDefaults().agentProfiles.length);

  assert.equal(store.seedAtespaceAgents().seeded, false);

  core.writeLegacyStore({ ...core.readLegacyStore(), atespaceAgents: [] });
  assert.deepEqual(store.listAtespaceAgents(), []);
  assert.equal(store.seedAtespaceAgents().seeded, false);
  assert.deepEqual(store.listAtespaceAgents(), []);
});

test('listAtespaceAgents filters unlisted records out for public reads', () => {
  resetLegacy();
  store.putAtespaceAgent({ id: 'atespace-a', agentId: 'planning', name: 'A', order: 2 });
  store.putAtespaceAgent({ id: 'atespace-b', agentId: 'coding', name: 'B', order: 1 });
  store.putAtespaceAgent({ id: 'atespace-c', agentId: 'testing', name: 'C', listed: false });
  const publicList = store.listAtespaceAgents({ listedOnly: true });
  assert.deepEqual(publicList.map((a) => a.id), ['atespace-b', 'atespace-a']);
});

test('putAtespaceAgent bumps revision and conflicts on a stale write', () => {
  resetLegacy();
  const created = store.putAtespaceAgent({ id: 'atespace-a', agentId: 'planning' }, { actor: 'platform@t.test' });
  assert.equal(created.ok, true);
  assert.equal(created.agent.revision, 1);
  assert.equal(created.agent.updatedBy, 'platform@t.test');
  const stale = store.putAtespaceAgent({ id: 'atespace-a', agentId: 'planning' }, { expectedRevision: 0 });
  assert.equal(stale.conflict, true);
  const updated = store.putAtespaceAgent({ id: 'atespace-a', agentId: 'planning', name: 'Renamed' }, { expectedRevision: 1 });
  assert.equal(updated.ok, true);
  assert.equal(updated.agent.revision, 2);
});

test('a broken stored record is skipped on read', () => {
  resetLegacy();
  core.writeLegacyStore({
    ...core.readLegacyStore(),
    atespaceAgents: [
      { id: 'atespace-a', agentId: 'planning' },
      { id: '', agentId: 'planning' },
      'not-an-object',
    ],
  });
  assert.deepEqual(store.listAtespaceAgents().map((a) => a.id), ['atespace-a']);
});
