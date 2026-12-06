'use strict';

// The composer's intent-aware suggestions must project the server's chat-agent
// verdicts without re-deciding them: active when the gateway offers an agent
// serving the intent, disabled with the server's reason when only blocked
// agents serve it, and enabled-but-unscoped (fallback) when nothing claims it.
// This exercises the real derivation by evaluating just that section out of
// the agent view, the same seam coverage-rail-view.test.js uses.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
const START = SOURCE.indexOf('/* ---------------- intent-aware suggestions ----------------');
const END = SOURCE.indexOf('\nfunction renderAgentRail');
assert.ok(START > 0 && END > START, 'the suggestions section must stay delimited for this test');
const SECTION = SOURCE.slice(START, END);

const context = vm.createContext({});
vm.runInContext(`${SECTION}\nthis.__api = { SUGGESTION_CATALOG, deriveSuggestionStates, suggestionTitle };`, context);
const { deriveSuggestionStates, suggestionTitle } = context.__api;

const payload = (agents = [], excluded = []) => ({ workflows: [{ id: 'wf-1', name: 'Flow', agents, excluded }] });

test('an offered agent serving an intent makes that suggestion active, lowest sequence first', () => {
  const states = deriveSuggestionStates(payload([
    { nodeId: 'late', name: 'Late coder', intents: ['implementation'], sequence: 5, backend: 'substrate' },
    { nodeId: 'early', name: 'Early coder', intents: ['implementation'], sequence: 2, backend: 'substrate' },
  ]));
  const impl = states.get('implementation');
  assert.equal(impl.state, 'active');
  assert.equal(impl.sequence, 2, 'the waterfall stage that serves the intent earliest wins');
  assert.equal(impl.target.workflowId, 'wf-1');
  assert.equal(impl.target.nodeId, 'early');
  assert.equal(impl.target.name, 'Early coder');
});

test('only-blocked agents disable the suggestion with the server reason', () => {
  const states = deriveSuggestionStates(payload([], [
    { nodeId: 'mon', name: 'Monitor', intents: ['troubleshooting'], sequence: 7, reason: 'gate_unassessed', detail: 'Specs Gate: 1 of 1 cards have not been assessed.' },
  ]));
  const t = states.get('troubleshooting');
  assert.equal(t.state, 'disabled');
  assert.equal(t.sequence, 7);
  assert.match(suggestionTitle(t), /^Not reached yet: Specs Gate/);
});

test('a persona denial reads as an access answer, distinct from a gate', () => {
  const states = deriveSuggestionStates(payload([], [
    { nodeId: 'idea', name: 'Ideation', intents: ['business'], sequence: 0, reason: 'persona_denied', detail: 'The "Ideation" category is not granted to the builder persona.' },
  ]));
  assert.equal(states.get('business').state, 'disabled');
  assert.match(suggestionTitle(states.get('business')), /^Your role isn't granted this/);
});

test('graph intent coverage disables an un-offered stage behind a barrier', () => {
  const states = deriveSuggestionStates({ workflows: [{ id: 'wf-1', name: 'Flow', agents: [], excluded: [], intents: {
    business: { sequence: 3, blocked: true, reason: 'gate_unassessed', detail: 'Specs Gate: 1 of 1 cards have not been assessed.' },
  } }] });
  const business = states.get('business');
  assert.equal(business.state, 'disabled', 'the waterfall counts a stage the chat picker never showed');
  assert.equal(business.sequence, 3);
  assert.match(suggestionTitle(business), /^Not reached yet: Specs Gate/);
});

test('a reachable but un-offered stage activates the suggestion without a target', () => {
  const states = deriveSuggestionStates({ workflows: [{ id: 'wf-1', name: 'Flow', agents: [], excluded: [], intents: {
    implementation: { sequence: 1, blocked: false },
  } }] });
  const impl = states.get('implementation');
  assert.equal(impl.state, 'active');
  assert.equal(impl.target, null, 'nothing is chat-pickable yet, so the classifier routes it');
  assert.equal(impl.sequence, 1);
});

test('a reachable stage in any graph wins over a blocked one elsewhere', () => {
  const states = deriveSuggestionStates({ workflows: [
    { id: 'a', name: 'A', agents: [], excluded: [], intents: { business: { sequence: 0, blocked: true, reason: 'gate_unassessed', detail: 'x' } } },
    { id: 'b', name: 'B', agents: [], excluded: [], intents: { business: { sequence: 5, blocked: false } } },
  ] });
  assert.equal(states.get('business').state, 'active');
});
test('unclaimed intents fall back to the enabled static row', () => {
  const states = deriveSuggestionStates(payload([
    { nodeId: 'early', name: 'Early coder', intents: ['implementation'], sequence: 0, backend: 'substrate' },
  ]));
  assert.equal(states.get('implementation').state, 'active');
  for (const intent of ['knowledge', 'business', 'troubleshooting']) {
    assert.equal(states.get(intent).state, 'fallback');
  }
});

test('a null or malformed payload degrades to the full static list', () => {
  for (const payloadValue of [null, undefined, {}, { workflows: null }]) {
    const states = deriveSuggestionStates(payloadValue);
    assert.equal(states.size, 4);
    for (const state of states.values()) assert.equal(state.state, 'fallback');
  }
});

test('a kagent-backed active item never auto-targets, since kagent chat answers 501', () => {
  const states = deriveSuggestionStates(payload([
    { nodeId: 'k', name: 'K agent', intents: ['implementation'], sequence: 1, backend: 'kagent' },
  ]));
  const impl = states.get('implementation');
  assert.equal(impl.state, 'active');
  assert.equal(impl.target, null);
});

test('the row orders by workflow sequence, with static position as the tiebreak', () => {
  const states = deriveSuggestionStates(payload([
    { nodeId: 'mon', name: 'Monitor', intents: ['troubleshooting'], sequence: 0, backend: 'substrate' },
  ]));
  const sorted = [...states.entries()]
    .map(([intent, verdict], index) => ({ intent, key: verdict.sequence ?? index, index }))
    .sort((a, b) => (a.key - b.key) || (a.index - b.index));
  assert.deepEqual(sorted.map((row) => row.intent), ['knowledge', 'troubleshooting', 'business', 'implementation'],
    'the gated item sorts to its waterfall position; unclaimed items keep their catalog positions');
});

test('every composer intent is derivable from a row, and unknown reasons still title', () => {
  assert.equal(suggestionTitle({ reason: 'mystery' }), 'Not available');
  assert.equal(suggestionTitle({ reason: 'mystery', detail: 'because' }), 'Not available: because');
});
