import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// The hang this guards: Fastify keeps the parsed body on the FastifyRequest, but
// createCopilotNodeHandler looks for `req.body` on the RAW message (express
// semantics). Missing, it falls back to streaming the raw socket — already
// consumed by the mount's buffer parser — so request.json() never resolves and
// POST agent/fleet/run hangs before ever dialing the loopback AG-UI route.
// Everything here (pg rows, minted session) is a test dummy; nothing real is
// contacted except the loopback stub.
test('a posted copilot run reaches the loopback AG-UI route instead of hanging', async () => {
  const { default: pg } = await import('pg');
  const uid = '3f2b1c9d-7a4e-4d2b-9c6f-1e5d3a8b7c4f';
  (pg.Pool.prototype as unknown as {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  }).query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM users')) {
      return { rows: [{ id: uid, email: 'tester@example.com', google_sub: 'google-sub-1', name: 'Tester' }] };
    }
    if (sql.includes('org_members')) return { rows: [{ ok: 1 }] };
    return { rows: [] };
  };

  // The stub is the "AG-UI BFF" the mount dials at http://127.0.0.1:PORT — so
  // PORT must be set before config.ts snapshots it (all imports below are dynamic).
  const seen: { cookies: string | undefined; forwardedProps: Record<string, unknown> }[] = [];
  const stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ cookies: req.headers.cookie, forwardedProps: JSON.parse(raw).forwardedProps ?? {} });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'RUN_STARTED', threadId: 't-9', runId: 'r-9' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'TEXT_MESSAGE_START', messageId: 'm-9', role: 'assistant' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm-9', delta: 'hello back' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'TEXT_MESSAGE_END', messageId: 'm-9' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'RUN_FINISHED', threadId: 't-9', runId: 'r-9' })}\n\n`);
      res.end();
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r as () => void));
  const stubPort = (stub.address() as { port: number }).port;
  process.env.PORT = String(stubPort);

  const { default: Fastify } = await import('fastify');
  const { default: cookie } = await import('@fastify/cookie');
  const { mintSession } = await import('../src/auth/session.ts');
  const { AGUI_MODEL_PROP } = await import('@fleet-local/shared');
  const { copilotKitMount } = await import('../src/copilot/mount.ts');

  const app = Fastify();
  await app.register(cookie);
  await app.register(copilotKitMount);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const appPort = (app.server.address() as { port: number }).port;

  try {
    const token = await mintSession({ uid, email: 'tester@example.com' });
    const res = await fetch(`http://127.0.0.1:${appPort}/api/copilotkit/orgs/org-1/projects/proj-1/agent/fleet/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        cookie: `_fleet_sess=${token}`,
        'x-fleet-model': 'mock',
      },
      body: JSON.stringify({
        threadId: 't-9',
        runId: 'r-9',
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
        messages: [{ id: 'm1', role: 'user', content: 'echo please' }],
      }),
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await res.text();
    assert.ok(text.includes('RUN_STARTED'), 'the stream opens');
    assert.ok(text.includes('hello back'), 'loopback tokens reach the caller');
    assert.ok(text.includes('RUN_FINISHED'), 'the stream terminates normally');
    assert.equal(seen.length, 1, 'the mount dialed the AG-UI run route once');
    assert.equal(seen[0].cookies, `_fleet_sess=${token}`, 'the session cookie is forwarded');
    assert.equal(seen[0].forwardedProps[AGUI_MODEL_PROP], 'mock', 'x-fleet-model threads into forwardedProps');
  } finally {
    await app.close();
    stub.close();
  }
});
