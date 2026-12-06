'use strict';

// The Lane tab is a reader of the run row, never the driver: the gateway is scale-to-zero
// and CPU-idle, so every control here is an endpoint re-entry and the only liveness is a
// poll. These stubs answer in the shapes services/gateway/src/routes/workflows.js actually
// returns — `summary` attached by publicRun, counts on the list rows, a refusal carrying the
// plan's own per-step reasons — because the honesty a lane owes the operator is exactly the
// part a fake server must not smooth over.

const { test, expect } = require('@playwright/test');

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

const CLOSED = ['succeeded', 'partial', 'failed', 'cancelled'];

// Mirrors runSummary in packages/shared-core/src/workflow/runs.js, which is what the list
// route serves — summary rows only, never per-node detail.
function rowSummary(run) {
  const settled = ['succeeded', 'skipped', 'failed', 'cancelled', 'stale'];
  const counts = { pending: 0, running: 0, waiting: 0, settled: 0 };
  for (const node of run.nodes || []) {
    if (node.status === 'pending') counts.pending += 1;
    else if (node.status === 'running') counts.running += 1;
    else if (settled.includes(node.status)) counts.settled += 1;
    else counts.waiting += 1;
  }
  return {
    id: run.id,
    workflowId: run.workflowId,
    graphRevision: run.graphRevision,
    conversationId: run.conversationId,
    status: run.status,
    startedAt: run.startedAt,
    settledAt: run.settledAt,
    initiatedBy: run.initiatedBy,
    nodeCount: (run.nodes || []).length,
    counts,
    unmetCount: (run.unmetNodes || []).length,
    warningCount: (run.planWarnings || []).length,
  };
}

const GRAPHS = [
  { id: 'wf-lane', name: 'Release lane', nodes: [{}, {}, {}, {}] },
  { id: 'wf-other', name: 'Research lane', nodes: [{}, {}] },
];

/**
 * One parked lane: a step that ran, a sign-off holding, a step waiting to start, and one
 * that never could. The four states are the reason the rail exists, so none of them is
 * rounded toward the others by the stub.
 */
function parkedRun(over = {}) {
  const nodes = [
    {
      nodeId: 'plan', name: 'Plan', kind: 'agent', backend: 'kagent', sequence: 0, status: 'succeeded',
      attempts: 1, crdName: 'wf-lane-plan', targetSource: 'binding', contextId: 'ctx-71', taskId: 'task-71',
      artifactChars: 812, startedAt: '2026-12-07T09:00:00.000Z', settledAt: '2026-12-07T09:04:00.000Z',
      lastObservedAt: '2026-12-07T09:04:00.000Z',
    },
    {
      nodeId: 'sign', name: 'Release owner', kind: 'approval', backend: 'kagent', sequence: 1,
      status: 'waiting_approval', deadlineAt: '2026-12-08T09:00:00.000Z',
    },
    { nodeId: 'build', name: 'Build', kind: 'agent', backend: 'kagent', sequence: 2, status: 'pending' },
    {
      nodeId: 'deploy', name: 'Deploy', kind: 'agent', backend: 'substrate', sequence: 3, status: 'skipped',
      settledAt: '2026-12-07T09:04:00.000Z', reason: 'backend_unsupported',
      detail: 'the substrate step is not runnable on this backend',
    },
  ];
  return {
    id: 'wfrun_parked',
    workflowId: 'wf-lane',
    graphRevision: 3,
    status: 'waiting_approval',
    conversationId: null,
    startedAt: '2026-12-07T09:00:00.000Z',
    settledAt: null,
    initiatedBy: 'user:op@test.test',
    error: null,
    principalIsSelfAsserted: true,
    identityNote: 'kagent received this identity from the gateway without an IdP-verified token (KAGENT_A2A_MODE=asserted); the controller-A2A NetworkPolicy is the access control for it.',
    input: { text: 'ship the release' },
    unmetNodes: [{ nodeId: 'deploy', reason: 'backend_unsupported', detail: 'the substrate step is not runnable on this backend' }],
    planWarnings: [{ code: 'unmaterialized_node', detail: 'no CR in the binding; dialling the publish-derived name', nodeId: 'build' }],
    nodes,
    summary: null,
    ...over,
  };
}

