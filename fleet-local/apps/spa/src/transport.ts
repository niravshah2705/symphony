// The one place that decides how a request reaches the fleet BFF. Three deployments share it:
//
//   - hosted (window.__FLEET_BFF__ set): these are static files on the platform's Firebase
//     site, so the BFF is a DIFFERENT origin. src/http/cors.ts sends no
//     Access-Control-Allow-Credentials, so a cookie can never be part of the call even if the
//     browser offered one — the transport is Bearer + credentials:'omit'.
//   - unconfigured (__API_BASE__ set, __FLEET_BFF__ empty): this deployment has no fleet
//     control plane. Nothing is requested at all, because a relative /api path would hit the
//     platform origin and come back as the catch-all index.html.
//   - dev/kind (neither): unchanged — relative URLs, credentials:'include', oauth2-proxy.
//
// The globals are read per call and never frozen at module load: main.tsx injects the
// generated /config.js before React renders, which is AFTER this module has been evaluated.

type TokenProvider = (force?: boolean) => Promise<string>;

let tokenProvider: TokenProvider | null = null;

/** Registered by auth.ts once Firebase is initialised; before that there is no token. */
export function setTokenProvider(provider: TokenProvider | null): void {
  tokenProvider = provider;
}

/**
 * Values handed in by the host that mounted this app (src/embed.tsx). They win over the
 * window globals: the platform page has already loaded /config.js through its own
 * api.js, but a mount must not depend on the order in which two bundles read it.
 */
let overrides: { apiBase?: string; bffBase?: string; langfuseUi?: string } = {};

export function configureTransport(next: { apiBase?: string; bffBase?: string; langfuseUi?: string }): void {
  overrides = { ...overrides, ...next };
}

function global(name: '__API_BASE__' | '__FLEET_BFF__'): string {
  const override = name === '__API_BASE__' ? overrides.apiBase : overrides.bffBase;
  if (typeof override === 'string') return override.trim().replace(/\/+$/, '');
  if (typeof window === 'undefined') return '';
  const raw = window[name];
  return typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
}

/** Browser-reachable Langfuse UI; '' means it is not exposed for this deployment. */
export function langfuseUi(): string {
  if (typeof overrides.langfuseUi === 'string') return overrides.langfuseUi.trim();
  const raw = typeof window === 'undefined' ? undefined : window.__FLEET_LANGFUSE_UI__;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function isHosted(): boolean {
  return global('__FLEET_BFF__') !== '';
}

/** False only when the gateway is configured but the fleet control plane is not. */
export function isConfigured(): boolean {
  return isHosted() || global('__API_BASE__') === '';
}

/** The gateway (not the BFF) — the only thing auth.ts needs from here. */
export function gatewayUrl(path: string): string {
  return `${global('__API_BASE__')}${path}`;
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const base = global('__FLEET_BFF__');
  if (base === '') return path;
  return `${base}${path.startsWith('/') ? '' : '/'}${path}`;
}

export function requestCredentials(): RequestCredentials {
  return isHosted() ? 'omit' : 'include';
}

/** '' when signed out, and never a rejection — a throwing header source aborts the request. */
export async function bearerToken(force = false): Promise<string> {
  return tokenProvider ? tokenProvider(force) : '';
}

function toRecord(init?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {};
  if (init) new Headers(init).forEach((value, key) => { headers[key] = value; });
  return headers;
}

/**
 * Merges, never replaces: a caller's Content-Type / Accept has to survive alongside the
 * Authorization this adds.
 */
export async function authHeaders(extra?: HeadersInit, force = false): Promise<Record<string, string>> {
  const headers = toRecord(extra);
  if (!isHosted()) return headers;
  const token = await bearerToken(force);
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}
