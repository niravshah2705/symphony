import type { WorkspaceReady } from './useWorkspace';

/** One of the app's other surfaces, reachable from the rail. `id` is the host
 *  app's own tab key, so the rail never hardcodes what the shell can show. */
export interface WorkspaceDestination {
  id: string;
  label: string;
}

interface Props {
  orgName: string;
  orgs: { id: string; name: string }[];
  activeOrgId: string | null;
  onSelectOrg: (id: string) => void;
  ready: WorkspaceReady;
  /** Mobile drawer: the rail is otherwise hidden below lg. */
  open?: boolean;
  destinations: WorkspaceDestination[];
  activeDestination: string;
  onSelectDestination: (id: string) => void;
}

const DESTINATION_ICONS: Record<string, string> = {
  onboard: 'rocket_launch',
  costs: 'payments',
  credentials: 'key',
  offboard: 'delete_forever',
};

const rowClass = 'flex items-start gap-gutter-sm px-gutter-sm py-gutter-sm rounded transition-colors duration-state-change';

function NavItem({
  icon,
  title,
  subtitle,
  active = false,
  onClick,
}: {
  icon: string;
  title: string;
  subtitle?: string;
  active?: boolean;
  /** Omitted for a surface that has no view yet: the row reads as itself, not as a link. */
  onClick?: () => void;
}) {
  const tone = active
    ? 'bg-surface-container-lowest dark:bg-primary-container/25 border border-cobalt-accent/40 text-on-surface'
    : onClick
      ? 'text-on-surface-variant hover:bg-surface-container cursor-pointer'
      : 'text-on-surface-variant/60';
  const body = (
    <>
      <span className={`material-symbols-outlined text-title-md ${subtitle ? 'mt-0.5' : ''}`} aria-hidden="true">{icon}</span>
      <div className="flex flex-col">
        <span className={active ? 'font-title text-title-md' : 'font-label text-label-lg'}>{title}</span>
        {subtitle ? <span className="font-body text-body-sm">{subtitle}</span> : null}
      </div>
    </>
  );
  if (active) {
    return (
      <div aria-current="page" className={`${rowClass} ${tone}`}>
        {body}
      </div>
    );
  }
  if (!onClick) {
    return (
      <div aria-disabled="true" title={`${title} is not part of this workspace yet`} className={`${rowClass} ${tone}`}>
        {body}
      </div>
    );
  }
  return (
    <button type="button" onClick={onClick} className={`${rowClass} ${tone} w-full text-left`}>
      {body}
    </button>
  );
}

export function NavRail({
  orgName,
  orgs,
  activeOrgId,
  onSelectOrg,
  ready,
  open = false,
  destinations,
  activeDestination,
  onSelectDestination,
}: Props) {
  return (
    <aside
      className={`${open ? 'fixed inset-y-0 left-0 z-50 w-60 flex' : 'hidden'} lg:relative lg:z-auto lg:w-auto lg:flex flex-col justify-between border-r border-outline-variant bg-surface-container-low p-gutter-md`}
    >
      <div className="flex flex-col gap-gutter-lg">
        {/* No decorative chevron: the native select already draws one, and two
            arrows on one control read as two controls. */}
        <label className="flex items-center gap-gutter-sm p-gutter-sm rounded bg-surface-container-lowest dark:bg-surface-container border border-outline-variant cursor-pointer">
          <div className="w-8 h-8 rounded bg-primary-container text-on-primary-container flex items-center justify-center shrink-0">
            <span className="font-headline text-title-md">{orgName.slice(0, 1).toUpperCase() || 'W'}</span>
          </div>
          <div className="flex flex-col min-w-0">
            <span className="font-label text-label-sm text-on-surface-variant">Workspace</span>
            <select
              aria-label="Switch workspace"
              value={activeOrgId ?? ''}
              onChange={(e) => onSelectOrg(e.target.value)}
              className="bg-transparent font-title text-title-md text-on-surface truncate focus:outline-none cursor-pointer"
            >
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          </div>
        </label>

        <nav aria-label="Workspace navigation" className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant px-gutter-sm pb-gutter-xs">Workspace</span>
          <NavItem icon="auto_awesome" title="Agent workspace" subtitle="Plan and run work" active={activeDestination === 'chat'} />
          <NavItem icon="account_tree" title="Workflows" subtitle="Design ADLC agent flows" />
          <NavItem icon="view_kanban" title="Planning" />
          <NavItem icon="monitoring" title="Insights" />
        </nav>

        {destinations.length === 0 ? null : (
          <nav aria-label="Organisation navigation" className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-sm text-on-surface-variant px-gutter-sm pb-gutter-xs">Organisation</span>
            {destinations.map((d) => (
              <NavItem
                key={d.id}
                icon={DESTINATION_ICONS[d.id] ?? 'apps'}
                title={d.label}
                active={activeDestination === d.id}
                onClick={() => onSelectDestination(d.id)}
              />
            ))}
          </nav>
        )}
      </div>

      <div className="flex flex-col gap-gutter-md pt-gutter-md border-t border-outline-variant">
        <div className="px-gutter-sm py-gutter-sm rounded bg-surface-container border border-outline-variant flex flex-col gap-gutter-xs">
          <div className="flex items-center gap-gutter-xs">
            <span
              className={`w-2 h-2 rounded-full ${ready.state === 'ready' ? 'bg-success' : ready.state === 'pending' ? 'bg-warning' : 'bg-error'}`}
              aria-hidden="true"
            />
            <span className="font-label text-label-sm text-on-surface">
              {ready.state === 'ready' ? 'Workspace ready' : ready.state === 'pending' ? 'Workspace provisioning' : 'Workspace unavailable'}
            </span>
          </div>
          <span className="font-body text-body-sm text-on-surface-variant">{ready.detail}</span>
        </div>
      </div>
    </aside>
  );
}
