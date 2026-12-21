import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { OrgOnboardConfig } from '../types';

// The Advance view: the exact tenant-values document the next run would render, as YAML.
// Debounced because it follows the form's every keystroke; collapsed by default because
// it is an inspection surface, not a step everyone has to read. The preview is read-only
// server-side — it renders against the same function onboarding applies, but moves nothing.
export type PreviewStatus = 'idle' | 'loading' | 'ready' | 'error';

export function YamlPreview({
  orgId,
  config,
  onStatus,
}: {
  orgId: string;
  config: OrgOnboardConfig;
  /** Lets an Apply button refuse to fire while the visible preview is stale. */
  onStatus?: (s: PreviewStatus) => void;
}) {
  const [yaml, setYaml] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [ready, setReady] = useState(false);
  const [open, setOpen] = useState(false);
  const generation = useRef(0);

  // Every change invalidates `ready`, so an Apply pressed while the panel is open waits
  // for the preview of what is actually on screen instead of a stale one.
  useEffect(() => {
    setReady(false);
    setError('');
    if (!open) {
      onStatus?.('idle');
      return;
    }
    onStatus?.('loading');
    const gen = ++generation.current;
    const t = setTimeout(() => {
      setLoading(true);
      api
        .previewOnboard(orgId, config)
        .then(({ yaml }) => {
          if (generation.current !== gen) return;
          setYaml(yaml);
          setReady(true);
          onStatus?.('ready');
        })
        .catch((err) => {
          if (generation.current !== gen) return;
          setError(err instanceof Error ? err.message : String(err));
          onStatus?.('error');
        })
        .finally(() => {
          if (generation.current === gen) setLoading(false);
        });
    }, 300);
    return () => clearTimeout(t);
  }, [orgId, open, JSON.stringify(config)]);

  return (
    <details
      className="card"
      open={open}
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary>
        <strong>Advanced — template YAML before apply</strong>
        <span className="muted small"> {loading ? 'rendering…' : ready ? '' : open ? '' : 'expand to render'}</span>
      </summary>
      {error ? <p className="error">{error}</p> : null}
      {ready ? (
        <pre className="yaml-preview" style={{ overflowX: 'auto', fontSize: 12 }}>
          {yaml}
        </pre>
      ) : null}
    </details>
  );
}
