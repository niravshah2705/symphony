import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerSpa } from '../src/http/spa.ts';

// main.tsx injects <script src="/config.js"> at the origin root before it renders. Where the
// file was never generated (dev, kind, the plain BFF image), the SPA fallback used to answer it
// with index.html: the browser parsed HTML as JavaScript and logged "Unexpected token '<'" on
// every load. The script must always arrive as JavaScript, and the fallback must keep serving
// the shell for real client-side routes.

async function spaApp() {
  const root = mkdtempSync(join(tmpdir(), 'fleet-spa-'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  const app = Fastify();
  await registerSpa(app, root);
  await app.ready();
  return { app, root };
}

test('an absent /config.js is answered as empty JavaScript, not the SPA shell', async () => {
  const { app, root } = await spaApp();
  const res = await app.inject({ method: 'GET', url: '/config.js' });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] ?? '', /^text\/javascript/);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.ok(!res.body.includes('<'), 'the body must parse as JavaScript');
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

test('a generated config.js on disk still wins over the stub', async () => {
  const { app, root } = await spaApp();
  writeFileSync(join(root, 'config.js'), "window.__FLEET_BFF__='https://fleet.example.com';\n");
  const res = await app.inject({ method: 'GET', url: '/config.js' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /__FLEET_BFF__/);
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

test('an unknown non-API GET still falls back to index.html', async () => {
  const { app, root } = await spaApp();
  const res = await app.inject({ method: 'GET', url: '/projects/thread-1' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /<div id="root">/);
  const api = await app.inject({ method: 'GET', url: '/api/nope' });
  assert.equal(api.statusCode, 404);
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

// The skew this body exists for: a fresh fleet-embed bundle dialing a fleet-bff image that predates
// the route answers 404, and the panel used to print `{"error":"not found"}` with nothing to act on.
// `error` stays the machine-readable code; `message` names the cause and the rebuild.
test('an unknown /api route explains the version skew instead of only naming it', async () => {
  const { app, root } = await spaApp();
  for (const method of ['GET', 'POST'] as const) {
    const res = await app.inject({ method, url: '/api/onboard/create-options' });
    assert.equal(res.statusCode, 404, method);
    const body = res.json() as { error: string; message: string; path: string; method: string; apiVersion: number };
    assert.equal(body.error, 'not found', 'the code existing callers match must not change');
    assert.match(body.message, /newer than the server/);
    assert.match(body.message, /50-bff-spa\.sh/);
    assert.equal(body.path, '/api/onboard/create-options');
    assert.equal(body.method, method);
    assert.equal(typeof body.apiVersion, 'number');
  }
  // A non-API 404 (a POST to a static path) keeps the bare body: nothing here explains a
  // browser that posted to the wrong origin, and inventing a rebuild hint would mislead.
  const staticPost = await app.inject({ method: 'POST', url: '/index.html' });
  assert.equal(staticPost.statusCode, 404);
  assert.deepEqual(staticPost.json(), { error: 'not found' });
  await app.close();
  rmSync(root, { recursive: true, force: true });
});
