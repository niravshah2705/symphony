import type { OrgOnboardConfig } from '../types';

// The two controls the New-org form and the Harness tab share, in one place on purpose.
//
// Both surfaces read and write the same OrgOnboardConfig fields, and the config has a
// convention that is easy to get wrong in one place and right in the other: "everything on"
// is stored ABSENT, not as a full id list, so a plugin added to the catalog later reaches an
// org that asked for everything — and the platform default prompt is not pinned into the row,
// so rewording it upstream still applies. If the create form spelled the list out while the
// tab dropped it, the same user intent would produce two different documents depending on
// which form typed it, and the Harness tab would open showing "unsaved changes" on a freshly
// created org.

interface PluginRow {
  id: string;
  label: string;
  note: string;
}

export function PluginPicker({
  plugins,
  value,
  onChange,
  disabled = false,
}: {
  plugins: readonly PluginRow[];
  /** undefined = every plugin the deployment already renders. */
  value: readonly string[] | undefined;
  onChange: (next: string[] | undefined) => void;
  disabled?: boolean;
}) {
  const selected = new Set(value ?? plugins.map((p) => p.id));

  function toggle(id: string, on: boolean) {
    const next = new Set(selected);
    if (on) next.add(id);
    else next.delete(id);
    // Everything on stores undefined (the pre-feature render), not a full id list.
    onChange(next.size === plugins.length ? undefined : plugins.filter((p) => next.has(p.id)).map((p) => p.id));
  }

  return (
    <>
      {plugins.map((p) => (
        <label className="muted small" key={p.id} title={p.note} style={{ display: 'block', marginTop: 4 }}>
          <input type="checkbox" checked={selected.has(p.id)} disabled={disabled} onChange={(e) => toggle(p.id, e.target.checked)} />{' '}
          {p.label}
        </label>
      ))}
    </>
  );
}

interface PresetRow {
  id: string;
  label: string;
  text: string;
}

/** The two config fields the system-prompt control owns. `systemMessagePreset` is UI-only:
 *  the renderer reads `systemMessage`, and an absent one IS the platform default. */
export interface SystemMessageDraft {
  systemMessage?: string;
  systemMessagePreset?: string;
}

export function SystemMessagePicker({
  presets,
  value,
  onChange,
  disabled = false,
}: {
  presets: readonly PresetRow[];
  value: SystemMessageDraft;
  onChange: (next: SystemMessageDraft) => void;
  disabled?: boolean;
}) {
  const presetId = value.systemMessagePreset ?? 'default';
  const text = value.systemMessage ?? presets[0]?.text ?? '';

  function pickPreset(id: string) {
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    onChange({
      systemMessagePreset: p.id,
      // The default preset IS the renderer's default — dropping the field keeps the
      // document byte-identical rather than pinning today's wording in.
      systemMessage: id === 'default' ? undefined : p.text,
    });
  }

  function editSystem(next: string) {
    const matched = presets.find((p) => p.text === next);
    onChange({
      systemMessage: next === presets[0]?.text ? undefined : next,
      systemMessagePreset: matched?.id ?? '',
    });
  }

  // What the box shows is what the tenant will run with, so an untouched default renders the
  // platform wording rather than a blank — and the caption says which of the three states the
  // draft is in. "Applied verbatim" is only true of non-empty custom text: resolveOnboardConfig
  // reads whitespace as absent and deriveCatalogSelection drops it, so an emptied box creates an
  // org on the default prompt, and claiming otherwise would make the form lie about what it made.
  const isCustom = value.systemMessage !== undefined && value.systemMessage.trim() !== '' && presetId === '';
  const caption = isCustom
    ? 'Custom text — applied verbatim.'
    : value.systemMessage === undefined
      ? 'The platform default — nothing is stored, so rewording it upstream still reaches this org.'
      : 'Empty, so the platform default prompt applies.';

  return (
    <>
      <select value={presetId} disabled={disabled} onChange={(e) => pickPreset(e.target.value)} style={{ marginTop: 4, minWidth: 280 }}>
        {presets.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
        {presetId === '' ? <option value="">Custom</option> : null}
      </select>
      <textarea
        rows={4}
        style={{ width: '100%', marginTop: 6, fontFamily: 'ui-monospace, monospace' }}
        value={text}
        disabled={disabled}
        onChange={(e) => editSystem(e.target.value)}
      />
      <div className="muted small">{caption}</div>
    </>
  );
}

/** Config → draft, for a parent that owns the whole document (the Harness tab). */
export function systemDraftOf(config: OrgOnboardConfig): SystemMessageDraft {
  return { systemMessage: config.systemMessage, systemMessagePreset: config.systemMessagePreset };
}
