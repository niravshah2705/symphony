import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PLATFORM = 'https://platform.archagentix.com';
// config.ts is frozen at import, so the allowlist must be in the env before the graph loads.
process.env.FLEET_ALLOWED_ORIGINS = PLATFORM;

const Fastify = (await import('fastify')).default;
const { registerCors } = await import('../src/http/cors.ts');
const { copilotKitMount } = await import('../src/copilot/mount.ts');
const cookie = (await import('@fastify/cookie')).default;

async function build() {
  const app = Fastify();
  registerCors(app);
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/api/x', async () => ({ ok: true }));
  app.post('/api/y', async (req) => ({ got: (req.body as { a?: unknown })?.a ?? null }));
  await app.ready();
  return app;
}

// server.ts's shape: the CORS wildcard on the root, the CopilotKit mount as a child scope.
async function buildWithMount() {
  const app = Fastify();
  registerCors(app);
  await app.register(cookie);
  await app.register(copilotKitMount);
  await app.ready();
  return app;
}

test('a matched origin gets allow-origin and Vary, and never allow-credentials', async () => {
  const app = await build();
  const res = await app.inject({ method: 'GET', url: '/api/x', headers: { origin: PLATFORM } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['access-control-allow-origin'], PLATFORM);
  assert.match(String(res.headers.vary), /Origin/);
  assert.equal(res.headers['access-control-allow-credentials'], undefined, 'Bearer transport, no credentialed CORS');
});

test('an unmatched origin gets no allow-origin', async () => {
  const app = await build();
  const res = await app.inject({ method: 'GET', url: '/api/x', headers: { origin: 'https://evil.example' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('preflight answers 204 with the method/header grants for a matched origin', async () => {
  const app = await build();
  const res = await app.inject({
    method: 'OPTIONS',
    url: '/api/y',
    headers: { origin: PLATFORM, 'access-control-request-method': 'POST' },
  });
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers['access-control-allow-origin'], PLATFORM);
  assert.match(String(res.headers['access-control-allow-methods']), /POST/);
  assert.match(String(res.headers['access-control-allow-headers']), /Authorization/);
  assert.match(String(res.headers['access-control-allow-headers']), /Last-Event-ID/);
  // The platform page's workspace context rides every cross-origin call, as it does to the
  // gateway. A custom header missing here fails the preflight and the browser reports
  // "Failed to fetch" with nothing logged on this side.
  assert.match(String(res.headers['access-control-allow-headers']), /X-AI-Fleet-Organization-Id/i);
  assert.match(String(res.headers['access-control-allow-headers']), /X-AI-Fleet-Project-Id/i);
  // The CopilotKit mount READS this one (src/copilot/mount.ts), so a caller that sends it
  // without the grant loses every chat turn to the same silent preflight failure.
  assert.match(String(res.headers['access-control-allow-headers']), /X-Fleet-Model/i);
});

// The regression this whole layer exists for. The mount used to register OPTIONS on its own
// route, and find-my-way prefers a concrete route over this wildcard — so a preflight (which
// carries no Authorization) reached requireAuth and was answered 401. The browser then reports
// "Failed to fetch" for every chat turn and nothing in this service's log explains it, because
// the 401 lands on the OPTIONS the browser made on its own.
test('a preflight under the CopilotKit mount reaches the CORS layer, not requireAuth', async () => {
  const app = await buildWithMount();
  const res = await app.inject({
    method: 'OPTIONS',
    url: '/api/copilotkit/orgs/org-1/projects/proj-1/agent/fleet/run',
    headers: {
      origin: PLATFORM,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,x-fleet-model',
    },
  });
  assert.equal(res.statusCode, 204, 'the mount must not answer OPTIONS itself');
  assert.equal(res.headers['access-control-allow-origin'], PLATFORM);
  assert.match(String(res.headers['access-control-allow-methods']), /POST/);
  assert.match(String(res.headers['access-control-allow-headers']), /X-Fleet-Model/i);
  assert.equal(res.headers['access-control-allow-credentials'], undefined);
  await app.close();
});

test('/healthz stays reachable cross-origin and unauthenticated', async () => {
  const app = await build();
  const res = await app.inject({ method: 'GET', url: '/healthz', headers: { origin: PLATFORM } });
  assert.equal(res.statusCode, 200);
});

// Empty allowlist ⇒ no wildcard OPTIONS route and no CORS headers: kind / role=all is
// byte-identical to before. Runs in a child because config is frozen per process.
test('an empty allowlist registers nothing', () => {
  const setup = fileURLToPath(new URL('./setup.ts', import.meta.url));
  const script =
    "const F=(await import('fastify')).default;" +
    "const {registerCors}=await import('./src/http/cors.ts');" +
    'const app=F();registerCors(app);app.get("/api/x",async()=>({ok:true}));await app.ready();' +
    "const o=await app.inject({method:'OPTIONS',url:'/api/x',headers:{origin:'https://x.test'}});" +
    "const g=await app.inject({method:'GET',url:'/api/x',headers:{origin:'https://x.test'}});" +
    'console.log(JSON.stringify({options:o.statusCode,acao:g.headers["access-control-allow-origin"]||null}));';
  const r = spawnSync(process.execPath, ['--import', setup, '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, FLEET_ALLOWED_ORIGINS: '' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(out.options, 404, 'no wildcard OPTIONS when the allowlist is empty');
  assert.equal(out.acao, null, 'no CORS header when the allowlist is empty');
});
