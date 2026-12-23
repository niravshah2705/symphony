import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { aguiRoutes } from '../src/routes/agui.ts';
import { contextPath } from '@fleet-local/shared';

/**
 * The route exists, on the URL the panel will dial, behind the reads that already guard this scope.
 *
 * A browser cannot tell "the endpoint was never registered" from "the server crashed", and both look
 * like a broken panel — so this costs one Fastify instance and no cluster. Anonymous first, because
 * `requireAuth` runs ahead of the trace read: the answer must be 401 with the JSON error shape, not
 * 404, which is what proves the path is mounted. The authz that follows is `assertMember`, the same
 * check the transcript and capabilities reads on this scope use, so there is no second permission
 * model for the panel to slip past; the tenancy that matters — a thread that belongs to another
 * organisation is a 404 — is proven in `context-read.test.ts`, where the ids are stubbable.
 */
test('the context URL the SPA builds is the route that is mounted', async () => {
  const app = Fastify();
  await app.register(cookie);
  await app.register(aguiRoutes);
  await app.ready();

  const url = contextPath('http://127.0.0.1', 'org-1', 'proj-1', 'conv_abc');
  const res = await app.inject({ method: 'GET', url: url.replace('http://127.0.0.1', '') });

  assert.equal(res.statusCode, 401, 'the path exists; an anonymous read is refused, and 404 would mean nobody mounted it');
  assert.match(res.headers['content-type'] ?? '', /application\/json/);
  await app.close();
});
