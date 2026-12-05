'use strict';

const test = require('node:test');
const assert = require('node:assert');

// Provider-neutral budget engine tests (the local lmstudio/ollama/omlx arms and
// their lmstudioMaxTokens / lmstudioPromptBudget / clampContextWindow helpers
// were removed with the local providers; codex-budget.test.js covers the
// surviving codex/huggingface budget surface).
const { trimMessagesForBudget, estimateMessageTokens } = require('./llm');
const { SystemMessage, HumanMessage, AIMessage, ToolMessage } = require('@langchain/core/messages');

/* ------------------------- trimMessagesForBudget ------------------------ */

const CPT = 4; // chars-per-token for deterministic test arithmetic

// system + first human (the task) + two read tool-calls with large results + a
// final assistant turn — the shape of a long deep-agent coding run.
function buildConvo() {
  return [
    new SystemMessage('S'.repeat(400)),
    new HumanMessage('H'.repeat(400)),
    new AIMessage({ content: '', tool_calls: [{ id: '1', name: 'read', args: { path: 'a.js' } }] }),
    new ToolMessage({ content: 'T'.repeat(20000), tool_call_id: '1' }),
    new AIMessage({ content: '', tool_calls: [{ id: '2', name: 'read', args: { path: 'b.js' } }] }),
    new ToolMessage({ content: 'T'.repeat(20000), tool_call_id: '2' }),
    new AIMessage('final summary of the work done'),
  ];
}

test('trimMessagesForBudget returns the history unchanged when it already fits', () => {
  const msgs = buildConvo();
  assert.strictEqual(trimMessagesForBudget(msgs, 1_000_000, CPT), msgs);
});

test('trimMessagesForBudget is a pass-through when trimming is disabled (budget 0)', () => {
  const msgs = buildConvo();
  assert.strictEqual(trimMessagesForBudget(msgs, 0, CPT), msgs);
});

test('trimMessagesForBudget keeps system + first human + most recent turn, drops the middle', () => {
  const msgs = buildConvo();
  const [sys, human, , , , , lastAi] = msgs;
  const budget = estimateMessageTokens(sys, CPT) + estimateMessageTokens(human, CPT) + estimateMessageTokens(lastAi, CPT) + 5;
  const out = trimMessagesForBudget(msgs, budget, CPT);
  assert.deepStrictEqual(out, [sys, human, lastAi]);
});

test('trimMessagesForBudget never leaves an orphaned tool result leading the tail', () => {
  const msgs = buildConvo();
  const [sys, human, , tool1, , tool2, lastAi] = msgs;
  // Budget fits tool2 + lastAi but not the assistant turn that requested tool2, so a
  // naive tail would start on tool2 (orphaned) — it must be dropped instead.
  const budget =
    estimateMessageTokens(sys, CPT) +
    estimateMessageTokens(human, CPT) +
    estimateMessageTokens(lastAi, CPT) +
    estimateMessageTokens(tool2, CPT) +
    5;
  const out = trimMessagesForBudget(msgs, budget, CPT);
  assert.deepStrictEqual(out, [sys, human, lastAi]);
  assert.ok(!out.includes(tool1) && !out.includes(tool2));
  assert.notStrictEqual(out[out.length - 1]._getType(), 'tool');
});
