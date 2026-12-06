'use strict';

// Isolate the store on a throwaway data dir BEFORE requiring anything that
// binds CONFIG (see workflows.test.js for the rationale).
const os = require('node:os');
const fs = require('node:fs');

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'gw-atespace-agents-'));

const test = require('node:test');
const assert = require('node:assert/strict');

const express = require('express');
const core = require('@software-factory/shared-core/store');
const atespaceStore = require('@software-factory/shared-core/agent/atespace-store');
const { publicAtespaceAgentsHandler } = require('./atespace-agents');

function buildApp() {
  const app = express();
  // Mounted exactly as index.js mounts it: before requireAuthenticated, so the
  // handler must never read req.auth.
  app.get('/api/atespace/agents', publicAtespaceAgentsHandler);
  return app;
}

async function start(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function call(url, method, path) {
  const res = await fetch(url + path, { method });
  const body = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, body };
}

test('the anonymous agents route serves only listed records from the platform mirror', async () => {
  core.writeLegacyStore({ ...core.normalizeStore({}), atespaceAgents: [], atespaceAgentsSeededAt: null });
  atespaceStore.seedAtespaceAgents();
  const [first] = atespaceStore.listAtespaceAgents();
  atespaceStore.putAtespaceAgent({ ...first, id: `${first.id}-unlisted`, listed: false });

  const { server, url } = await start(buildApp());
  try {
    const res = await call(url, 'GET', '/api/atespace/agents');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.body.agents.length, atespaceStore.listAtespaceAgents().length - 1);
    assert.equal(res.body.agents.some((a) => a.listed === false), false);
    assert.equal(res.body.agents.every((a) => a.id && a.agentId), true);
  } finally { server.close(); }
});

test('the route is read-only and never joins a tenant root', async () => {
  core.writeLegacyStore({ ...core.normalizeStore({}), atespaceAgents: [] });
  core.runWithWorkspaceContext({ organizationId: 'org-atespace-secret' }, () => {
    core.writeStore({ ...core.readStore(), atespaceAgents: [{ id: 'tenant-agent', agentId: 'private' }] });
  });

  const app = buildApp();
  const { server, url } = await start(app);
  try {
    const post = await call(url, 'POST', '/api/atespace/agents');
    assert.equal(post.status, 404, 'the public mount exposes no writer');
    const res = await call(url, 'GET', '/api/atespace/agents');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.agents, [], 'a tenant mirror row never leaks to the public route');
  } finally { server.close(); }
});
