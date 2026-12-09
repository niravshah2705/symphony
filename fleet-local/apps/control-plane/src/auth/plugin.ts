import fp from 'fastify-plugin';
import cookie from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.ts';
import { verifyGoogleIdToken, type GoogleIdentity } from './google.ts';
import { verifyFirebaseIdToken } from './firebase.ts';
import { mintSession, readSession } from './session.ts';
import { upsertUser, getUser, type UserRow } from '../db/users.ts';

declare module 'fastify' {
  interface FastifyRequest {
    fleetUser: UserRow | null;
    // The session token minted for THIS request from a verified Bearer. The kagent-dialing
    // routes rebuild their forwarded bearer from `_fleet_sess`, but a cross-origin caller
    // (the platform page hitting *.run.app) cannot send that cookie back — sameSite=lax and
    // run.app is a distinct site. So they fall back to this in-request token. Same-origin
    // SPA/kind keep using the cookie; this only ADDS a path.
    fleetSessionToken?: string;
  }
}

// Resolve the caller from the browser contract: oauth2-proxy forwards the Google ID
// token as `Authorization: Bearer` (verified here with JWKS), or — for a browser
// already signed into the platform workspace — a Firebase ID token. Client-supplied
// x-auth-request-* / x-fleet-* headers are NEVER trusted (nginx strips them too).
async function resolveVerifiedIdentity(token: string): Promise<GoogleIdentity> {
  // Firebase first when the auth project is configured (the hosted platform page);
  // otherwise Google only, so a deployment with no auth project id is byte-identical
  // to before this feature.
  if (config.authProjectId) {
    try {
      return await verifyFirebaseIdToken(token);
    } catch {
      // not a Firebase token — fall through and try Google before the cookie path.
    }
  }
  return verifyGoogleIdToken(token);
}

async function resolveIdentity(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  request.fleetUser = null;
  const auth = request.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    try {
      const identity = await resolveVerifiedIdentity(auth.slice(7));
      // upsertUser merges by email (db/users.ts), so a Firebase sub and a Google sub for the
      // same person resolve to ONE user row and keep their org memberships — the bridge is
      // non-destructive.
      const user = await upsertUser(identity);
      request.fleetUser = user;
      const token = await mintSession({ uid: user.id, email: user.email });
      request.fleetSessionToken = token;
      reply.setCookie(config.sessionCookie, token, {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: config.sessionTtlSeconds,
      });
      return;
    } catch {
      // fall through to cookie / unauthenticated
    }
  }
  const cookieToken = request.cookies[config.sessionCookie];
  if (cookieToken) {
    const claims = await readSession(cookieToken);
    if (claims) {
      const user = await getUser(claims.uid);
      if (user) request.fleetUser = user;
    }
  }
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await resolveIdentity(request, reply);
  if (!request.fleetUser) {
    // Thrown, not sent: a scope can then decide the SHAPE of the 401. The A2A
    // routes must answer with an A2AError body or the client loses the reason;
    // every other route keeps the {error:"..."} body it always had.
    const err = new Error('unauthenticated') as Error & { statusCode?: number };
    err.statusCode = 401;
    throw err;
  }
}

async function authPlugin(fastify: FastifyInstance): Promise<void> {
  await fastify.register(cookie);
  fastify.decorateRequest('fleetUser', null);
}

export default fp(authPlugin, { name: 'fleet-auth' });