function withSummary(run) {
  return { ...run, summary: rowSummary(run) };
}

/**
 * Stubs the agent page plus the lane surface. `lane` picks what the capability endpoint
 * says; `run` is the row the detail route serves (mutable, so a poll can be observed);
 * `runs` is what the list route serves — pass [] for a thread that has never run;
 * `startRefusal` answers POST /runs with a stored refusal instead of a 202.
 */
async function mockLane(page, { mode = 'on', run = withSummary(parkedRun()), runs = undefined, startRefusal = null, open = true } = {}) {
  const requests = [];
  const state = { runReads: 0, run, runs: runs === undefined ? [rowSummary(run)] : runs };

  await page.addInitScript(() => {
    localStorage.setItem('ai-fleet.locale', 'en');
    localStorage.setItem('lm.lastWorkspaceRoute', 'agent');
  });

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const body = ['POST', 'PUT', 'PATCH'].includes(method) ? (request.postDataJSON() || {}) : null;
    requests.push({ method, path, body, query: Object.fromEntries(url.searchParams) });

    if (path === '/api/auth/config') return json(route, { mode: 'disabled', enabled: false });
    if (path === '/api/locale/suggestions') return json(route, { locale: 'en', suggestions: [{ tag: 'en', label: 'English', nativeLabel: 'English', direction: 'ltr' }] });
    if (path === '/api/locale/translate') return json(route, { locale: 'en', translations: body.texts || [] });
    if (path === '/api/settings') return json(route, { hasKey: true, planningConfigured: true, planningProvider: 'linear' });
    if (path === '/api/roles/assumed') return json(route, { assumedRole: null });
    if (path === '/api/agent/status') return json(route, { scheduleEnabled: false, counts: {}, byomActiveModel: 'Test model', paused: false, pauseReason: null });
    if (path === '/api/coder') return json(route, { running: false, paused: false, pauseReason: null, inFlight: [] });
    if (path === '/api/agent/jobs') return json(route, { jobs: [] });
    if (path === '/api/agent/conversations') return json(route, { conversations: [] });
    // Isolate the rail from a live feed: the workspace stream never carries a run event, and
    // an injected event here would overwrite the stubbed row mid-assertion.
    if (path === '/api/agent/workspace-stream-token') return json(route, { token: 'test-workspace-token' });
    if (path === '/api/agent/workspace-stream') {
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
        body: ': ok\n\n',
      });
    }

    // ------------------------------------------------------------ the lane surface
    if (path === '/api/workflows/runs/capability') {
      if (mode === 'off') return json(route, { configured: false, mode: null, reason: 'a2a_not_configured', timeoutMs: 180000, principalIsSelfAsserted: false });
      if (mode === 'broken') return json(route, { error: 'The store could not be read.', code: 'store_unavailable' }, 500);
      return json(route, { configured: true, mode: 'asserted', reason: null, timeoutMs: 180000, principalIsSelfAsserted: true });
    }
    if (path === '/api/workflows' && method === 'GET') return json(route, { workflows: GRAPHS, persona: 'owner', grants: {} });
    const listMatch = path.match(/^\/api\/workflows\/([^/]+)\/runs$/);
    if (listMatch && method === 'GET') return json(route, { runs: state.runs });
    if (listMatch && method === 'POST') {
      if (startRefusal) return json(route, startRefusal.body, startRefusal.status);
      return json(route, { run: state.run, unmet: state.run.unmetNodes, warnings: state.run.planWarnings, dialled: ['build'] }, 202);
    }
    const runMatch = path.match(/^\/api\/workflows\/runs\/([^/]+)(\/.*)?$/);
    if (runMatch && method === 'GET' && !runMatch[2]) {
      state.runReads += 1;
      return json(route, { run: state.run, drivable: !CLOSED.includes(state.run.status) });
    }
    if (runMatch && method === 'POST') {
      if (runMatch[2] === '/continue') return json(route, { run: state.run, dialled: [], deferred: false });
      if (runMatch[2] === '/decision') return json(route, { run: { ...state.run, status: 'running' }, advanced: [body.nodeId], dialled: ['build'] });
      if (runMatch[2] === '/answer') return json(route, { run: { ...state.run, status: 'running' }, answered: [body.text], deferred: false }, 202);
      if (runMatch[2] === '/cancel') return json(route, { run: { ...state.run, status: 'cancelling' }, outcomes: [{ nodeId: 'build', outcome: 'canceled' }] });
    }
    return json(route, {});
  });

  await page.goto('/#/agent', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-rail-toggle]').click();
  await expect(page.locator('.agent-workspace')).toHaveAttribute('data-rail-open', 'true');
  if (open) await page.locator('#agent-lane-tab').click();

  const lane = page.locator('#agent-details-panel');
  const bind = async () => {
    await lane.getByRole('combobox', { name: 'Workflow to run' }).selectOption('wf-lane');
  };
  const openLane = async () => { await page.locator('#agent-lane-tab').click(); };
  return { requests, lane, bind, openLane, reads: () => state.runReads, setRun: (next) => { state.run = next; } };
}

