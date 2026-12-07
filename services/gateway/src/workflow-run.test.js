'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-run-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('@software-factory/shared-core/store');
const wfStore = require('@software-factory/shared-core/workflow/store');
const runs = require('@software-factory/shared-core/workflow/runs');
const defaults = require('@software-factory/shared-core/workflow-defaults');
const a2aMod = require('./kagent-a2a.js');
const { createRunExecutor, planRun, topoPlan, deriveEntryNodes, edgeActive, withinScope } = require('./workflow-run.js');

// ------------------------------------------------------------------- fixtures

const SCOPE = { organizationId: 'org_run', projectId: 'p_run' };

const inTenant = (fn) => core.runWithWorkspaceContext(SCOPE, fn);

function seeded() {
  core.writeStore({ ...core.normalizeStore({}), workflowRuns: [] });
  inTenant(() => wfStore.seedTenantFromDefaults());
}

let edgeSeq = 0;
/** model.normalizeEdges DROPS an edge with no id — every fixture edge needs one. */
function edges(defs) {
  return defs.map(([source, target, outcome]) => ({
    id: `e${(edgeSeq += 1)}`, source, target, ...(outcome ? { outcome } : {}),
  }));
}

const AGENT = (id, refId = 'coding', extra = {}) => ({ id, kind: 'agent', refId, name: id, backend: 'kagent', ...extra });
const gateConfig = (passRate) => ({
  id: 'gc', title: 'Specs gate',
  cards: [{ id: 'c1', title: 'Readiness', items: ['testable'], threshold: 80, passRate }],
});

function flowGraph(nodes, edgeDefs, over = {}) {
  return inTenant(() => wfStore.putWorkflow({
    id: 'run-flow', name: 'Run flow', schemaVersion: 3, nodes, edges: edges(edgeDefs), ...over,
  }).workflow);
}

/**
 * A response shaped like a real fetch one (a byte stream, not a `text()` stub), so
 * the client's read cap is exercised on the code path that actually enforces it.
 */
function streamOf(payload) {
  const bytes = Buffer.from(payload);
  let offset = 0;
  return {
    getReader() {
      return {
        async read() {
          if (offset >= bytes.length) return { done: true, value: null };
          const chunk = bytes.subarray(offset, offset + 65536);
          offset += chunk.length;
          return { done: false, value: chunk };
        },
        async cancel() { offset = bytes.length; },
      };
    },
  };
}

/**
 * A scripted kagent over the REAL client, so the verdict rules (error inside an
 * HTTP 200, the state spellings, header construction) are exercised rather than
 * re-invented. Only the transport is faked.
 *
 * The shapes are the protocol's, not the fake's convenience: SendMessage and
 * GetTask return a Task, ListTasks returns {tasks}. And kagent MINTS the
 * contextId — the fake never echoes the request's value, so a client that assumed
 * it had chosen the session id fails here rather than against a real kagent.
 */
function fakeKagent(script = [], opts = {}) {
  const calls = [];
  const state = { context: null, tasks: new Map() };
  const ok = (body, result) => ({ status: 200, async text() { return JSON.stringify({ jsonrpc: '2.0', id: body.id, result }); } });
  const fetchImpl = async (url, init) => {
    if (opts.dead) throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
    const body = JSON.parse(init.body);
    calls.push({ method: body.method, params: body.params, headers: { ...init.headers }, url });
    const step = script[calls.length - 1] !== undefined ? script[calls.length - 1] : null;
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step(body, calls.length, state);
    if (step && step.status) {
      const payload = typeof step.body === 'string' ? step.body : JSON.stringify(step.body);
      return { status: step.status, async text() { return payload; } };
    }
    const asked = body.params && body.params.message ? String((body.params.message.parts || [])[0]?.text || '') : '';
    if (body.method === 'SendMessage') {
      const id = `task-${calls.length}`;
      state.context = (body.params.message && body.params.message.contextId) || state.context || 'ctx-1';
      const task = {
        id,
        contextId: state.context,
        status: { state: (step && step.state) || 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'a1', parts: [{ text: (step && step.text) || `${state.context} output: ${asked.slice(0, 24)}` }] }],
      };
      state.tasks.set(task.id, task);
      return ok(body, { task });
    }
    if (body.method === 'ListTasks') return ok(body, { tasks: [...state.tasks.values()] });
    if (body.method === 'CancelTask') {
      const task = state.tasks.get(body.params.id);
      return ok(body, { task: { ...(task || { id: body.params.id, artifacts: [] }), contextId: state.context, status: { state: 'TASK_STATE_CANCELED' } } });
    }
    const task = state.tasks.get(body.params.id) || { id: body.params.id, contextId: state.context, status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [] };
    return ok(body, { task });
  };
  const client = a2aMod.createA2aClient({
    config: { a2aUrl: 'http://kagent:8083', a2aMode: 'none', namespace: 'fleet-agents', a2aTimeoutMs: 5000 },
    fetchImpl,
    log: { info() {}, warn() {} },
  });
  return { calls, state, client, sends: () => calls.filter((c) => c.method === 'SendMessage'), texts: () => calls };
}

