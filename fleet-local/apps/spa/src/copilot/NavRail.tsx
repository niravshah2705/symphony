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

const rowClass = 'w-full min-h-8 flex items-start gap-gutter-sm px-gutter-sm py-gutter-xs rounded-sm text-left';

const quietRow =
  'text-on-surface-variant hover:bg-surface-container hover:text-on-surface active:bg-surface-container-high ' +
  'transition-colors duration-micro motion-reduce:transition-none cursor-pointer';

const READY_LABEL: Record<WorkspaceReady['state'], string> = {
  ready: 'Workspace ready',
  pending: 'Workspace provisioning',
  blocked: 'Workspace unavailable',
};

const READY_ICON: Record<WorkspaceReady['state'], string> = {
  ready: 'check_circle',
  pending: 'hourglass_top',
  blocked: 'do_not_disturb_on',
};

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
  // The active row is an edge rule plus ink, not a bordered card: a box inside
  // a panel inside the shell is how the rail ended up wearing three borders.
  const tone = active
    ? 'bg-surface-container border-l-2 border-cobalt-accent text-on-surface'
    : onClick
      ? quietRow
      : 'text-on-surface-variant';
  const body = (
    <>
      <span className={`material-symbols-outlined text-title-md ${subtitle ? 'mt-gutter-2xs' : ''}`} aria-hidden="true">{icon}</span>
      <span className="flex flex-col min-w-0">
        <span className={active ? 'font-title text-title-md' : 'font-label text-label-lg'}>{title}</span>
        {subtitle ? <span className="font-body text-body-sm text-on-surface-variant">{subtitle}</span> : null}
      </span>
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
    <button type="button" onClick={onClick} className={`${rowClass} ${tone}`}>
      {body}
    </button>
  );
}

function GroupLabel({ children }: { children: string }) {
  return <span className="px-gutter-sm pb-gutter-xs font-label text-label-sm text-on-surface-variant">{children}</span>;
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
      className={`${open ? 'fixed inset-y-0 left-0 z-50 w-64 flex' : 'hidden'} lg:relative lg:z-auto lg:w-auto lg:flex flex-col justify-between border-r border-outline-variant bg-surface-container-low p-gutter-md`}
    >
      <div className="flex flex-col gap-gutter-lg min-h-0 overflow-y-auto">
        {/* No decorative chevron: the native select already draws one, and two
            arrows on one control read as two controls. */}
        <div className="flex items-center gap-gutter-sm pb-gutter-md border-b border-outline-variant">
          <div className="w-8 h-8 shrink-0 rounded-sm bg-primary-container text-on-primary-container flex items-center justify-center">
            <span className="font-headline text-title-md">{orgName.slice(0, 1).toUpperCase() || 'W'}</span>
          </div>
          <label className="flex flex-col min-w-0 gap-gutter-2xs">
            <span className="font-label text-label-sm text-on-surface-variant">Workspace</span>
            <select
              aria-label="Switch workspace"
              value={activeOrgId ?? ''}
              onChange={(e) => onSelectOrg(e.target.value)}
              className="h-6 bg-transparent border-b border-outline font-title text-title-md text-on-surface truncate cursor-pointer"
            >
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          </label>
        </div>

        <nav aria-label="Workspace navigation" className="flex flex-col gap-gutter-xs">
          <GroupLabel>Workspace</GroupLabel>
          <NavItem icon="auto_awesome" title="Agent workspace" subtitle="Plan and run work" active={activeDestination === 'chat'} />
          <NavItem icon="account_tree" title="Workflows" subtitle="Design ADLC agent flows" />
          <NavItem icon="view_kanban" title="Planning" />
          <NavItem icon="monitoring" title="Insights" />
        </nav>

        {destinations.length === 0 ? null : (
          <nav aria-label="Organisation navigation" className="flex flex-col gap-gutter-xs">
            <GroupLabel>Organisation</GroupLabel>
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

      <div className="flex flex-col gap-gutter-xs pt-gutter-md mt-gutter-md border-t border-outline-variant">
        <div className="flex items-start gap-gutter-xs px-gutter-sm">
          <span
            className={`material-symbols-outlined text-body-md ${ready.state === 'ready' ? 'text-success' : ready.state === 'pending' ? 'text-warning' : 'text-error'}`}
            aria-hidden="true"
          >
            {READY_ICON[ready.state]}
          </span>
          <span className="font-label text-label-lg text-on-surface">{READY_LABEL[ready.state]}</span>
        </div>
        <span className="px-gutter-sm font-body text-body-sm text-on-surface-variant">{ready.detail}</span>
      </div>
    </aside>
  );
}
