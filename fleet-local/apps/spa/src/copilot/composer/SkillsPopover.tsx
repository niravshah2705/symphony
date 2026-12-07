import type { WorkspaceCapabilities } from '../../types';

interface Props {
  open: boolean;
  onClose: () => void;
  capabilities: WorkspaceCapabilities;
}

// The design's skills-popover: plugin chips, then the first skills the agent
// card advertised — the counts come from the capabilities route, the list is
// capped at the design's "top 4" so a 58-skill card stays readable.
export function SkillsPopover({ open, onClose, capabilities }: Props) {
  if (!open) return null;
  const { skills, plugins } = capabilities;
  return (
    <div
      role="dialog"
      aria-label="Skills and plugins"
      className="absolute bottom-full left-36 mb-gutter-sm w-80 rounded-md bg-surface-container-high border border-outline-variant p-gutter-md z-40"
    >
      <div className="flex items-center justify-between mb-gutter-sm">
        <span className="font-title text-title-md text-on-surface">
          Skills ({skills.length}) &amp; Plugins ({plugins.length})
        </span>
        <button type="button" onClick={onClose} aria-label="Close skills and plugins list" className="text-on-surface-variant hover:text-on-surface cursor-pointer">
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">close</span>
        </button>
      </div>
      <div className="flex flex-col gap-gutter-sm">
        <div className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Active Plugins ({plugins.length})</span>
          {plugins.length === 0 ? (
            <p className="font-body text-body-sm text-on-surface-variant">No plugins on this agent.</p>
          ) : (
            <div className="flex flex-wrap gap-gutter-xs">
              {plugins.map((plugin) => (
                <span key={plugin.name} className="px-gutter-sm py-0.5 rounded bg-surface-container font-mono text-mono-sm text-info">
                  {plugin.name}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">
            Loaded Skills ({skills.length} total{skills.length > 4 ? ' · top 4' : ''})
          </span>
          {skills.length === 0 ? (
            <p className="font-body text-body-sm text-on-surface-variant">No skills on this agent.</p>
          ) : (
            <ul className="flex flex-col gap-gutter-xs font-mono text-mono-sm text-on-surface">
              {skills.slice(0, 4).map((skill) => (
                <li key={skill.name} className="flex items-center gap-gutter-xs">
                  <span aria-hidden="true">•</span>
                  <span title={skill.description} className="truncate">{skill.name}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