function executor(a2a, over = {}) {
  const events = [];
  return {
    events,
    ex: createRunExecutor({
      a2a,
      config: { a2aMode: 'none', namespace: 'fleet-agents', a2aTimeoutMs: 5000 },
      log: { info() {}, warn(msg) { events.push({ warn: msg }); }, error(msg) { events.push({ error: msg }); } },
      clock: over.clock || (() => Date.now()),
      events: { publishEvent: (conversationId, event) => events.push({ conversationId, event }) },
      owner: 'gw-test',
    }),
  };
}

function startRun(ex, workflow, script, { binding = null, persona = 'org-admin', text = 'ship it', conversationId = null } = {}) {
  return inTenant(() => ex.startRun({
    workflow,
    binding: binding || { projectId: SCOPE.projectId, namespace: 'fleet-agents', crs: [] },
    scope: SCOPE,
    persona,
    grants: wfStore.personaGrants(),
    text,
    conversationId,
    initiatedBy: 'uid-admin',
    userEmail: 'admin@t.test',
  }));
}

const readRun = (id) => inTenant(() => runs.getWorkflowRun(id));
const again = (ex, id, workflow) => inTenant(() => ex.continueRun(id, { workflow, persona: 'org-admin', grants: wfStore.personaGrants() }));
const nodeOf = (run, nodeId) => run.nodes.find((node) => node.nodeId === nodeId);

// -------------------------------------------------------------------- planning

test('the shipped default lane refuses until its gate is assessed, and says why', () => {
  seeded();
  const workflow = inTenant(() => wfStore.getEffectiveWorkflow(defaults.DEFAULT_ADLC_WORKFLOW.id, {}));
  const plan = inTenant(() => planRun({ workflow, binding: { namespace: 'fleet-agents', crs: [] }, persona: 'builder', grants: wfStore.personaGrants(), namespace: 'fleet-agents' }));
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'no_runnable_nodes');
  // The refusal is diagnosable from the row alone: the SAME gate authority the
  // chat picker uses is what withheld these two agents.
  const reasons = Object.fromEntries(plan.unmet.map((row) => [row.nodeId, row.reason]));
  assert.equal(reasons.planning, 'gate_unassessed');
  assert.equal(reasons.engineering, 'gate_unassessed');
  assert.equal(reasons.ideation, 'backend_unsupported');
  assert.equal(reasons.deploy, 'persona_denied');
});

test('with the gate assessed, the same lane runs its kagent steps and reports the rest', () => {
  seeded();
  const source = JSON.parse(JSON.stringify(defaults.DEFAULT_ADLC_WORKFLOW));
  source.id = 'adlc-assessed';
  for (const node of source.nodes) {
    if (node.kind === 'gate') for (const card of node.gateConfig.cards) card.passRate = 100;
  }
  const workflow = inTenant(() => wfStore.putWorkflow(source, { actor: 'a@t.test' }).workflow);
  const plan = inTenant(() => planRun({ workflow, binding: { namespace: 'fleet-agents', crs: [] }, persona: 'builder', grants: wfStore.personaGrants(), namespace: 'fleet-agents' }));
  assert.equal(plan.ok, true, `builder must be able to start the assessed lane: ${plan.reason}`);
  const runnable = plan.nodes.filter((node) => node.status === 'pending' && node.kind === 'agent').map((node) => node.nodeId);
  assert.deepEqual(runnable, ['planning', 'engineering'], 'only authorized kagent steps are dialled; qa-signoff is a control, not a dial');
  const skipped = Object.fromEntries(plan.unmet.map((row) => [row.nodeId, row.reason]));
  assert.equal(skipped.ideation, 'backend_unsupported', 'the substrate step is recorded, not dropped');
  assert.equal(skipped.testing, 'backend_unsupported');
  assert.equal(skipped.monitoring, 'backend_unsupported');
  assert.equal(skipped.deploy, 'persona_denied', 'a category the persona lacks is refused here, not at the dial');
  assert.ok(plan.warnings.some((w) => w.code === 'unmaterialized_node'), 'nothing was finalised, so the fallback naming is surfaced');
});

