import { existsSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fastifyStatic from '@fastify/static';
import { FLEET_API_VERSION } from '@fleet-local/shared';

// The SPA is served at the origin root (SPA_ROOT). main.tsx injects a <script src="/config.js">
// before it renders: on the deployed platform roots deploy-spa generates that file, but a
// BFF-served build has none, and the index.html fallback below would hand the browser HTML under
// a script tag — an "Unexpected token '<'" SyntaxError on every load. So an absent /config.js is
// answered with a valid empty config instead: it sets no globals, which is exactly the dev/kind
// same-origin mode src/transport.ts already treats as normal. A generated file on disk still
// wins, because the static wildcard only falls through to this handler when the file is missing.

const CONFIG_STUB = '// fleet runtime config: absent on this host — the SPA uses same-origin /api.\n';

// `error: 'not found'` is the contract the SPA's own tests and callers match, so it stays. What
// was missing is the reason: a new bundle (deploy-spa republishes /fleet-embed/ on any SPA change)
// pointed at an old image (fleet-bff rebuilds only on its own path filter) produces exactly this
// 404 for routes the browser was built to call, and the panel rendered raw JSON. api.ts now prefers
// `message`, so the same skew reads as a sentence naming the rebuild script.
function notFound(request: FastifyRequest, reply: FastifyReply) {
  if (!request.url.startsWith('/api')) return reply.code(404).send({ error: 'not found' });
  return reply.code(404).send({
    error: 'not found',
    message:
      `This fleet control plane has no ${request.method} ${request.url.split('?')[0]} ` +
      `(api v${FLEET_API_VERSION}) — the page you are using is newer than the server it is dialing. ` +
      'Rebuild and reload it: fleet-local/scripts/50-bff-spa.sh (or fixes/rebuild-bff.sh for a code-only change).',
    path: request.url.split('?')[0],
    method: request.method,
    apiVersion: FLEET_API_VERSION,
  });
}

export async function registerSpa(app: FastifyInstance, root: string): Promise<void> {
  await app.register(fastifyStatic, { root, prefix: '/' });
  app.setNotFoundHandler((request, reply) => {
    if (request.method !== 'GET' || request.url.startsWith('/api')) return notFound(request, reply);
    if (request.url.split('?')[0] === '/config.js' && !existsSync(path.join(root, 'config.js'))) {
      return reply.type('text/javascript').header('cache-control', 'no-store').send(CONFIG_STUB);
    }
    return reply.sendFile('index.html');
  });
}
