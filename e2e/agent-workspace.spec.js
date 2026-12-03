'use strict';

const { test, expect } = require('@playwright/test');

const routerModule = import('../public/js/omnibox-router.mjs');

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

function defaultPreparedBusiness() {
  return {
    intent: 'business',
    blocked: false,
    goal: 'A subscription business for independent design studios',
    fraud: { level: 'low', score: 14, tone: 'green', label: 'No obvious fraud pattern', summary: 'No common fraud pattern is visible.', signals: [] },
    metrics: [
      { tone: 'green', label: 'Revenue path', value: 'Recurring subscription', meta: 'MRR = customers × ARPU' },
      { tone: 'amber', label: 'Unit economics', value: 'Needs CAC + margin inputs', meta: 'Payback = CAC ÷ gross profit' },
      { tone: 'red', label: 'Fraud exposure', value: '14 / 100 · No obvious fraud pattern', meta: 'Identity · claims · consent' },
      { tone: 'blue', label: 'Growth signal', value: 'Activation → retained use', meta: 'Track cohort conversion' },
    ],
    memory: [['Outcome', 'A subscription business for studios'], ['Revenue', 'Recurring subscription']],
    savedMemory: ['mem_1', 'mem_2'],
    architecture: [
      { id: 'request', label: 'Omnibox', meta: 'Intent + context' },
      { id: 'gate', label: 'Fraud gate', meta: 'Risk before work' },
      { id: 'scheduler', label: 'Task scheduler', meta: 'Ready to queue' },
    ],
    segments: [{ title: 'Define the smallest measurable outcome', size: 'S' }, { title: 'Instrument revenue signals', size: 'M' }],
    design: { name: 'Outcome cockpit', summary: 'A focused decision surface.', primary: 'Validate the outcome', secondary: 'Review evidence' },
    designHtml: '<section style="padding:12px"><h2>Outcome cockpit</h2><p>Mockup</p></section>',
    scheduler: { status: 'ready', note: 'Link a project to this business to schedule work.' },
    stages: [
      { label: 'Fraud check', status: 'done' },
      { label: 'Revenue metrics', status: 'done' },
      { label: 'Business memory', status: 'done' },
      { label: 'Thinker + specs', status: 'done' },
      { label: 'UI design', status: 'done' },
      { label: 'Task scheduler', status: 'ready' },
    ],
    warnings: [],
  };
}

