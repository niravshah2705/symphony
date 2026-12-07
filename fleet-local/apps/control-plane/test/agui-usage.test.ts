// The token readout, end to end on the BFF side: the A2A task's usageMetadata is
// parsed by inspectFrame (both proto-JSON spellings), recorded by the encoder as
// the run's final totals, and re-spoken as the CUSTOM fleet.dev/usage event that
// lands between the answer's close and RUN_FINISHED. A run that reported nothing
// emits no event — the strip hides, it does not show zeros.

import test from 'node:test';
import assert from 'node:assert/strict';
import { USAGE_CUSTOM_EVENT } from '@fleet-local/shared';
import { inspectFrame } from '../src/a2a/translate.ts';
import { createTurnEncoder } from '../src/agui/encode.ts';
import type { Settlement } from '../src/a2a/contract.ts';

const IDENTITY = { threadId: 'ctx-1', runId: 'task-1' };
const settle = (outcome: Settlement['outcome'], reason: string | null = null): Settlement => ({ outcome, reason });

test('inspectFrame reads camelCase usageMetadata', () => {
  const frame = inspectFrame(
    JSON.stringify({
      task: { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, usageMetadata: { inputTokens: 1200, outputTokens: 340, totalTokens: 1540 } },
    }),
  );
  assert.deepEqual(frame?.usage, { inputTokens: 1200, outputTokens: 340, totalTokens: 1540 });
});

test('inspectFrame reads snake_case usage on a status update', () => {
  const frame = inspectFrame(
    JSON.stringify({
      statusUpdate: { taskId: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, usage: { input_tokens: 10, output_tokens: 5 } },
    }),
  );
  assert.deepEqual(frame?.usage, { inputTokens: 10, outputTokens: 5 });
});

test('inspectFrame drops non-numeric and absent usage', () => {
  const frame = inspectFrame(
    JSON.stringify({ task: { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, usageMetadata: { inputTokens: 'many', totalTokens: null } } }),
  );
  assert.equal(frame?.usage, undefined);
});

test('a completed run emits the usage event before RUN_FINISHED', () => {
  const encoder = createTurnEncoder(IDENTITY);
  const events = [
    ...encoder.started(),
    ...encoder.frame({ view: 'artifact-update', answer: 'done' }),
    ...encoder.frame({ view: 'task', state: 'completed', usage: { inputTokens: 1731, outputTokens: 105, totalTokens: 1836 } }),
    ...encoder.end({ settlement: settle('completed'), state: 'completed' }),
  ];
  const types = events.map((event) => event.type);
  const usageIndex = types.lastIndexOf('CUSTOM');
  assert.ok(usageIndex >= 0);
  assert.equal(events[usageIndex]?.name, USAGE_CUSTOM_EVENT);
  assert.deepEqual(events[usageIndex]?.value, { inputTokens: 1731, outputTokens: 105, totalTokens: 1836 });
  assert.equal(types.at(-1), 'RUN_FINISHED');
  assert.ok(usageIndex < types.length - 1);
});

test('the last frame carrying usage wins — streamed totals are cumulative', () => {
  const encoder = createTurnEncoder(IDENTITY);
  const events = [
    ...encoder.started(),
    ...encoder.frame({ view: 'status-update', state: 'working', usage: { inputTokens: 10, outputTokens: 5 } }),
    ...encoder.frame({ view: 'status-update', state: 'working', usage: { inputTokens: 10, outputTokens: 9 } }),
    ...encoder.end({ settlement: settle('completed'), state: 'completed' }),
  ];
  const usage = events.filter((event) => event.name === USAGE_CUSTOM_EVENT);
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0]?.value, { inputTokens: 10, outputTokens: 9 });
});

test('a run with no usage reported emits no usage event', () => {
  const encoder = createTurnEncoder(IDENTITY);
  const events = [
    ...encoder.started(),
    ...encoder.frame({ view: 'artifact-update', answer: 'ok' }),
    ...encoder.end({ settlement: settle('completed'), state: 'completed' }),
  ];
  assert.equal(events.filter((event) => event.name === USAGE_CUSTOM_EVENT).length, 0);
});

test('a paused run emits no usage event', () => {
  const encoder = createTurnEncoder(IDENTITY);
  const events = [
    ...encoder.started(),
    ...encoder.frame({ view: 'status-update', state: 'input-required', statusMessage: 'approve?', usage: { inputTokens: 20, outputTokens: 2 } }),
    ...encoder.end({ settlement: settle('awaiting_input', 'the agent asked a question'), state: 'input-required' }),
  ];
  assert.equal(events.filter((event) => event.name === USAGE_CUSTOM_EVENT).length, 0);
  assert.equal(events.at(-1)?.type, 'RUN_FINISHED');
});
