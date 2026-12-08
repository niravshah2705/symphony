import { jwtVerify } from 'jose';
import { config } from '../config.ts';
import { remoteJwks, type GoogleIdentity, type VerifyKey } from './google.ts';

// Verify a Firebase Auth ID token — the `Authorization: Bearer` the platform
// workspace (platform.archagentix.com) carries. Its shape differs from a raw Google ID token
// only in issuer/audience: issuer https://securetoken.google.com/<projectId>, audience
// <projectId> (mirrors packages/shared-core's own verifier and services/gateway/src/auth.js).
// The signing keys are the same Google STS JWKS auth/google.ts already caches, so this needs
// no extra dependency.
//
// Only reachable when config.authProjectId is set; empty leaves the edge Google-only, exactly
// as before. A phone-anonymous Firebase session has no email, so it is rejected here — the
// fleet identity model is keyed on email (db/users.ts upserts by email), and a token with no
// email would either create a headerless user or collapse unrelated people onto one row.
export async function verifyFirebaseIdToken(token: string, key: VerifyKey = remoteJwks()): Promise<GoogleIdentity> {
  if (!config.authProjectId) throw new Error('verifyFirebaseIdToken called with FLEET_AUTH_PROJECT_ID unset');
  const { payload } = await jwtVerify(token, key, {
    issuer: `https://securetoken.google.com/${config.authProjectId}`,
    audience: config.authProjectId,
    algorithms: ['RS256'],
  });
  const email = typeof payload.email === 'string' ? payload.email : '';
  if (!payload.sub || !email) throw new Error('Firebase ID token missing sub/email');
  if (payload.email_verified === false) throw new Error('email not verified');
  return {
    sub: payload.sub,
    email,
    name: typeof payload.name === 'string' ? payload.name : undefined,
  };
}