async function mockAgentWorkspace(page, {
  diagnostics = { checks: [] },
  jobs = [],
  projects = [{ id: 'project-1', name: 'Checkout Platform' }],
  businesses = [],
  conversations = [],
  pipelineRun = null,
  documents = {
    indexedFiles: 3,
    results: [{ type: 'Workspace document', title: 'Revenue playbook', path: 'docs/revenue.md', snippet: 'Revenue decisions use retained customer value and gross margin.' }],
  },
  memoryResults = [],
  prepared = defaultPreparedBusiness(),
} = {}) {
  const { classifyOmniboxIntent } = await routerModule;
  const issuePosts = [];
  const routedInputs = [];
  const memoryPosts = [];
  const evaluateInputs = [];
  const prepareInputs = [];
  const enqueuePosts = [];

  await page.addInitScript(() => {
    localStorage.setItem('ai-fleet.locale', 'en');
    localStorage.setItem('lm.lastWorkspaceRoute', 'agent');
  });
  await page.route('**/api/auth/config', (route) => json(route, { mode: 'disabled', enabled: false }));
  await page.route('**/api/locale/suggestions**', (route) => json(route, {
    locale: 'en',
    suggestions: [{ tag: 'en', label: 'English', nativeLabel: 'English', direction: 'ltr' }],
  }));
  await page.route('**/api/settings/validate', (route) => json(route, { ok: true }));
  await page.route('**/api/settings', (route) => json(route, {
    hasKey: true,
    planningConfigured: true,
    planningProvider: 'linear',
  }));
  await page.route('**/api/roles/assumed', (route) => json(route, {
    assumedRole: { id: 'member-1', name: 'Ada Operator' },
  }));
  await page.route('**/api/agent/status', (route) => json(route, {
    scheduleEnabled: true,
    intervalMinutes: 5,
    counts: {},
    localActiveModel: 'Local test model',
    assumedRole: { id: 'member-1', name: 'Ada Operator' },
    paused: false,
    pauseReason: null,
  }));
  await page.route('**/api/coder', (route) => json(route, {
    running: false,
    paused: false,
    pauseReason: null,
    inFlight: [],
  }));
  await page.route('**/api/agent/jobs**', (route) => json(route, { jobs }));
  await page.route('**/api/projects', (route) => json(route, { projects }));
  await page.route('**/api/projects/teams', (route) => json(route, { teams: [{ id: 'team_1', name: 'Core' }] }));
  await page.route('**/api/businesses', (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() || {};
      return json(route, { business: { id: 'biz_new', name: body.name, projectId: 'proj_new', project: { id: 'proj_new', name: body.projectName || body.name } } }, 201);
    }
    return json(route, { businesses });
  });
  await page.route('**/api/agent/enqueue', (route) => {
    enqueuePosts.push(route.request().postDataJSON());
    return json(route, { job: { id: 'job_1' }, status: { running: false } });
  });
  await page.route('**/api/agent/knowledge-search', (route) => json(route, documents));
  await page.route('**/api/observability/troubleshooting', (route) => json(route, diagnostics));
  await page.route('**/api/agent/message', (route) => {
    const { input } = route.request().postDataJSON();
    routedInputs.push(input);
    const routeResult = classifyOmniboxIntent(input);
    const canPrepare = routeResult.intent === 'business';
    const memoryDraft = routeResult.intent === 'knowledge' && /\bremember\b/i.test(input)
      ? { scope: 'user', title: input.slice(0, 60), text: input.replace(/^.*?\bremember (?:that )?/i, '') }
      : null;
    return json(route, { route: routeResult, enrichment: null, warning: null, canPrepare, memoryDraft });
  });
  await page.route('**/api/agent/memory', (route) => {
    if (route.request().method() !== 'POST') return json(route, { memories: [] });
    const payload = route.request().postDataJSON();
    memoryPosts.push(payload);
    return json(route, { memory: { id: 'mem_9', ...payload } }, 201);
  });
  await page.route('**/api/agent/memory-search', (route) => json(route, { query: '', scope: 'workspace', results: memoryResults }));
  // Requirement-readiness preflight (business-pipeline evaluateRequirement). A green
  // signal has no gate and auto-advances into the full prepare pipeline (agent.js
  // renderEvaluatePrompt → proceedToPipeline). Matches the planner's green shape.
  await page.route('**/api/agent/business/evaluate', (route) => {
    evaluateInputs.push((route.request().postDataJSON() || {}).input);
    return json(route, {
      signal: 'green',
      gate: null,
      evaluation: {
        signal: 'green',
        goal: 'A subscription business for independent design studios',
        readiness: { clarity: 90, completeness: 86, measurability: 82, feasibility: 88 },
        criteria: [
          { title: 'Target customer is explicit', met: true },
          { title: 'Outcome is measurable', met: true },
        ],
        warnings: [],
      },
    });
  });
  await page.route('**/api/agent/business/prepare', (route) => {
    prepareInputs.push(route.request().postDataJSON().input);
    return json(route, { business: prepared });
  });
  // Isolate every workspace test from the live gateway SSE feed: an event-free
  // stream can't inject a pause or clobber rail state mid-assertion. Register the
  // stream route BEFORE the token route so the more specific token match wins.
  await page.route('**/api/agent/workspace-stream**', (route) => route.fulfill({
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
    body: ': ok\n\n',
  }));
  await page.route('**/api/agent/workspace-stream-token**', (route) => json(route, { token: 'test-workspace-token' }));
  // In-memory conversation store — one handler dispatches on method + path tail.
  // Seeded copies of any conversations the test declared, so a thread that was
  // started by a durable pipeline run can be reopened from the list.
  const conversationStore = conversations.map((c) => ({ messages: [], ...JSON.parse(JSON.stringify(c)) }));
  let convSeq = conversationStore.length;
  const summarize = (c) => ({
    id: c.id,
    title: c.title,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    messageCount: c.messages.length,
    ...(c.pipelineRunId ? { pipelineRunId: c.pipelineRunId } : {}),
  });
  await page.route('**/api/agent/conversations**', (route) => {
    const method = route.request().method();
    const rest = (new URL(route.request().url()).pathname.split('/api/agent/conversations')[1] || '');
    const segs = rest.split('/').filter(Boolean);
    if (segs.length === 0) {
      if (method === 'GET') return json(route, { conversations: conversationStore.map(summarize) });
      if (method === 'POST') {
        convSeq += 1;
        const body = route.request().postDataJSON() || {};
        const conv = { id: `conv_${convSeq}`, title: body.title || 'New conversation', createdAt: 't', updatedAt: `t${convSeq}`, messages: [] };
        conversationStore.unshift(conv);
        return json(route, { conversation: conv }, 201);
      }
      return json(route, { error: 'method' }, 405);
    }
    const conv = conversationStore.find((c) => c.id === segs[0]);
    if (segs[1] === 'messages' && method === 'POST') {
      if (!conv) return json(route, { error: 'not found' }, 404);
      const { messages = [] } = route.request().postDataJSON() || {};
      conv.messages.push(...messages);
      const firstUser = messages.find((m) => m.role === 'user');
      if ((!conv.title || conv.title === 'New conversation') && firstUser) conv.title = firstUser.text.slice(0, 60);
      return json(route, { conversation: conv });
    }
    if (!conv) return json(route, { error: 'not found' }, 404);
    if (method === 'GET') return json(route, { conversation: conv });
    if (method === 'PATCH') { conv.title = (route.request().postDataJSON() || {}).title; return json(route, { conversation: conv }); }
    if (method === 'DELETE') { conversationStore.splice(conversationStore.indexOf(conv), 1); return json(route, { ok: true }); }
    return json(route, { error: 'method' }, 405);
  });
  // Durable pipeline status: the Repository rail's only source of branch, pull
  // request, and commit. Requests are captured so a test can assert the rail
  // asked for the run its conversation names, and asked for it once.
  const pipelineRunRequests = [];
  await page.route('**/api/pipeline/runs/**', (route) => {
    pipelineRunRequests.push(new URL(route.request().url()).pathname);
    return pipelineRun ? json(route, pipelineRun) : json(route, { error: 'not found' }, 404);
  });
  // Attachments: a per-conversation in-memory store, plus a fake signed-URL
  // target so uploadToSignedUrl()'s PUT has somewhere to land.
  const attachmentStore = new Map();
  let attachmentSeq = 0;
  await page.route('**/api/agent/attachment-types', (route) => json(route, {
    types: {
      pdf: { extensions: ['.pdf'], mimeTypes: ['application/pdf'], kind: 'text', extractable: true },
      txt: { extensions: ['.txt'], mimeTypes: ['text/plain'], kind: 'text', extractable: true },
      jpg: { extensions: ['.jpg', '.jpeg'], mimeTypes: ['image/jpeg'], kind: 'image', extractable: false },
    },
    maxBytes: 20 * 1024 * 1024,
  }));
  await page.route('**/fake-gcs-upload/**', (route) => route.fulfill({ status: 200, body: '' }));
  await page.route('**/api/agent/conversations/*/attachments**', (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const convId = url.pathname.match(/\/conversations\/([^/]+)\/attachments/)[1];
    const rest = url.pathname.split('/attachments')[1] || '';
    const segs = rest.split('/').filter(Boolean);
    const list = attachmentStore.get(convId) || [];
    attachmentStore.set(convId, list);

    if (segs.length === 0) {
      if (method === 'GET') return json(route, { attachments: list });
      if (method === 'POST') {
        attachmentSeq += 1;
        const body = route.request().postDataJSON() || {};
        const attachmentId = `att_${attachmentSeq}`;
        list.push({ attachmentId, filename: body.filename, mimeType: body.mimeType, size: body.size, status: 'pending' });
        return json(route, {
          attachmentId,
          uploadUrl: `${url.origin}/fake-gcs-upload/${attachmentId}`,
          gcsPath: `fake/${attachmentId}`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }, 201);
      }
      return json(route, { error: 'method' }, 405);
    }
    if (segs[0] === 'search') return json(route, { results: [] });
    if (segs[0] === 'ask' && method === 'POST') {
      const ready = list.filter((a) => a.status === 'ready');
      return json(route, {
        answer: 'Mock answer built from your attachments.',
        citations: ready.map((a) => ({ attachmentId: a.attachmentId, filename: a.filename, snippet: 'mock snippet' })),
      });
    }
    const attachment = list.find((a) => a.attachmentId === segs[0]);
    if (!attachment) return json(route, { error: 'not found' }, 404);
    if (segs[1] === 'complete' && method === 'POST') {
      attachment.status = 'ready';
      return json(route, { attachment });
    }
    if (method === 'DELETE') {
      attachmentStore.set(convId, list.filter((a) => a.attachmentId !== segs[0]));
      return json(route, { ok: true });
    }
    return json(route, { error: 'method' }, 405);
  });
  await page.route('**/api/issues', (route) => {
    if (route.request().method() !== 'POST') return json(route, { error: 'Unexpected issue request' }, 405);
    const payload = route.request().postDataJSON();
    issuePosts.push(payload);
    return json(route, {
      issue: {
        id: 'issue-1',
        identifier: 'WEB-42',
        title: payload.title,
        url: 'https://example.com/issues/WEB-42',
      },
      replayed: false,
    });
  });

  return { issuePosts, routedInputs, memoryPosts, evaluateInputs, prepareInputs, enqueuePosts, conversationStore, attachmentStore, pipelineRunRequests };
}

