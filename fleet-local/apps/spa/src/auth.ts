import { gatewayUrl, setTokenProvider } from './transport';

// Firebase sign-in for the hosted deployment. The SDK is the one the platform already
// self-hosts (/vendor/firebase, Firebase JS SDK 10.14.1) and the config is the gateway's
// public GET /api/auth/config — the same two things public/js/auth.js uses. That module
// itself is deliberately NOT imported: it pulls in the platform's api.js, deployment.js,
// workspace-context.js and eula-gate.mjs, which have nothing to do with the fleet SPA.
//
// The SDK is imported dynamically and by absolute path. It is a sizeable optional dependency,
// so it must not land in the main chunk, and /fleet/ is a sub-path — an absolute specifier is
// what resolves from there (firebase-auth.js imports firebase-app.js the same way).

const APP_SDK = '/vendor/firebase/firebase-app.js';
const AUTH_SDK = '/vendor/firebase/firebase-auth.js';

interface FirebaseUser {
  getIdToken(force?: boolean): Promise<string>;
  email: string | null;
}

type AuthInstance = object;

interface AppSdk {
  initializeApp(config: unknown): unknown;
}

interface AuthSdk {
  getAuth(app: unknown): AuthInstance;
  onAuthStateChanged(auth: AuthInstance, next: (user: FirebaseUser | null) => void): () => void;
  signInWithPopup(auth: AuthInstance, provider: unknown, resolver?: unknown): Promise<unknown>;
  signOut(auth: AuthInstance): Promise<void>;
  GoogleAuthProvider: new () => { setCustomParameters(params: Record<string, string>): void };
  browserPopupRedirectResolver: unknown;
}

interface AuthConfig {
  mode?: string;
  firebase?: { apiKey?: string; authDomain?: string; projectId?: string; hostedDomain?: string };
}

let auth: AuthInstance | null = null;
let sdk: AuthSdk | null = null;
let current: FirebaseUser | null = null;
let hostedDomainParam = '';
const listeners = new Set<(user: FirebaseUser | null) => void>();

/** Calls back immediately with the current state, so a subscriber never waits for a change. */
export function subscribeAuth(next: (user: FirebaseUser | null) => void): () => void {
  listeners.add(next);
  next(current);
  return () => {
    listeners.delete(next);
  };
}

export async function initAuth(): Promise<void> {
  if (auth) return;
  const res = await fetch(gatewayUrl('/api/auth/config'), { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Authentication configuration could not be loaded (${res.status}).`);
  const config = (await res.json()) as AuthConfig;
  const firebase = config.firebase;
  if (config.mode !== 'firebase' || !firebase?.apiKey || !firebase?.projectId || !firebase?.authDomain) {
    throw new Error('This deployment does not offer Firebase sign-in.');
  }

  const appSdk = (await import(/* @vite-ignore */ APP_SDK)) as AppSdk;
  const authSdk = (await import(/* @vite-ignore */ AUTH_SDK)) as AuthSdk;
  auth = authSdk.getAuth(appSdk.initializeApp(firebase));
  sdk = authSdk;
  hostedDomainParam = firebase.hostedDomain ?? '';

  // getIdToken() returns the SDK's own cached token and refreshes it when it is close to
  // expiry, so there is no second cache here — only the `force` path for a 401 retry. It
  // never rejects: a throwing header source would abort every CopilotKit request with
  // header_resolution_failed instead of answering 401 like an ordinary unauthenticated call.
  setTokenProvider(async (force = false) => {
    if (!current) return '';
    try {
      return (await current.getIdToken(force)) || '';
    } catch {
      return '';
    }
  });

  authSdk.onAuthStateChanged(auth, (user) => {
    current = user;
    listeners.forEach((listener) => listener(user));
  });
}

export async function signIn(): Promise<void> {
  if (!auth || !sdk) throw new Error('Sign-in is not initialised.');
  const provider = new sdk.GoogleAuthProvider();
  const hostedDomain = hostedDomainParam;
  if (hostedDomain) provider.setCustomParameters({ hd: hostedDomain });
  await sdk.signInWithPopup(auth, provider, sdk.browserPopupRedirectResolver);
}

export async function signOut(): Promise<void> {
  if (!auth || !sdk) return;
  await sdk.signOut(auth);
}
