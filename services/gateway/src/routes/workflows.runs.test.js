'use strict';

// The HTTP contract of the lane-run surface. The executor's own rules are tested in
// src/workflow-run.test.js; what belongs here is what a browser can reach, what a run
// row looks like on the wire, and which scope is allowed to see it.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-runs-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('@software-factory/shared-core/store');
const express = require('express');
const wfStore = require('@software-factory/shared-core/workflow/store');
const runs = require('@software-factory/shared-core/workflow/runs');
const { createWorkflowsRouter } = require('./workflows');
const { createStoreContextMiddleware } = require('../store-context');
const a2aMod = require('../kagent-a2a.js');
const { createRunExecutor } = require('../workflow-run.js');

const ORG = 'org_route';
const IDENTITY = {
  authenticated: true, mode: 'firebase', role: 'admin',
  user: { sub: 'uid-lane', email: 'lane@t.test', name: 'Lane Admin' },
};
const LANE_CONFIG = { a2aUrl: 'http://kagent.internal:8083', a2aMode: 'none', namespace: 'fleet-agents', a2aTimeoutMs: 5000 };

const inLane = (projectId, fn) => core.runWithWorkspaceContext({ organizationId: ORG, projectId }, fn);

// ------------------------------------------------------------------- fixtures

let projectSeq = 0;

/** A tenant with the platform agents and an org-admin persona, in a project of its own. */
function laneProject(organizationId = ORG) {
  const projectId = `p_lane_${(projectSeq += 1)}`;
  core.runWithWorkspaceContext({ organizationId, projectId }, () => {
    wfStore.seedTenantFromDefaults();
    wfStore.setUserPersona(IDENTITY.user.sub, 'org-admin', 'Lane Admin');
  });
  return { organizationId, projectId };
}

let edgeSeq = 0;
/** model.normalizeEdges drops an edge with no id, so every fixture edge is given one. */
const edges = (defs) => defs.map(([source, target, outcome]) => ({
  id: `le${(edgeSeq += 1)}`, source, target, ...(outcome ? { outcome } : {}),
}));
const AGENT = (id, refId = 'coding', extra = {}) => ({ id, kind: 'agent', refId, name: id, backend: 'kagent', ...extra });

function putGraph(projectId, nodes, edgeDefs) {
  return inLane(projectId, () => wfStore.putWorkflow({
    id: 'lane-flow', name: 'Lane flow', schemaVersion: 3, nodes, edges: edges(edgeDefs),
  }).workflow);
}

const singleFlow = (projectId) => putGraph(
  projectId,
  [AGENT('plan', 'planning'), { id: 'done', kind: 'end' }],
  [['plan', 'done']],
);

/** A scripted kagent transport behind the REAL client: only the fetch is faked. */
function lane(overrides = {}) {
  const config = overrides.configured === false ? {} : { ...LANE_CONFIG, ...(overrides.mode ? { a2aMode: overrides.mode } : {}) };
  const script = overrides.script || [];
  const calls = [];
  const events = [];
  const state = { context: 'ctx-route-1', tasks: new Map() };
  const reply = (body, result) => ({ status: 200, async text() { return JSON.stringify({ jsonrpc: '2.0', id: body.id, result }); } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ method: body.method, params: body.params, headers: { ...init.headers }, url });
    const step = script[calls.length - 1] !== undefined ? script[calls.length - 1] : null;
    if (step && step.status) {
      const payload = typeof step.body === 'string' ? step.body : JSON.stringify(step.body);
      return { status: step.status, async text() { return payload; } };
    }
    if (body.method === 'SendMessage') {
      const id = `task-${calls.length}`;
      // kagent MINTS the contextId, so the fake ignores the one the request carries:
      // a client that assumed it had chosen the session fails here, not in production.
      const task = {
        id,
        contextId: state.context,
        status: { state: (step && step.state) || 'TASK_STATE_COMPLETED' },
        artifacts: [{ parts: [{ text: (step && step.text) || 'the agent wrote a plan for the ticket' }] }],
      };
      state.tasks.set(id, task);
      return reply(body, { task });
    }
    if (body.method === 'ListTasks') return reply(body, { tasks: [...state.tasks.values()] });
    if (body.method === 'CancelTask') {
      const held = state.tasks.get(body.params.id);
      return reply(body, {
        task: { ...(held || { id: body.params.id, artifacts: [] }), contextId: state.context, status: { state: 'TASK_STATE_CANCELED' } },
      });
    }
    const held = state.tasks.get(body.params.id) || { id: body.params.id, contextId: state.context, status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [] };
    return reply(body, { task: held });
  };
  const a2a = a2aMod.createA2aClient({ config, fetchImpl, log: { info() {}, warn() {}, error() {} } });
  const runExecutor = createRunExecutor({
    a2a,
    config,
    log: {
      info() {},
      warn(msg) { events.push({ warn: msg }); },
      error(msg) { events.push({ error: msg }); },
    },
    events: { publishEvent: (conversationId, event) => events.push({ conversationId, event }) },
    owner: 'gw-route-test',
  });
  return {
    a2a, runExecutor, calls, events,
    sends: () => calls.filter((c) => c.method === 'SendMessage'),
  };
}

