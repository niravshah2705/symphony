import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { STEP_META, type Org, type OnboardCatalog, type OrgOnboardConfig, type States, type StepState } from '../types';
import { HarnessConfigForm } from '../components/HarnessConfigForm';
import { YamlPreview, type PreviewStatus } from '../components/YamlPreview';
import { StepList } from '../components/StepList';

// The Harness tab: configure the org's harness/model rows, plugins, egress profile,
// model config, system message and BYOK keys in one place, preview the exact tenant
// values YAML, then apply. Apply saves the config (which is what later resumes render
// from) and starts the same idempotent onboarding machine the wizard runs, so the
// materialisation and the SSE tail behave identically here and there.
export function Harness({ org }: { org: Org }) {
  const [catalog, setCatalog] = useState<OnboardCatalog | null>(null);
  const [config, setConfig] = useState<OrgOnboardConfig>({});
  const [savedJson, setSavedJson] = useState('{}');
  const [states, setStates] = useState<States>({});
  const [running, setRunning] = useState(false);
  const [watching, setWatching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<PreviewStatus>('idle');
  const abort = useRef<AbortController | null>(null);

  const owner = org.role === 'owner';

  useEffect(() => {
    let cancelled = false;
    setError('');
    Promise.all([api.getOnboardCatalog(org.id), api.getOnboard(org.id)])
      .then(([cat, { states }]) => {
        if (cancelled) return;
        setCatalog(cat);
        setConfig(cat.saved ?? {});
        setSavedJson(JSON.stringify(cat.saved ?? {}));
        setStates(states);
      })
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
      abort.current?.abort();
    };
  }, [org.id]);

  const dirty = JSON.stringify(config) !== savedJson;
  const doneCount = STEP_META.filter((s) => states[s.id]?.status === 'done').length;
  const complete = doneCount === STEP_META.length;

  function apply(event: string, data: string) {
    if (event === 'step') {
      const s = JSON.parse(data) as StepState;
      setStates((prev) => ({ ...prev, [s.step]: s }));
    } else if (event === 'done') {
      const payload = JSON.parse(data) as { complete: boolean; states: States };
      setStates(payload.states);
      if (payload.complete) setNotice('Onboarding complete — the saved harness config is live.');
    } else if (event === 'watching') {
      setWatching(true);
    } else if (event === 'stalled') {
      const payload = JSON.parse(data) as { states: States };
      setStates(payload.states);
      setError('This run stopped reporting. Use Retry on the Onboarding tab to take it over.');
    } else if (event === 'error') {
      setError((JSON.parse(data) as { message: string }).message);
    }
  }

  async function save() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { config: saved } = await api.putOnboardConfig(org.id, config);
      setConfig(saved);
      setSavedJson(JSON.stringify(saved));
      setNotice('Saved. The next onboarding run (and any later resume) renders this config.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function applyAndRun() {
    setRunning(true);
    setWatching(false);
    setError('');
    setNotice('');
    const controller = new AbortController();
    abort.current = controller;
    try {
      // The route persists the draft before hijacking the socket, so even an unsaved
      // form state is what the machine renders — and later resumes keep it.
      await api.runOnboard(org.id, apply, controller.signal, dirty ? config : undefined);
      setSavedJson(JSON.stringify(config));
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
      setWatching(false);
    }
  }

  async function discover() {
    setBusy(true);
    setError('');
    try {
      // Forces the cluster re-read past the picker's 60s cache: agents applied by hand
      // (the review manifests) show up in the chat picker without an onboarding run.
      const { models, note } = await api.discoverOnboard(org.id);
      setNotice(
        models.length > 0
          ? `Discovered models: ${models.join(', ')}.${note ? ' ' + note : ''}`
          : note || 'No org-labelled Agent CRs found in the cluster yet.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (!catalog) {
    return <section>{error ? <p className="error">{error}</p> : <p className="muted">Loading harness catalog…</p>}</section>;
  }

  // Gate on the preview the user can see: while the Advanced panel is open and its
  // render is stale, applying would sign off on YAML that no longer matches the form.
  const previewStale = preview === 'loading';
  const previewBroken = preview === 'error';

  return (
    <section>
      <div className="row">
        <h2>Harness — {org.name}</h2>
        <div className="spacer" />
        <span className="muted small">{doneCount}/{STEP_META.length} onboarding steps</span>
        {owner ? (
          <>
            <button disabled={busy || running} onClick={() => void discover()} title="Re-read the cluster's Agent CRs for this org (bypasses the picker cache)">
              {busy ? 'Working…' : 'Discover installed agents'}
            </button>
            <button disabled={busy || running || !dirty} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save defaults'}
            </button>
            <button
              className="primary"
              disabled={running || previewStale || previewBroken}
              title={previewBroken ? 'the current selections do not render — fix them first' : undefined}
              onClick={() => void applyAndRun()}
            >
              {running ? (watching ? 'Watching…' : 'Applying…') : complete ? 'Re-apply (idempotent)' : 'Apply & run onboarding'}
            </button>
          </>
        ) : (
          <span className="muted small">Read-only: only the organisation owner can change the harness config.</span>
        )}
      </div>
      {complete && dirty && owner ? (
        <p className="muted small">
          Every step is already done. Apply re-runs the machine (idempotent) to materialise these changes; Save alone
          only updates what future runs render.
        </p>
      ) : null}
      {notice ? <p className="ok">{notice}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      <HarnessConfigForm org={org} catalog={catalog} value={config} onChange={setConfig} disabled={!owner || running} />
      <div style={{ marginTop: 12 }}>
        <YamlPreview orgId={org.id} config={config} onStatus={setPreview} />
      </div>
      <div style={{ marginTop: 12 }}>
        <StepList meta={STEP_META} states={states} />
      </div>
    </section>
  );
}
