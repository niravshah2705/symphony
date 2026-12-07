import type { WorkspaceCapabilities } from '../../types';
import { num, panel, th } from '../ui/controls';

interface Props {
  open: boolean;
  onClose: () => void;
  capabilities: WorkspaceCapabilities;
}

// The skills and plugins the agent card advertised. The counts come from the
// capabilities route; the skill list is capped at the four the design showed,
// and says so, because "58 skills" and four names is a fact about the card,
// not a truncation to hide.
export function SkillsPopover({ open, onClose, capabilities }: Props) {
  if (!open) return null;
  const { skills, plugins } = capabilities;
  const shown = skills.slice(0, 4);
  return (
    <div
      role="dialog"
      aria-label="Skills and plugins"
      className={`absolute bottom-full left-0 mb-gutter-sm z-40 w-[26rem] max-w-[88vw] ${panel}`}
    >
      <div className="flex items-center justify-between gap-gutter-sm pb-gutter-xs mb-gutter-xs border-b border-outline-variant">
        <span className="font-title text-title-md text-on-surface">Skills and plugins</span>
        <button type="button" onClick={onClose} aria-label="Close skills and plugins list" className="hit inline-flex items-center justify-center w-8 h-8 rounded-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container active:bg-surface-container-high transition-colors duration-micro cursor-pointer">
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">close</span>
        </button>
      </div>

      <div className="flex flex-col gap-gutter-md">
        <section className="flex flex-col gap-gutter-xs">
          <h3 className="font-label text-label-sm text-on-surface-variant">Plugins ({plugins.length})</h3>
          {plugins.length === 0 ? (
            <p className="font-body text-body-sm text-on-surface-variant">No plugins on this agent.</p>
          ) : (
            <table className="w-full border-collapse">
              <thead>
                <tr className="border-b border-outline-variant">
                  <th scope="col" className={`${th} py-gutter-xs pr-gutter-sm`}>Plugin</th>
                  <th scope="col" className={`${th} py-gutter-xs`}>Gives</th>
                </tr>
              </thead>
              <tbody>
                {plugins.map((plugin) => (
                  <tr key={plugin.name} className="border-b border-outline-variant last:border-b-0 align-top">
                    <th scope="row" className={`py-gutter-xs pr-gutter-sm font-normal text-left ${num} text-on-surface whitespace-nowrap`}>
                      {plugin.name}
                    </th>
                    <td className="py-gutter-xs font-body text-body-sm text-on-surface-variant">{plugin.description ?? 'no description'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className="flex flex-col gap-gutter-xs">
          <h3 className="font-label text-label-sm text-on-surface-variant">
            Skills ({shown.length} of {skills.length})
          </h3>
          {skills.length === 0 ? (
            <p className="font-body text-body-sm text-on-surface-variant">No skills on this agent.</p>
          ) : (
            <dl className="flex flex-col">
              {shown.map((skill) => (
                <div key={skill.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-gutter-sm py-gutter-xs border-b border-outline-variant last:border-b-0">
                  <dt className={`${num} text-on-surface truncate`}>{skill.name}</dt>
                  <dd className="font-body text-body-sm text-on-surface-variant">{skill.description ?? 'no description'}</dd>
                </div>
              ))}
            </dl>
          )}
        </section>
      </div>
    </div>
  );
}
