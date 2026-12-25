import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import {
  STEP_META,
  type OnboardCatalog,
  type Org,
  type OrgOnboardConfig,
  type States,
  type StepState,
} from '../types';
import { StepList } from './StepList';
import { HarnessConfigForm } from './HarnessConfigForm';
import { YamlPreview } from './YamlPreview';

export function OnboardingWizard({ org }: { org: Org }) {
  const [states, setStates] = useState<States>({});
  const [running, setRunning] = useState(false);
  const [watching, setWatching] = useState(false);
  const [complete, setComplete] = useState(false);
  const [error, setError] = useState('');
  const [catalog, setCatalog] = useState<OnboardCatalog | null>(null);
  const [config, setConfig] = useState<OrgOnboardConfig>({});
  const [savedJson, setSavedJson] = useState('{}');
  const [showConfig, setShowConfig] = useState(false);
  const abort = useRef<AbortController | null>(null);

  // One handler for both streams. The run this browser started and a run another instance owns
  // arrive as the same events, because both are read from the same rows.
  function apply(event: string, data: string) {
    if (event === 'step') {
      const s = JSON.parse(data) as StepState;
      setStates((prev) => ({ ...prev, [s.step]: s }));
    } else if (event === 'done') {
      const payload = JSON.parse(data) as { complete: boolean; states: States };
      setStates(payload.states);
      setComplete(payload.complete);
    } else if (event === 'watching') {
      setWatching(true);
    } else if (event === 'stalled') {
      // A `running` row that stopped moving: show what the rows say, and hand the operator the one
      // action that works — a claim that resets the stale rows inside the lease.
      const payload = JSON.parse(data) as { states: States };
      setStates(payload.states);
      setError('This run stopped reporting. Retry will take it over from the row it left behind.');
    } else if (event === 'error') {
      setError((JSON.parse(data) as { message: string }).message);
    }
  }

  useEffect(() => {
    let cancelled = false;
    api
      .getOnboard(org.id)
      .then(({ states }) => {
        if (cancelled) return;
        setStates(states);
        setComplete(STEP_META.every((s) => states[s.id]?.status === 'done'));
        // A `running` row means a machine is being driven right now — possibly by a tab that has
        // since closed. Following it beats offering a Retry that would only be refused by the lease.
        if (!STEP_META.some((s) => states[s.id]?.status === 'running')) return;
        const controller = new AbortController();
        abort.current = controller;
        setRunning(true);
        setWatching(true);
        api
          .watchOnboard(org.id, (event, data) => (!cancelled ? apply(event, data) : undefined), controller.signal)
          .catch((err) => !cancelled && !controller.signal.aborted && setError(err instanceof Error ? err.message : String(err)))
          .finally(() => {
            if (!cancelled) {
              setRunning(false);
              setWatching(false);
            }
          });
      })
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
      abort.current?.abort();
    };
  }, [org.id]);

  // Owner-only: the wizard's Apply persists this draft before the run starts, so what is
  // on screen is what the machine renders. A member sees the same read-only view the
  // Harness tab gives them — the form loads only for owners.
  const owner = org.role === 'owner';
  useEffect(() => {
    if (!owner) return;
    let cancelled = false;
    api
      .getOnboardCatalog(org.id)
      .then((cat) => {
        if (cancelled) return;
        setCatalog(cat);
        setConfig(cat.saved ?? {});
        setSavedJson(JSON.stringify(cat.saved ?? {}));
      })
      .catch(() => {
        /* the run itself works without the config panel */
      });
    return () => {
      cancelled = true;
    };
  }, [org.id, owner]);

  async function run() {
    setRunning(true);
    setWatching(false);
    setError('');
    const controller = new AbortController();
    abort.current = controller;
    const draft = JSON.stringify(config) !== savedJson ? config : undefined;
    try {
      await api.runOnboard(org.id, apply, controller.signal, draft);
      if (draft) setSavedJson(JSON.stringify(config));
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
      setWatching(false);
    }
  }

  const doneCount = STEP_META.filter((s) => states[s.id]?.status === 'done').length;
  const anyFailed = STEP_META.some((s) => states[s.id]?.status === 'failed');

  return (
    <section>
      <div className="row">
        <h2>Onboarding — {org.name}</h2>
        <div className="spacer" />
        <span className="muted small">
          {doneCount}/{STEP_META.length} steps
        </span>
        <button className="primary" disabled={running} onClick={() => void run()}>
          {running ? (watching ? 'Watching…' : 'Running…') : complete ? 'Re-run (idempotent)' : anyFailed ? 'Retry' : 'Run onboarding'}
        </button>
      </div>
      {complete ? <p className="ok">Onboarding complete. The agent is attached and ready to chat.</p> : null}
      {running && watching ? (
        <p className="muted small">A run is already in progress for this organisation — following it live.</p>
      ) : null}
      {error ? <p className="error">{error}</p> : null}
      {owner && catalog ? (
        <details className="card" open={showConfig} onToggle={(e) => setShowConfig((e.target as HTMLDetailsElement).open)} style={{ marginBottom: 12 }}>
          <summary>
            <strong>Harness configuration</strong>
            <span className="muted small">
              {' '}
              — harness/model rows, plugins, egress, system message, BYOK.{' '}
              {JSON.stringify(config) !== savedJson ? 'Unsaved changes apply with this run.' : 'Saved defaults loaded.'}
            </span>
          </summary>
          <div style={{ marginTop: 10 }}>
            <HarnessConfigForm
              org={org}
              catalog={catalog}
              value={config}
              onChange={setConfig}
              disabled={running}
            />
          </div>
          <div style={{ marginTop: 10 }}>
            <YamlPreview orgId={org.id} config={config} />
          </div>
        </details>
      ) : null}
      <StepList meta={STEP_META} states={states} />
    </section>
  );
}