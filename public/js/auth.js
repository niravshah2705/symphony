import { api, setAccessTokenProvider, getApiBase, setApiBase } from './api.js';
import { pollUntilResolved } from './deployment.js';
import { clearWorkspaceContext, initializeWorkspaceContext } from './workspace-context.js';
import { eulaVerdict } from './eula-gate.mjs';

const AUTH_SESSION_TIMEOUT_MS = 15_000;
// Google Identity Services (One Tap). Loaded on demand only when a public
// client id is configured; the app works without it (popup fallback).
const GIS_SRC = 'https://accounts.google.com/gsi/client';
let gisPromise = null;

let auth = null;
let currentUser = null;
let configuration = null;
let firebaseSdkPromise = null;
let firebaseAuthSdk = null;
// Full local access when auth is disabled; read-only Agent workspace for public.
// Mirrors the server admin permission set (packages/shared/src/authz.js).
const ADMIN_PERMISSIONS = Object.freeze({ workspace: 'write', planning: 'write', insights: 'write', settings: 'write', org: 'write' });
const FALLBACK_PUBLIC_PERMISSIONS = Object.freeze({ workspace: 'read' });

let authState = Object.freeze({
  mode: 'loading',
  enabled: false,
  authenticated: false,
  role: 'public',
  permissions: {},
  // Guest demo capability flags (publicAuthConfig → publicDemo). Anonymous
  // branches refresh them; they only decide what renders.
  publicDemo: Object.freeze({ run: false, cost: false }),
  user: null,
  error: '',
  // The End User License Agreement verdict from GET /api/auth/me:
  // `{ accepted, version, status }`, or null when the gateway reported nothing.
  // A blocked session stays signed in and is downgraded to the public read-only
  // permission set by the server, never by this flag.
  eula: null,
  // Per-org deployment (resolved after sign-in via GET /api/config): 'shared'
  // (the shared stack), 'provisioning' (a dedicated stack is coming up), or
  // 'provisioned' (using the per-tenant gateway). orgName is the workspace label.
  deploymentStatus: 'shared',
  orgName: null,
  // Global notifications workspace stream (see notifications.js). Off unless
  // the server echoes it back on — opt-in only, see request-context.js
  // NOTIFICATIONS_HEADER.
  notificationsEnabled: false,
  // Deprecated tabs opt-in (Business, Board, Identity, Agent jobs). Off unless
  // the gateway echoes `x-ai-fleet-deprecated: true` back on the request.
  deprecatedUiEnabled: false,
  // To-be-released pages opt-in (Call Recorder, Projects, Organization,
  // Analytics, Cost, Usage, Troubleshooting, Settings, Fleet). Off unless the
  // gateway echoes `x-ai-fleet-to-bereleased: true` back on the request.
  toBeReleasedUiEnabled: false,
});

function setState(next) {
  authState = Object.freeze({ ...authState, ...next });
  return authState;
}

async function withinSessionTimeout(operation) {
  let timeout;
  try {
    return await Promise.race([
      Promise.resolve(operation),
      new Promise((_, reject) => {
        timeout = window.setTimeout(() => reject(new Error('Authentication session restoration timed out.')), AUTH_SESSION_TIMEOUT_MS);
      }),
    ]);
  } finally {
    window.clearTimeout(timeout);
  }
}

