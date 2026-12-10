import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from './api';
import { initAuth, signIn, signOut, subscribeAuth } from './auth';
import { isEmbedded } from './embed/mode';
import { isConfigured, isHosted } from './transport';
import type { Org, SharedTenantStatus, User } from './types';
import { Login } from './components/Login';
import { Shell } from './components/Shell';

type AuthState =
  | { status: 'loading' }
  | { status: 'unconfigured' }
  | { status: 'login'; error?: string }
  | { status: 'ready'; user: User; orgs: Org[]; sharedTenant?: SharedTenantStatus };

export function App() {
  const [state, setState] = useState<AuthState>(() =>
    isConfigured() ? { status: 'loading' } : { status: 'unconfigured' },
  );

  const load = useCallback(async () => {
    try {
      const { user, orgs, capabilities } = await api.me();
      setState({ status: 'ready', user, orgs, sharedTenant: capabilities?.sharedTenant });
    } catch (err) {
      // 401 is the normal unauthenticated path; anything else (BFF down, network)
      // is surfaced so local dev without the edge is diagnosable.
      const error = err instanceof ApiError && err.status === 401 ? undefined : String(err);
      setState({ status: 'login', error });
    }
  }, []);

  useEffect(() => {
    // No fleet control plane behind this origin: issue no request at all. A relative /api path
    // would hit the platform site and come back as its catch-all index.html.
    if (!isConfigured()) return;
    // Mounted inside the platform shell: the page already holds the Firebase session and
    // hands the token to the transport, so a second initializeApp would throw
    // app/duplicate-app. Identity is the host's; the BFF still verifies the token itself.
    if (isEmbedded() || !isHosted()) {
      void load();
      return;
    }
    // Hosted: the browser signs in with Firebase and the BFF verifies the ID token itself,
    // so identity arrives from the SDK rather than from an edge proxy's cookie.
    let unsubscribe: (() => void) | undefined;
    let cancelled = false;
    void (async () => {
      try {
        await initAuth();
        if (cancelled) return;
        unsubscribe = subscribeAuth((user) => {
          if (cancelled) return;
          if (user) void load();
          else setState({ status: 'login' });
        });
      } catch (err) {
        if (!cancelled) setState({ status: 'login', error: String(err) });
      }
    })();
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [load]);

  if (state.status === 'unconfigured') {
    return (
      <div className="center">
        <div className="card login">
          <h1>Fleet</h1>
          <p className="muted">The fleet control plane is not configured for this deployment.</p>
        </div>
      </div>
    );
  }

  if (state.status === 'loading') {
    return <div className="center muted">Loading…</div>;
  }

  if (state.status === 'login') {
    // Inside the platform there is no second sign-in to offer: the shell already gates
    // this route, so a 401 here means the control plane refused the host's session.
    if (isEmbedded()) {
      return (
        <div className="center">
          <div className="card login">
            <h1>Fleet</h1>
            <p className="muted">The fleet control plane did not accept your platform session.</p>
            {state.error ? <p className="error">Control plane unreachable: {state.error}</p> : null}
            <button className="primary" onClick={() => void load()}>
              Retry
            </button>
          </div>
        </div>
      );
    }
    return (
      <Login
        error={state.error}
        hosted={isHosted()}
        onSignIn={() => {
          if (isHosted()) {
            void signIn().catch((err: unknown) => setState({ status: 'login', error: String(err) }));
            return;
          }
          const rd = encodeURIComponent(window.location.pathname + window.location.search);
          window.location.assign(`/oauth2/start?rd=${rd}`);
        }}
      />
    );
  }

  return (
    <Shell
      user={state.user}
      orgs={state.orgs}
      sharedTenant={state.sharedTenant}
      onRefresh={load}
      onLogout={async () => {
        if (isHosted()) {
          await signOut();
          setState({ status: 'login' });
          return;
        }
        await api.logout().catch(() => undefined);
        const rd = encodeURIComponent(`${window.location.origin}/`);
        window.location.assign(`/oauth2/sign_out?rd=${rd}`);
      }}
    />
  );
}
