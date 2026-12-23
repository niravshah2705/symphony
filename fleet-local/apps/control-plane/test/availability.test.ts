import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeAvailability,
  modelsFromAgentNames,
  modelsFromAgentRecord,
  unavailableModel,
} from '../src/onboarding/availability.ts';
import type { ProjectRow } from '../src/db/projects.ts';

const project = { agent_namespace: 'tenant-abc', agent_name: 'agent-qoder-worker' } as ProjectRow;

test('modelsFromAgentNames parses every naming mode to the model segment', () => {
  assert.deepEqual(
    modelsFromAgentNames([
      'agent-qoder-a2ui-worker', // dedicated
      'agent-qoder-a2ui-worker-1e4d68f4', // shared (token suffix)
      'demo-agent-qoder-a2ui-worker', // legacy (slug prefix)
      'agent-mock-worker',
      'workerpool-abc', // no model segment → dropped
      '',
    ]),
    ['qoder-a2ui', 'mock'],
  );
});

test('the record half keeps its namespace guard and feeds the same parser', () => {
  const record = { agentNames: ['agent-qoder-a2ui-worker'], namespace: 'tenant-abc' };
  assert.deepEqual(modelsFromAgentRecord(record, project), {
    models: ['qoder-a2ui'],
    defaultModel: 'qoder',
  });
  // A record for another namespace describes another provisioning.
  assert.equal(modelsFromAgentRecord({ ...record, namespace: 'tenant-other' }, project), undefined);
});

test('merge: record first, cluster union, unknown stays unknown', () => {
  const db = { models: ['qoder'], defaultModel: 'qoder' };
  // No cluster answer (cache miss) must never turn "unknown" into a prune.
  assert.equal(mergeAvailability(db, undefined), db);
  assert.equal(mergeAvailability(db, []), db);
  assert.equal(mergeAvailability(undefined, undefined), undefined);
  // Cluster-only (the manual `kubectl apply` before any onboarding record exists).
  assert.deepEqual(mergeAvailability(undefined, ['qoder-a2ui']), { models: ['qoder-a2ui'] });
  const merged = mergeAvailability(db, ['qoder-a2ui', 'qoder']);
  assert.deepEqual(merged.models, ['qoder', 'qoder-a2ui']);
  // defaultModel stays the project's own claim — a discovered CR does not re-point it.
  assert.equal(merged.defaultModel, 'qoder');
});

test('unavailableModel reads the merged answer, not just the record', () => {
  const merged = mergeAvailability({ models: ['qoder'] }, ['qoder-a2ui']);
  assert.equal(unavailableModel('qoder-a2ui', merged), undefined);
  assert.deepEqual(unavailableModel('mock', merged), ['qoder', 'qoder-a2ui']);
  // Unknown availability is never a veto.
  assert.equal(unavailableModel('mock', mergeAvailability(undefined, [])), undefined);
});