test('crdName resolves from the binding when one exists, from publish when not', () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const materialized = inTenant(() => planRun({
    workflow,
    binding: { namespace: 'ate-org-run', crs: [{ kind: 'agent', node: 'plan', name: 'p12345678-run-flow-plan', namespace: 'ate-org-run' }] },
    persona: 'org-admin', grants: wfStore.personaGrants(), namespace: 'ate-org-run',
  }));
  assert.equal(materialized.nodes[0].crdName, 'p12345678-run-flow-plan');
  assert.equal(materialized.nodes[0].targetSource, 'binding');

  const published = inTenant(() => planRun({ workflow, binding: { namespace: 'fleet-agents', crs: [] }, persona: 'org-admin', grants: wfStore.personaGrants(), namespace: 'fleet-agents' }));
  assert.equal(published.nodes[0].crdName, 'run-flow-plan', 'the publish spelling');
  assert.equal(published.nodes[0].targetSource, 'publish');
  // The two authorities genuinely disagree; this is the divergence documented in
  // docs/WORKFLOWS_APPLICATION_FLOW.md, asserted rather than commented.
  assert.notEqual(materialized.nodes[0].crdName, published.nodes[0].crdName);
});

test('a cycle is refused instead of being ranked by array index', () => {
  const cyclic = [{ id: 'a', kind: 'agent', backend: 'kagent' }, { id: 'b', kind: 'agent', backend: 'kagent' }];
  const topo = topoPlan(cyclic, edges([['a', 'b'], ['b', 'a']]));
  assert.equal(topo.ok, false);
  assert.equal(topo.reason, 'cyclic_graph');
  assert.deepEqual(topo.stuck.sort(), ['a', 'b']);
});

test('entries prefer start nodes and report the ambiguity rather than running twice', () => {
  const nodes = [{ id: 's', kind: 'start' }, { id: 'a', kind: 'agent', backend: 'kagent' }, { id: 'b', kind: 'agent', backend: 'kagent' }];
  const both = deriveEntryNodes(nodes, edges([['s', 'a']]));
  assert.deepEqual(both.entries, ['s']);
  assert.equal(both.warning, 'multiple_sources', 'a bare source beside a start node is worth saying out loud');
  const clean = deriveEntryNodes(nodes, edges([['s', 'a'], ['a', 'b']]));
  assert.equal(clean.warning, null);
  assert.deepEqual(clean.entries, ['s']);
  const none = deriveEntryNodes(nodes.filter((n) => n.kind !== 'start'), edges([['a', 'b']]));
  assert.deepEqual(none.entries, ['a']);
});

// ------------------------------------------------------------------ edge rules

test('a skipped predecessor passes the baton and a rejected branch goes dark', () => {
  const [edge] = edges([['a', 'b']]);
  assert.equal(edgeActive(edge, { status: 'skipped', reason: 'backend_unsupported' }), true, 'a gap still advances the lane');
  assert.equal(edgeActive(edge, { status: 'failed' }), false);
  assert.equal(edgeActive(edge, { status: 'running' }), false, 'unsettled means not ready yet');
  const [approved] = edges([['a', 'b', 'approved']]);
  assert.equal(edgeActive(approved, { status: 'succeeded', verdict: 'rejected' }), false, 'the rejected branch must not run');
  assert.equal(edgeActive(approved, { status: 'succeeded', verdict: 'approved' }), true);
});

// --------------------------------------------------------------- happy path

test('a two-stage lane dials in order and hands the first output to the second', async () => {
  seeded();
  const workflow = flowGraph(
    [{ id: 's', kind: 'start', name: 'Start' }, AGENT('plan', 'planning'), AGENT('build', 'coding'), { id: 'e', kind: 'end', name: 'End' }],
    [['s', 'plan'], ['plan', 'build'], ['build', 'e']],
  );
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  assert.equal(started.ok, true);
  await started.driving;

  const run = readRun(started.run.id);
  assert.equal(run.status, 'succeeded', 'reaching the end node is what earns a green run');
  assert.equal(sends().length, 2);
  assert.equal(sends()[0].url, 'http://kagent:8083/agents/fleet-agents/run-flow-plan');
  assert.equal(sends()[1].url, 'http://kagent:8083/agents/fleet-agents/run-flow-build');
  // The handoff is real text from the first task's artifact, not a placeholder.
  assert.match(sends()[1].params.message.parts[0].text, /plan produced:/);
  assert.equal(sends()[1].params.message.parts[0].text.includes('did not run'), false, 'no gaps were recorded, so none are asserted');
  assert.deepEqual(Object.fromEntries(run.nodes.map((n) => [n.nodeId, n.status])), { s: 'succeeded', plan: 'succeeded', build: 'succeeded', e: 'succeeded' });
});

