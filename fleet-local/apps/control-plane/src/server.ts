import Fastify from 'fastify';
import { FLEET_API_VERSION } from '@fleet-local/shared';
import { config } from './config.ts';
import authPlugin from './auth/plugin.ts';
import { authRoutes } from './routes/auth.ts';
import { orgRoutes } from './routes/orgs.ts';
import { chatRoutes } from './routes/chat.ts';
import { a2aRoutes } from './routes/a2a.ts';
import { aguiRoutes } from './routes/agui.ts';
import { usageGateRoutes } from './routes/usage-gate.ts';
import { copilotKitMount } from './copilot/mount.ts';
import { registerCors } from './http/cors.ts';
import { registerSpa } from './http/spa.ts';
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
  // Cross-origin transport (a no-op unless FLEET_ALLOWED_ORIGINS is set), for the case where the
  // SPA is served from an origin other than this API's. Registered before /healthz so the
  // unauthenticated probe still sits ahead of the auth-guarded routes.
  registerCors(app);
  // ok + the org/create contract version. The panel's own sentence comes from http/spa.ts, which
  // echoes this same number in the 404 body; /healthz is how you tell which side is stale without
  // reading a single log — curl one endpoint and compare it to the number in the error.
  app.get('/healthz', async () => ({ ok: true, apiVersion: FLEET_API_VERSION }));
  // The wallet gate the LiteLLM proxy dials. Registered before the browser block for the
  // reason the deleted /internal routes were: a machine caller must never be answered with
  // index.html and a 200. With the edge gone there is one process and no role gate to put it
  // behind, so this is unconditional — an unset FLEET_USAGE_GATE_TOKEN refuses at the route.
  await app.register(usageGateRoutes);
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

  if (config.spaRoot) {
    await registerSpa(app, config.spaRoot);
  }

  return app;
}

async function main() {
  await migrate();
  const app = await build();
  // Same interval as the metering sweep, separate timer: an approval that never gets
  // answered is a stuck task, not a billing problem, and the two must not share an error
  // boundary.
  const timers = [startSweeper(), startApprovalTimeoutSweep(), startQoderTokenLoop()];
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