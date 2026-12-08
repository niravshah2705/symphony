// The resume read, tested on the shapes the live controller answers with: a
// GetTask task carrying `history` (every message of the turn, user first), and —
// for a store that prunes it — the artifact fallback that still shows the agent's
// side. Thought parts never replay as content, files replay as chips without
// bytes, and a journal that restates an answered question cannot double it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { transcriptFromTasks } from '../src/agui/history.ts';
import type { A2ATask } from '../src/kagent/a2a.ts';

const turnTask: A2ATask = {
  id: 'task-1',
  contextId: 'ctx-1',
  status: { state: 'TASK_STATE_COMPLETED' },
  history: [
    {
      messageId: 'msg-u1',
      role: 'ROLE_USER',
      parts: [
        { text: 'add the footer' },
        { raw: 'iVBORw0KGgo=', mediaType: 'image/png', filename: 'mock.png' },
      ],
    },
    {
      messageId: 'msg-a1',
      role: 'ROLE_AGENT',
      parts: [
        { text: 'planning the change', metadata: { 'kagent.dev/a2a/thought': true } },
        {
          data: { id: 'call-1', name: 'Edit', args: { path: 'footer.tsx' } },
          metadata: { 'kagent.dev/a2a/part-type': 'function_call' },
        },
        {
          data: { id: 'call-1', name: 'Edit', response: { exit: 0 } },
          metadata: { 'kagent.dev/a2a/part-type': 'function_response' },
        },
        { text: 'Done — footer added.' },
      ],
    },
  ],
  artifacts: [{ artifactId: 'art-1', parts: [{ text: 'Done — footer added.' }] }],
};

test('a journalled turn replays user and agent lines in order', () => {
  const { messages, journalAvailable } = transcriptFromTasks([turnTask]);
  assert.equal(journalAvailable, true);
  assert.deepEqual(
    messages.map((m) => [m.role, m.content]),
    [
      ['user', 'add the footer'],
      ['assistant', 'Done — footer added.'],
    ],
  );
  assert.deepEqual(messages[0]?.attachments, [{ name: 'mock.png', mimeType: 'image/png' }]);
  assert.deepEqual(messages[1]?.toolCalls, [
    { id: 'call-1', name: 'Edit', done: true, args: '{"path":"footer.tsx"}', result: '{"exit":0}' },
  ]);
});

test('thought text never lands in the replayed content', () => {
  const { messages } = transcriptFromTasks([turnTask]);
  assert.ok(!messages.some((m) => m.content.includes('planning')));
});

test('a pruned journal falls back to the artifacts', () => {
  const pruned: A2ATask = {
    id: 'task-2',
    contextId: 'ctx-1',
    status: { state: 'TASK_STATE_COMPLETED' },
    artifacts: [
      { artifactId: 'a', parts: [{ text: 'thinking…', metadata: { 'kagent.dev/a2a/thought': true } }] },
      { artifactId: 'b', parts: [{ text: 'the answer' }] },
    ],
  };
  const { messages, journalAvailable } = transcriptFromTasks([pruned]);
  assert.equal(journalAvailable, false);
  assert.deepEqual(
    messages.map((m) => [m.role, m.content]),
    [['assistant', 'the answer']],
  );
});

test('a restated user question keeps one copy; two distinct assistant answers survive', () => {
  const restated: A2ATask = {
    id: 'task-3',
    contextId: 'ctx-1',
    history: [
      { messageId: 'q', role: 'ROLE_USER', parts: [{ text: 'hi' }] },
      { messageId: 'q2', role: 'ROLE_USER', parts: [{ text: 'hi' }] },
      { messageId: 'a1', role: 'ROLE_AGENT', parts: [{ text: 'hello' }] },
      { messageId: 'a2', role: 'ROLE_AGENT', parts: [{ text: 'hello' }] },
    ],
  };
  const { messages } = transcriptFromTasks([restated]);
  assert.deepEqual(
    messages.map((m) => m.content),
    ['hi', 'hello', 'hello'],
  );
});

test('the same assistant message id stated twice keeps one copy', () => {
  const doubled: A2ATask = {
    id: 'task-3b',
    contextId: 'ctx-1',
    history: [
      { messageId: 'a1', role: 'ROLE_AGENT', parts: [{ text: 'hello' }] },
      { messageId: 'a1', role: 'ROLE_AGENT', parts: [{ text: 'hello' }] },
    ],
  };
  const { messages } = transcriptFromTasks([doubled]);
  assert.deepEqual(
    messages.map((m) => m.content),
    ['hello'],
  );
});

test('an assistant turn of unrecognised parts still surfaces', () => {
  const drifted: A2ATask = {
    id: 'task-4',
    contextId: 'ctx-1',
    history: [
      { messageId: 'u', role: 'ROLE_USER', parts: [{ text: 'do the thing' }] },
      {
        messageId: 'a',
        role: 'ROLE_AGENT',
        parts: [
          { text: 'thinking', metadata: { 'kagent.dev/a2a/thought': true } },
          { data: { callId: 'x', tool: 'Bash' }, metadata: { 'other/part-type': 'function_call' } },
        ],
      },
    ],
  };
  const { messages } = transcriptFromTasks([drifted]);
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'assistant'],
  );
});

test('a task with neither history nor text contributes nothing', () => {
  const empty: A2ATask = { id: 'task-5', contextId: 'ctx-1', history: [] };
  const { messages, journalAvailable } = transcriptFromTasks([empty]);
  assert.deepEqual(messages, []);
  assert.equal(journalAvailable, false);
});

test('message ids stay unique across tasks', () => {
  const a: A2ATask = { id: 't', contextId: 'c', history: [{ messageId: 'x', role: 'ROLE_USER', parts: [{ text: 'one' }] }] };
  const b: A2ATask = { id: 't', contextId: 'c', history: [{ messageId: 'x', role: 'ROLE_AGENT', parts: [{ text: 'two' }] }] };
  const { messages } = transcriptFromTasks([a, b]);
  assert.equal(new Set(messages.map((m) => m.id)).size, 2);
});
