import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { Org } from '../types';

// Owner-only BYOK collection. The key is encrypted in the browser at
// secrets.archagentix.com (a pop-up, since that host sends frame-ancestors 'none')
// and returned to this window over postMessage; the platform stores it encrypted at
// rest and can never read it back. app.fleet.dev is on the drop box's parent-origin
// allowlist, so only this window is a valid receiver.

const SECRETS_APP_ORIGIN = 'https://secrets.archagentix.com';

type Provider = 'qoder' | 'openrouter';
type Source = 'tenant' | 'platform' | 'none';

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

// "in use" is reserved for a key the gateway actually substitutes. A stored key with
// no EgressPolicy reading it is saved, not live — saying otherwise sends owners to
// their own account settings to debug a platform routing gap.
function statusText(source: Source, wired: boolean): string {
  if (source === 'tenant') return wired ? 'Your key (BYOK) — in use' : 'Your key saved — not wired yet';
  if (source === 'platform') return 'Using the platform key (common)';
  return 'Not configured';
}

// Resolve null if the pop-up is closed without a handoff; never resolve a share
// whose provider does not match the one we asked for.
function collectSecureToken(provider: Provider): Promise<{ shareId: string; keyMaterial: string } | null> {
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
  const [sources, setSources] = useState<Record<Provider, Source>>({ qoder: 'none', openrouter: 'none' });
  const [wired, setWired] = useState<Record<Provider, boolean>>({ qoder: false, openrouter: false });
  const [busy, setBusy] = useState<Provider | null>(null);
  const [error, setError] = useState('');
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const { credentials } = await api.getSecureCredentials(org.id);
      if (!mounted.current) return;
      const next: Record<Provider, Source> = { qoder: 'none', openrouter: 'none' };
      const nextWired: Record<Provider, boolean> = { qoder: false, openrouter: false };
      for (const c of credentials) {
        next[c.provider] = c.source;
        nextWired[c.provider] = c.wired;
      }
      setSources(next);
      setWired(nextWired);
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

  async function add(provider: Provider) {
    setError('');
    const share = await collectSecureToken(provider);
    if (!share) return;
    setBusy(provider);
    try {
      await api.setSecureCredential(org.id, provider, share.shareId, share.keyMaterial);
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
                {statusText(sources[provider], wired[provider])}
              </div>
            </div>
            <button
              className="primary"
              disabled={busy !== null}
              onClick={() => void add(provider)}
            >
              {busy === provider ? 'Working…' : sources[provider] === 'tenant' ? 'Replace key' : 'Add securely'}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
