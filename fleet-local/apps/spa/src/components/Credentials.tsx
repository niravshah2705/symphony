import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { Org } from '../types';

// Owner-only BYOK collection. The key is encrypted in the browser at
// secrets.archagentix.com (a pop-up, since that host sends frame-ancestors 'none')
// and returned to this window over postMessage; the platform stores it encrypted at
// rest and can never read it back. The drop box only hands a share to a parent on its
// own allowlist (secrets/app.mjs CONSUME_PARENTS), and this window sends
// location.origin — platform.archagentix.com for the published app, app.fleet.dev for
// the fleet's own domain. A parent that is not on that list never receives the key.

const SECRETS_APP_ORIGIN = 'https://secrets.archagentix.com';

export type Provider = 'qoder' | 'openrouter';
type Source = 'tenant' | 'platform' | 'none';
type Mode = 'pasted' | 'workspace' | 'none';

interface Status {
  source: Source;
  wired: boolean;
  mode?: Mode;
  mintable?: boolean;
}

const LABELS: Record<Provider, { name: string; hint: string }> = {
  qoder: {
    name: 'Qoder access token',
    hint: 'Your personal Qoder PAT. Stored per-organisation; the platform rotates it into a short-lived job token automatically.',
  },
  openrouter: {
    name: 'OpenRouter API key',
    hint: 'Bring your own OpenRouter key so this organisation’s usage bills to your account instead of the platform key.',
  },
};

// "in use" is reserved for a route the proxy actually takes. A stored key that nothing resolves
// is saved, not live — saying otherwise sends owners to their own account settings to debug a
// platform routing gap. `mode` distinguishes WHOSE key is live, because a minted workspace key
// bills the org's own OpenRouter account exactly like a pasted one: the label has to say which
// account the usage screen will show.
function statusText({ source, wired, mode }: Status): string {
  if (source === 'tenant') {
    if (!wired) return 'Your key saved — not wired yet';
    return mode === 'workspace'
      ? 'Platform-minted key on your OpenRouter workspace — in use'
      : 'Your key (BYOK) — in use';
  }
  if (source === 'platform') return 'Using the platform key (common)';
  return 'Not configured';
}

// Resolve null if the pop-up is closed without a handoff; never resolve a share
// whose provider does not match the one we asked for. Exported so the Harness tab's
// BYOK section collects keys through the same encrypted pop-up as this page.
export function collectSecureToken(provider: Provider): Promise<{ shareId: string; keyMaterial: string } | null> {
  return new Promise((resolve) => {
    const url = `${SECRETS_APP_ORIGIN}/?consume=${encodeURIComponent(provider)}&parent=${encodeURIComponent(
      location.origin,
    )}`;
    const popup = window.open(url, 'archagentix-secure-share', 'width=560,height=720');
    let settled = false;
    const finish = (value: { shareId: string; keyMaterial: string } | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      if (poll) clearInterval(poll);
      resolve(value);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== SECRETS_APP_ORIGIN) return;
      const data = event.data as { type?: string; provider?: string; id?: string; keyMaterial?: string };
      if (!data || data.type !== 'archagentix:secret-share' || data.provider !== provider) return;
      if (typeof data.id !== 'string' || typeof data.keyMaterial !== 'string') return;
      try {
        popup?.close();
      } catch {
        /* cross-window close may throw */
      }
      finish({ shareId: data.id, keyMaterial: data.keyMaterial });
    };
    window.addEventListener('message', onMessage);
    let poll: ReturnType<typeof setInterval> | undefined;
    if (popup) {
      poll = setInterval(() => {
        if (popup.closed) finish(null);
      }, 800);
    } else {
      finish(null);
    }
  });
}

export function Credentials({ org }: { org: Org }) {
  const [status, setStatus] = useState<Record<Provider, Status>>({
    qoder: { source: 'none', wired: false },
    openrouter: { source: 'none', wired: false },
  });
  const [busy, setBusy] = useState<Provider | null>(null);
  const [error, setError] = useState('');
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const { credentials } = await api.getSecureCredentials(org.id);
      if (!mounted.current) return;
      const next: Record<Provider, Status> = {
        qoder: { source: 'none', wired: false },
        openrouter: { source: 'none', wired: false },
      };
      for (const c of credentials) next[c.provider] = { source: c.source, wired: c.wired, mode: c.mode, mintable: c.mintable };
      setStatus(next);
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [org.id]);

  useEffect(() => {
    mounted.current = true;
    setError('');
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  // Two ways an org gets its own OpenRouter route: paste a key the org already holds, or have
  // the platform create a workspace under its organization account and mint one scoped key into
  // it. The minted key's plaintext never comes back to this window — it goes from OpenRouter
  // straight into the proxy's credential store.
  async function add(provider: Provider) {
    setError('');
    const share = await collectSecureToken(provider);
    if (!share) return;
    setBusy(provider);
    try {
      await api.setSecureCredential(org.id, { provider, mode: 'byok', shareId: share.shareId, keyMaterial: share.keyMaterial });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function mint() {
    setError('');
    setBusy('openrouter');
    try {
      const res = await api.setSecureCredential(org.id, { provider: 'openrouter', mode: 'workspace' });
      if (!res.configured) setError(res.detail ?? 'the workspace key was minted but not routed — ask an operator to re-run the wiring');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section>
      <h2>API credentials</h2>
      <p className="muted small">
        Keys are encrypted in your browser and sent once to this app — they never pass through a form field, and the
        platform cannot read them back.
      </p>
      {error ? <p className="error">{error}</p> : null}
      {(Object.keys(LABELS) as Provider[]).map((provider) => (
        <div className="card" key={provider} style={{ marginTop: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div>
              <strong>{LABELS[provider].name}</strong>
              <div className="muted small">{LABELS[provider].hint}</div>
              <div className="small" style={{ marginTop: 6 }}>
                {statusText(status[provider])}
              </div>
              {provider === 'openrouter' && !status[provider].mintable ? (
                <div className="muted small" style={{ marginTop: 4 }}>
                  Pasting your own key is the only option on this deployment: the platform holds no OpenRouter
                  management key, so it cannot mint one for you.
                </div>
              ) : null}
            </div>
            <div className="row" style={{ gap: 8 }}>
              {provider === 'openrouter' && status[provider].mintable ? (
                <button disabled={busy !== null} onClick={() => void mint()}>
                  {busy === 'openrouter' && status[provider].mode !== 'pasted' ? 'Working…' : 'Mint a workspace key'}
                </button>
              ) : null}
              <button className="primary" disabled={busy !== null} onClick={() => void add(provider)}>
                {busy === provider ? 'Working…' : status[provider].source === 'tenant' ? 'Replace key' : 'Add securely'}
              </button>
            </div>
          </div>
        </div>
      ))}
    </section>
  );
}