test('contextId is the one kagent minted, and only then travels as the session', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning'), { id: 'e', kind: 'end', name: 'End' }], [['plan', 'e']]);
  const { client, calls, sends } = fakeKagent([{ state: 'TASK_STATE_INPUT_REQUIRED' }, { state: 'TASK_STATE_INPUT_REQUIRED' }, null]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  // The first send carries NO contextId: kagent owns that identifier, and this
  // hop cannot claim a session it has not been given.
  assert.equal('contextId' in sends()[0].params.message, false);
  assert.equal(calls[0].headers['x-fleet-session-id'], undefined, 'no session header before a context exists');
  const run = readRun(started.run.id);
  assert.equal(run.nodes[0].contextId, 'ctx-1', 'adopted from the response');
  assert.equal(run.nodes[0].taskId, 'task-1');
  assert.equal(run.status, 'waiting_input');

  const answered = await inTenant(() => ex.answerInput(started.run.id, { text: 'Use the existing schema.', workflow, persona: 'org-admin', grants: wfStore.personaGrants() }));
  assert.equal(answered.ok, true);
  const second = sends()[1];
  assert.equal(second.params.message.contextId, 'ctx-1', 'the answer resumes the same A2A session, not a new conversation');
  assert.equal(second.params.message.parts[0].text, 'Use the existing schema.');
  assert.equal(second.headers['x-fleet-session-id'], 'ctx-1', 'and the billing session follows the adopted context');
  assert.equal(readRun(started.run.id).status, 'succeeded');
});

test('an unanswered input-required is never re-dialled', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client, sends } = fakeKagent([{ state: 'TASK_STATE_INPUT_REQUIRED' }]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  assert.equal(readRun(started.run.id).status, 'waiting_input');
  await again(ex, started.run.id, workflow);
  await again(ex, started.run.id, workflow);
  assert.equal(sends().length, 1, 'observing a parked question must not answer it with the original brief');
  assert.equal(readRun(started.run.id).status, 'waiting_input');
});

