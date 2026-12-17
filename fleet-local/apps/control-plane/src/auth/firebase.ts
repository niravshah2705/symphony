import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from '../config.ts';
import type { GoogleIdentity, VerifyKey } from './google.ts';

// Firebase ID tokens are signed by the Secure Token Service account's own keys, published
// here — NOT by the Google OAuth2 certs (`oauth2/v3/certs`) that auth/google.ts verifies raw
// Google ID tokens against. The two sets are disjoint: measured 2026-12-10 the securetoken
// JWKS served kids 81805e76…/904b0f91… while oauth2/v3/certs served 943a3a5d…/9e7b714e…, so
// a Firebase token's kid is absent from the Google set and jwtVerify throws. plugin.ts catches
// that and falls through to the Google verifier, which rejects the issuer — so every
// signed-in platform user got a bare 401 with nothing in the log. Verified against the live
// front on the first deployment that ever set FLEET_AUTH_PROJECT_ID.
export const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

function firebaseJwks(): ReturnType<typeof createRemoteJWKSet> {
  jwks ??= createRemoteJWKSet(new URL(FIREBASE_JWKS_URL));
  return jwks;
}

// Verify a Firebase Auth ID token — the `Authorization: Bearer` the platform
// workspace (platform.archagentix.com) carries. Its shape differs from a raw Google ID token
// only in issuer/audience: issuer https://securetoken.google.com/<projectId>, audience
// <projectId> (mirrors packages/shared-core's own verifier and services/gateway/src/auth.js,
// which reach the same keys through the Firebase Admin SDK). This needs no extra dependency:
// jose fetches the JWKS above and caches it in-process.
//
// Only reachable when config.authProjectId is set; empty leaves the BFF Google-only, exactly
// as before. A phone-anonymous Firebase session has no email, so it is rejected here — the
// fleet identity model is keyed on email (db/users.ts upserts by email), and a token with no
// email would either create a headerless user or collapse unrelated people onto one row.
export async function verifyFirebaseIdToken(token: string, key: VerifyKey = firebaseJwks()): Promise<GoogleIdentity> {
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
