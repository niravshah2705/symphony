// Presentational placeholder for the ADLC delivery gate, per the approved plan:
// the design's 6-stage waterfall markup with the stage data fixed. When a real
// gate feed exists, this component takes props instead of the constant below.
const STAGES = [
  { n: 1, name: 'Requirements', state: 'done' as const },
  { n: 2, name: 'System Design', state: 'done' as const },
  {
    n: 3,
    name: 'Implementation',
    state: 'active' as const,
    detail: 'Patching LiteLLM topic guardrail whitelist & running pod regression tests.',
    gate: 'Gate: Unit + Pod check',
    tasks: '2/3 tasks',
  },
  { n: 4, name: 'Testing & QA', state: 'next' as const },
  { n: 5, name: 'Deployment', state: 'queued' as const },
  { n: 6, name: 'Maintenance', state: 'queued' as const },
];

export function WaterfallCard() {
  return (
    <article className="rounded-md bg-surface-container-lowest dark:bg-surface-container border border-outline-variant p-gutter-md flex flex-col gap-gutter-md">
      <header className="flex items-start justify-between gap-gutter-sm">
        <div className="flex flex-col gap-gutter-xs">
          <h2 className="font-headline text-title-lg text-on-surface">6-Stage Waterfall</h2>
          <p className="font-body text-body-sm text-on-surface-variant">Current ADLC delivery gate</p>
        </div>
        <span className="px-gutter-sm py-0.5 rounded bg-surface-container dark:bg-primary-container/30 border border-cobalt-accent/40 font-mono text-mono-sm text-primary">
          Stage 3/6
        </span>
      </header>

      <div className="flex flex-col gap-gutter-xs">
        <div className="flex items-center justify-between font-mono text-mono-sm text-on-surface-variant">
          <span>Overall progress</span>
          <span className="tabular-nums text-on-surface">50%</span>
        </div>
        <div className="w-full h-2 rounded-full bg-surface-container-highest overflow-hidden">
          <div className="w-1/2 h-full rounded-full bg-cobalt-accent" />
        </div>
      </div>

      <ol className="flex flex-col gap-gutter-sm">
        {STAGES.map((s) => {
          if (s.state === 'done') {
            return (
              <li key={s.n} className="flex items-center justify-between gap-gutter-sm px-gutter-sm py-gutter-xs rounded bg-surface-container-low">
                <div className="flex items-center gap-gutter-sm">
                  <span className="material-symbols-outlined text-body-md text-success" aria-hidden="true">check_circle</span>
                  <span className="font-label text-label-lg text-on-surface">{s.n}. {s.name}</span>
                </div>
                <span className="font-mono text-mono-sm text-success">Done</span>
              </li>
            );
          }
          if (s.state === 'active') {
            return (
              <li key={s.n} className="flex flex-col gap-gutter-xs px-gutter-sm py-gutter-sm rounded bg-surface-container dark:bg-primary-container/25 border border-cobalt-accent/50">
                <div className="flex items-center justify-between gap-gutter-sm">
                  <div className="flex items-center gap-gutter-sm">
                    <span className="material-symbols-outlined text-body-md text-primary" aria-hidden="true">play_circle</span>
                    <span className="font-title text-title-md text-on-surface">{s.n}. {s.name}</span>
                  </div>
                  <span className="font-mono text-mono-sm text-primary">Active</span>
                </div>
                <p className="font-body text-body-sm text-on-surface-variant">{s.detail}</p>
                <div className="flex items-center justify-between pt-gutter-xs border-t border-cobalt-accent/25 font-mono text-mono-sm text-on-surface-variant">
                  <span>{s.gate}</span>
                  <span className="text-info tabular-nums">{s.tasks}</span>
                </div>
              </li>
            );
          }
          return (
            <li key={s.n} className="flex items-center justify-between gap-gutter-sm px-gutter-sm py-gutter-xs rounded bg-surface-container-low text-on-surface-variant">
              <div className="flex items-center gap-gutter-sm">
                <span className="material-symbols-outlined text-body-md" aria-hidden="true">radio_button_unchecked</span>
                <span className="font-label text-label-lg">{s.n}. {s.name}</span>
              </div>
              <span className="font-mono text-mono-sm">{s.state === 'next' ? 'Next' : 'Queued'}</span>
            </li>
          );
        })}
      </ol>

      <footer className="pt-gutter-xs">
        <button
          type="button"
          disabled
          title="Delivery gates are not wired yet"
          className="w-full inline-flex items-center justify-center gap-gutter-xs px-gutter-md py-gutter-sm rounded bg-primary-container text-on-primary-container opacity-60 cursor-not-allowed"
        >
          <span className="font-label text-label-lg">Advance to Testing &amp; QA</span>
        </button>
      </footer>
    </article>
  );
}
