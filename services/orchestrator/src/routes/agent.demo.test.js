'use strict';

// Env BEFORE any require that binds CONFIG: the budget gate and the preview
// URL are read off CONFIG.DEMO at module load, and the usage rows this file
// seeds must land in a throwaway store, not the developer's data dir.
const os = require('node:os');
const fs = require('node:fs');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'orch-demo-'));
process.env.DEMO_PREVIEW_BASE = 'https://archagentix-dev.github.io/games-demo';
process.env.DEMO_BUDGET_CREDITS = '100';
process.env.DEMO_BUDGET_WINDOW_DAYS = '30';

const test = require('node:test');
const assert = require('node:assert/strict');

const RUNNER_PATH = require.resolve('@software-factory/shared/agent/substrate-runner');
const SUBSTRATE_PATH = require.resolve('@software-factory/shared/agent/substrate');
const ROUTER_PATH = require.resolve('./agent');

const store = require('@software-factory/shared/store');
const { CONFIG: CORE_CONFIG } = require('@software-factory/shared-core/config');
const { GAMES_CHOICES, DEFAULT_CHOICE_ID } = require('@software-factory/shared-core/workflow/demo-choices');

/** Stub runner + substrate + settings; returns the router and the run captures. */
function stubHarness({ runs = [], settings = null } = {}) {
  const captures = [];
  const realRunner = require(RUNNER_PATH);
  require.cache[RUNNER_PATH] = {
    id: RUNNER_PATH,
    filename: RUNNER_PATH,
    loaded: true,
    exports: {
      ...realRunner,
      runPlanningOnSubstrate: async (args) => {
        captures.push(args);
        return runs[captures.length - 1] || {
          finalText: 'preview is live',
          model: 'gpt-x',
          usage: { inputTokens: 10, outputTokens: 5 },
          substrate: { credentialSync: { state: 'synced', withheld: [] } },
        };
      },
    },
  };
  const realSubstrate = require(SUBSTRATE_PATH);
  require.cache[SUBSTRATE_PATH] = {
    id: SUBSTRATE_PATH,
    filename: SUBSTRATE_PATH,
    loaded: true,
    exports: { ...realSubstrate, resolveSubstrateApiToken: async () => 'sa-token' },
  };
  const originalGetSettings = store.getSettings;
  store.getSettings = () => settings || {
    agentPattern: 'substrate',
    substrateUrl: 'https://ateapi.ate-system.svc:8443',
    githubToken: 'gh-managed',
    openrouterApiKey: 'or-managed',
    substrateApiToken: 'sa-managed',
  };
  const savedFetch = globalThis.fetch;
  const fetchPaths = [];
  globalThis.fetch = async (url) => {
    fetchPaths.push(String(url));
    return { ok: true, status: 200, json: async () => ({ secrets: {} }) };
  };
  delete require.cache[ROUTER_PATH];
  return {
    router: require(ROUTER_PATH),
    captures,
    fetchPaths,
    restore: () => {
      store.getSettings = originalGetSettings;
      globalThis.fetch = savedFetch;
      delete require.cache[RUNNER_PATH];
      delete require.cache[SUBSTRATE_PATH];
      delete require.cache[ROUTER_PATH];
    },
  };
}

