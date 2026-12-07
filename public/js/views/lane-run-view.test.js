'use strict';

// The Lane rail must project a run row without inventing anything: the status tone, the
// sentence under a step, what a parked lane is holding for, and the two honesty lists.
// It exercises the real functions by evaluating just that section out of the agent view,
// the same seam agent-suggestions.test.js uses.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
const START = SOURCE.indexOf('/* --------------------------- lane run rail --------------------------- */');
const END = SOURCE.indexOf('/* ---- end lane projections ---- */');
assert.ok(START > 0 && END > START, 'the lane projections must stay delimited for this test');

const context = vm.createContext({});
vm.runInContext(`${SOURCE.slice(START, END)}
this.__api = { LANE_CLOSED, laneIsClosed, laneTone, laneNodeNote, laneGateNote, laneParkInfo, laneDiagnosis, laneWorkflowFromContext };`, context);
const {
  LANE_CLOSED, laneIsClosed, laneTone, laneNodeNote, laneGateNote,
  laneParkInfo, laneDiagnosis, laneWorkflowFromContext,
} = context.__api;

test('every closed run status reads as closed, and cancelling does not', () => {
  // The section runs in a bare vm context, so its arrays are cross-realm: compare the
  // contents rather than the prototypes.
  assert.equal(JSON.stringify(LANE_CLOSED), JSON.stringify(['succeeded', 'partial', 'failed', 'cancelled']));
  for (const status of LANE_CLOSED) assert.equal(laneIsClosed(status), true, status);
  // A cancel in flight still has steps to stop: a reader that stopped watching here
  // would leave the lane holding for nothing.
  assert.equal(laneIsClosed('cancelling'), false);
  assert.equal(laneIsClosed('running'), false);
  assert.equal(laneIsClosed('waiting_approval'), false);
});

test('status tones keep a lane with holes in it out of the green and the red', () => {
  assert.equal(laneTone('succeeded'), 'done');
  assert.equal(laneTone('failed'), 'error');
  // Neither green nor red: the lane closed, but steps did not run or could not be read.
  assert.equal(laneTone('partial'), 'warn');
  assert.equal(laneTone('stale'), 'warn');
  // A pause needs a person, so it is not the same colour as work in flight.
  assert.equal(laneTone('waiting_approval'), 'waiting');
  assert.equal(laneTone('waiting_input'), 'waiting');
  assert.equal(laneTone('running'), 'running');
  assert.equal(laneTone('cancelling'), 'running');
  assert.equal(laneTone('pending'), 'idle');
  assert.equal(laneTone('skipped'), 'idle');
});

test('a node note prefers server text, then a known reason, then the recorded code', () => {
  assert.equal(laneNodeNote({ detail: 'kagent said: rate limited' }), 'kagent said: rate limited');
  assert.equal(
    laneNodeNote({ reason: 'branch_not_taken' }),
    'No incoming path reached this step, so it was skipped.',
  );
  // An unmapped reason is printed as recorded rather than smoothed into a sentence the
  // executor never wrote.
  assert.equal(laneNodeNote({ reason: 'verdict:timeout: socket closed' }), 'verdict:timeout: socket closed');
  assert.match(laneNodeNote({ reason: 'decision:rejected', decidedBy: 'uid-7' }), /rejected by uid-7/);
  assert.equal(laneNodeNote({ status: 'waiting_input' }), 'The step asked for input. Its question stays in the kagent session.');
  assert.equal(laneNodeNote({ status: 'waiting_approval', kind: 'gate' }), 'Holding until the cards on this gate are scored.');
  assert.equal(laneNodeNote({ status: 'succeeded', artifactChars: 812 }), '812 characters of output in the session.');
  assert.equal(laneNodeNote({ status: 'pending' }), '');
  assert.equal(laneNodeNote(null), '');
});

test('a gate verdict reads as counts, not as a pass/fail opinion of the browser', () => {
  assert.equal(laneGateNote({ met: 2, total: 4, unassessed: 1, passed: false }), '2 of 4 cards met · 1 unassessed · below the bar');
  assert.equal(laneGateNote({ met: 4, total: 4, unassessed: 0, passed: true }), '4 of 4 cards met · above the bar');
  assert.equal(laneGateNote(null), '');
  assert.equal(laneGateNote({}), '');
});

test('a park groups by the action each step needs, and keeps every parked step', () => {
  const run = {
    nodes: [
      { nodeId: 'a', kind: 'approval', status: 'waiting_approval' },
      { nodeId: 'g', kind: 'gate', status: 'waiting_approval', gateVerdict: { met: 1, total: 3 } },
      { nodeId: 'q', kind: 'agent', status: 'waiting_input' },
      { nodeId: 'done', kind: 'agent', status: 'succeeded' },
    ],
  };
  const park = laneParkInfo(run);
  assert.deepEqual(park.nodes.map((node) => node.nodeId), ['a', 'g', 'q']);
  assert.deepEqual(park.signoffs.map((node) => node.nodeId), ['a']);
  assert.deepEqual(park.gates.map((node) => node.nodeId), ['g']);
  assert.deepEqual(park.questions.map((node) => node.nodeId), ['q']);
  assert.equal(laneParkInfo({ nodes: [{ nodeId: 'a', status: 'running' }] }), null);
  assert.equal(laneParkInfo({}), null);
});

test('the honesty lists are read from whichever carrier brought them', () => {
  // A run row keeps the plan's refusals and cautions from the revision it started on.
  const row = laneDiagnosis({ unmetNodes: [{ nodeId: 'x', reason: 'persona_denied' }], planWarnings: [{ code: 'unmaterialized_node' }] });
  assert.equal(row.unmet.length, 1);
  assert.equal(row.warnings.length, 1);
  // A refusal that never wrote a row sends them under the body's names instead.
  const refusal = laneDiagnosis({ unmet: [{ nodeId: 'y' }], warnings: [] });
  assert.equal(refusal.unmet.length, 1);
  assert.equal(refusal.unmet[0].nodeId, 'y');
  assert.equal(refusal.warnings.length, 0);
  assert.equal(JSON.stringify(laneDiagnosis(null)), JSON.stringify({ unmet: [], warnings: [] }));
});

test('the bound lane prefers a pick, then the composer scope, then the thread', () => {
  assert.equal(laneWorkflowFromContext({ workflowId: 'wf-pick' }, []), 'wf-pick');
  assert.equal(laneWorkflowFromContext(null, [
    { role: 'assistant', stored: { agent: { workflowId: 'wf-old' } } },
    { role: 'assistant', stored: { agent: { workflowId: 'wf-last' } } },
  ]), 'wf-last', 'the newest stamped answer wins');
  // A restored thread keeps the agent inside `stored`; a live one keeps it at the top.
  assert.equal(laneWorkflowFromContext(null, [{ role: 'user', text: 'hi' }, { role: 'assistant', agent: { workflowId: 'wf-live' } }]), 'wf-live');
  // Nothing to bind to: never a guess.
  assert.equal(laneWorkflowFromContext(null, [{ role: 'user', text: 'hi' }, { role: 'assistant' }]), null);
  assert.equal(laneWorkflowFromContext(undefined, undefined), null);
});
