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
