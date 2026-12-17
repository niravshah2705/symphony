import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// config.ts reads env at import time and is frozen, so the authProjectId under test must be in
// the environment BEFORE this module graph loads. setup.ts leaves it unset (edge stays
// Google-only), so set it here, then dynamic-import the verifiers.
const PROJECT = 'fleet-prod-9e72f';
process.env.FLEET_AUTH_PROJECT_ID = PROJECT;

const { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } = await import('jose');
const { verifyFirebaseIdToken, FIREBASE_JWKS_URL } = await import('../src/auth/firebase.ts');

const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' } as const;
const localSet = createLocalJWKSet({ keys: [jwk] });

function firebaseToken(over: Record<string, unknown> = {}): Promise<string> {
  const jwt = new SignJWT({
    email: 'ada@example.com',
    email_verified: true,
    name: 'Ada',
    ...over,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(`https://securetoken.google.com/${PROJECT}`)
    .setAudience(PROJECT)
    .setSubject('firebase-sub-123')
    .setIssuedAt()
    .setExpirationTime('900s');
  return jwt.sign(privateKey);
}

test('a correctly-issued Firebase ID token resolves to {sub,email,name}', async () => {
  const id = await verifyFirebaseIdToken(await firebaseToken(), localSet);
  assert.deepEqual(id, { sub: 'firebase-sub-123', email: 'ada@example.com', name: 'Ada' });
});

// Every test above injects a local key set, so nothing pins which endpoint the PRODUCTION
// default fetches. That gap shipped a 401 for every signed-in platform user: the default was
// the Google OAuth2 certs, which serve a disjoint key set from the Secure Token Service one a
// Firebase ID token is actually signed with, so jwtVerify found no matching kid and plugin.ts
// silently fell through to the Google verifier.
test('the production default key source is the Secure Token Service JWKS', () => {
  assert.equal(
    FIREBASE_JWKS_URL,
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
  );
});

test('a Google-issuer token is NOT accepted by the Firebase verifier', async () => {
  const googleIssued = await new SignJWT({ email: 'ada@example.com', email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer('https://accounts.google.com')
    .setAudience(PROJECT)
    .setSubject('google-sub')
    .setExpirationTime('900s')
    .sign(privateKey);
  await assert.rejects(() => verifyFirebaseIdToken(googleIssued, localSet));
});

test('a token with the wrong audience is rejected', async () => {
  const wrongAud = await new SignJWT({ email: 'ada@example.com', email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(`https://securetoken.google.com/${PROJECT}`)
    .setAudience('some-other-project')
    .setSubject('s')
    .setExpirationTime('900s')
    .sign(privateKey);
  await assert.rejects(() => verifyFirebaseIdToken(wrongAud, localSet));
});

test('a token signed by an outside key is rejected', async () => {
  const { privateKey: rogue } = await generateKeyPair('RS256');
  const forged = await new SignJWT({ email: 'ada@example.com', email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(`https://securetoken.google.com/${PROJECT}`)
    .setAudience(PROJECT)
    .setSubject('s')
    .setExpirationTime('900s')
    .sign(rogue);
  await assert.rejects(() => verifyFirebaseIdToken(forged, localSet));
});

test('email_verified:false and a missing email are rejected', async () => {
  const notVerified = await firebaseToken({ email_verified: false });
  await assert.rejects(() => verifyFirebaseIdToken(notVerified, localSet));
  const noEmail = await firebaseToken({ email: undefined });
  await assert.rejects(() => verifyFirebaseIdToken(noEmail, localSet));
});

// The project id is interpolated into the jwtVerify issuer/audience, so config refuses a value
// that is not a DNS-safe project id. That is a boot-time throw, so exercise it in a child.
const setup = fileURLToPath(new URL('./setup.ts', import.meta.url));
function bootWith(env: Record<string, string>): { ok: boolean; out: string } {
  const r = spawnSync(process.execPath, ['--import', setup, '-e', "await import('./src/config.ts')"], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` };
}

test('a malformed FLEET_AUTH_PROJECT_ID refuses to boot', () => {
  const r = bootWith({ FLEET_AUTH_PROJECT_ID: 'Bad Project!' });
  assert.equal(r.ok, false);
  assert.match(r.out, /FLEET_AUTH_PROJECT_ID must match/);
});

test('a well-formed FLEET_AUTH_PROJECT_ID boots, and empty stays Google-only', () => {
  assert.equal(bootWith({ FLEET_AUTH_PROJECT_ID: PROJECT }).ok, true);
  assert.equal(bootWith({ FLEET_AUTH_PROJECT_ID: '' }).ok, true);
});
