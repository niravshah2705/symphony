import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { copilotKitMount } from '../src/copilot/mount.ts';

// The redesigned workspace chat dials this mount instead of the AG-UI route
// directly. A 404 here is the SPA saying "the assistant is broken" with no
// reason attached, so the two checks are the ones money buys: the URL the
// provider builds is mounted, and an anonymous caller is refused as JSON
// before the CopilotKit handler ever opens a stream.
test('the copilot URLs the SPA builds are mounted and auth-gated', async () => {
  const app = Fastify();
  await app.register(cookie);
  await app.register(copilotKitMount);
  await app.ready();

  const info = await app.inject({
    method: 'GET',
    url: '/api/copilotkit/orgs/org-1/projects/proj-1/info',
  });
  assert.notEqual(info.statusCode, 404, 'GET info is mounted');
  assert.equal(info.statusCode, 401);

  const run = await app.inject({
    method: 'POST',
    url: '/api/copilotkit/orgs/org-1/projects/proj-1/agent/fleet/run',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ threadId: 't-1', runId: 'r-1', messages: [] }),
  });
  assert.notEqual(run.statusCode, 404, 'POST run is mounted');
  assert.equal(run.statusCode, 401);
  assert.match(run.headers['content-type'] ?? '', /application\/json/);
  assert.ok(!String(run.headers['content-type']).includes('event-stream'), 'no stream opened');

  await app.close();
});

// The buffer-everything content-type parser is scoped to the mount: a body
// type Fastify would normally reject with 415 (CopilotKit sends multipart for
// transcription) must reach the auth gate instead, so a signed-out caller
// learns "not signed in" rather than "unsupported media type".
test('an exotic body type under the mount is refused by auth, not by the parser', async () => {
  const app = Fastify();
  await app.register(cookie);
  await app.register(copilotKitMount);
  await app.ready();

  const res = await app.inject({
    method: 'POST',
    url: '/api/copilotkit/orgs/org-1/projects/proj-1/not-a-copilot-route',
    headers: { 'content-type': 'application/octet-stream', cookie: 'x=y' },
    body: 'bytes',
  });
  // Anonymous, so the gate fires first; the point is Fastify did not reject
  // the content type (415) before the preHandler ran.
  assert.equal(res.statusCode, 401);
  await app.close();
});