test('an error inside an HTTP 200 fails the node instead of succeeding it', async () => {
  seeded();
  const workflow = flowGraph([{ id: 's', kind: 'start' }, AGENT('plan', 'planning')], [['s', 'plan']]);
  const { client } = fakeKagent([{ status: 200, body: { jsonrpc: '2.0', error: { code: -32001, message: 'agent not ready' } } }]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  const run = readRun(started.run.id);
  assert.equal(run.status, 'failed');
  assert.equal(nodeOf(run, 'plan').status, 'failed');
  assert.match(nodeOf(run, 'plan').reason, /rpc_error.*agent not ready/s);
  assert.match(run.error, /"plan" could not complete/);
});

test('every task-state spelling settles the node, including the one-L cancel', async () => {
  const cases = [
    ['TASK_STATE_COMPLETED', 'succeeded'],
    ['completed', 'succeeded'],
    ['TASK_STATE_FAILED', 'failed'],
    ['TASK_STATE_CANCELED', 'cancelled'],
  ];
  for (const [state, expected] of cases) {
    seeded();
    const workflow = flowGraph([AGENT('plan', 'planning')], []);
    const { client } = fakeKagent([{ state }]);
    const { ex } = executor(client);
    const started = await startRun(ex, workflow, []);
    await started.driving;
    assert.equal(readRun(started.run.id).nodes[0].status, expected, `${state} -> ${expected}`);
  }
});

// ------------------------------------------------------- pause and gate holds

test('an approval node waits, and its verdict picks which branch lives', async () => {
  seeded();
  const workflow = flowGraph(
    [AGENT('plan', 'planning'), { id: 'sign', kind: 'approval', name: 'QA sign-off' }, AGENT('ship', 'coding'), { id: 'e', kind: 'end' }],
    [['plan', 'sign'], ['sign', 'ship', 'approved'], ['ship', 'e']],
  );
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  let run = readRun(started.run.id);
  assert.equal(run.status, 'waiting_approval');
  assert.equal(nodeOf(run, 'sign').status, 'waiting_approval');
  assert.equal(sends().length, 1, 'nothing downstream of an undecided approval may run');

  inTenant(() => ex.decideApproval(started.run.id, { decision: 'approved', actor: 'uid-admin' }));
  await again(ex, started.run.id, workflow);
  run = readRun(started.run.id);
  assert.equal(run.status, 'succeeded');
  assert.equal(sends().length, 2);
  assert.equal(nodeOf(run, 'sign').verdict, 'approved');
});

test('a rejected approval leaves its branch unrun and the lane partial', async () => {
  seeded();
  const workflow = flowGraph(
    [AGENT('plan', 'planning'), { id: 'sign', kind: 'approval', name: 'Sign-off' }, AGENT('ship', 'coding'), { id: 'e', kind: 'end' }],
    [['plan', 'sign'], ['sign', 'ship', 'approved'], ['ship', 'e']],
  );
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  inTenant(() => ex.decideApproval(started.run.id, { decision: 'rejected', actor: 'uid-admin' }));
  await again(ex, started.run.id, workflow);
  const run = readRun(started.run.id);
  assert.equal(sends().length, 1, 'the rejected branch must not be dialled');
  assert.equal(nodeOf(run, 'ship').status, 'skipped');
  assert.equal(nodeOf(run, 'ship').reason, 'branch_not_taken');
  assert.equal(nodeOf(run, 'e').status, 'skipped', 'and nothing past it runs either');
  assert.equal(run.status, 'partial', 'a human said no; that is not a success');
  assert.equal(nodeOf(run, 'sign').verdict, 'rejected');
});

test('a gate that no longer passes holds the lane, and a passing re-read releases it', async () => {
  seeded();
  // nodeAccessFor already refuses a lane whose gate is unassessed, so the driver
  // only ever MEETS a failing gate when the canvas moved underneath a live run —
  // which is exactly the case that must park rather than walk through.
  const passing = flowGraph(
    [{ id: 'g', kind: 'gate', name: 'Specs gate', gateConfig: gateConfig(100) }, AGENT('plan', 'planning'), { id: 'e', kind: 'end', name: 'End' }],
    [['g', 'plan'], ['plan', 'e']],
  );
  const plan = inTenant(() => planRun({ workflow: passing, binding: { namespace: 'fleet-agents', crs: [] }, persona: 'org-admin', grants: wfStore.personaGrants(), namespace: 'fleet-agents' }));
  assert.equal(plan.ok, true);
  const row = inTenant(() => runs.createWorkflowRun({ workflowId: 'run-flow', scope: SCOPE, status: 'running', nodes: plan.nodes }));
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);

  const failing = flowGraph(
    [{ id: 'g', kind: 'gate', name: 'Specs gate', gateConfig: gateConfig(40) }, AGENT('plan', 'planning'), { id: 'e', kind: 'end', name: 'End' }],
    [['g', 'plan'], ['plan', 'e']],
  );
  const held = await inTenant(() => ex.drive(row.id, { workflow: failing, plan, persona: 'org-admin', grants: wfStore.personaGrants() }));
  assert.equal(held.run.status, 'waiting_approval');
  assert.equal(sends().length, 0, 'a gate that dropped below its bar must not be walked past');
  assert.equal(nodeOf(held.run, 'g').gateVerdict.passed, false);

  // The verdict is re-read from the graph each pass, never cached in the row.
  const released = flowGraph(
    [{ id: 'g', kind: 'gate', name: 'Specs gate', gateConfig: gateConfig(100) }, AGENT('plan', 'planning'), { id: 'e', kind: 'end', name: 'End' }],
    [['g', 'plan'], ['plan', 'e']],
  );
  const gone = await inTenant(() => ex.drive(row.id, { workflow: released, plan, persona: 'org-admin', grants: wfStore.personaGrants() }));
  assert.equal(sends().length, 1, 'the lane advanced once the gate actually passed');
  assert.equal(nodeOf(gone.run, 'g').status, 'succeeded');
  assert.equal(gone.run.status, 'succeeded');
});

test('a still-failing gate re-read does not burn the tick budget re-parking itself', async () => {
  seeded();
  const passing = flowGraph(
    [{ id: 'g', kind: 'gate', name: 'Specs gate', gateConfig: gateConfig(100) }, AGENT('plan', 'planning')],
    [['g', 'plan']],
  );
  const plan = inTenant(() => planRun({ workflow: passing, binding: { namespace: 'fleet-agents', crs: [] }, persona: 'org-admin', grants: wfStore.personaGrants(), namespace: 'fleet-agents' }));
  const row = inTenant(() => runs.createWorkflowRun({ workflowId: 'run-flow', scope: SCOPE, status: 'running', nodes: plan.nodes }));
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);
  const failing = flowGraph(
    [{ id: 'g', kind: 'gate', name: 'Specs gate', gateConfig: gateConfig(40) }, AGENT('plan', 'planning')],
    [['g', 'plan']],
  );
  const res = await inTenant(() => ex.drive(row.id, { workflow: failing, plan, persona: 'org-admin', grants: wfStore.personaGrants() }));
  assert.equal(res.passes < 10, true, `the loop must terminate, not spin: ${res.passes} passes`);
  assert.equal(sends().length, 0);
  assert.equal(readRun(row.id).status, 'waiting_approval');
});