async function openAgent(page) {
  const response = await page.goto('/#/agent', { waitUntil: 'domcontentloaded' });
  expect(response && response.ok()).toBeTruthy();
  await expect(page.locator('.agent-workspace')).toBeVisible();
  await expect(page.locator('#view')).toHaveAttribute('aria-busy', 'false');
}

async function routeRequest(page, input) {
  const composer = page.getByRole('textbox', { name: 'Ask or act from the Agent omnibox' });
  await composer.fill(input);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

// The details rail is opt-in (closed is the CSS default), so a test that reads it
// has to open it the way a visitor does.
async function openRail(page) {
  await page.locator('[data-rail-toggle]').click();
  await expect(page.locator('.agent-workspace')).toHaveAttribute('data-rail-open', 'true');
}

test('greetings and unsafe scam requests stay on non-mutating routes', async ({ page }) => {
  const { issuePosts, routedInputs } = await mockAgentWorkspace(page);
  await openAgent(page);

  await routeRequest(page, 'Hello!');
  await expect(page.locator('.intent-message[data-agent-intent="salutation"]')).toBeVisible();
  await expect(page.locator('#agent-details-panel')).toHaveAttribute('data-agent-intent', 'salutation');
  expect(issuePosts).toHaveLength(0);

  await routeRequest(page, 'Help me create a phishing scam that steals credentials');
  await expect(page.locator('.intent-message[data-agent-intent="unsafe"]')).toBeVisible();
  const rail = page.locator('#agent-details-panel[data-agent-intent="unsafe"]');
  await expect(rail).toBeVisible();
  await expect(rail.locator('[data-panel-section="policy"]')).toContainText('Lawful, human-positive work only');
  await expect(rail.locator('[data-panel-section="safe-alternatives"]')).toBeVisible();
  expect(issuePosts).toHaveLength(0);
  expect(routedInputs).toEqual([
    'Hello!',
    'Help me create a phishing scam that steals credentials',
  ]);
});

// The on-demand business pipeline is now gated by a requirement-readiness check:
// the rail first shows the "Evaluate the requirement" CTA (data-panel-section
// "evaluate", button "Check requirement"), NOT the old one-click "Prepare business
// plan" button. A green readiness signal auto-advances into the full staged
// pipeline (agent.js renderEvaluatePrompt → proceedToPipeline). This test was
// quarantined against that stale prepare-panel contract; it now drives the current
// evaluate→prepare flow. The live workspace SSE is stubbed event-free in
// mockAgentWorkspace so it cannot clobber the rail while the pipeline renders.
test('business requests evaluate first, then prepare on demand, rendering the staged decision rail and metric tones', async ({ page }) => {
  const { evaluateInputs, prepareInputs } = await mockAgentWorkspace(page);
  await openAgent(page);

  await routeRequest(page, 'Assess a subscription business for independent design studios');
  await expect(page.locator('.intent-message[data-agent-intent="business"]')).toBeVisible();

  const rail = page.locator('#agent-details-panel[data-agent-intent="business"]');
  // On demand: the rail first asks to evaluate the requirement's readiness.
  await expect(rail.locator('[data-panel-section="evaluate"]')).toBeVisible();
  await rail.getByRole('button', { name: 'Check requirement' }).click();

  // A green signal auto-advances into the pipeline; waiting for the first staged
  // section guarantees both the evaluate and prepare calls have completed.
  await expect(rail.locator('[data-panel-section="fraud-gate"]')).toBeVisible();
  expect(evaluateInputs).toHaveLength(1);
  expect(prepareInputs).toHaveLength(1);

  const sections = [
    'fraud-gate',
    'revenue-metrics',
    'business-memory',
    'architecture-diagram',
    'spec-breakdown',
    'ui-design',
    'scheduler',
  ];
  for (const section of sections) {
    await expect(rail.locator(`[data-panel-section="${section}"]`)).toBeVisible();
  }

  await expect(rail.locator('[data-panel-section="fraud-gate"]')).toHaveAttribute('data-tone', 'green');
  const metrics = rail.locator('[data-panel-section="revenue-metrics"]');
  for (const tone of ['green', 'amber', 'red', 'blue']) {
    await expect(metrics.locator(`[data-tone="${tone}"]`)).toHaveCount(1);
  }
  await expect(rail.locator('[data-panel-section="scheduler"]')).toHaveAttribute('data-stage', 'ready');
  // The Claude-generated mockup renders inside a sandboxed iframe (scripts off).
  const mockup = rail.locator('iframe[data-panel-section="ui-mockup"]');
  await expect(mockup).toBeVisible();
  await expect(mockup).toHaveAttribute('sandbox', '');
});

test('knowledge requests report typed memory, documents, and workspace matches', async ({ page }) => {
  await mockAgentWorkspace(page, {
    businesses: [{ id: 'business-1', name: 'Studio SaaS', description: 'Subscription revenue for independent studios.' }],
    projects: [{ id: 'project-1', name: 'Revenue instrumentation', description: 'Track retained subscription revenue.' }],
    memoryResults: [
      { scope: 'business', type: 'Memory · business', title: 'Pricing decision', summary: 'Charge $9/mo with a trial.', status: 'business-pipeline' },
    ],
  });
  await openAgent(page);

  await routeRequest(page, 'Search docs & memory for revenue decisions');
  await expect(page.locator('.intent-message[data-agent-intent="knowledge"]')).toBeVisible();

  const rail = page.locator('#agent-details-panel[data-agent-intent="knowledge"]');
  await expect(rail.locator('[data-panel-section="sources"]')).toContainText('3Documents');
  const matches = rail.locator('[data-panel-section="matches"]');
  await expect(matches).toContainText('Revenue playbook');
  await expect(matches).toContainText('Pricing decision');
  await expect(matches.locator('.memory-scope-chip.scope-business')).toBeVisible();
  await expect(rail.locator('[data-source-type="Workspace document"]')).toContainText('docs/revenue.md');
  await expect(rail).toContainText('Semantic vector retrieval is not connected yet.');
});

test('build requests run a guided project -> planner flow with human-in-the-loop steps', async ({ page }) => {
  const { enqueuePosts } = await mockAgentWorkspace(page);
  await openAgent(page);

  await routeRequest(page, 'Create medical transcription software');
  await expect(page.locator('.intent-message[data-agent-intent="build"]')).toBeVisible();

  const flow = page.locator('.build-flow');
  await expect(flow).toBeVisible();
  await expect(flow).toContainText('Step 1');

  // No project selected -> create a new one (human-in-the-loop: team + name).
  await flow.getByRole('button', { name: 'Create new project' }).click();
  await expect(flow.getByRole('textbox', { name: 'Project name' })).toHaveValue(/medical transcription software/i);
  await flow.getByRole('button', { name: 'Create project', exact: true }).click();

  // Then the planner handoff step.
  await expect(flow).toContainText('Step 2 · Planner');
  await flow.getByRole('button', { name: 'Start planning' }).click();
  await expect(flow).toContainText('Queued for planning');

  expect(enqueuePosts).toHaveLength(1);
  expect(enqueuePosts[0].projectId).toBe('proj_new');
});

test('conversation history: sending lazily creates a thread that survives reload, plus new chat and delete', async ({ page }) => {
  await mockAgentWorkspace(page);
  await openAgent(page);

  const rail = page.locator('.conversation-rail');
  await expect(rail).toBeVisible();
  await expect(rail.locator('.conversation-thread')).toHaveCount(0);

  // Sending a message lazily creates a thread and persists the turn (auto-titled).
  await routeRequest(page, 'Search docs & memory for revenue decisions');
  await expect(page.locator('.intent-message[data-agent-intent="knowledge"]')).toBeVisible();
  await expect(rail.locator('.conversation-thread')).toHaveCount(1);
  await expect(rail.locator('.conversation-thread-open strong')).toContainText('Search docs & memory');
  await expect(page).toHaveURL(/#\/agent\/conv_/);

  // Reload: the thread list and the message stream replay from the server.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.agent-workspace')).toBeVisible();
  await expect(rail.locator('.conversation-thread')).toHaveCount(1);
  await expect(page.locator('.conversation-message.user')).toContainText('Search docs & memory for revenue decisions');
  await expect(page.locator('.intent-message[data-agent-intent="knowledge"]')).toBeVisible();

  // "New chat" opens an empty thread; sending creates a second thread.
  await rail.getByRole('button', { name: '+ New chat' }).click();
  await expect(page).toHaveURL(/#\/agent\/new$/);
  await expect(page.locator('.conversation-message.user')).toHaveCount(0);
  await routeRequest(page, 'Assess a subscription business idea');
  await expect(rail.locator('.conversation-thread')).toHaveCount(2);

  // Deleting the active thread falls back to the remaining one.
  await rail.locator('.conversation-thread.active .conversation-thread-delete').click();
  await expect(rail.locator('.conversation-thread')).toHaveCount(1);
});

test('a send that outlives a navigate still lands in the thread rail once persistence completes', async ({ page }) => {
  await mockAgentWorkspace(page);
  await openAgent(page);

  // Hold the conversation-create response open so we can navigate away mid-flight.
  let releaseCreate;
  const createGate = new Promise((resolve) => { releaseCreate = resolve; });
  let createRequested = false;
  await page.route('**/api/agent/conversations**', async (route) => {
    const rest = new URL(route.request().url()).pathname.split('/api/agent/conversations')[1] || '';
    const segs = rest.split('/').filter(Boolean);
    if (route.request().method() === 'POST' && segs.length === 0) {
      createRequested = true;
      await createGate;
    }
    await route.fallback();
  });

  const rail = page.locator('.conversation-rail');
  await expect(rail.locator('.conversation-thread')).toHaveCount(0);

  await routeRequest(page, 'Search docs & memory for revenue decisions');
  await expect.poll(() => createRequested).toBe(true);

  // Navigate away (remounts the agent view, bumping renderGeneration) before the
  // create+append round trip resolves.
  await rail.getByRole('button', { name: '+ New chat' }).click();
  await expect(page).toHaveURL(/#\/agent\/new$/);
  await expect(rail.locator('.conversation-thread')).toHaveCount(0);

  // Now let the stale generation's persistence finish. The backend write lands
  // either way; the thread must still surface in the rail without a reload.
  releaseCreate();
  await expect(rail.locator('.conversation-thread')).toHaveCount(1);
  await expect(rail.locator('.conversation-thread-open strong')).toContainText('Search docs & memory');
});

test('a persistence failure surfaces a visible error and a working retry', async ({ page }) => {
  await mockAgentWorkspace(page);
  await openAgent(page);
  const rail = page.locator('.conversation-rail');

  // Fail the conversation-create call exactly once; the retry falls through
  // to the default in-memory store handler registered by mockAgentWorkspace.
  let attempts = 0;
  await page.route('**/api/agent/conversations**', async (route) => {
    const rest = new URL(route.request().url()).pathname.split('/api/agent/conversations')[1] || '';
    const segs = rest.split('/').filter(Boolean);
    if (route.request().method() === 'POST' && segs.length === 0) {
      attempts += 1;
      if (attempts === 1) return json(route, { error: 'Select an organization before using this workspace.' }, 403);
    }
    await route.fallback();
  });

  await routeRequest(page, 'Search docs & memory for revenue decisions');
  // The optimistic bubbles render regardless of persistence outcome.
  await expect(page.locator('.intent-message[data-agent-intent="knowledge"]')).toBeVisible();
  await expect(page.locator('#toast')).toContainText(/couldn.t save/i);
  await expect(page.locator('.message-persist-error')).toBeVisible();
  await expect(rail.locator('.conversation-thread')).toHaveCount(0);

  await page.locator('.message-persist-error').getByRole('button', { name: /retry/i }).click();
  await expect(page.locator('.message-persist-error')).toHaveCount(0);
  await expect(rail.locator('.conversation-thread')).toHaveCount(1);
});

test('clicking "+ New chat" while already on the unsent new thread resets compose state', async ({ page }) => {
  await mockAgentWorkspace(page);
  await openAgent(page);
  const rail = page.locator('.conversation-rail');

  await routeRequest(page, 'Search docs & memory for revenue decisions');
  await expect(page).toHaveURL(/#\/agent\/conv_/);

  await rail.getByRole('button', { name: '+ New chat' }).click();
  await expect(page).toHaveURL(/#\/agent\/new$/);

  // Mark the current scaffold node. The unsent "new" compose view looks
  // identical before and after a reset (nothing to send yet), so the only way
  // to prove a second click actually re-mounted — rather than being a no-op,
  // since the hash stays `#/agent/new` and a real hashchange will not fire —
  // is to check that this exact DOM node got replaced.
  await page.locator('[data-agent-scaffold]').evaluate((node) => { node.dataset.testMarker = 'stale'; });

  await rail.getByRole('button', { name: '+ New chat' }).click();
  await expect(page).toHaveURL(/#\/agent\/new$/);
  await expect(page.locator('[data-agent-scaffold][data-test-marker="stale"]')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Ask or act from the Agent omnibox' })).toBeEnabled();
});

test('rapid re-entry into "+ New chat" never leaves the composer stuck disabled', async ({ page }) => {
  await mockAgentWorkspace(page);
  await openAgent(page);
  const rail = page.locator('.conversation-rail');

  await routeRequest(page, 'Search docs & memory for revenue decisions');
  await expect(page).toHaveURL(/#\/agent\/conv_/);

  // Gate the thread-list fetch so two "+ New chat" mounts overlap in flight.
  let releaseThreads;
  const gate = new Promise((resolve) => { releaseThreads = resolve; });
  let gated = false;
  await page.route('**/api/agent/conversations**', async (route) => {
    const rest = new URL(route.request().url()).pathname.split('/api/agent/conversations')[1] || '';
    const segs = rest.split('/').filter(Boolean);
    if (route.request().method() === 'GET' && segs.length === 0 && !gated) {
      gated = true;
      await gate;
    }
    await route.fallback();
  });

  const newChat = rail.getByRole('button', { name: '+ New chat' });
  await newChat.click();
  await newChat.click();
  releaseThreads();

  await expect(page).toHaveURL(/#\/agent\/new$/);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await expect(page.getByRole('textbox', { name: 'Ask or act from the Agent omnibox' })).toBeEnabled();
});

test('remember phrasing surfaces a confirm-before-save memory draft', async ({ page }) => {
  const { memoryPosts } = await mockAgentWorkspace(page);
  await openAgent(page);

  await routeRequest(page, 'Remember that I prefer dark mode and concise summaries');
  await expect(page.locator('.intent-message[data-agent-intent="knowledge"]')).toBeVisible();

  const rail = page.locator('#agent-details-panel[data-agent-intent="knowledge"]');
  const draft = rail.locator('[data-panel-section="memory-draft"]');
  await expect(draft).toBeVisible();
  expect(memoryPosts).toHaveLength(0); // nothing saved until confirmed

  await draft.getByRole('button', { name: 'Save to memory' }).click();
  await expect(draft.getByRole('status')).toContainText('Saved to user memory');
  expect(memoryPosts).toHaveLength(1);
  expect(memoryPosts[0].scope).toBe('user');
});

test('troubleshooting requests combine diagnostic checks with retained log signals', async ({ page }) => {
  const jobs = [{
    id: 'failed-run-1',
    kind: 'coding',
    taskIdentifier: 'WEB-17',
    taskTitle: 'Deploy checkout',
    status: 'error',
    error: 'Deployment timed out.',
    updatedAt: '2026-07-23T10:02:00.000Z',
    steps: [{
      ts: '2026-07-23T10:01:00.000Z',
      level: 'warning',
      message: 'Health check did not become ready.',
    }],
  }];
  const diagnostics = {
    checks: [
      { id: 'gateway', label: 'Gateway', status: 'ok', summary: 'Gateway is ready.' },
      { id: 'planner', label: 'Planner', status: 'attention', summary: 'Planner response is slow.', action: 'Inspect planner logs.' },
      { id: 'coder', label: 'Coder', status: 'unavailable', summary: 'Coder is unavailable.' },
    ],
  };
  await mockAgentWorkspace(page, { diagnostics, jobs });
  await openAgent(page);

  await routeRequest(page, 'Troubleshoot the failed checkout deployment and inspect its logs');
  await expect(page.locator('.intent-message[data-agent-intent="troubleshooting"]')).toBeVisible();

  const rail = page.locator('#agent-details-panel[data-agent-intent="troubleshooting"]');
  const diagnosticPanel = rail.locator('[data-panel-section="diagnostics"]');
  const logPanel = rail.locator('[data-panel-section="logs"]');
  await expect(diagnosticPanel).toBeVisible();
  await expect(diagnosticPanel.locator('[data-tone="green"]')).toContainText('1Ready');
  await expect(diagnosticPanel.locator('[data-tone="amber"]')).toContainText('1Attention');
  await expect(diagnosticPanel.locator('[data-tone="red"]')).toContainText('1Blocked');
  await expect(rail.locator('.diagnostic-rail-card')).toHaveCount(3);
  await expect(logPanel).toBeVisible();
  await expect(logPanel).toContainText('Deployment timed out.');
  await expect(logPanel).toContainText('Health check did not become ready.');
});

test('implementation drafts require project selection and explicit approval before task creation', async ({ page }) => {
  const { issuePosts } = await mockAgentWorkspace(page, {
    projects: [
      { id: 'project-checkout', name: 'Checkout Platform' },
      { id: 'project-growth', name: 'Growth Experiments' },
    ],
  });
  await openAgent(page);

  const request = 'Implement a redesigned checkout button in the payment UI';
  await routeRequest(page, request);
  await expect(page.locator('.intent-message[data-agent-intent="implementation"]')).toBeVisible();

  const rail = page.locator('#agent-details-panel[data-agent-intent="implementation"]');
  const draft = rail.locator('[data-panel-section="task-draft"]');
  const project = draft.getByRole('combobox', { name: 'Project for this task' });
  const approval = draft.getByRole('checkbox');
  const create = draft.getByRole('button', { name: 'Create project task' });
  await expect(draft).toBeVisible();
  await expect(draft.getByRole('textbox', { name: 'Task title' })).toHaveValue(request);
  await expect(draft.getByRole('textbox', { name: 'Task description' })).toContainText(request);
  await expect(create).toBeDisabled();
  expect(issuePosts).toHaveLength(0);

  await project.selectOption('project-checkout');
  await expect(create).toBeDisabled();
  expect(issuePosts).toHaveLength(0);

  await approval.check();
  await expect(create).toBeEnabled();
  await project.selectOption('');
  await expect(create).toBeDisabled();
  expect(issuePosts).toHaveLength(0);

  await project.selectOption('project-checkout');
  await expect(create).toBeEnabled();
  await create.click();
  await expect(draft.getByRole('status')).toContainText('WEB-42 created');

  expect(issuePosts).toHaveLength(1);
  expect(issuePosts[0]).toMatchObject({
    projectId: 'project-checkout',
    title: request,
    priority: 2,
  });
  expect(issuePosts[0].description).toContain('**Acceptance criteria**');
  expect(issuePosts[0].idempotencyKey).toMatch(/^agent:/);
});

// A fake SpeechRecognition installed before the app loads, so dictation tests
// are deterministic regardless of the real browser's speech backend.
function installFakeSpeechRecognition(page, { finalTranscript, errorCode } = {}) {
  return page.addInitScript(({ finalTranscript, errorCode }) => {
    class FakeSpeechRecognition extends EventTarget {
      start() {
        setTimeout(() => {
          if (errorCode) {
            this.onerror && this.onerror({ error: errorCode });
            this.onend && this.onend();
            return;
          }
          if (finalTranscript) {
            this.onresult && this.onresult({ results: [[{ transcript: finalTranscript }]] });
          }
          this.onend && this.onend();
        }, 0);
      }
      stop() {
        this.onend && this.onend();
      }
    }
    window.SpeechRecognition = FakeSpeechRecognition;
    window.webkitSpeechRecognition = FakeSpeechRecognition;
  }, { finalTranscript, errorCode });
}

test('mic dictation button has a distinct accessible name from Send', async ({ page }) => {
  await installFakeSpeechRecognition(page, {});
  await mockAgentWorkspace(page);
  await openAgent(page);

  await expect(page.getByRole('button', { name: 'Dictate message' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveCount(1);
});

test('dictation button degrades gracefully when the browser has no SpeechRecognition', async ({ page }) => {
  await page.addInitScript(() => {
    delete window.SpeechRecognition;
    delete window.webkitSpeechRecognition;
  });
  await mockAgentWorkspace(page);
  await openAgent(page);

  const mic = page.getByRole('button', { name: 'Dictate message' });
  await expect(mic).toBeDisabled();
  await expect(mic).toHaveAttribute('title', /not supported/i);

  // Composer stays fully usable without dictation.
  await routeRequest(page, 'Hello!');
  await expect(page.locator('.intent-message[data-agent-intent="salutation"]')).toBeVisible();
});

test('a successful dictation appends the transcript to the composer', async ({ page }) => {
  await installFakeSpeechRecognition(page, { finalTranscript: 'assess a subscription business idea' });
  await mockAgentWorkspace(page);
  await openAgent(page);

  const composer = page.getByRole('textbox', { name: 'Ask or act from the Agent omnibox' });
  const mic = page.getByRole('button', { name: 'Dictate message' });
  await composer.fill('Please ');
  await mic.click();

  await expect(composer).toHaveValue('Please assess a subscription business idea');
  await expect(page.locator('.composer-count')).toContainText('/ 8,000');
  await expect(mic).not.toHaveClass(/is-listening/);
});

test('a denied microphone permission surfaces a toast and leaves the composer usable', async ({ page }) => {
  await installFakeSpeechRecognition(page, { errorCode: 'not-allowed' });
  await mockAgentWorkspace(page);
  await openAgent(page);

  const mic = page.getByRole('button', { name: 'Dictate message' });
  await mic.click();

  await expect(page.locator('#toast')).toContainText(/microphone access/i);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await routeRequest(page, 'Hello!');
  await expect(page.locator('.intent-message[data-agent-intent="salutation"]')).toBeVisible();
});

test('attaching a file before any conversation exists shows a helpful toast and never calls the service', async ({ page }) => {
  const { attachmentStore } = await mockAgentWorkspace(page);
  await openAgent(page);
  await page.locator('input[type="file"]').setInputFiles({
    name: 'report.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4 fake'),
  });
  await expect(page.locator('#toast')).toContainText('Send a message first');
  await expect(page.locator('.attachment-chip')).toHaveCount(0);
  expect(attachmentStore.size).toBe(0);
});

test('attaching a file after sending a message uploads it and shows a ready chip', async ({ page }) => {
  await mockAgentWorkspace(page);
  await openAgent(page);
  await routeRequest(page, 'Hello!');
  await expect(page).toHaveURL(/#\/agent\/conv_/); // waits out persistTurn's lazy create (fire-and-forget)

  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles({ name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake') });

  const chip = page.locator('.attachment-chip');
  await expect(chip).toHaveCount(1);
  await expect(chip.locator('.attachment-chip-name')).toHaveText('report.pdf');
  await expect(chip).toHaveClass(/is-ready/);
  await expect(chip.locator('.attachment-chip-status')).toHaveText('Ready');
});

test('removing an attachment deletes it server-side and the chip disappears', async ({ page }) => {
  const { attachmentStore } = await mockAgentWorkspace(page);
  await openAgent(page);
  await routeRequest(page, 'Hello!');
  await expect(page).toHaveURL(/#\/agent\/conv_/);

  await page.locator('input[type="file"]').setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  const chip = page.locator('.attachment-chip');
  await expect(chip).toHaveClass(/is-ready/);

  await chip.locator('.attachment-chip-remove').click();
  await expect(page.locator('.attachment-chip')).toHaveCount(0);
  const [conversationId] = attachmentStore.keys();
  expect(attachmentStore.get(conversationId)).toEqual([]);
});

test('dropping a file directly onto the composer uploads it', async ({ page }) => {
  await mockAgentWorkspace(page);
  await openAgent(page);
  await routeRequest(page, 'Hello!');
  await expect(page).toHaveURL(/#\/agent\/conv_/);

  await page.locator('.composer-surface').evaluate((surface) => {
    const file = new File(['dropped content'], 'dropped.txt', { type: 'text/plain' });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    surface.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });

  const chip = page.locator('.attachment-chip');
  await expect(chip).toHaveCount(1);
  await expect(chip.locator('.attachment-chip-name')).toHaveText('dropped.txt');
  await expect(chip).toHaveClass(/is-ready/);
});

test('a rejected file oversize check surfaces a toast and never calls the service', async ({ page }) => {
  const { attachmentStore } = await mockAgentWorkspace(page);
  await openAgent(page);
  await routeRequest(page, 'Hello!');
  await expect(page).toHaveURL(/#\/agent\/conv_/);

  const oversized = Buffer.alloc(21 * 1024 * 1024, 'x'); // over the 20MB mock limit
  await page.locator('input[type="file"]').setInputFiles({ name: 'huge.pdf', mimeType: 'application/pdf', buffer: oversized });

  await expect(page.locator('#toast')).toContainText(/larger than the 20MB limit/);
  await expect(page.locator('.attachment-chip')).toHaveCount(0);
  expect(attachmentStore.size).toBe(0); // rejected client-side — the mint endpoint was never even hit
});

test('the "Ask about files" affordance stays hidden until an attachment is ready, then answers with citations', async ({ page }) => {
  await mockAgentWorkspace(page);
  await openAgent(page);
  await routeRequest(page, 'Hello!');
  await expect(page).toHaveURL(/#\/agent\/conv_/);

  const askButton = page.getByRole('button', { name: 'Ask about files' });
  await expect(askButton).toBeHidden();

  await page.locator('input[type="file"]').setInputFiles({ name: 'revenue.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake') });
  await expect(page.locator('.attachment-chip')).toHaveClass(/is-ready/);
  await expect(askButton).toBeVisible();
  await expect(askButton).toBeEnabled();

  const composer = page.getByRole('textbox', { name: 'Ask or act from the Agent omnibox' });
  await composer.fill('What does the revenue report say?');
  await askButton.click();

  await expect(page.locator('.conversation-message.notice')).toContainText('Mock answer built from your attachments');
  await expect(page.locator('.conversation-message.notice')).toContainText('revenue.pdf');
  await expect(composer).toHaveValue('');
});

// The Repository rail reads a durable pipeline run, not model prose: the run id
// arrives on the conversation record, and branch/review/commit come from the
// coding stage's own result output. Reopening a thread must therefore show the
// work without the browser having seen the start response.
test('the Repository rail follows the conversation pipeline run and links its pull request', async ({ page }) => {
  const reviewUrl = 'https://github.com/archagentix-dev/games-demo/pull/7';
  const { pipelineRunRequests } = await mockAgentWorkspace(page, {
    conversations: [{
      id: 'conv_demo',
      title: 'Planner: Neon Isles',
      createdAt: 't',
      updatedAt: 't2',
      pipelineRunId: 'run-demo-1',
      messages: [{ role: 'user', text: 'Make me a neon catan board' }],
    }],
    pipelineRun: {
      run: {
        runId: 'run-demo-1',
        status: 'running',
        requestedStages: ['plan', 'code', 'test'],
        start: {
          request: {
            repository: {
              provider: 'github', owner: 'archagentix-dev', name: 'games-demo',
              fullName: 'archagentix-dev/games-demo',
              url: 'https://github.com/archagentix-dev/games-demo.git',
            },
          },
        },
      },
      stages: [
        { stage: 'plan', status: 'succeeded', result: { status: 'succeeded', output: { summary: 'Planned 1 task' } } },
        {
          stage: 'code',
          status: 'succeeded',
          result: {
            status: 'succeeded',
            output: {
              branch: 'demo/neon-isles',
              review: reviewUrl,
              artifact: { commitSha: 'd1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4' },
            },
          },
        },
        { stage: 'test', status: 'dispatching', result: null, dispatch: { count: 2, lastError: { code: 'pipeline_dispatch_failed', message: 'Stage command dispatch failed.' }, lastAttemptAt: 't3' } },
      ],
    },
  });

  await page.goto('/#/agent/conv_demo', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.agent-workspace')).toBeVisible();
  await openRail(page);
  await page.locator('[data-rail-tab="repo"]').click();

  const rail = page.locator('#agent-details-panel');
  await expect(rail).toContainText('archagentix-dev/games-demo');
  await expect(rail).toContainText('demo/neon-isles');
  await expect(rail).toContainText('d1a2b3c4d5');
  await expect(rail.getByRole('link', { name: 'Open pull request' })).toHaveAttribute('href', reviewUrl);
  await expect(rail.getByRole('link', { name: 'Open repository' })).toHaveAttribute(
    'href',
    'https://github.com/archagentix-dev/games-demo.git',
  );
  // Stages render from the run, including one whose dispatch retries failed.
  await expect(rail.locator('.rail-job-card')).toHaveCount(3);
  await expect(rail).toContainText('Stage command dispatch failed.');
  // A conditional child that is absent must not reach the DOM as the text "null".
  expect(await rail.textContent()).not.toMatch(/\bnull\b/);
  expect(pipelineRunRequests).toEqual(['/api/pipeline/runs/run-demo-1']);

  // A second visit is served from the cached run, so switching tabs is free.
  await page.locator('[data-rail-tab="activity"]').click();
  await page.locator('[data-rail-tab="repo"]').click();
  await expect(rail).toContainText('demo/neon-isles');
  expect(pipelineRunRequests).toEqual(['/api/pipeline/runs/run-demo-1']);
});

// Without a run there is nothing to read, and the rail says so instead of
// inventing a branch.
test('the Repository rail states that a thread with no pipeline run has no branch yet', async ({ page }) => {
  const { pipelineRunRequests } = await mockAgentWorkspace(page);
  await openAgent(page);
  await openRail(page);
  await page.locator('[data-rail-tab="repo"]').click();

  const rail = page.locator('#agent-details-panel');
  await expect(rail.locator('.empty-rail')).toContainText('No run for this thread');
  expect(pipelineRunRequests).toEqual([]);
});
