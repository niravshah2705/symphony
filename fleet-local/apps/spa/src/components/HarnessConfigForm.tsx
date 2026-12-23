import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { collectSecureToken, type Provider } from './Credentials';
import type { OnboardCatalog, OnboardHarness, Org, OrgOnboardConfig } from '../types';

// The onboarding configuration form, shared by the Harness tab and the wizard. Every
// control writes one field of OrgOnboardConfig; the component is fully controlled so the
// parent owns when a draft is saved. {} means "render today's document", so each control
// starts on the catalog default and only deviates on user intent.

interface ByokStatus {
  source: string;
  wired: boolean;
}

const BYOK_HINT: Record<Provider, string> = {
  qoder: 'The qoder harness dials qoder.sh with this organisation’s own token. Without it the run falls back to the platform key.',
  openrouter: 'BYO rows on an OpenRouter alias bill to your own OpenRouter account when the key is saved and wired.',
};

export function HarnessConfigForm({
  org,
  catalog,
  value,
  onChange,
  disabled = false,
}: {
  org: Org;
  catalog: OnboardCatalog;
  value: OrgOnboardConfig;
  onChange: (next: OrgOnboardConfig) => void;
  disabled?: boolean;
}) {
  const allRows = catalog.harnesses;
  // Empty agentIds means the whole catalog (the same restriction semantics as orgs.agent_ids).
  const selectedIds = value.agentIds && value.agentIds.length > 0 ? new Set(value.agentIds) : new Set(allRows.map((r) => r.id));
  const selectedRows = allRows.filter((r) => selectedIds.has(r.id));
  const allSelected = selectedIds.size === allRows.length;

  const allPluginIds = catalog.plugins.map((p) => p.id);
  const pluginSet = new Set(value.pluginIds ?? allPluginIds);

  const [harnessPick, setHarnessPick] = useState('');
  const [modelPick, setModelPick] = useState('');
  const [byok, setByok] = useState<Record<string, ByokStatus>>({});
  const [byokBusy, setByokBusy] = useState<Provider | null>(null);
  const [byokError, setByokError] = useState('');

  const runtimes = useMemo(() => [...new Set(allRows.map((r) => r.runtime))].sort(), [allRows]);
  const modelsFor = (runtime: string) => allRows.filter((r) => r.runtime === runtime);

  // BYOK rows come from the harness/model the selection can actually use a key for.
  const byokProviders = useMemo(() => {
    const set = new Set<string>();
    for (const r of selectedRows) for (const p of r.byokProviders) set.add(p);
    return [...set];
  }, [selectedRows]);

  useEffect(() => {
    if (byokProviders.length === 0) return;
    let cancelled = false;
    api
      .getSecureCredentials(org.id)
      .then(({ credentials }) => {
        if (cancelled) return;
        const next: Record<string, ByokStatus> = {};
        for (const c of credentials) next[c.provider] = { source: c.source, wired: c.wired };
        setByok(next);
      })
      .catch(() => {
        /* status readout only; the credential page is the place to debug a failure */
      });
    return () => {
      cancelled = true;
    };
  }, [org.id, byokProviders.join(',')]);

  function toggleRow(id: string, on: boolean) {
    const next = new Set(selectedIds);
    if (on) next.add(id);
    else next.delete(id);
    // Ticking everything stores [] — the whole-catalog signal that lets a model added
    // to the cluster catalog later reach this org too.
    onChange({ ...value, agentIds: next.size === allRows.length ? [] : [...next] });
  }

  function addRow() {
    const row = allRows.find((r) => r.runtime === harnessPick && r.id === modelPick);
    if (!row) return;
    toggleRow(row.id, true);
    setModelPick('');
  }

  function togglePlugin(id: string, on: boolean) {
    const next = new Set(pluginSet);
    if (on) next.add(id);
    else next.delete(id);
    // Everything on stores undefined (the pre-feature render), not a full id list.
    onChange({ ...value, pluginIds: next.size === allPluginIds.length ? undefined : [...next] });
  }

  const presets = catalog.systemPresets;
  const presetId = value.systemMessagePreset ?? 'default';
  const activePreset = presets.find((p) => p.id === presetId) ?? presets[0];
  const systemText = value.systemMessage ?? presets[0]?.text ?? '';

  function pickPreset(id: string) {
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    onChange({
      ...value,
      systemMessagePreset: p.id,
      // The default preset IS the renderer's default — dropping the field keeps the
      // document byte-identical rather than pinning today's wording in.
      systemMessage: id === 'default' ? undefined : p.text,
    });
  }

  function editSystem(text: string) {
    const matched = presets.find((p) => p.text === text);
    onChange({
      ...value,
      systemMessage: text === presets[0]?.text ? undefined : text,
      systemMessagePreset: matched?.id ?? '',
    });
  }

  async function addByok(provider: Provider) {
    setByokError('');
    const share = await collectSecureToken(provider);
    if (!share) return;
    setByokBusy(provider);
    try {
      await api.setSecureCredential(org.id, {
        provider,
        mode: 'byok',
        shareId: share.shareId,
        keyMaterial: share.keyMaterial,
      });
      const { credentials } = await api.getSecureCredentials(org.id);
      const next: Record<string, ByokStatus> = {};
      for (const c of credentials) next[c.provider] = { source: c.source, wired: c.wired };
      setByok(next);
      onChange({ ...value, byokProviders: [...new Set([...(value.byokProviders ?? []), provider])] });
    } catch (err) {
      setByokError(err instanceof Error ? err.message : String(err));
    } finally {
      setByokBusy(null);
    }
  }

  return (
    <section className="card" style={{ display: 'grid', gap: 14 }}>
      <div>
        <strong>Harnesses & models</strong>
        <div className="muted small">Each row is a harness running a model. Untick everything you do not want the tenant to dial.</div>
        <div className="row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
          {allRows.map((r) => (
            <HarnessChip
              key={r.id}
              row={r}
              on={selectedIds.has(r.id)}
              disabled={disabled}
              onToggle={(on) => toggleRow(r.id, on)}
            />
          ))}
        </div>
        {!disabled ? (
          <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <select value={harnessPick} onChange={(e) => { setHarnessPick(e.target.value); setModelPick(''); }} style={{ minWidth: 160 }}>
              <option value="">Add harness…</option>
              {runtimes.map((rt) => (
                <option key={rt} value={rt}>{rt}</option>
              ))}
            </select>
            <select value={modelPick} onChange={(e) => setModelPick(e.target.value)} disabled={!harnessPick} style={{ minWidth: 200 }}>
              <option value="">model…</option>
              {modelsFor(harnessPick).map((r) => (
                <option key={r.id} value={r.id}>{r.label} · {r.model}</option>
              ))}
            </select>
            <button type="button" disabled={!modelPick || allSelected} onClick={addRow}>Add</button>
          </div>
        ) : null}
        {!allSelected && selectedIds.size === 0 ? (
          <div className="error small" style={{ marginTop: 6 }}>
            No rows selected — the server treats that as the whole catalog. Pick at least one, or tick them all.
          </div>
        ) : null}
      </div>

      <div>
        <strong>Plugins</strong>
        <div className="muted small">MCP servers bound on the templates. Declining one removes both the server and every reference to it.</div>
        {catalog.plugins.map((p) => (
          <label className="muted small" key={p.id} title={p.note} style={{ display: 'block', marginTop: 4 }}>
            <input type="checkbox" checked={pluginSet.has(p.id)} disabled={disabled} onChange={(e) => togglePlugin(p.id, e.target.checked)} />{' '}
            {p.label}
          </label>
        ))}
      </div>

      <div className="row" style={{ gap: 24, flexWrap: 'wrap' }}>
        <div>
          <strong>Egress</strong>
          <div className="muted small">Outbound grants for BYO agents.</div>
          <select
            value={value.egressProfile ?? 'default'}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, egressProfile: e.target.value as OrgOnboardConfig['egressProfile'] })}
            style={{ marginTop: 4, minWidth: 240 }}
          >
            {catalog.egressProfiles.map((p) => (
              <option key={p.id} value={p.id} title={p.note}>{p.label}</option>
            ))}
          </select>
        </div>
        <div>
          <strong>Model config</strong>
          <div className="muted small">Which model class the tenant dials.</div>
          <select
            value={value.modelConfigId ?? 'all'}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, modelConfigId: e.target.value })}
            style={{ marginTop: 4, minWidth: 240 }}
          >
            {catalog.modelConfigs.map((m) => (
              <option key={m.id} value={m.id} title={m.note}>{m.label}</option>
            ))}
          </select>
        </div>
      </div>

      <div>
        <strong>System message</strong>
        <div className="muted small">Replaces the coding templates’ prompt. The decision subagent keeps its own.</div>
        <select value={presetId} disabled={disabled} onChange={(e) => pickPreset(e.target.value)} style={{ marginTop: 4, minWidth: 280 }}>
          {presets.map((p) => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
          {presetId === '' ? <option value="">Custom</option> : null}
        </select>
        <textarea
          rows={4}
          style={{ width: '100%', marginTop: 6, fontFamily: 'ui-monospace, monospace' }}
          value={systemText}
          disabled={disabled}
          onChange={(e) => editSystem(e.target.value)}
        />
        {activePreset ? <div className="muted small">{presetId === '' ? 'Custom text — applied verbatim.' : 'Editing flips this to custom.'}</div> : null}
      </div>

      {byokProviders.length > 0 ? (
        <div>
          <strong>Bring your own keys</strong>
          <div className="muted small">The selected harnesses can bill to this organisation’s own provider keys.</div>
          {byokError ? <div className="error small">{byokError}</div> : null}
          {byokProviders.map((provider) => {
            const st = byok[provider];
            return (
              <div className="row" key={provider} style={{ gap: 10, marginTop: 6, flexWrap: 'wrap' }}>
                <span className="small" style={{ minWidth: 220 }} title={BYOK_HINT[provider as Provider]}>
                  {provider === 'qoder' ? 'Qoder access token' : 'OpenRouter API key'}
                </span>
                <span className="muted small">
                  {!st || st.source === 'none'
                    ? 'Not configured — platform key will be used.'
                    : st.source === 'tenant'
                      ? st.wired
                        ? 'Your key — in use'
                        : 'Your key saved — not wired yet'
                      : 'Using the platform key'}
                </span>
                {!disabled ? (
                  <button type="button" disabled={byokBusy !== null} onClick={() => void addByok(provider as Provider)}>
                    {byokBusy === provider ? 'Working…' : st?.source === 'tenant' ? 'Replace key' : 'Add securely'}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

function HarnessChip({
  row,
  on,
  disabled,
  onToggle,
}: {
  row: OnboardHarness;
  on: boolean;
  disabled: boolean;
  onToggle: (on: boolean) => void;
}) {
  const title = [
    row.model,
    row.runtime !== 'kagent' ? `runtime: ${row.runtime}` : null,
    row.surfaces ? `surfaces: ${row.surfaces}` : null,
    row.hitl ? `approvals: ${row.hitl}` : null,
    row.experimental ? 'experimental' : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <label className={on ? 'agent-chip on' : 'agent-chip'} title={title} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 999, border: '1px solid currentColor', marginRight: 6 }}>
      <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => onToggle(e.target.checked)} />
      <span className="small">{row.label}</span>
      <span className="muted small">{row.model}</span>
    </label>
  );
}