async function serve(app) {
  const server = await new Promise((resolve) => resolve(app.listen(0)));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function buildApp({ organizationId = ORG, projectId, runtime }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = IDENTITY;
    req.fleetContext = Object.freeze({ organizationId, projectId, isDefaultProject: false });
    next();
  });
  // The same scope binding index.js installs, so the routes resolve a run row in the
  // tenant partition it was written to rather than the cross-organization legacy root.
  app.use('/api', createStoreContextMiddleware({ initStore: async () => {} }));
  app.use('/api/workflows', createWorkflowsRouter({ a2a: runtime.a2a, runExecutor: runtime.runExecutor }));
  return app;
}

/** One app, one runtime, one tenant: the shape every route below is reached through. */
async function withApp(runOptions, fn) {
  const { organizationId, projectId } = laneProject(runOptions.organizationId);
  const { server, url } = await serve(buildApp({ organizationId, projectId, runtime: lane(runOptions) }));
  try {
    return await fn(url, { organizationId, projectId });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function call(base, method, route, { body } = {}) {
  // Every route here is behind the /api/workflows mount in index.js; the paths below
  // are written the way a browser's api.js writes them, relative to that mount.
  const response = await fetch(`${base}/api/workflows${route}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

const nodeOf = (run, nodeId) => (run.nodes || []).find((node) => node.nodeId === nodeId);

/**
 * The first pass is fire-and-forget on purpose: POST answered 202 and this container
 * may not exist in ninety seconds, so the caller holds a row id and nothing else. A
 * test therefore watches the row, which is exactly what the SPA does.
 */
async function parkOrSettle(url, runId, tries = 400) {
  for (let i = 0; i < tries; i += 1) {
    const res = await call(url, 'GET', `/runs/${runId}`);
    if (res.status === 200 && res.body.run.status !== 'running') return res.body.run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`run ${runId} never left "running"`);
}

/** For a lane whose first pass legitimately STAYS running: wait for one step's field. */
async function awaitNode(url, runId, nodeId, field, tries = 400) {
  for (let i = 0; i < tries; i += 1) {
    const res = await call(url, 'GET', `/runs/${runId}`);
    const node = res.status === 200 ? nodeOf(res.body.run, nodeId) : null;
    if (node && node[field]) return res.body.run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`node ${nodeId} of run ${runId} never recorded a ${field}`);
}

const leakCheck = (body, needles, label) => {
  const wire = JSON.stringify(body);
  for (const needle of needles) {
    assert.ok(!wire.includes(needle), `${label} must not carry ${needle}: ${wire}`);
  }
};

// ------------------------------------------------------------------ capability

test('GET /runs/capability says what this deployment can dial, without naming where', async () => {
  const res = await withApp({ mode: 'asserted' }, (url) => call(url, 'GET', '/runs/capability'));
  assert.equal(res.status, 200);
  assert.equal(res.body.configured, true);
  assert.equal(res.body.mode, 'asserted');
  assert.equal(res.body.reason, null);
  assert.equal(res.body.timeoutMs, 5000);
  // The operator-facing honesty flag: kagent is being told an identity this gateway
  // asserted rather than one an IdP signed, so the :8083 NetworkPolicy is the gate.
  assert.equal(res.body.principalIsSelfAsserted, true);
  leakCheck(res.body, ['8083', 'kagent.internal', 'Bearer'], 'capability');
});

test('GET /runs/capability on an unconfigured deployment is a 200 that explains itself', async () => {
  const res = await withApp({ configured: false }, (url) => call(url, 'GET', '/runs/capability'));
  assert.equal(res.status, 200);
  assert.equal(res.body.configured, false);
  assert.equal(res.body.mode, null);
  assert.equal(res.body.reason, 'a2a_not_configured');
  assert.equal(res.body.principalIsSelfAsserted, false);
});

// ---------------------------------------------------------------------- start

test('POST /:id/runs on an unconfigured deployment dials nothing, writes nothing, and diagnoses the lane', async () => {
  const runtime = lane({ configured: false });
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const res = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'a2a_not_configured');
    // The plan still ran, so the 503 is diagnosable rather than opaque.
    assert.ok(Array.isArray(res.body.unmet), 'the 503 must carry the plan diagnosis');
    assert.ok(Array.isArray(res.body.warnings), 'and its cautions, for the same reason');
    assert.equal(runtime.calls.length, 0, 'an unconfigured deployment must not open a socket');
    const list = await call(url, 'GET', `/${graph.id}/runs`);
    assert.deepEqual(list.body.runs, [], 'a refused start must not leave a run row behind');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /:id/runs on an unknown workflow is a 404', async () => {
  const res = await withApp({}, (url) => call(url, 'POST', '/no-such-flow/runs', { body: { text: 'x' } }));
  assert.equal(res.status, 404);
});

test('POST /:id/runs refuses a lane with no step this runtime may dial, and says why', async () => {
  const runtime = lane();
  const { projectId } = laneProject();
  const graph = putGraph(projectId, [
    { id: 'plan', kind: 'agent', refId: 'planning', name: 'Plan', backend: 'litellm' },
    { id: 'done', kind: 'end' },
  ], [['plan', 'done']]);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const res = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'no_runnable_nodes');
    // No row was written, so this response is the only place the diagnosis exists: the
    // page has to be able to show which step it refused and why.
    assert.equal(res.body.unmet.length, 1);
    assert.equal(res.body.unmet[0].nodeId, 'plan');
    assert.equal(res.body.unmet[0].reason, 'backend_unsupported');
    assert.equal(runtime.calls.length, 0, 'a refused plan must not dial an agent');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /:id/runs answers 202 with the honesty surface, and the row outlives the request', async () => {
  const runtime = lane();
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const res = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it', conversationId: 'conv_lane_1' } });
    assert.equal(res.status, 202);
    assert.equal(res.body.run.status, 'running', 'a 202 reports the row as it stands while the first pass is in flight');
    assert.equal(res.body.run.conversationId, 'conv_lane_1');
    assert.deepEqual(res.body.dialled, ['plan'], 'the caller is told which steps were dialled');
    assert.deepEqual(res.body.unmet, []);
    assert.ok(Array.isArray(res.body.warnings));
    // The cautions belong to the row, not to this response: after a reload the reader has
    // to be able to say which naming authority the lane dialled.
    assert.equal(res.body.run.planWarnings.length, res.body.warnings.length);
    assert.equal(res.body.run.summary.nodeCount, 2);
    leakCheck(res.body, ['8083', 'Bearer', 'the agent wrote a plan'], 'the 202 body');

    // And it survives the request: the caller holds only a row id, and a later read
    // finds the lane moving on its own.
    const read = await call(url, 'GET', `/runs/${res.body.run.id}`);
    assert.equal(read.status, 200);
    assert.equal(read.body.run.id, res.body.run.id);
    assert.equal(typeof read.body.drivable, 'boolean');
    const settled = await parkOrSettle(url, res.body.run.id);
    assert.equal(settled.status, 'succeeded');
    assert.equal(nodeOf(settled, 'plan').status, 'succeeded');
    assert.equal(nodeOf(settled, 'plan').taskId, 'task-1');
    assert.equal(nodeOf(settled, 'done').status, 'succeeded');
    assert.equal(runtime.sends().length, 1, 'one agent step, one SendMessage');
    const after = await call(url, 'GET', `/runs/${res.body.run.id}`);
    assert.equal(after.body.drivable, false, 'a settled row is not re-entered');
    leakCheck(after.body, ['8083', 'Bearer', 'the agent wrote a plan'], 'the run row');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a self-asserted identity is recorded on the row and surfaced to the caller', async () => {
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const res = await withApp({ mode: 'asserted' }, async (url) => {
    const started = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    const settled = await parkOrSettle(url, started.body.run.id);
    return call(url, 'GET', `/runs/${settled.id}`);
  });
  assert.equal(res.body.run.principalIsSelfAsserted, true);
  assert.equal(res.body.run.authModeAtStart, 'asserted');
  // An operator must be able to see, from the run alone, that the identity kagent
  // filed this transcript under was claimed by this gateway and not verified.
  assert.match(res.body.run.identityNote, /KAGENT_A2A_MODE=asserted/);
  assert.match(res.body.run.identityNote, /NetworkPolicy/);
});

test('an identity this gateway did not self-assert carries no note', async () => {
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const res = await withApp({}, async (url) => {
    const started = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    const settled = await parkOrSettle(url, started.body.run.id);
    return call(url, 'GET', `/runs/${settled.id}`);
  });
  assert.equal(res.body.run.principalIsSelfAsserted, false);
  assert.equal(res.body.run.identityNote, null);
});

// ---------------------------------------------------------------------- reads

test('GET /runs/:runId is tenant data: another organization cannot read the row', async () => {
  const owner = laneProject();
  const graph = singleFlow(owner.projectId);
  // The store's partition key is the ORGANIZATION (workspace-context.js
  // workspaceOrganizationKey), not the project: within one org a run row is org data,
  // and GET /:id/runs narrows it by project for the list view. Across an
  // organization boundary the row must be unreachable, and must not be dialled either.
  const stranger = laneProject('org_intruder');
  const ownRuntime = lane();
  const foreignRuntime = lane();
  const own = await serve(buildApp({ ...owner, runtime: ownRuntime }));
  const foreign = await serve(buildApp({ ...stranger, runtime: foreignRuntime }));
  try {
    const started = await call(own.url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    await parkOrSettle(own.url, started.body.run.id);
    const ownRead = await call(own.url, 'GET', `/runs/${started.body.run.id}`);
    assert.equal(ownRead.status, 200);
    assert.equal(ownRead.body.run.id, started.body.run.id);
    const foreignRead = await call(foreign.url, 'GET', `/runs/${started.body.run.id}`);
    assert.equal(foreignRead.status, 404, 'a run row must not be readable across organizations');
    assert.equal(foreignRead.body.code, 'run_not_found');
    assert.equal((await call(foreign.url, 'GET', '/runs/run-does-not-exist')).status, 404);
    assert.deepEqual((await call(foreign.url, 'GET', `/${graph.id}/runs`)).body.runs, [], 'nor listed');
    assert.equal(foreignRuntime.calls.length, 0, 'a cross-tenant read must not touch the cluster');
  } finally {
    await new Promise((resolve) => own.server.close(resolve));
    await new Promise((resolve) => foreign.server.close(resolve));
  }
});

test('GET /:id/runs lists summaries only, and clamps the limit', async () => {
  const runtime = lane();
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const first = (await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'one', conversationId: 'conv_a' } })).body.run;
    const second = (await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'two', conversationId: 'conv_b' } })).body.run;
    await parkOrSettle(url, first.id);
    await parkOrSettle(url, second.id);
    const list = await call(url, 'GET', `/${graph.id}/runs`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.runs.map((row) => row.id).sort(), [first.id, second.id].sort());
    for (const row of list.body.runs) {
      assert.equal(row.nodes, undefined, 'a list row is a summary, not the whole run');
      assert.equal(row.nodeCount, 2);
      assert.equal(row.counts.settled, 2);
      assert.equal(row.status, 'succeeded');
      assert.equal(row.unmetCount, 0);
      assert.equal(typeof row.warningCount, 'number');
    }
    // A thread's lane list is a query on the row's own conversationId: the rail restores
    // the run belonging to the conversation it reopened, without inventing a second join.
    const scoped = await call(url, 'GET', `/${graph.id}/runs?conversationId=conv_a`);
    assert.deepEqual(scoped.body.runs.map((row) => row.id), [first.id]);
    assert.equal(scoped.body.runs[0].conversationId, 'conv_a');
    assert.deepEqual((await call(url, 'GET', `/${graph.id}/runs?conversationId=conv_absent`)).body.runs, []);
    const clamped = await call(url, 'GET', `/${graph.id}/runs?limit=99999`);
    assert.ok(clamped.body.runs.length <= runs.MAX_WORKFLOW_RUNS);
    assert.ok(clamped.body.runs.length >= 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /runs/:runId/continue on a settled lane reports the row and dials nothing', async () => {
  const runtime = lane();
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const started = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    await parkOrSettle(url, started.body.run.id);
    const before = runtime.calls.length;
    const res = await call(url, 'POST', `/runs/${started.body.run.id}/continue`, { body: {} });
    assert.equal(res.status, 200);
    assert.equal(res.body.run.status, 'succeeded');
    assert.equal(runtime.calls.length, before, 'a settled lane is not re-dialled by a re-entry');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ------------------------------------------------------------------- re-entry

test('the row is the state machine: a second container continues a lane without re-dialling a claimed step', async () => {
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const first = lane({ script: [{ state: 'TASK_STATE_WORKING' }] });
  const second = lane();
  const a = await serve(buildApp({ projectId, runtime: first }));
  const b = await serve(buildApp({ projectId, runtime: second }));
  try {
    const started = await call(a.url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    const running = await awaitNode(a.url, started.body.run.id, 'plan', 'taskId');
    assert.equal(running.status, 'running', 'the first container has a claim it could not read a verdict for');

    // A different container, which never saw the request that wrote this row — the
    // ordinary shape of a scale-to-zero gateway after a poll.
    const res = await call(b.url, 'POST', `/runs/${started.body.run.id}/continue`, { body: {} });
    assert.equal(res.status, 200);
    assert.equal(second.sends().length, 0, 'a re-entry must never re-issue a send the row already claimed');
    assert.ok(second.calls.some((c) => c.method === 'GetTask'), 'it observes the task it inherited instead');
    assert.equal(nodeOf(res.body.run, 'plan').status, 'succeeded');
    assert.equal(res.body.run.status, 'succeeded');
  } finally {
    await new Promise((resolve) => a.server.close(resolve));
    await new Promise((resolve) => b.server.close(resolve));
  }
});

// -------------------------------------------------------------------- parking

test('an agent that needs input parks the lane, and the answer continues the SAME session', async () => {
  const runtime = lane({ script: [{ state: 'input_required', text: 'which repo?' }] });
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const started = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    const parked = await parkOrSettle(url, started.body.run.id);
    assert.equal(parked.status, 'waiting_input');
    assert.equal(nodeOf(parked, 'plan').status, 'waiting_input');
    assert.equal(runtime.sends().length, 1);

    // A poll's re-entry must OBSERVE a blocked agent, never speak for it.
    const continued = await call(url, 'POST', `/runs/${parked.id}/continue`, { body: {} });
    assert.equal(continued.status, 200);
    assert.equal(continued.body.run.status, 'waiting_input');
    assert.equal(runtime.sends().length, 1, 'POST /continue may not answer on the agent behalf');

    // An empty answer is the caller's mistake, not a protocol state.
    const empty = await call(url, 'POST', `/runs/${parked.id}/answer`, { body: { text: '   ' } });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.code, 'empty_answer');

    // Nothing is parked, so a second answer has nothing to resume.
    const settled = await call(url, 'POST', `/runs/${parked.id}/answer`, { body: { text: 'the payments repo' } });
    assert.equal(settled.status, 202);
    assert.equal(settled.body.answered.length, 1);
    assert.equal(settled.body.answered[0].nodeId, 'plan');
    await parkOrSettle(url, parked.id);
    const read = await call(url, 'GET', `/runs/${parked.id}`);
    assert.equal(read.body.run.status, 'succeeded');
    assert.equal(runtime.sends().length, 2, 'the answer is a second send, not a retry of the first');
    // The first request carried no session: kagent minted one in its response, and the
    // row kept it. The answer must go back into THAT context, not open a new chat.
    assert.equal(runtime.sends()[0].params.message.contextId, undefined, 'the opening send has no contextId to offer');
    const session = nodeOf(settled.body.run, 'plan').contextId;
    assert.equal(runtime.sends()[1].params.message.contextId, session, 'the answer must resume that A2A session');
    assert.match(runtime.sends()[1].params.message.parts[0].text, /the payments repo/);
    // The first send had no session to name; the answer carries it as a header too.
    assert.equal(runtime.sends().filter((c) => c.headers['x-fleet-session-id']).length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an approval parks the lane and the decision endpoint resumes it along the approved branch', async () => {
  const runtime = lane();
  const { projectId } = laneProject();
  const graph = putGraph(projectId, [
    AGENT('plan', 'planning'),
    { id: 'sign', kind: 'approval', name: 'QA sign-off' },
    AGENT('ship', 'coding'),
    { id: 'done', kind: 'end' },
  ], [['plan', 'sign'], ['sign', 'ship', 'approved'], ['ship', 'done']]);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const started = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    const held = await parkOrSettle(url, started.body.run.id);
    assert.equal(held.status, 'waiting_approval');
    assert.equal(nodeOf(held, 'sign').status, 'waiting_approval');
    assert.equal(nodeOf(held, 'ship').status, 'pending', 'nothing downstream of an undecided sign-off runs ahead of it');
    assert.equal(runtime.sends().length, 1);

    const bogus = await call(url, 'POST', `/runs/${held.id}/decision`, { body: { decision: 'maybe' } });
    assert.equal(bogus.status, 400);
    assert.equal(bogus.body.code, 'unknown_decision');

    const decided = await call(url, 'POST', `/runs/${held.id}/decision`, { body: { decision: 'approved', nodeId: 'sign' } });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.decided, 'sign');
    assert.equal(nodeOf(decided.body.run, 'sign').decision, 'approved');
    assert.equal(nodeOf(decided.body.run, 'sign').decidedBy, IDENTITY.user.sub, 'who signed is on the row');
    const read = await call(url, 'GET', `/runs/${held.id}`);
    assert.equal(read.body.run.status, 'succeeded');
    assert.equal(nodeOf(read.body.run, 'ship').status, 'succeeded');
    assert.equal(runtime.sends().length, 2, 'plan then ship: no third send for the wait');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a decision on a settled lane is a conflict, not a reopen', async () => {
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const res = await withApp({}, async (url) => {
    const started = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    await parkOrSettle(url, started.body.run.id);
    return call(url, 'POST', `/runs/${started.body.run.id}/decision`, { body: { decision: 'approved' } });
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'run_settled');
});

test('a decision aimed at a step that is not waiting is a conflict', async () => {
  const { projectId } = laneProject();
  const graph = putGraph(projectId, [
    AGENT('plan', 'planning'),
    { id: 'sign', kind: 'approval', name: 'Sign-off' },
    AGENT('ship', 'coding'),
  ], [['plan', 'sign'], ['sign', 'ship', 'approved']]);
  const res = await withApp({}, async (url) => {
    const started = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    const held = await parkOrSettle(url, started.body.run.id);
    return call(url, 'POST', `/runs/${held.id}/decision`, { body: { decision: 'approved', nodeId: 'ship' } });
  });
  assert.equal(res.status, 409, 'a targeted decision must not answer a step that is not parked');
  assert.equal(res.body.code, 'not_paused');
});

// --------------------------------------------------------------------- cancel

test('cancel closes an undecided lane without starting the steps that had not run', async () => {
  const runtime = lane();
  const { projectId } = laneProject();
  const graph = putGraph(projectId, [
    AGENT('plan', 'planning'),
    { id: 'sign', kind: 'approval', name: 'Sign-off' },
    AGENT('ship', 'coding'),
  ], [['plan', 'sign'], ['sign', 'ship', 'approved']]);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const started = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    const held = await parkOrSettle(url, started.body.run.id);
    assert.equal(held.status, 'waiting_approval');
    const sends = runtime.sends().length;
    const res = await call(url, 'POST', `/runs/${held.id}/cancel`, { body: {} });
    assert.equal(res.status, 200);
    assert.equal(res.body.run.status, 'cancelled');
    assert.equal(nodeOf(res.body.run, 'plan').status, 'succeeded', 'a step that finished keeps its result');
    assert.equal(nodeOf(res.body.run, 'ship').status, 'cancelled');
    assert.equal(nodeOf(res.body.run, 'ship').reason, 'lane_cancelled');
    assert.equal(runtime.sends().length, sends, 'a cancel must not dial a step that had not started');
    assert.deepEqual(res.body.outcomes, [], 'nothing was live, so nothing was asked to stop');
    const again = await call(url, 'POST', `/runs/${held.id}/cancel`, { body: {} });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'run_settled');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cancel of a live task asks kagent and records the answer rather than assuming it stopped', async () => {
  const runtime = lane({ script: [{ state: 'TASK_STATE_WORKING' }] });
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const started = await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'ship it' } });
    const running = await awaitNode(url, started.body.run.id, 'plan', 'taskId');
    const live = nodeOf(running, 'plan');
    assert.equal(live.taskId, 'task-1');
    const res = await call(url, 'POST', `/runs/${started.body.run.id}/cancel`, { body: {} });
    assert.equal(res.status, 200);
    const cancels = runtime.calls.filter((c) => c.method === 'CancelTask');
    assert.equal(cancels.length, 1, 'the row held a task id, so the upstream was actually asked');
    assert.equal(cancels[0].params.id, live.taskId);
    const outcome = res.body.outcomes.find((row) => row.nodeId === 'plan');
    // 'accepted' means kagent took the call. It does NOT mean the agent stopped.
    assert.equal(outcome.cancelOutcome, 'accepted');
    assert.equal(nodeOf(res.body.run, 'plan').cancelOutcome, 'accepted');
    assert.equal(res.body.run.status, 'cancelled');
    // This gateway stopped its own lane; it cannot assert the upstream did.
    assert.match(String(res.body.run.error), /still running upstream/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ------------------------------------------------------------- event channel

test('run progress is published only on the conversation that started the lane', async () => {
  const runtime = lane();
  const { projectId } = laneProject();
  const graph = singleFlow(projectId);
  const { server, url } = await serve(buildApp({ projectId, runtime }));
  try {
    const bound = (await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'one', conversationId: 'conv_watch' } })).body.run;
    const loose = (await call(url, 'POST', `/${graph.id}/runs`, { body: { text: 'two' } })).body.run;
    assert.equal(loose.conversationId, null);
    await parkOrSettle(url, bound.id);
    await parkOrSettle(url, loose.id);
    const channels = runtime.events.filter((row) => row.conversationId).map((row) => row.conversationId);
    assert.ok(channels.length, 'a conversation-bound lane publishes progress');
    assert.ok(channels.every((id) => id === 'conv_watch'), 'progress never appears on another conversation channel');
    assert.ok(runtime.events.some((row) => row.event && row.event.action === 'settled'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
