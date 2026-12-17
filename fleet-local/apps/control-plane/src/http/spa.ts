import { existsSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';

// The SPA is served at the origin root (SPA_ROOT). main.tsx injects a <script src="/config.js">
// before it renders: on the deployed platform roots deploy-spa generates that file, but a
// BFF-served build has none, and the index.html fallback below would hand the browser HTML under
// a script tag — an "Unexpected token '<'" SyntaxError on every load. So an absent /config.js is
// answered with a valid empty config instead: it sets no globals, which is exactly the dev/kind
// same-origin mode src/transport.ts already treats as normal. A generated file on disk still
// wins, because the static wildcard only falls through to this handler when the file is missing.

const CONFIG_STUB = '// fleet runtime config: absent on this host — the SPA uses same-origin /api.\n';

export async function registerSpa(app: FastifyInstance, root: string): Promise<void> {
  await app.register(fastifyStatic, { root, prefix: '/' });
  app.setNotFoundHandler((request, reply) => {
    if (request.method !== 'GET' || request.url.startsWith('/api')) {
      return reply.code(404).send({ error: 'not found' });
    }
    if (request.url.split('?')[0] === '/config.js' && !existsSync(path.join(root, 'config.js'))) {
      return reply.type('text/javascript').header('cache-control', 'no-store').send(CONFIG_STUB);
    }
    return reply.sendFile('index.html');
  });
}