test('a gate on a dead branch is skipped instead of parking the whole lane', async () => {
  seeded();
  // `g` feeds only `dead`, a step this runtime cannot dial. Holding the live part
  // of the lane for it would park a run forever on a branch nobody is taking.
  const workflow = flowGraph(
    [{ id: 'g', kind: 'gate', name: 'Side gate', gateConfig: gateConfig(100) }, { id: 'dead', kind: 'agent', refId: 'coding', name: 'Dead end', backend: 'substrate' }, AGENT('plan', 'planning')],
    [['g', 'dead']],
  );
  const plan = inTenant(() => planRun({ workflow, binding: { namespace: 'fleet-agents', crs: [] }, persona: 'org-admin', grants: wfStore.personaGrants(), namespace: 'fleet-agents' }));
  assert.equal(plan.ok, true, 'the unconnected agent is runnable, so the lane starts');
  const row = inTenant(() => runs.createWorkflowRun({ workflowId: 'run-flow', scope: SCOPE, status: 'running', nodes: plan.nodes, unmetNodes: plan.unmet }));
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);
  const res = await inTenant(() => ex.drive(row.id, {
    workflow: flowGraph(
      [{ id: 'g', kind: 'gate', name: 'Side gate', gateConfig: gateConfig(40) }, { id: 'dead', kind: 'agent', refId: 'coding', name: 'Dead end', backend: 'substrate' }, AGENT('plan', 'planning')],
      [['g', 'dead']],
    ),
    plan, persona: 'org-admin', grants: wfStore.personaGrants(),
  }));
  assert.equal(sends().length, 1, 'the live branch ran instead of waiting on a dead one');
  assert.equal(nodeOf(res.run, 'g').reason, 'gate_off_path');
  assert.equal(nodeOf(res.run, 'g').status, 'skipped');
});

// ----------------------------------------------------- restart / concurrency

test('a row holding a live task is observed, never re-sent', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client, calls, sends } = fakeKagent([{ state: 'TASK_STATE_WORKING' }]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  assert.equal(sends().length, 1);
  const run = readRun(started.run.id);
  assert.equal(run.nodes[0].status, 'running');
  const reads = calls.filter((c) => c.method === 'GetTask').length;

  // A second driver: the UI poll, or a wake-up after the container restarted and
  // has no memory of the first request. This is the normal case, not an edge one.
  await again(ex, started.run.id, workflow);
  assert.equal(sends().length, 1, 'a live task must never be dialled twice against someone\'s key');
  assert.equal(calls.filter((c) => c.method === 'GetTask').length > reads, true, 'and the re-entry must actually look, not skip the node');
  assert.equal(readRun(started.run.id).nodes[0].taskId, run.nodes[0].taskId);
});

test('a completed upstream is adopted after a restart without any send at all', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client, calls, sends } = fakeKagent();
  const { ex } = executor(client);
  // Reconstruct exactly what a pre-crash gateway persisted: running, with handles,
  // and nothing in this process's memory.
  const orphan = inTenant(() => runs.createWorkflowRun({
    workflowId: 'run-flow',
    scope: SCOPE,
    status: 'running',
    nodes: [{ nodeId: 'plan', kind: 'agent', backend: 'kagent', name: 'plan', status: 'running', crdName: 'run-flow-plan', contextId: 'ctx-old', taskId: 'task-old' }],
  }));
  await again(ex, orphan.id, workflow);
  assert.equal(sends().length, 0, 'the resume read the cluster before it considered speaking to it');
  assert.equal(calls[0].method, 'GetTask');
  assert.equal(calls[0].params.id, 'task-old');
  const run = readRun(orphan.id);
  assert.equal(run.status, 'partial', 'it finished, but never reached an end node');
  assert.equal(run.warning, 'end_not_reached');
  assert.equal(run.nodes[0].status, 'succeeded');
});

test('a send timeout leaves the node running and issues no retry', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client, sends } = fakeKagent([Object.assign(new Error('aborted due to timeout'), { name: 'TimeoutError' })]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  assert.equal(sends().length, 1, 'a timeout is inconclusive; the client does not gamble on a second run');
  const run = readRun(started.run.id);
  assert.equal(run.nodes[0].status, 'running');
  assert.equal(runs.isTerminal(run.status), false, 'the lane stays open so a later poll can observe the real outcome');
  assert.match(run.nodes[0].reason, /timeout/);
});

