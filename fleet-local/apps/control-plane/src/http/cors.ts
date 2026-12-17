import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.ts';

// Hand-written CORS (no @fastify/cors) for one reason: the A2A/AG-UI/onboard-event handlers
// call reply.hijack() then reply.raw.writeHead(200, sseHeaders), and the CopilotKit handler is
// raw-node too — a Fastify-managed header (reply.header) never flushes on those paths. A
// request hook that sets headers with reply.raw.setHeader is the single place that covers
// JSON, SSE and the raw handler alike, because Node merges prior setHeader() calls into the
// eventual writeHead().
//
// This is the cross-origin transport for the platform workspace page (a native public/ view
// dialing this BFF at its own hostname). Transport is Bearer-only, so there is deliberately NO
// Access-Control-Allow-Credentials: the caller never relies on a cookie.

// The platform page sends its workspace context on every call, exactly as it does to the
// gateway (`X-AI-Fleet-Organization-Id` / `X-AI-Fleet-Project-Id`). A header missing from this
// list fails the preflight, and the browser then reports "Failed to fetch" with nothing in
// this service's log — the same silent failure shape as a CSP block. The BFF reads neither
// header today (identity is the verified Bearer; org scoping comes from membership), so those
// two are transport parity only: if a route ever starts reading them they are untrusted input,
// like every other client-supplied header.
//
// `X-Fleet-Model` is NOT parity — the CopilotKit mount reads it on every proxied request
// (src/copilot/mount.ts), so a caller that sends it without this grant loses every chat turn to
// the same silent preflight failure.
const ALLOW_HEADERS =
  'Authorization, Content-Type, Accept, Last-Event-ID, X-AI-Fleet-Organization-Id, X-AI-Fleet-Project-Id, X-Fleet-Model';
const ALLOW_METHODS = 'GET, POST, PATCH, PUT, DELETE, OPTIONS';

function isAllowed(origin: string | undefined): boolean {
  return origin !== undefined && config.allowedOrigins.includes(origin);
}

// Echo the exact origin (not '*') so the browser accepts it; Vary: Origin always, so a shared
// cache cannot serve an allow to a caller that was not granted one.
function applyCors(reply: FastifyReply, origin: string): void {
  reply.raw.setHeader('Access-Control-Allow-Origin', origin);
  reply.raw.setHeader('Vary', 'Origin');
}

export function registerCors(app: FastifyInstance): void {
  // Empty allowlist ⇒ strictly same-origin, exactly as before this feature. Register nothing,
  // so a kind/local run is byte-identical (no wildcard OPTIONS route, no Vary header).
  if (config.allowedOrigins.length === 0) return;

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (isAllowed(request.headers.origin)) applyCors(reply, request.headers.origin as string);
  });

  // Preflight. Safe as a wildcard only while no route registers OPTIONS: find-my-way prefers a
  // concrete route over this one, so a route that answers OPTIONS shadows it — and a preflight
  // carries no Authorization, so an auth-guarded one answers 401 and the browser reports
  // "Failed to fetch" with nothing in this log. The CopilotKit mount used to do exactly that
  // (test/cors.test.ts holds the regression case).
  app.options('/*', async (request: FastifyRequest, reply: FastifyReply) => {
    const origin = request.headers.origin;
    if (isAllowed(origin)) {
      applyCors(reply, origin as string);
      reply.raw.setHeader('Access-Control-Allow-Methods', ALLOW_METHODS);
      reply.raw.setHeader('Access-Control-Allow-Headers', ALLOW_HEADERS);
      reply.raw.setHeader('Access-Control-Max-Age', '600');
    }
    return reply.code(204).send();
  });

  // Expose the content-type so a fetch-streaming SSE reader can check the body type. Set on
  // matched simple requests via the same hook; writeHead keeps it on the first flushed bytes.
  app.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply, payload) => {
    if (isAllowed(request.headers.origin)) reply.raw.setHeader('Access-Control-Expose-Headers', 'Content-Type');
    return payload;
  });
}
