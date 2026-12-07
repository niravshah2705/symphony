'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-runs-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../store.js');
const runs = require('./runs.js');

function empty() {
  core.writeStore({ ...core.normalizeStore({}), workflowRuns: [] });
}

function started(over = {}) {
  return runs.createWorkflowRun({
    workflowId: 'wf-1',
    graphRevision: 4,
    scope: { organizationId: 'org_a', projectId: 'p_1' },
    initiatedBy: 'user:a@t.test',
    authModeAtStart: 'oidc',
    input: { text: 'ship the thing' },
    nodes: [
      { nodeId: 'plan', name: 'Plan', kind: 'agent', backend: 'kagent', crdName: 'wf-1-plan', targetSource: 'binding' },
      { nodeId: 'build', name: 'Build', kind: 'agent', backend: 'kagent', sequence: 1 },
    ],
    ...over,
  });
}

test('a run row carries the linkage a restart needs and nothing else', () => {
  empty();
  const run = started();
  const stored = runs.getWorkflowRun(run.id);
  assert.equal(stored.workflowId, 'wf-1');
  assert.equal(stored.graphRevision, 4);
  assert.deepEqual(stored.scope, { organizationId: 'org_a', projectId: 'p_1' });
  assert.equal(stored.authModeAtStart, 'oidc');
  assert.deepEqual(stored.nodes.map((n) => n.nodeId), ['plan', 'build']);
  assert.equal(stored.nodes[0].crdName, 'wf-1-plan');
  assert.equal(stored.nodes[0].targetSource, 'binding');
  // The row is the store scope for a detached continuation: without these two
  // ids an async driver that outlives the request writes into the legacy root.
  assert.equal(stored.scope.organizationId, 'org_a');

  // Nothing credential-shaped, and never a placement claim that can go stale.
  const json = JSON.stringify(stored);
  for (const banned of ['bearer', 'authorization', 'token', 'secret', 'apiKey', 'namespace', 'baseUrl', 'crs']) {
    assert.equal(json.toLowerCase().includes(banned.toLowerCase()), false, `run row must not carry "${banned}"`);
  }
});

test('oversized input is truncated and marked, not silently cut', () => {
  empty();
  const run = started({ input: { text: 'x'.repeat(runs.MAX_INPUT_CHARS + 500), truncated: true } });
  assert.equal(run.input.text.length, runs.MAX_INPUT_CHARS);
  assert.equal(run.input.truncated, true);
});

test('runs are newest-first and capped, so a lane history cannot grow the document', () => {
  empty();
  const created = [];
  for (let i = 0; i < runs.MAX_WORKFLOW_RUNS + 12; i += 1) created.push(started({ workflowId: `wf-${i}` }));
  const listed = runs.listWorkflowRuns({ limit: 1000 });
  assert.equal(listed.length, runs.MAX_WORKFLOW_RUNS);
  assert.equal(listed[0].id, created[created.length - 1].id);
  assert.equal(runs.getWorkflowRun(created[0].id), null, 'the oldest run is the one dropped');
  assert.equal(runs.pruneWorkflowRuns(), 0);
});

test('list filters by workflow, conversation and project', () => {
  empty();
  const a = started({ conversationId: 'conv_a' });
  started({ workflowId: 'wf-other', conversationId: 'conv_b', scope: { organizationId: 'org_b', projectId: 'p_2' } });
  assert.deepEqual(runs.listWorkflowRuns({ workflowId: 'wf-1' }).map((r) => r.id), [a.id]);
  assert.deepEqual(runs.listWorkflowRuns({ conversationId: 'conv_b' }).length, 1);
  assert.deepEqual(runs.listWorkflowRuns({ projectId: 'p_2' }).length, 1);
  assert.deepEqual(runs.listWorkflowRuns({ projectId: 'p_missing' }).length, 0);
});

test('undefined leaves a field alone and null clears it', () => {
  empty();
  const run = started();
  runs.patchWorkflowRun(run.id, { nodes: [{ nodeId: 'plan', deadlineAt: '2026-12-07T00:00:00.000Z', reason: 'waiting' }] });
  assert.equal(runs.getWorkflowRun(run.id).nodes[0].deadlineAt, '2026-12-07T00:00:00.000Z');

  const patched = runs.patchWorkflowRun(run.id, { nodes: [{ nodeId: 'plan', deadlineAt: null, reason: undefined }] });
  // present()/keep() from the designer store cannot express this: a resolved
  // deadline must be erasable once the node settles.
  assert.equal(patched.run.nodes[0].deadlineAt, null);
  assert.equal(patched.run.nodes[0].reason, 'waiting', 'undefined must mean "absent", not "clear"');
});