async function loadConfiguration() {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8_000);
  let response;
  try {
    response = await fetch(`${getApiBase()}/api/auth/config`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('Authentication configuration timed out.');
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch (_) {
    // The error below is intentionally stable and does not expose proxy HTML.
  }
  if (!response.ok) throw new Error(payload.error || 'Authentication configuration could not be loaded.');
  if (!payload.enabled || payload.mode === 'disabled') {
    return { mode: 'disabled', enabled: false, deprecatedUiEnabled: Boolean(payload.deprecatedUiEnabled), toBeReleasedUiEnabled: Boolean(payload.toBeReleasedUiEnabled) };
  }
  const firebase = payload.firebase || {};
  if (payload.mode !== 'firebase' || !firebase.apiKey || !firebase.projectId || !firebase.authDomain) {
    throw new Error('Authentication configuration is incomplete.');
  }
  return payload;
}

// Firebase is a sizeable optional dependency. Fetch the small public auth
// configuration first, then load the SDK only for deployments that actually
// enable Firebase. Keeping this as one cached promise also gives every later
// sign-in path access to the exact module instance used during initialization.
async function loadFirebaseSdk() {
  if (!firebaseSdkPromise) {
    firebaseSdkPromise = Promise.all([
      import('/vendor/firebase/firebase-app.js'),
      import('/vendor/firebase/firebase-auth.js'),
    ]).then(([appSdk, authSdk]) => {
      firebaseAuthSdk = authSdk;
      return { appSdk, authSdk };
    });
  }
  return firebaseSdkPromise;
}

// Resolve with the first known auth state (signed-in user or null).
function firstAuthUser(authInstance, authSdk) {
  return new Promise((resolve) => {
    const unsubscribe = authSdk.onAuthStateChanged(
      authInstance,
      (user) => { unsubscribe(); resolve(user || null); },
      () => { unsubscribe(); resolve(null); }
    );
  });
}

function mergeDisplayProfile(serverUser, browserUser) {
  const authoritative = serverUser || {};
  const display = browserUser || {};
  return Object.freeze({
    ...authoritative,
    name: authoritative.name || display.name || '',
    email: authoritative.email || display.email || '',
    picture: authoritative.picture || display.picture || '',
  });
}

// After sign-in, resolve which front-facing gateway this session should use.
// A PROVISIONED per-tenant org re-points the API base at its own gateway (a full
// gateway image that verifies the same Firebase token); a shared/pseudo
// workspace stays on the shared gateway (the bootstrap base). Resolution is
// authoritative: an authenticated failure must lock bootstrap instead of
// guessing "shared" and sending tenant requests to the wrong store namespace.
// Runs after confirmIdentity so the /api/config call carries the bearer.
function emitDeploymentStatus(status) {
  try {
    window.dispatchEvent(new CustomEvent('software-factory:deployment-status', { detail: { status: status || 'shared' } }));
  } catch (_) {
    /* non-browser / no CustomEvent */
  }
}

// While a dedicated stack is coming up, poll the SHARED gateway's resolver in the
// background (init is NOT blocked). On 'provisioned' we re-point + reload so the
// whole app re-boots against the tenant gateway; other terminal states just
// surface via the status event.
function watchProvisioning() {
  emitDeploymentStatus('provisioning');
  pollUntilResolved({
    fetchConfig: () => api.getRuntimeConfig(),
    onStatus: emitDeploymentStatus,
  })
    .then((cfg) => {
      if (cfg && cfg.status === 'provisioned' && cfg.gatewayUrl) {
        setApiBase(cfg.gatewayUrl);
        emitDeploymentStatus('provisioned');
        window.location.reload();
      } else {
        emitDeploymentStatus((cfg && cfg.status) || 'failed');
      }
    })
    .catch(() => {});
}

async function resolveDeployment() {
  const cfg = await api.getRuntimeConfig();
  const status = cfg?.status || 'shared';
  if (status === 'provisioned' && cfg.gatewayUrl) {
    setApiBase(cfg.gatewayUrl);
  } else if (status === 'provisioning') {
    watchProvisioning(); // background — do not await
  }
  return { deploymentStatus: status, orgName: cfg?.orgName || null };
}

// Confirm the signed-in user is accepted by the gateway (verified email +
// any allowlist/domain gate). Provider-agnostic — Google and Microsoft both
// resolve to the same Firebase session. Returns the server identity or throws.
async function confirmIdentity() {
  currentUser = auth.currentUser;
  // `forceRefresh` (passed by api.js on an app-auth 401 retry) is forwarded to
  // Firebase so the retry carries a freshly-minted token; omitted ⇒ cached.
  setAccessTokenProvider((forceRefresh = false) => currentUser.getIdToken(forceRefresh));
  const identity = await api.getCurrentUser();
  if (!identity?.authenticated || !identity.user?.sub) {
    throw new Error('This account is not allowed.');
  }
  return identity;
}

export async function initializeAuthentication() {
  configuration = await loadConfiguration();
  if (!configuration.enabled) {
    // Auth disabled (local dev): fully open, single admin operator.
    auth = null;
    setAccessTokenProvider(null);
    clearWorkspaceContext();
    // Trusted local dev profile: to-be-released pages stay usable without the
    // header (the deployed firebase path below still requires the opt-in).
    return setState({ mode: 'disabled', enabled: false, authenticated: true, role: 'admin', permissions: ADMIN_PERMISSIONS, publicDemo: demoFlags(configuration), user: null, error: '', notificationsEnabled: false, deprecatedUiEnabled: Boolean(configuration.deprecatedUiEnabled), toBeReleasedUiEnabled: true });
  }

  const publicPermissions = configuration.publicPermissions || FALLBACK_PUBLIC_PERMISSIONS;

  const { appSdk, authSdk } = await loadFirebaseSdk();
  const app = appSdk.initializeApp(configuration.firebase);
  // Do not provide a popup resolver here: Firebase otherwise has permission to
  // initialize its hidden cross-origin iframe during app boot. Popup support is
  // supplied explicitly only after a user clicks a provider button.
  auth = authSdk.initializeAuth(app, {
    persistence: authSdk.browserLocalPersistence,
  });

  const user = await withinSessionTimeout(firstAuthUser(auth, authSdk));
  if (!user) {
    // No signed-in user → public visitor (read-only Agent workspace).
    setAccessTokenProvider(null);
    clearWorkspaceContext();
    return setState({ mode: 'firebase', enabled: true, authenticated: false, role: 'public', permissions: publicPermissions, publicDemo: demoFlags(configuration), user: null, error: '', notificationsEnabled: false, deprecatedUiEnabled: Boolean(configuration.deprecatedUiEnabled), toBeReleasedUiEnabled: Boolean(configuration.toBeReleasedUiEnabled) });
  }

  let identity;
  try {
    identity = await withinSessionTimeout(confirmIdentity());
  } catch (error) {
    // Signed in but rejected (unverified / not allowed) → sign out, stay public.
    setAccessTokenProvider(null);
    clearWorkspaceContext();
    try { await authSdk.signOut(auth); } catch (_) { /* ignore */ }
    return setState({ mode: 'firebase', enabled: true, authenticated: false, role: 'public', permissions: publicPermissions, publicDemo: demoFlags(configuration), user: null, error: error?.message || 'This account is not allowed.', notificationsEnabled: false, deprecatedUiEnabled: Boolean(configuration.deprecatedUiEnabled), toBeReleasedUiEnabled: Boolean(configuration.toBeReleasedUiEnabled) });
  }

  const verdict = eulaVerdict(identity);
  if (verdict && verdict.accepted === false) {
    // The terms came before the workspace: the gateway answers this caller's org,
    // settings and store routes with 403 EULA_REQUIRED, so probing them here would
    // only produce console noise and a context error that outranks the prompt.
    // The session stays signed in on the public read-only permissions the gateway
    // sent back, and it keeps its bearer token and device-local organization
    // choice: POST /api/eula needs the token, and the tenant selection should
    // still be there after the accept-reload. app.js opens the prompt from here.
    return setState({
      mode: 'firebase',
      enabled: true,
      authenticated: true,
      role: identity.role || 'viewer',
      permissions: identity.permissions || publicPermissions,
      user: mergeDisplayProfile(identity.user, { name: user.displayName, email: user.email, picture: user.photoURL }),
      error: '',
      eula: verdict,
      notificationsEnabled: false,
      deprecatedUiEnabled: Boolean(identity.deprecatedUiEnabled ?? configuration.deprecatedUiEnabled),
      toBeReleasedUiEnabled: Boolean(identity.toBeReleasedUiEnabled ?? configuration.toBeReleasedUiEnabled),
    });
  }

  // Validate the device-local org/project choice before any workspace calls.
  // Fail closed when the authoritative context service is unavailable: sending
  // headerless requests would let the gateway fall back to another accessible
  // organization while the UI says the context is unknown.
  const workspace = await initializeWorkspaceContext(identity.user);
  if (workspace.status !== 'ready') {
    throw new Error(workspace.error || 'Organization context is temporarily unavailable.');
  }
  const deployment = await resolveDeployment();
  return setState({
    mode: 'firebase',
    enabled: true,
    authenticated: true,
    role: identity.role || 'viewer',
    permissions: identity.permissions || {},
    user: mergeDisplayProfile(identity.user, { name: user.displayName, email: user.email, picture: user.photoURL }),
    error: '',
    eula: verdict,
    deploymentStatus: deployment.deploymentStatus,
    orgName: deployment.orgName,
    notificationsEnabled: Boolean(identity.notificationsEnabled),
    deprecatedUiEnabled: Boolean(identity.deprecatedUiEnabled ?? configuration.deprecatedUiEnabled),
    toBeReleasedUiEnabled: Boolean(identity.toBeReleasedUiEnabled ?? configuration.toBeReleasedUiEnabled),
  });
}

export function getAuthenticationState() {
  return authState;
}

// Force a network refresh only when the token sits close to (or past) its own
// expiry, so a session left idle across the token lifetime does not fire a burst
// of 401s. `getIdToken(true)` throwing here would surface later as an app-auth
// 401 (handled by the api.js retry), so this probe fails open and never blocks
// navigation. A no-op for anonymous / auth-disabled sessions.
const TOKEN_REFRESH_SKEW_MS = 2 * 60 * 1000;
export async function ensureFreshToken() {
  if (!auth || !currentUser) return;
  try {
    const result = await currentUser.getIdTokenResult();
    const expiresAt = Date.parse(result?.expirationTime || '');
    if (!Number.isFinite(expiresAt) || expiresAt - Date.now() <= TOKEN_REFRESH_SKEW_MS) {
      await currentUser.getIdToken(true);
    }
  } catch (_) {
    /* never block navigation on a token-freshness probe */
  }
}

// The signed-in user's Firebase ID token, for a caller that must present it on a
// DIFFERENT origin than the gateway (the fleet control plane BFF). This is the same token
// api.js attaches via the accessTokenProvider; the fleet client uses its own fetch, so
// it reads the credential here rather than through api.js. Returns '' for an anonymous or
// auth-disabled session (the BFF then answers 401, and the view shows the sign-in hint) —
// it never throws, so a stale token surfaces as the BFF's rejection, not a page crash.
export async function getFirebaseIdToken(forceRefresh = false) {
  if (!auth || !currentUser) return '';
  try {
    return (await currentUser.getIdToken(forceRefresh)) || '';
  } catch (_) {
    return '';
  }
}

// Which sign-in buttons the SPA should render, from the public auth config.
// Google defaults on (backward compatible with configs predating the flag);
// Microsoft is opt-in via AUTH_MICROSOFT_ENABLED.
export function getAuthProviders() {
  const firebase = configuration?.firebase || {};
  return Object.freeze({
    google: firebase.googleEnabled !== false,
    microsoft: Boolean(firebase.microsoftEnabled),
  });
}

// Record the caller's answer to the agreement. `accepted` reloads so the whole
// boot sequence re-runs against the now-unlocked permission set — the alternative
// is to re-derive org context, deployment and notifications here, which is the
// same path a sign-in already takes. `rejected` is kept in place: the session
// stays signed in on the read-only surface and the toolbar notice stays up.
export async function recordEulaChoice(decision) {
  if (decision !== 'accepted' && decision !== 'rejected') throw new Error('Unknown EULA decision.');
  const record = await api.recordEulaDecision(decision);
  setState({ eula: { accepted: record?.accepted === true, version: record?.version || '', status: record?.status || decision } });
  if (decision === 'accepted') window.location.reload();
  return record;
}

// Guest demo capability flags from /api/auth/config (publicAuthConfig →
// publicDemo). They ride on the session state (publicDemo) so permissions.js
// and the views read one object with no import cycle; the gateway's
// routes/demo.js handlers are the actual boundary.
function demoFlags(config) {
  if (!config || !config.enabled) return Object.freeze({ run: true, cost: true });
  return Object.freeze({
    run: Boolean(config.publicDemo && config.publicDemo.run),
    cost: Boolean(config.publicDemo && config.publicDemo.cost),
  });
}

export function expireAuthentication(message = '') {
  setAccessTokenProvider(null);
  clearWorkspaceContext();
  // Drop back to the public surface rather than a locked state.
  const permissions = (configuration && configuration.publicPermissions) || FALLBACK_PUBLIC_PERMISSIONS;
  return setState({
    authenticated: false,
    role: 'public',
    permissions,
    user: null,
    error: message,
    // With no identity there is no verdict to carry; the next sign-in re-reads it.
    eula: null,
    deprecatedUiEnabled: Boolean(configuration?.deprecatedUiEnabled),
    toBeReleasedUiEnabled: Boolean(configuration?.toBeReleasedUiEnabled),
  });
}

// Run a Firebase popup sign-in for the given provider, then authorize the
// account with the gateway BEFORE entering so a rejected (unverified /
// out-of-domain) account shows the error instead of a reload bounce. Firebase
// (Identity Platform ↔ the IdP) owns the OAuth authorization-code + state +
// nonce + PKCE exchange — we never handle those directly.
async function completeSignIn(provider) {
  try {
    await firebaseAuthSdk.signInWithPopup(
      auth,
      provider,
      firebaseAuthSdk.browserPopupRedirectResolver
    );
  } catch (error) {
    // Firebase's default "one account per email" rejects a second provider for
    // an email that already exists. Surface a friendly, provider-neutral hint.
    if (error?.code === 'auth/account-exists-with-different-credential') {
      throw new Error('This email is already registered with a different sign-in method. Use the provider you first signed in with.');
    }
    throw error;
  }
  try {
    await confirmIdentity();
  } catch (error) {
    setAccessTokenProvider(null);
    try { await firebaseAuthSdk.signOut(auth); } catch (_) { /* ignore */ }
    throw error;
  }
  // The popup resolved in-page (unlike Auth0's redirect); reload so the boot
  // sequence re-runs with the now-persisted Firebase session.
  window.location.reload();
}

export async function signIn() {
  if (!auth || !configuration?.enabled || !firebaseAuthSdk) throw new Error('Sign-in is not configured.');
  const provider = new firebaseAuthSdk.GoogleAuthProvider();
  const hostedDomain = configuration.firebase.hostedDomain;
  if (hostedDomain) provider.setCustomParameters({ hd: hostedDomain });
  return completeSignIn(provider);
}

export async function signInWithMicrosoft() {
  if (!auth || !configuration?.enabled || !firebaseAuthSdk) throw new Error('Sign-in is not configured.');
  const provider = new firebaseAuthSdk.OAuthProvider('microsoft.com');
  // Optional Azure AD tenant scope ('common' when unset). Public, not a secret.
  const tenant = configuration.firebase.microsoftTenant;
  if (tenant) provider.setCustomParameters({ tenant });
  return completeSignIn(provider);
}

export async function signOut() {
  setAccessTokenProvider(null);
  clearWorkspaceContext();
  if (auth && firebaseAuthSdk) {
    try { await firebaseAuthSdk.signOut(auth); } catch (_) { /* ignore */ }
  }
  window.location.reload();
}

// --- Google One Tap -------------------------------------------------------

function loadGisScript() {
  if (window.google?.accounts?.id) return Promise.resolve(window.google);
  if (gisPromise) return gisPromise;
  gisPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.addEventListener('load', () => resolve(window.google));
    script.addEventListener('error', () => reject(new Error('Google sign-in could not load.')));
    document.head.appendChild(script);
  });
  return gisPromise;
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomNonce() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/**
 * Show the Google One Tap prompt (the compact "Sign in with Google" card). The
 * returned Google ID token is exchanged for a Firebase session via
 * signInWithCredential; a per-prompt nonce (hashed for Google, raw for Firebase)
 * binds the credential against replay (oauth-oidc). The gateway still verifies
 * the resulting Firebase ID token on every request — One Tap only changes how
 * the browser acquires it. No-op (popup remains the fallback) when no public
 * client id is configured, the GIS script is blocked, or a user is signed in.
 */
export async function promptOneTap() {
  const clientId = configuration?.firebase?.googleClientId;
  if (!auth || !configuration?.enabled || !clientId || auth.currentUser) return false;

  let google;
  try {
    google = await loadGisScript();
  } catch (_) {
    return false;
  }
  if (!google?.accounts?.id) return false;

  const rawNonce = randomNonce();
  const hashedNonce = await sha256Hex(rawNonce);
  try {
    google.accounts.id.initialize({
      client_id: clientId,
      nonce: hashedNonce,
      auto_select: false,
      cancel_on_tap_outside: false,
      use_fedcm_for_prompt: true,
      callback: async (response) => {
        try {
          const credential = new firebaseAuthSdk.OAuthProvider('google.com').credential({
            idToken: response.credential,
            rawNonce,
          });
          await firebaseAuthSdk.signInWithCredential(auth, credential);
          await confirmIdentity(); // reject unverified / out-of-domain before entering
          window.location.reload();
        } catch (_) {
          setAccessTokenProvider(null);
          try { await firebaseAuthSdk.signOut(auth); } catch (_) { /* ignore */ }
        }
      },
    });
    google.accounts.id.prompt();
    return true;
  } catch (_) {
    return false;
  }
}