test('a lane this deployment cannot dial says so and offers no Start', async ({ page }) => {
  const { lane } = await mockLane(page, { mode: 'off' });

  await expect(lane).toContainText('This deployment cannot dial kagent yet, so nothing here runs.');
  await expect(lane.locator('.detail-card')).toContainText('Not configured');
  await expect(lane.getByText('KAGENT_A2A_URL + KAGENT_A2A_MODE on the gateway')).toBeVisible();
  await expect(lane.getByText('No step was dialled and no run was written: a start is refused before a row exists.')).toBeVisible();
  // The point of the refusal: a control that can only fail is worse than no control.
  await expect(lane.locator('.lane-start')).toHaveCount(0);
});

test('a capability read that failed reads as unknown, not as unconfigured', async ({ page }) => {
  const { lane, requests } = await mockLane(page, { mode: 'broken' });

  await expect(lane).toContainText('The run surface could not be checked.');
  await expect(lane.locator('.detail-card')).toHaveCount(0);
  expect(requests.some((r) => r.path === '/api/workflows/runs/capability')).toBe(true);
});

test('an unbound lane lists the stored graphs, keeps history honest, and guesses nothing', async ({ page }) => {
  const closed = withSummary(parkedRun({ status: 'succeeded', settledAt: '2026-12-07T09:20:00.000Z' }));
  const { lane, bind, requests } = await mockLane(page, { run: closed });

  await expect(lane).toContainText('Pick which stored workflow to run. Nothing executes until you press Start.');
  const select = lane.getByRole('combobox', { name: 'Workflow to run' });
  await expect(select.locator('option')).toHaveCount(3); // the empty choice plus the two graphs
  await expect(select).toHaveValue('');
  // Choosing is a read-only act: nothing is dialled before a graph is picked.
  expect(requests.filter((r) => r.method === 'POST')).toEqual([]);

  await bind();
  await expect(lane.locator('.lane-brief')).toBeVisible();
  await expect(lane.locator('.lane-start')).toBeVisible();
  await expect(lane).toContainText('Runs the stored graph on kagent over A2A.');
  // A finished lane stays readable, and its card still counts the steps that never ran.
  await expect(lane.locator('.lane-history-card')).toContainText('succeeded');
  await expect(lane.locator('.lane-history-card')).toContainText('1 not run · 1 caution');
  await expect(lane.getByRole('button', { name: 'Open the workflow designer' })).toHaveCount(0);
});

test('a thread that already owns an open lane is watched, never started twice', async ({ page }) => {
  const open = withSummary(parkedRun());
  const { lane, bind, requests } = await mockLane(page, { run: open, runs: [rowSummary(open)] });

  await bind();
  // A second start would be a second agent turn nobody asked for, so the rail adopts the
  // row it found instead of offering the control.
  await expect(lane.locator('.lane-start')).toHaveCount(0);
  await expect(lane.locator('.rail-intro')).toContainText('waiting_approval · 2 of 4 steps done');
  expect(requests.some((r) => r.method === 'POST' && r.path.endsWith('/runs'))).toBe(false);
});