test('a node that settles has its pause deadline cleared with it', () => {
  empty();
  const run = started();
  runs.patchWorkflowRun(run.id, { nodes: [{ nodeId: 'plan', status: 'waiting_approval', deadlineAt: '2026-12-07T00:00:00.000Z' }] });
  assert.equal(runs.getWorkflowRun(run.id).nodes[0].deadlineAt, '2026-12-07T00:00:00.000Z');
  // Settling in the same patch that carries no explicit deadline must not leave
  // a live timer behind on a finished step.
  runs.patchWorkflowRun(run.id, { nodes: [{ nodeId: 'plan', status: 'succeeded', settledAt: '2026-12-07T01:00:00.000Z', deadlineAt: null }] });
  const settled = runs.getWorkflowRun(run.id).nodes[0];
  assert.equal(settled.status, 'succeeded');
  assert.equal(settled.deadlineAt, null);
});

test('a settled run refuses control changes and still accepts observations', () => {
  empty();
  const run = started();
  runs.patchWorkflowRun(run.id, { status: 'succeeded', nodes: [{ nodeId: 'plan', status: 'succeeded', settledAt: '2026-12-07T01:00:00.000Z' }] });

  const reopened = runs.patchWorkflowRun(run.id, { status: 'running' });
  assert.equal(reopened.run.status, 'succeeded', 'a late heartbeat must not reopen a closed lane');
  assert.ok(reopened.refused.includes('status'));

  // The other half: a GetTask answer arriving after the settle MUST be recorded,
  // or a restart loses the task id and the lane is unrecoverable forever.
  const observed = runs.patchWorkflowRun(run.id, {
    lastObservedAt: '2026-12-07T02:00:00.000Z',
    nodes: [{ nodeId: 'build', taskId: 'task-9', contextId: 'ctx-9', lastObservedAt: '2026-12-07T02:00:00.000Z' }],
  });
  assert.equal(observed.run.lastObservedAt, '2026-12-07T02:00:00.000Z');
  assert.equal(observed.run.nodes[1].taskId, 'task-9');
  assert.equal(observed.run.nodes[1].contextId, 'ctx-9');
  assert.equal(observed.run.status, 'succeeded');
});

test('a node cannot move backwards once settled, except by observing it', () => {
  empty();
  const run = started();
  runs.patchWorkflowRun(run.id, { nodes: [{ nodeId: 'plan', status: 'succeeded', settledAt: '2026-12-07T01:00:00.000Z', attempts: 1 }] });
  const regression = runs.patchWorkflowRun(run.id, { nodes: [{ nodeId: 'plan', status: 'running', reason: 'retry' }] });
  assert.equal(regression.run.nodes[0].status, 'succeeded');
  assert.equal(regression.run.nodes[0].reason, undefined);
});

test('cancelling outranks a node reporting completion', () => {
  empty();
  const run = started();
  runs.patchWorkflowRun(run.id, { status: 'cancelling', cancelRequestedAt: '2026-12-07T01:00:00.000Z' });
  assert.equal(runs.getWorkflowRun(run.id).status, 'cancelling');
  // A step that finishes while the cancel is in flight must not resume the lane.
  const resumed = runs.patchWorkflowRun(run.id, { status: 'running' });
  assert.equal(resumed.run.status, 'cancelling');
  const finished = runs.patchWorkflowRun(run.id, { status: 'cancelled' });
  assert.equal(finished.run.status, 'cancelled');
  assert.ok(finished.run.settledAt, 'a terminal status settles the row');
});

test('a no-op patch does not bump the revision', () => {
  empty();
  const run = started();
  assert.equal(runs.getWorkflowRun(run.id).revision, 1);
  const same = runs.patchWorkflowRun(run.id, { status: 'running' });
  assert.equal(same.changed, false);
  assert.equal(runs.getWorkflowRun(run.id).revision, 1);
  const moved = runs.patchWorkflowRun(run.id, { status: 'cancelling' });
  assert.equal(moved.changed, true);
  assert.equal(moved.run.revision, 2);
});

test('beginNodeAttempt claims once and refuses a settled node', () => {
  empty();
  const run = started();
  const first = runs.beginNodeAttempt(run.id, 'plan', { owner: 'gw-1', deadlineMs: 5000 });
  assert.equal(first.ok, true);
  assert.equal(first.node.status, 'running');
  assert.equal(first.node.attempts, 1);

  // The concurrency argument for the whole lease design: a second driver — the
  // UI poll reviving the row while the original request is still in flight —
  // must not dial kagent again for the same step.
  const again = runs.beginNodeAttempt(run.id, 'plan', { owner: 'gw-2', deadlineMs: 5000 });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'claimed');

  runs.patchWorkflowRun(run.id, { nodes: [{ nodeId: 'build', status: 'failed', settledAt: '2026-12-07T01:00:00.000Z', reason: 'boom' }] });
  const settled = runs.beginNodeAttempt(run.id, 'build', { owner: 'gw-1' });
  assert.equal(settled.ok, false);
  assert.equal(settled.reason, 'settled');

  assert.equal(runs.beginNodeAttempt(run.id, 'ghost').reason, 'unknown_node');
  assert.equal(runs.beginNodeAttempt('wfrun_missing', 'plan').reason, 'not_found');
});

test('an expired claim is reclaimable, which is what makes a restart resumable', () => {
  empty();
  const run = started();
  runs.patchWorkflowRun(run.id, { nodes: [{ nodeId: 'plan', status: 'running', deadlineAt: '2020-01-01T00:00:00.000Z' }] });
  const reclaimed = runs.beginNodeAttempt(run.id, 'plan', { owner: 'gw-2' });
  assert.equal(reclaimed.ok, true, 'a deadline in the past means the previous holder is gone');
});

