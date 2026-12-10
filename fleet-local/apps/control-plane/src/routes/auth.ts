import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../auth/plugin.ts';
import { orgsForUser } from '../db/users.ts';
import { config } from '../config.ts';
import { sharedTenantStatus } from '../onboarding/sharedTenant.ts';

function publicUser(user: { id: string; email: string; name: string | null }) {
  return { id: user.id, email: user.email, name: user.name };
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // The SPA presents the Google ID token as Bearer; requireAuth verifies it (JWKS)
  // and mints the fleet_sess cookie. Subsequent calls use the cookie.
  app.post('/api/auth/login', { preHandler: requireAuth }, async (request) => {
    const user = request.fleetUser!;
    return { user: publicUser(user), orgs: await orgsForUser(user.id) };
  });

  // `capabilities.sharedTenant` is the same probe the create route and the onboarding step run,
  // so the shell can offer shared mode only where the cluster supports it and say who owns the
  // objects when it does not. Best-effort: a shell that will not render is worse than a toggle
  // that reads unavailable.
  app.get('/api/me', { preHandler: requireAuth }, async (request) => {
    const user = request.fleetUser!;
    const sharedTenant = await sharedTenantStatus().catch(() => ({
      available: false,
      missing: ['the shared tenant namespace is not readable from the control plane'],
      owner: 'cluster setup',
    }));
    return { user: publicUser(user), orgs: await orgsForUser(user.id), capabilities: { sharedTenant } };
  });

  app.post('/api/auth/logout', async (_request, reply) => {
    reply.clearCookie(config.sessionCookie, { path: '/' });
    return { ok: true };
  });
}