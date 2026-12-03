'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

// Isolate the JSON store to a temp dir BEFORE requiring it, so the run never
// reads or writes the real data/store.json.
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'store-conversations-'));
process.env.SOFTWARE_FACTORY_DATA_DIR = TMP_DIR;

const store = require('./store');

test('a conversation keeps its pipeline run id across a write and reload', () => {
  const created = store.addConversation({
    title: 'Planner: Neon Isles',
    orgId: 'org-1',
    nativeProjectId: 'project-1',
    pipelineRunId: 'run-abc',
  });
  assert.equal(created.pipelineRunId, 'run-abc');
  assert.equal(store.getConversation(created.id).pipelineRunId, 'run-abc');
  assert.equal(store.listConversations().find((c) => c.id === created.id).pipelineRunId, 'run-abc');
});

test('a thread that started no durable run stores no run id at all', () => {
  const created = store.addConversation({ title: 'Plain thread', orgId: 'org-1' });
  assert.equal('pipelineRunId' in created, false);
  assert.equal('pipelineRunId' in store.getConversation(created.id), false);
});

test('an oversized run id is bounded rather than stored verbatim', () => {
  const created = store.addConversation({ title: 'Long', pipelineRunId: 'r'.repeat(400) });
  assert.equal(created.pipelineRunId.length, 200);
});

test('normalizeStore does not strip the run id from a stored thread', () => {
  const normalized = store.normalizeStore({
    conversations: [{ id: 'conv_1', title: 'T', messages: [], pipelineRunId: 'run-keep' }],
  });
  assert.equal(normalized.conversations[0].pipelineRunId, 'run-keep');
});

test.after(() => fs.rmSync(TMP_DIR, { recursive: true, force: true }));
