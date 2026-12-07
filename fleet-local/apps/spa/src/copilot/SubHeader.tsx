interface Props {
  projectName: string;
  workflowVisible: boolean;
  onToggleWorkflow: () => void;
}

export function SubHeader({ projectName, workflowVisible, onToggleWorkflow }: Props) {
  return (
    <div className="border-b border-outline-variant px-gutter-lg py-gutter-sm flex flex-wrap items-center justify-between gap-gutter-sm bg-surface-container-low/50">
      <div className="flex items-center gap-gutter-xs text-on-surface-variant min-w-0">
        <span className="font-body text-body-sm">Workspace</span>
        <span className="material-symbols-outlined text-body-sm" aria-hidden="true">chevron_right</span>
        <span className="font-title text-title-md text-on-surface truncate">{projectName}</span>
        <span className="ml-gutter-sm inline-flex items-center px-gutter-sm py-0.5 rounded bg-surface-container-high border border-outline-variant">
          <span className="font-mono text-mono-sm text-primary dark:text-info">LiteLLM topic governance</span>
        </span>
      </div>

      <div className="flex items-center gap-gutter-sm">
        <span className="inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-success-container text-on-success-container">
          <span className="w-1.5 h-1.5 rounded-full bg-success" aria-hidden="true" />
          <span className="font-label text-label-sm">Reviewed docs only</span>
        </span>
        <button
          type="button"
          onClick={onToggleWorkflow}
          aria-pressed={workflowVisible}
          className="inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-surface-container border border-outline-variant text-on-surface hover:border-cobalt-accent transition-colors duration-state-change cursor-pointer"
        >
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">schema</span>
          <span className="font-label text-label-sm">{workflowVisible ? 'Hide workflow' : 'Show workflow'}</span>
        </button>
      </div>
    </div>
  );
}
