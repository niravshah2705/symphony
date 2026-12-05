// The reload half of a pause: a browser that arrives after RUN_FINISHED has no stream to
// read, so the card is rebuilt from GetTask. The frame that answers is NOT the streamed one —
// a GetTask reply is a bare Task with no `task`/`statusUpdate` wrapper — so this suite holds
// the real captured shape, and the fact that the deadline comes from the row rather than the
// task, because the sweep that expires the pause reads the column.

import test from 'node:test';
import assert from 'node:assert/strict';
import { pendingFromTask } from '../src/agui/pending.ts';
import { inspectFrame } from '../src/a2a/translate.ts';

const TASK = '01a2446a-a1ec-7853-be4f-0766feb38161';
const UNTIL = '2026-12-05T04:31:27.174Z';

// Captured from the live tenant (GetTask on a task the release claude harness parked).
const parked = {
  jsonrpc: '2.0',
  id: 1,
  result: {
    id: TASK,
    contextId: '01a2446a-9c71-73e9-afce-2d7f8449b492',
    artifacts: [
      {
        artifactId: '01a2446a-db15-7d15-889c-261c940d9a7d',
        parts: [{ data: { id: 'call-1', name: 'mcp__mcp-webfetch-b75266b5__fetch', args: { url: 'https://example.com' } }, metadata: { 'kagent.dev/a2a/part-type': 'function_call' } }],
      },
    ],
    status: {
      state: 'TASK_STATE_INPUT_REQUIRED',
      timestamp: '2026-12-05T04:16:26.922Z',
      message: {
        messageId: '01a2446a-dd6b-770e-867b-181cf51640c4',
        taskId: TASK,
        role: 'ROLE_AGENT',
        parts: [{ text: 'Claude requires approval before calling mcp__mcp-webfetch-b75266b5__fetch.' }],
        extensions: ['https://kagent.dev/extensions/hitl/v1'],
        metadata: {
          'https://kagent.dev/extensions/hitl/v1': {
            type: 'tool_approval_request',
            tools: [{ id: '8b9e0e42', call_id: 'call-1', name: 'mcp__mcp-webfetch-b75266b5__fetch', args: { url: 'https://example.com' } }],
          },
        },
      },
    },
  },
};

test('a parked task read back re-serves the same interrupt the stream announced', () => {
  const interrupt = pendingFromTask({ id: TASK, awaitingUntil: UNTIL }, parked);
  // The id is the task, so the resume the card posts is the resume the live stream asked for.
  assert.equal(interrupt?.id, TASK);
  assert.equal(interrupt?.reason, 'input-required');
  assert.match(interrupt?.message ?? '', /requires approval/);
  assert.equal(interrupt?.expiresAt, UNTIL, 'the deadline is the row column, not a second clock');
  assert.equal(interrupt?.metadata?.hitl?.type, 'tool_approval_request');
  assert.deepEqual((interrupt?.metadata?.hitl?.tools as unknown[]), [
    { id: '8b9e0e42', call_id: 'call-1', name: 'mcp__mcp-webfetch-b75266b5__fetch', args: { url: 'https://example.com' } },
  ]);
});

// The frame reader is shared with the streaming pump, and a bare Task is the shape only a
// read produces. If locateFrame misses it, the reload says "nothing is paused" about a pause
// the harness is still holding — the failure mode this whole path exists to avoid.
test('inspectFrame recognises a bare Task, not only a wrapped frame', () => {
  const frame = inspectFrame(JSON.stringify(parked));
  assert.equal(frame?.view, 'task');
  assert.equal(frame?.taskId, TASK);
  assert.equal(frame?.state, 'input-required');
});

test('a task that moved on is not a pause', () => {
  for (const state of ['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_WORKING']) {
    const body = { jsonrpc: '2.0', id: 1, result: { id: TASK, status: { state } } };
    assert.equal(pendingFromTask({ id: TASK, awaitingUntil: UNTIL }, body), null, `${state} must not render a card`);
  }
  // auth-required is the second pause the encoder knows, so a reload must know it too.
  const auth = pendingFromTask({ id: TASK }, { jsonrpc: '2.0', result: { id: TASK, status: { state: 'TASK_STATE_AUTH_REQUIRED' } } });
  assert.equal(auth?.reason, 'auth-required');
  // No row deadline (a pause written before the column existed) still answers, just without a
  // countdown — refusing to render it would strand the task with no way to reply.
  assert.equal(pendingFromTask({ id: TASK }, parked)?.expiresAt, undefined);
});
