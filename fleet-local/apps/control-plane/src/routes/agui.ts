import type { FastifyInstance, FastifyRequest } from 'fastify';
import { a2aFacadeBase } from '@fleet-local/shared';
import { config } from '../config.ts';
import { requireAuth } from '../auth/plugin.ts';
import { assertMember } from '../db/users.ts';
import { assertOrgActive } from '../lifecycle.ts';
import { A2ARequestError, type ErrorInfo } from '../a2a/contract.ts';
import type { FacadeContext } from '../a2a/facade.ts';
import { aguiRun } from '../agui/server.ts';
import { pendingInterrupt } from '../agui/pending.ts';
import { threadTranscript } from '../agui/history.ts';
import { workspaceCapabilities } from '../agui/capabilities.ts';
import { contextForThread } from '../context/read.ts';

// The AG-UI run endpoint. One URL, because that is all the protocol's core
// operation needs: a run is POSTed and answered as a stream of events.
//
// Its own Fastify scope, so its error shape stays plain JSON. The A2A scope
// answers in application/a2a+json with an A2AError body, and an AG-UI client
// would read that as an unparseable response and report a transport failure
// instead of the reason.
const SCOPE = '/api/agui/orgs/:orgId/projects/:projectId';
const BASE = `${SCOPE}/agent`;

// Every route here dials kagent on the member's behalf, so every route needs the
// BFF's own bearer off the cookie — the same context, built the same way, once.
function facadeCtx(request: FastifyRequest, orgId: string, projectId: string): FacadeContext {
  const bearer = request.cookies[config.sessionCookie] ?? request.fleetSessionToken;
  if (!bearer) throw new A2ARequestError(401, 'no session token — sign in again');
  const user = request.fleetUser!;
  return {
    orgId,
    projectId,
    userId: user.id,
    email: user.email,
    bearer,
    facadeBase: a2aFacadeBase(config.publicOrigin, orgId, projectId),
    log: (message, extra) => request.log.info(extra ?? {}, message),
  };
}

export async function aguiRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler((err, request, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) request.log.error(err);
    // A run that already wrote its SSE head is over: the terminal event, not this
    // handler, is what told the client why. Writing here would corrupt the stream.
    if (reply.sent || reply.raw.headersSent) return;
    const info: ErrorInfo | undefined = (err as A2ARequestError).info;
    // `unauthenticated` is thrown by requireAuth as a plain Error, so the status
    // is the only place the reason is recorded — and a client that shows the
    // human "internal_error" for a session that expired is a support ticket.
    const reason = info?.reason ?? (status === 401 ? 'unauthenticated' : 'internal_error');
    reply.code(status).type('application/json').send({
      error: { message: (err as Error).message, code: status, reason },
    });
  });

  app.route({
    method: 'POST',
    url: BASE,
    // The server-wide 4 MB gate would refuse an inline attachment before the
    // turn parser ever sees it; runinput.ts enforces the real per-file 5 MB
    // decoded limit, so this only bounds the whole request envelope.
    bodyLimit: 16 * 1024 * 1024,
    preHandler: async (request, reply) => {
      await requireAuth(request, reply);
      const { orgId } = request.params as { orgId: string };
      await assertMember(orgId, request.fleetUser!.id);
      // Every POST here begins a turn, so the whole endpoint is a new-turn gate. The
      // refusal is a plain 409 rather than a RUN_ERROR because no run ever began —
      // this is the route's own "refuse before the head" rule, applied one layer up.
      await assertOrgActive(orgId);
    },
    handler: async (request, reply) => {
      const { orgId, projectId } = request.params as { orgId: string; projectId: string };
      await aguiRun(facadeCtx(request, orgId, projectId), request, reply, request.body);
      return reply;
    },
  });

  // What this conversation is paused on, for a client that arrived after the run that
  // paused it. Deliberately not gated on `assertOrgActive`: the turn already exists, and
  // an org whose approval prompt is unreachable while it is disabled is a prompt that
  // expires into a denial nobody was shown. Answering it is the POST above, which is gated.
  app.route({
    method: 'GET',
    url: `${SCOPE}/threads/:threadId/interrupt`,
    preHandler: async (request, reply) => {
      await requireAuth(request, reply);
      const { orgId } = request.params as { orgId: string };
      await assertMember(orgId, request.fleetUser!.id);
    },
    handler: async (request) => {
      const { orgId, projectId, threadId } = request.params as { orgId: string; projectId: string; threadId: string };
      return { interrupt: await pendingInterrupt(facadeCtx(request, orgId, projectId), threadId) };
    },
  });

  // The transcript of this thread, rebuilt from kagent's task journal, for the
  // client that arrives after the stream closed. Same gating as the interrupt
  // read beside it: this is a reload of a conversation that exists, not a new
  // turn, so an org temporarily disabled must still be able to read its history.
  app.route({
    method: 'GET',
    url: `${SCOPE}/threads/:threadId/messages`,
    preHandler: async (request, reply) => {
      await requireAuth(request, reply);
      const { orgId } = request.params as { orgId: string };
      await assertMember(orgId, request.fleetUser!.id);
    },
    handler: async (request) => {
      const { orgId, projectId, threadId } = request.params as { orgId: string; projectId: string; threadId: string };
      const transcript = await threadTranscript(facadeCtx(request, orgId, projectId), threadId);
      return transcript;
    },
  });

  // What the workspace can count: skills, plugins, and MCP servers bound on this
  // project's agents. Read-only inventory, so the same member check and no org
  // gate; the resolver never throws — an unreachable cluster is an empty list.
  app.route({
    method: 'GET',
    url: `${SCOPE}/capabilities`,
    preHandler: async (request, reply) => {
      await requireAuth(request, reply);
      const { orgId } = request.params as { orgId: string };
      await assertMember(orgId, request.fleetUser!.id);
    },
    handler: async (request) => {
      const { projectId } = request.params as { projectId: string };
      return workspaceCapabilities(projectId);
    },
  });

  // The Context Inspector's payload for one conversation, read from the traces the harnesses and
  // kagent/LiteLLM already write. Same member check as every other read here — no new authz path —
  // and the thread is resolved against this BFF's own `sessions` rows, so a probe for another
  // tenant's thread is a 404 out of this cluster's data rather than an empty result from a shared
  // trace store. A thread that does exist with nothing traced is a 200 carrying `reason`: the panel
  // has to tell "not collected" apart from zero, and a 404 would collapse that into a fetch error.
  app.route({
    method: 'GET',
    url: `${SCOPE}/context`,
    preHandler: async (request, reply) => {
      await requireAuth(request, reply);
      const { orgId } = request.params as { orgId: string };
      await assertMember(orgId, request.fleetUser!.id);
    },
    handler: async (request) => {
      const { orgId, projectId } = request.params as { orgId: string; projectId: string };
      const query = request.query as { threadId?: string; sessionId?: string; days?: string; maxRoots?: string; maxBars?: string };
      // `sessionId` is accepted as the caller's other name for the conversation: the platform host
      // owns a `conv_*` id, the fleet SPA owns a thread handle, and both are what the harness wrote.
      const threadId = String(query.threadId || query.sessionId || '').trim();
      const context = await contextForThread({
        orgId,
        projectId,
        threadId,
        days: query.days,
        maxRoots: query.maxRoots,
        maxBars: query.maxBars,
      });
      // The payload bare, like the transcript and capabilities reads beside it: one object, one
      // shape, and the panel's `reason` field is already the envelope's job.
      return context;
    },
  });
}