test('the run lease serialises drivers and expires on its own', () => {
  empty();
  const run = started();
  assert.equal(runs.claimRunLease(run.id, 'gw-1', 60000).ok, true);
  assert.equal(runs.claimRunLease(run.id, 'gw-2', 60000).ok, false);
  assert.equal(runs.claimRunLease(run.id, 'gw-2', 60000).reason, 'leased_elsewhere');
  // Renewal by the holder is idempotent, not a conflict.
  assert.equal(runs.claimRunLease(run.id, 'gw-1', 60000).ok, true);

  runs.patchWorkflowRun(run.id, { lease: { owner: 'gw-1', until: '2020-01-01T00:00:00.000Z' } });
  assert.equal(runs.claimRunLease(run.id, 'gw-2', 60000).ok, true, 'an expired lease must not wedge the lane');

  assert.equal(runs.releaseRunLease(run.id).ok, true);
  assert.equal(runs.getWorkflowRun(run.id).lease.owner, null);
});

test('a terminal run cannot be leased, so nothing drives a closed lane', () => {
  empty();
  const run = started();
  runs.patchWorkflowRun(run.id, { status: 'failed', error: 'node build failed' });
  const claim = runs.claimRunLease(run.id, 'gw-1');
  assert.equal(claim.ok, false);
  assert.equal(claim.reason, 'settled');
});

test('unmet nodes and the self-asserted principal flag survive a round trip', () => {
  empty();
  const run = started({
    principalIsSelfAsserted: true,
    unmetNodes: [{ nodeId: 'deploy', reason: 'backend_unsupported', detail: 'substrate step is not runnable here' }],
    warning: 'partial_backend_coverage',
  });
  const stored = runs.getWorkflowRun(run.id);
  assert.equal(stored.principalIsSelfAsserted, true);
  assert.equal(stored.warning, 'partial_backend_coverage');
  assert.deepEqual(stored.unmetNodes, [{ nodeId: 'deploy', reason: 'backend_unsupported', detail: 'substrate step is not runnable here' }]);
});

test('summary rows report per-state counts so the UI never recomputes partial', () => {
  empty();
  const run = started();
  runs.patchWorkflowRun(run.id, {
    nodes: [
      { nodeId: 'plan', status: 'succeeded', settledAt: '2026-12-07T01:00:00.000Z' },
      { nodeId: 'build', status: 'waiting_approval', deadlineAt: '2026-12-07T02:00:00.000Z' },
    ],
  });
  const summary = runs.runSummary(runs.getWorkflowRun(run.id));
  assert.deepEqual(summary.counts, { pending: 0, running: 0, waiting: 1, settled: 1 });
  assert.equal(summary.nodeCount, 2);
  assert.equal(summary.unmetCount, 0);
  assert.equal(summary.warningCount, 0);
  assert.equal('nodes' in summary, false, 'the list route must not carry per-node detail');
});

test('plan cautions survive a reload, because the 202 body does not', () => {
  empty();
  const run = started({
    unmetNodes: [{ nodeId: 'deploy', reason: 'persona_denied', detail: 'the builder role is not granted this step' }],
    planWarnings: [
      { code: 'unmaterialized_node', detail: 'no CR in the binding; dialling the publish-derived name', nodeId: 'build' },
      {},
    ],
  });
  const stored = runs.getWorkflowRun(run.id);
  assert.equal(stored.planWarnings.length, 2);
  assert.deepEqual(stored.planWarnings[0], {
    code: 'unmaterialized_node',
    detail: 'no CR in the binding; dialling the publish-derived name',
    nodeId: 'build',
  });
  // A caution with no code of its own still reads as one rather than vanishing.
  assert.equal(stored.planWarnings[1].code, 'warning');
  const summary = runs.runSummary(stored);
  assert.equal(summary.unmetCount, 1, 'a run list that hides the refusals is how a green lane lies');
  assert.equal(summary.warningCount, 2);
  // Written once at start: the plan belongs to the revision the lane froze, so a later
  // patch cannot rewrite it — it is not even in the patchable field list.
  const patched = runs.patchWorkflowRun(run.id, { planWarnings: [] });
  assert.equal(patched.ok, true);
  assert.equal(patched.changed, false);
  assert.equal(runs.getWorkflowRun(run.id).planWarnings.length, 2);
});

test('junk node and status values normalize instead of poisoning the row', () => {
  empty();
  const run = started({ status: 'not-a-status', nodes: [{ nodeId: 'plan', status: 'sideways' }] });
  assert.equal(run.status, 'running');
  assert.equal(run.nodes[0].status, 'pending');
  assert.equal(runs.MAX_RUN_NODES, 60);
  const big = started({ nodes: Array.from({ length: 80 }, (_, i) => ({ nodeId: `n${i}` })) });
  assert.equal(big.nodes.length, 60, 'a plan over the node cap is refused at the boundary too');
});