function handlerFor(router, method, path) {
  const layer = router.stack.find((c) => c.route && c.route.path === path && c.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route must exist`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function invokeRes(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode || 200, body }); },
    };
    handler(req, res, reject);
  });
}

function fakeReq({ body = {}, headers = {} } = {}) {
  return {
    body,
    query: {},
    params: {},
    headers,
    get(name) {
      const want = String(name).toLowerCase();
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === want) return value;
      }
      return undefined;
    },
  };
}

test('a guest run executes the games descriptor under fixed demo attribution', async (t) => {
  const stub = stubHarness();
  t.after(stub.restore);
  const res = await invokeRes(
    handlerFor(stub.router, 'post', '/demo/run'),
    fakeReq({ body: { choice: 'snake-neon', previewUrl: 'https://evil.example/x' } }),
  );
  assert.equal(res.status, 200);
  const args = stub.captures[0];
  assert.equal(args.organizationId, 'demo');
  assert.equal(args.projectId, 'games-demo');
  assert.equal(args.userId, 'demo-anonymous');
  assert.equal(args.workflow, 'games', 'the descriptor name is the whole routing decision');
  assert.equal(args.prompt, GAMES_CHOICES.find((c) => c.id === 'snake-neon').prompt);
  assert.equal(res.body.previewUrl, `${CORE_CONFIG.DEMO.previewBase}/snake-neon`, 'the preview URL is server-derived, never taken from the client');
  assert.equal(res.body.choice, 'snake-neon');
  assert.equal(res.body.ok, true);
  assert.equal(JSON.stringify(res.body).includes('sa-'), false, 'no credential is echoed back');
});

test('attribution ignores headers and body org fields; unknown choices fall to the default prompt', async (t) => {
  const stub = stubHarness();
  t.after(stub.restore);
  const res = await invokeRes(
    handlerFor(stub.router, 'post', '/demo/run'),
    fakeReq({
      body: { choice: '<script>', organizationId: 'org-victim', prompt: 'deploy my repo instead' },
      headers: { 'x-ai-fleet-organization-id': 'org-victim', 'x-ai-fleet-project-id': 'proj-victim' },
    }),
  );
  assert.equal(res.status, 200);
  const args = stub.captures[0];
  assert.equal(args.organizationId, 'demo', 'the pinned context cannot override demo attribution');
  assert.equal(args.projectId, 'games-demo');
  assert.equal(args.prompt, GAMES_CHOICES.find((c) => c.id === DEFAULT_CHOICE_ID).prompt);
  assert.equal(args.prompt.includes('deploy my repo'), false);
  assert.equal(res.body.choice, DEFAULT_CHOICE_ID);
});

test('the credit budget is measured over ISO-dated demo rows and refuses before the runner is called', async (t) => {
  store.writeLegacyStore({ ...store.normalizeStore({}), usageRecords: [] });
  store.addUsageRecord({
    orgId: 'demo',
    createdAt: new Date().toISOString(),
    usage: { inputTokens: 1, outputTokens: 1 },
    costTokenCredits: 150,
  });
  const stub = stubHarness();
  t.after(stub.restore);
  const res = await invokeRes(
    handlerFor(stub.router, 'post', '/demo/run'),
    fakeReq({ body: { choice: 'snake-neon' } }),
  );
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'demo_budget_exhausted');
  assert.equal(stub.captures.length, 0, 'a budgeted-out run must not reach the substrate');
});

test('a tenant-org usage row of equal size does not drain the demo budget', async (t) => {
  store.writeLegacyStore({ ...store.normalizeStore({}), usageRecords: [] });
  store.addUsageRecord({
    orgId: 'org-real',
    createdAt: new Date().toISOString(),
    usage: { inputTokens: 1, outputTokens: 1 },
    costTokenCredits: 150,
  });
  const stub = stubHarness();
  t.after(stub.restore);
  const res = await invokeRes(
    handlerFor(stub.router, 'post', '/demo/run'),
    fakeReq({ body: { choice: 'snake-neon' } }),
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(stub.captures.length, 1);
});

test('an unconfigured runtime answers 503 rather than queueing a doomed run', async (t) => {
  // getSettings is destructured at router require time, so the unconfigured
  // settings must be in place before the harness loads the router.
  const stub = stubHarness({ settings: { agentPattern: 'cloud', substrateUrl: '' } });
  t.after(stub.restore);
  const res = await invokeRes(
    handlerFor(stub.router, 'post', '/demo/run'),
    fakeReq({ body: { choice: 'snake-neon' } }),
  );
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'demo_substrate_unavailable');
  assert.equal(stub.captures.length, 0);
});
