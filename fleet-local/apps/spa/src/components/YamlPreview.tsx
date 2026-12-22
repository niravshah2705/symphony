import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { OrgOnboardConfig } from '../types';

// The Advance view: what the next run would apply, rendered server-side. The primary
// section is the full kubectl-applyable manifest set (helm template of the same values the
// release ships, plus a preamble naming the raw objects and Secret keys onboarding owns
// outside the chart) — so a reviewer can apply by hand and see the tenant in the UI. The
// values document stays as the collapsed underlying input. Read-only server-side: it
// renders, it never applies.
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
  const [manifests, setManifests] = useState<string | null>(null);
  const [degraded, setDegraded] = useState('');
  const [target, setTarget] = useState<{ release: string; namespace: string } | null>(null);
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
        .previewOnboard(orgId, config, true)
        .then((res) => {
          if (generation.current !== gen) return;
          setYaml(res.yaml);
          setManifests(res.manifests ?? null);
          setDegraded(res.degraded ?? '');
          setTarget(
            res.release && res.namespace ? { release: res.release, namespace: res.namespace } : null,
          );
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
        <strong>Advanced — manifests before apply</strong>
        <span className="muted small"> {loading ? 'rendering…' : open ? '' : 'expand to render'}</span>
      </summary>
      {error ? <p className="error">{error}</p> : null}
      {ready ? (
        <>
          <details className="card" open={manifests !== null}>
            <summary>
              <strong>Manifests (kubectl apply)</strong>
              {target ? <span className="muted small"> · namespace {target.namespace}</span> : null}
            </summary>
            {degraded ? <p className="muted small">{degraded}</p> : null}
            <p className="muted small">
              Apply this set after creating the Secret named in the preamble (the review artifact lists
              its keys; values never leave the cluster). Helm-managed Apply upserts the same objects by
              release; a manual apply is tracked outside the release, so re-running Apply later overwrites
              the chart-owned objects and leaves anything added by hand in place.
            </p>
            {manifests ? (
              <pre className="yaml-preview" style={{ overflowX: 'auto', fontSize: 12 }}>
                {manifests}
              </pre>
            ) : null}
          </details>
          <details className="card">
            <summary>
              <strong>Values document</strong>
              {target ? <span className="muted small"> · helm release {target.release}</span> : null}
            </summary>
            <pre className="yaml-preview" style={{ overflowX: 'auto', fontSize: 12 }}>
              {yaml}
            </pre>
          </details>
        </>
      ) : null}
    </details>
  );
}