test('starting a lane sends the brief and renders the row that comes back', async ({ page }) => {
  const run = withSummary(parkedRun());
  const { lane, bind, requests } = await mockLane(page, { run, runs: [] });
  await bind();
  await lane.locator('.lane-brief').fill('ship the release');
  await lane.locator('.lane-start').click();

  const start = requests.find((r) => r.method === 'POST' && r.path === '/api/workflows/wf-lane/runs');
  expect(start.body).toEqual({ text: 'ship the release' });

  // Status, progress, and the revision the lane froze: a run reads against the graph it
  // started on, not whatever the canvas says now.
  await expect(lane.locator('.rail-intro')).toContainText('waiting_approval · 2 of 4 steps done · graph revision 3');
  await expect(lane.locator('.lane-run-summary')).toContainText('holding');
  // The self-asserted identity is a note on the row, not a toast — whoever reads this lane
  // next has to know kagent was told it without an IdP signature.
  await expect(lane.locator('[role="note"].lane-identity-note')).toContainText('without an IdP-verified token');
  await expect(lane.locator('.lane-unmet')).toContainText('1 step will not run');
  await expect(lane.locator('.lane-unmet li')).toContainText('Deploy');
  await expect(lane.locator('.lane-unmet li')).toContainText('The A2A runtime does not dial this backend.');
  await expect(lane.locator('.lane-warnings')).toContainText('1 caution from the plan');

  const steps = lane.locator('.lane-node-card');
  await expect(steps).toHaveCount(4);
  await expect(steps.nth(0)).toContainText('Plan — succeeded');
  await expect(steps.nth(0).locator('.lane-target-source')).toContainText('dialled from binding');
  // Handles are names and ids only: no credential and no transcript is stored or rendered.
  await expect(steps.nth(0).locator('.lane-handles')).toContainText('runtime name: wf-lane-plan');
  await expect(steps.nth(0).locator('.lane-handles')).toContainText('context: ctx-71');
  await expect(steps.nth(0).locator('.lane-handles')).toContainText('task: task-71');
  await expect(steps.nth(1)).toHaveClass(/is-held/);
  await expect(steps.nth(1)).toContainText('Holding for a person to decide.');
  await expect(steps.nth(2)).toContainText('Build — pending');
  // The skipped step says which backend refused it, in the row's own words.
  await expect(steps.nth(3)).toContainText('the substrate step is not runnable on this backend');

  // A parked lane shows only what it can do: no answer box, one labelled sign-off, and a
  // stop control because the lane is still open.
  await expect(lane.locator('.lane-answer')).toHaveCount(0);
  await expect(lane.locator('.lane-park-label')).toHaveText(['Sign-off: Release owner']);
  await expect(lane.getByRole('button', { name: 'Approve' })).toHaveCount(1);
  await expect(lane.getByRole('button', { name: 'Stop lane' })).toBeVisible();
});

test('a decision names the step it answers, because a lane can hold several pauses', async ({ page }) => {
  const run = parkedRun();
  run.nodes[2] = { ...run.nodes[2], kind: 'approval', name: 'Security owner', status: 'waiting_approval' };
  const { lane, bind, requests } = await mockLane(page, { run: withSummary(run), runs: [] });
  await bind();
  await lane.locator('.lane-start').click();

  // Two held steps, two pairs of controls — never one button for "the" pending decision.
  await expect(lane.locator('.lane-park-label')).toHaveText(['Sign-off: Release owner', 'Sign-off: Security owner']);
  await expect(lane.getByRole('button', { name: 'Approve' })).toHaveCount(2);
  await expect(lane.getByRole('button', { name: 'Reject' })).toHaveCount(2);

  await lane.getByRole('button', { name: 'Reject' }).first().click();
  await expect.poll(() => requests.filter((r) => r.path.endsWith('/decision')).length).toBe(1);
  expect(requests.find((r) => r.path.endsWith('/decision')).body).toEqual({ decision: 'rejected', nodeId: 'sign' });
});

test('an agent parked in input_required gets its answer back into the same session', async ({ page }) => {
  const run = parkedRun({ status: 'waiting_input' });
  run.nodes[1] = { ...run.nodes[1], kind: 'agent', name: 'Build', status: 'waiting_input' };
  const { lane, bind, requests } = await mockLane(page, { run: withSummary(run), runs: [] });
  await bind();
  await lane.locator('.lane-start').click();

  // The question itself is never copied into the row, so the rail says where it is.
  await expect(lane.locator('.lane-node-card').nth(1)).toContainText('The step asked for input. Its question stays in the kagent session.');
  await expect(lane.locator('.lane-park-label')).toHaveCount(0);
  const answer = lane.getByRole('textbox', { name: 'Answer for the agent' });
  await expect(answer).toBeVisible();
  await answer.fill('publish from release/7');
  await lane.getByRole('button', { name: 'Send answer' }).click();

  await expect.poll(() => requests.filter((r) => r.path.endsWith('/answer')).length).toBe(1);
  expect(requests.find((r) => r.path.endsWith('/answer')).body).toEqual({ text: 'publish from release/7' });
});