test('a dead claim with no readable task is recorded stale, never dialled again', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning'), { id: 'e', kind: 'end', name: 'End' }], [['plan', 'e']]);
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);
  // A gateway that claimed the step, sent, and died before persisting any handle:
  // its attempt deadline has passed, and there is nothing to ask kagent about.
  const orphan = inTenant(() => runs.createWorkflowRun({
    workflowId: 'run-flow',
    scope: SCOPE,
    status: 'running',
    nodes: [{ nodeId: 'plan', kind: 'agent', backend: 'kagent', name: 'plan', status: 'running', attempts: 1, crdName: 'run-flow-plan', deadlineAt: '2020-01-01T00:00:00.000Z' },
      { nodeId: 'e', kind: 'end', name: 'End', status: 'pending' }],
  }));
  await again(ex, orphan.id, workflow);
  assert.equal(sends().length, 0, 're-sending would run that agent a second time against the org key');
  const run = readRun(orphan.id);
  assert.equal(run.nodes[0].status, 'stale');
  assert.equal(run.nodes[0].reason, 'claim_expired_unobserved');
  assert.equal(run.status, 'partial');
  assert.equal(run.warning, 'unobserved_steps', 'the row says which kind of incompleteness this is');
});

test('a concurrent driver defers on the lease instead of double-dialling', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client, sends } = fakeKagent([{ state: 'TASK_STATE_WORKING' }]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  // Simulate a second gateway process still holding a live lease on a live row.
  inTenant(() => runs.patchWorkflowRun(started.run.id, {
    status: 'running',
    lease: { owner: 'gw-other', until: new Date(Date.now() + 60000).toISOString() },
    nodes: [{ nodeId: 'plan', status: 'running', taskId: 'task-1' }],
  }));
  const deferred = await again(ex, started.run.id, workflow);
  assert.equal(deferred.deferred, true);
  assert.equal(sends().length, 1, 'the other driver owns the lane');
});

test('an expired lease is reclaimed, which is the whole recovery story', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);
  const run = inTenant(() => runs.createWorkflowRun({
    workflowId: 'run-flow', scope: SCOPE, status: 'running',
    lease: { owner: 'gw-dead', until: '2020-01-01T00:00:00.000Z' },
    nodes: [{ nodeId: 'plan', kind: 'agent', backend: 'kagent', name: 'plan', status: 'pending', crdName: 'run-flow-plan' }],
  }));
  const res = await again(ex, run.id, workflow);
  assert.equal(res.deferred, undefined, 'a stale lease must not wedge a lane forever');
  assert.equal(sends().length, 1);
});

// -------------------------------------------------------------------- cancel

test('cancel stops the lane and reports what it could not observe', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client, calls } = fakeKagent([{ state: 'TASK_STATE_WORKING' }]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  const cancelled = await inTenant(() => ex.requestCancel(started.run.id));
  assert.equal(cancelled.ok, true);
  const cancel = calls.find((c) => c.method === 'CancelTask');
  assert.ok(cancel, 'the row had a taskId, so the upstream was actually asked');
  assert.equal(cancel.params.id, 'task-1');
  assert.equal(cancelled.run.status, 'cancelled');
  assert.equal(nodeOf(cancelled.run, 'plan').cancelOutcome, 'accepted');
});

test('cancel with kagent unreachable stops the lane but claims nothing about the agent', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client } = fakeKagent([{ state: 'TASK_STATE_WORKING' }]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  // Now the egress path is dead: the cancel cannot be observed at all.
  const dead = fakeKagent([], { dead: true });
  const { ex: exDead } = executor(dead.client);
  const res = await inTenant(() => exDead.requestCancel(started.run.id));
  assert.equal(res.run.status, 'cancelled', 'our own lane stopped');
  assert.equal(res.run.warning, 'cancel_unobserved', 'and we refuse to assert an agent we could not reach stopped');
  assert.match(res.run.error, /still running upstream/);
});

// -------------------------------------------------------------- store scoping

test('a driver writes the tenant root, never the legacy cross-org root', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client } = fakeKagent();
  const { ex } = executor(client);
  const started = await withinScope(SCOPE, () => ex.startRun({
    workflow,
    binding: { namespace: 'fleet-agents', crs: [] },
    scope: SCOPE,
    persona: 'org-admin',
    grants: inTenant(() => wfStore.personaGrants()),
    text: 'ship it',
  }));
  await started.driving;

  assert.deepEqual(core.readLegacyStore().workflowRuns || [], [], 'a run written outside its tenant context would land here');
  const rows = core.runWithWorkspaceContext(SCOPE, () => core.readStore().workflowRuns);
  assert.equal(rows.filter((row) => row.id === started.run.id).length, 1);
  assert.equal(core.runWithWorkspaceContext({ organizationId: 'org_other', projectId: 'p_other' }, () => core.readStore().workflowRuns).length, 0, 'another org cannot see it');
});

test('a poll from a DIFFERENT org\'s request context still drives its own lane', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client, sends } = fakeKagent([{ state: 'TASK_STATE_WORKING' }]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  const before = sends().length;
  // The row's scope must win over the request's; otherwise this re-entry reads a
  // different tenant's graph and the lane dies looking for it.
  await core.runWithWorkspaceContext({ organizationId: 'org_intruder', projectId: 'p_intruder' }, () => ex.continueRun(started.run.id, { persona: 'org-admin', grants: inTenant(() => wfStore.personaGrants()) }));
  assert.equal(sends().length, before, 'it neither re-dialled nor dialled anything for the other tenant');
  assert.equal(readRun(started.run.id).nodes[0].status, 'running');
});

