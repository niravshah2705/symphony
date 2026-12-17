import type { FastifyInstance } from 'fastify';
import { CopilotRuntime, createCopilotRuntimeHandler } from '@copilotkit/runtime/v2';
import { createCopilotNodeHandler } from '@copilotkit/runtime/v2/node';
import { HttpAgent } from '@ag-ui/client';
import type { RunAgentInput, RunAgentParameters } from '@ag-ui/client';
import { AGUI_MODEL_PROP, aguiRunPath } from '@fleet-local/shared';
import { config } from '../config.ts';
import { requireAuth } from '../auth/plugin.ts';
import { assertMember } from '../db/users.ts';

// The CopilotKit v2 mount: a bridge from `<CopilotKitProvider runtimeUrl=…>` in
// the SPA to the existing AG-UI BFF. It speaks the CopilotKit runtime protocol
// (GET info, POST agent/:id/run, agent/:id/stop/:threadId) and answers every
// run by dialing the loopback AG-UI route for THIS org/project — the same
// `aguiRun` code path the assistant-ui SPA uses today, so A2A translation,
// HITL resume, cancellation and billing do not get a second implementation.

const SCOPE = '/api/copilotkit/orgs/:orgId/projects/:projectId';

// The model choice arrives as an HTTP header (the provider sends core headers
// on every request, so a run started by an interrupt resume carries it too) and
// is re-spoken as forwardedProps — the one place runinput.ts reads the model
// from; the x-fleet-model HTTP header was deleted with the old client.
//
// prepareRunAgentInput is the seam the runtime's `agent.runAgent(input, …)`
// always passes through, and clone() must return this class: the runner clones
// the registered agent per run, and the base HttpAgent.clone rebuilds a plain
// HttpAgent — with it, the injected prop would silently vanish on every run.
class FleetModelHttpAgent extends HttpAgent {
  private readonly fleet: { runUrl: string; cookie?: string; model?: string };

  constructor(fleet: { runUrl: string; cookie?: string; model?: string }) {
    super({
      url: fleet.runUrl,
      ...(fleet.cookie !== undefined ? { headers: { cookie: fleet.cookie } } : {}),
    });
    this.fleet = fleet;
  }

  override prepareRunAgentInput(parameters?: RunAgentParameters): RunAgentInput {
    const input = super.prepareRunAgentInput(parameters);
    if (!this.fleet.model) return input;
    return { ...input, forwardedProps: { ...input.forwardedProps, [AGUI_MODEL_PROP]: this.fleet.model } };
  }

  override clone(): FleetModelHttpAgent {
    return new FleetModelHttpAgent(this.fleet);
  }
}

export async function copilotKitMount(app: FastifyInstance): Promise<void> {
  app.setErrorHandler((err, request, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) request.log.error(err);
    // Same rule as the AG-UI scope: once the SSE head is written, the stream's
    // own terminal event is the error report, and a JSON body after it corrupts.
    if (reply.sent || reply.raw.headersSent) return;
    reply.code(status).type('application/json').send({ error: (err as Error).message, code: status });
  });

  // The CopilotKit handler consumes the request body itself (and must see the
  // multipart bytes of a transcribe upload intact), so this scope buffers every
  // body instead of letting the JSON parser pre-consume it. createCopilotNodeHandler
  // re-synthesizes the fetch Request from this buffer.
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  app.route({
    // Fastify has no `method: '*'`; this is the set the CopilotKit router
    // dispatches: info/threads reads, run/connect/stop/transcribe posts, and
    // the thread archive verbs.
    //
    // OPTIONS is deliberately absent: the runtime is built with `cors: false`,
    // so it never dispatches one, and a route that answers OPTIONS here would
    // shadow src/http/cors.ts's wildcard — a preflight carries no
    // Authorization, so requireAuth below would answer 401 and every
    // cross-origin chat turn would fail in the browser with nothing to read in
    // this log. Preflight belongs to the CORS layer.
    method: ['GET', 'POST', 'PATCH', 'DELETE'],
    url: `${SCOPE}/*`,
    // An inline attachment's base64 envelope clears the server-wide 4 MB gate;
    // the real per-file limit is runinput's 5 MB decoded cap, one layer down.
    bodyLimit: 16 * 1024 * 1024,
    preHandler: async (request, reply) => {
      await requireAuth(request, reply);
      const { orgId } = request.params as { orgId: string };
      await assertMember(orgId, request.fleetUser!.id);
      // No assertOrgActive here on purpose: every turn this mount can start is
      // POSTed to the loopback AG-UI run route, which enforces the org gate
      // itself — refusing it twice would also lock transcript reads that a
      // suspended org is deliberately allowed to make.
    },
    handler: async (request, reply) => {
      reply.hijack();
      const { orgId, projectId } = request.params as { orgId: string; projectId: string };

      const modelHeader = request.headers['x-fleet-model'];
      const model = typeof modelHeader === 'string' && modelHeader.trim() !== '' ? modelHeader.trim() : undefined;
      // The session cookie is forwarded to loopback verbatim — facadeCtx there
      // mints the BFF bearer from it. It is never logged and never echoed back.
      // A cross-origin caller (the platform page) sends no cookie, so rebuild it
      // from the token requireAuth minted for THIS request; the loopback hop
      // authenticates through the cookie branch, so it needs the same value.
      const cookie =
        request.headers.cookie ??
        (request.fleetSessionToken ? `${config.sessionCookie}=${request.fleetSessionToken}` : undefined);

      const agent = new FleetModelHttpAgent({
        runUrl: aguiRunPath(`http://127.0.0.1:${config.port}`, orgId, projectId),
        ...(cookie !== undefined ? { cookie } : {}),
        ...(model !== undefined ? { model } : {}),
      });
      // Per-request runtime: the agent it answers with is scoped to this
      // request's org, project, session and model, so no cross-tenant state
      // can outlive the request that minted it.
      const runtime = new CopilotRuntime({ agents: { fleet: agent } });
      const fetchHandler = createCopilotRuntimeHandler({
        runtime,
        basePath: `/api/copilotkit/orgs/${orgId}/projects/${projectId}`,
        mode: 'multi-route',
        cors: false,
      });
      // createCopilotNodeHandler detects a pre-parsed body via `req.body` on the
      // RAW message (express semantics). Fastify keeps the parser's buffer on
      // the FastifyRequest only — without this handoff the handler streams from
      // the already-consumed socket, never sees 'end', and the run hangs forever.
      Object.assign(request.raw, { body: request.body });
      await createCopilotNodeHandler(fetchHandler)(request.raw, reply.raw);
    },
  });
}
