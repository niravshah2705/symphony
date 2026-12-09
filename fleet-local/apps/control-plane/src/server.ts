import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { config } from './config.ts';
import authPlugin from './auth/plugin.ts';
import { authRoutes } from './routes/auth.ts';
import { orgRoutes } from './routes/orgs.ts';
import { chatRoutes } from './routes/chat.ts';
import { a2aRoutes } from './routes/a2a.ts';
import { aguiRoutes } from './routes/agui.ts';
import { internalRoutes, usageGateRoutes } from './routes/internal.ts';
import { copilotKitMount } from './copilot/mount.ts';
import { registerCors } from './http/cors.ts';
import { runsTimers, servesBrowser, servesClusterApi, servesUsageGate } from './roles.ts';
import { migrate, close } from './db/client.ts';
import { startSweeper } from './metering/sweeper.ts';
import { startApprovalTimeoutSweep } from './hitl/timeout.ts';
import { startQoderTokenLoop } from './credentials/qoderTokens.ts';
import { shutdownMetrics } from './metering/otlp.ts';

async function build() {
  const app = Fastify({ logger: true, bodyLimit: 4 * 1024 * 1024 });

  app.setErrorHandler((err, request, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) request.log.error(err);
    if (reply.sent || reply.raw.headersSent) return;
    reply.code(status).send({ error: (err as Error).message });
  });

  await app.register(authPlugin);
  // Cross-origin transport (a no-op unless FLEET_ALLOWED_ORIGINS is set) so the platform
  // workspace page can call the edge on *.run.app. Browser roles only — the in-cluster
  // provisioner must never answer a browser. Registered before /healthz so the unauthenticated
  // probe still sits ahead of the auth-guarded routes.
  if (servesBrowser(config.role)) registerCors(app);
  app.get('/healthz', async () => ({ ok: true }));
  if (servesUsageGate(config.role)) {
    // The wallet gate the LiteLLM proxy dials. Before the cluster branch and before the SPA
    // fallback for the same reason internalRoutes is: a machine caller must never be answered
    // with index.html and a 200.
    await app.register(usageGateRoutes);
  }
  if (servesClusterApi(config.role)) {
    // The provisioner answers only this. It is registered before the browser block so a
    // mis-typed /internal path cannot fall through to the SPA fallback below, which would
    // answer a machine caller with index.html and a 200.
    await app.register(internalRoutes);
    return app;
  }
  await app.register(authRoutes);
  await app.register(orgRoutes);
  await app.register(chatRoutes);
  // Registered as a child scope on purpose: the `application/a2a+json` parser and
  // the A2A-shaped error handler belong to the facade routes only, and must not
  // change how every other endpoint reports an error. Both stay before
  // fastifyStatic, whose SPA fallback would otherwise answer a mis-typed A2A call
  // with index.html.
  await app.register(a2aRoutes);
  // The AG-UI leg speaks to the same conversations as the facade above; it is a
  // separate scope because its error body is plain JSON, not an A2AError.
  await app.register(aguiRoutes);
  // The CopilotKit v2 mount bridges the redesigned workspace chat to the AG-UI
  // route above; its own scope because it installs a buffer-everything body
  // parser that no other route should inherit.
  await app.register(copilotKitMount);

  if (config.spaRoot && servesBrowser(config.role)) {
    await app.register(fastifyStatic, { root: config.spaRoot, prefix: '/' });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api') && !request.url.startsWith('/internal')) {
        return reply.sendFile('index.html');
      }
      reply.code(404).send({ error: 'not found' });
    });
  }

  return app;
}

async function main() {
  // The provisioner owns no schema and no timers. Two processes calling migrate() on boot is a
  // race on the same DDL, and the edge is the one that owns fleet_control.
  if (servesBrowser(config.role)) await migrate();
  const app = await build();
  // Same interval as the metering sweep, separate timer: an approval that never gets
  // answered is a stuck task, not a billing problem, and the two must not share an error
  // boundary.
  const timers = runsTimers(config.role, config.sweepMode)
    ? [startSweeper(), startApprovalTimeoutSweep(), startQoderTokenLoop()]
    : [];
  await app.listen({ port: config.port, host: config.host });

  const shutdown = async () => {
    for (const timer of timers) clearInterval(timer);
    await app.close();
    await shutdownMetrics().catch(() => undefined);
    await close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});