// ----------------------------------------------------------------- honesty

test('a skipped step is stated inside the next stage prompt', async () => {
  seeded();
  const workflow = flowGraph(
    [{ id: 'ideation', kind: 'agent', refId: 'ideation', name: 'Ideation', backend: 'substrate' }, AGENT('plan', 'planning'), { id: 'e', kind: 'end' }],
    [['ideation', 'plan'], ['plan', 'e']],
  );
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  const prompt = sends()[0].params.message.parts[0].text;
  assert.match(prompt, /The "Ideation" step did not run on this runtime \(backend_unsupported\)/);
  assert.match(prompt, /Treat its output as absent/);
  const run = readRun(started.run.id);
  assert.equal(run.status, 'partial', 'a lane with a hole in it is never reported as a success');
  assert.equal(run.warning, 'unmet_steps');
});

test('an oversized response fails the step with the cap named, not a silent truncation', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning'), AGENT('build', 'coding')], [['plan', 'build']]);
  const huge = 'x'.repeat(a2aMod.MAX_RESPONSE_BYTES + 10);
  const oversized = JSON.stringify({
    jsonrpc: '2.0',
    result: { task: { id: 'task-1', contextId: 'ctx-1', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text: huge }] }] } },
  });
  const { client, sends } = fakeKagent([
    () => ({ status: 200, body: streamOf(oversized) }),
    null,
  ]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  const run = readRun(started.run.id);
  assert.equal(nodeOf(run, 'plan').status, 'failed', 'an unreadable answer is not a completed step');
  assert.match(nodeOf(run, 'plan').reason, /response exceeded \d+ bytes/, 'and the row names the cap, not a generic failure');
  assert.equal(sends().length, 1, 'the lane never invents an input for the next stage');
  assert.equal(run.status, 'failed');
});

test('the run row never stores the artifact text it handed between stages', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning'), AGENT('build', 'coding'), { id: 'e', kind: 'end' }], [['plan', 'build'], ['build', 'e']]);
  const { client } = fakeKagent([{ text: 'design notes that must not be archived here' }]);
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  const run = readRun(started.run.id);
  assert.equal(JSON.stringify(run).includes('design notes'), false, 'kagent owns the transcript; the row owns the linkage');
  assert.equal(nodeOf(run, 'plan').artifactChars > 0, true, 'the size is recorded so a gap is visible without the text');
});

test('progress is published only on a conversation channel this caller owns', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client } = fakeKagent();
  const { events, ex } = executor(client);
  const started = await startRun(ex, workflow, [], { conversationId: 'conv_lane' });
  await started.driving;
  assert.ok(events.length >= 1, 'the UI poll has something to render between ticks');
  for (const entry of events) {
    if (entry.conversationId) assert.equal(entry.conversationId, 'conv_lane', 'events never leak onto another conversation\'s channel');
  }
  assert.ok(events.some((entry) => entry.event && entry.event.action === 'settled'));

  // And with no conversation, nothing is published at all.
  const silent = executor(fakeKagent().client);
  const anon = await startRun(silent.ex, workflow, []);
  await anon.driving;
  assert.deepEqual(silent.events.filter((entry) => entry.conversationId), []);
});

test('a settled run refuses to reopen, and a late observation still lands', async () => {
  seeded();
  const workflow = flowGraph([AGENT('plan', 'planning')], []);
  const { client, sends } = fakeKagent();
  const { ex } = executor(client);
  const started = await startRun(ex, workflow, []);
  await started.driving;
  const closed = inTenant(() => runs.patchWorkflowRun(started.run.id, { status: 'running' }));
  assert.equal(closed.ok, true);
  assert.equal(closed.run.status, 'partial', 'the status write was refused');
  assert.deepEqual(closed.refused, ['status']);
  const late = inTenant(() => runs.patchWorkflowRun(started.run.id, { nodes: [{ nodeId: 'plan', lastObservedAt: '2026-12-07T00:00:00.000Z', status: 'running' }] }));
  assert.equal(late.run.nodes[0].lastObservedAt, '2026-12-07T00:00:00.000Z', 'observations must still record after a close');
  assert.equal(late.run.nodes[0].status, 'succeeded', 'but a closed node does not reopen');
  assert.equal(sends().length, 1);
  const res = await again(ex, started.run.id, workflow);
  assert.equal(res.run.status, 'partial', 'a closed row is returned as-is, not re-driven');
});