test('a refused start keeps the plan per-step reasons on screen', async ({ page }) => {
  const refusal = {
    status: 409,
    body: {
      error: 'This lane has no step that the A2A runtime is allowed to dial.',
      code: 'no_runnable_nodes',
      unmet: [{ nodeId: 'plan', reason: 'persona_denied', detail: 'the builder role is not granted this step' }],
      warnings: [],
    },
  };
  const run = withSummary(parkedRun());
  const { lane, bind, requests } = await mockLane(page, { run, runs: [], startRefusal: refusal });
  await bind();
  await lane.locator('.lane-brief').fill('ship the release');
  await lane.locator('.lane-start').click();

  await expect(lane.locator('.lane-error')).toContainText('No step in this lane is allowed to run.');
  // The refusal carried no row, so this response is the only place the reasons exist, and
  // without a row the plan's own id is all the label there is.
  await expect(lane.locator('.lane-unmet')).toContainText('1 step will not run');
  await expect(lane.locator('.lane-unmet li')).toContainText('plan');
  await expect(lane.locator('.lane-unmet li')).toContainText('Your role is not granted this step.');
  await expect(lane.locator('.lane-run-summary')).toHaveCount(0);
  // The brief is still there: a refusal is feedback about the lane, not a reason to retype it.
  await expect(lane.locator('.lane-brief')).toHaveValue('ship the release');
  expect(requests.some((r) => r.path.endsWith('/decision'))).toBe(false);
});

test('opening the agent page alone reads nothing about lanes', async ({ page }) => {
  const { requests, lane, openLane } = await mockLane(page, { open: false });

  // The rail is opt-in, and so is its traffic: a tab nobody opened must not spend a
  // capability read, a graph list, or a poll — the page boots cold on a scale-to-zero
  // gateway, and a hidden reader would be the one thing that keeps it warm for nothing.
  await expect(lane.locator('.rail-intro')).toBeVisible();
  expect(requests.filter((r) => r.path.includes('/runs'))).toEqual([]);
  expect(requests.some((r) => r.path === '/api/workflows')).toBe(false);

  await openLane();
  await expect(lane.getByText('Pick which stored workflow to run. Nothing executes until you press Start.')).toBeVisible();
  expect(requests.filter((r) => r.path === '/api/workflows/runs/capability').length).toBe(1);
});

test('a settled lane offers a rerun and stops polling the row', async ({ page }) => {
  const closed = parkedRun({ status: 'succeeded', settledAt: '2026-12-07T09:20:00.000Z' });
  closed.nodes = closed.nodes.map((node) => (node.status === 'waiting_approval' || node.status === 'pending'
    ? { ...node, status: 'succeeded', settledAt: '2026-12-07T09:20:00.000Z', deadlineAt: null }
    : node));
  const { lane, bind, reads, setRun } = await mockLane(page, { run: withSummary(closed) });
  await bind();
  await lane.locator('.lane-history-card').click();

  await expect(lane.locator('.rail-intro')).toContainText('succeeded · 4 of 4 steps done');
  const afterAdopt = reads();
  await expect(lane.getByRole('button', { name: 'Run again' })).toBeVisible();
  await expect(lane.getByRole('button', { name: 'Stop lane' })).toHaveCount(0);
  await expect(lane.getByRole('button', { name: 'Check now' })).toHaveCount(0);

  // A closed row cannot move, so the poll that was watching it must be gone: an open timer
  // here reads a lane forever and keeps a sleeping container awake doing it.
  setRun(withSummary({ ...closed, status: 'running' }));
  await page.waitForTimeout(4_000); // longer than LANE_POLL_MS
  expect(reads()).toBe(afterAdopt);
});
