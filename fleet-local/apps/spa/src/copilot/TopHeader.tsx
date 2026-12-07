import { ThemeToggle } from './ThemeToggle';

interface Props {
  user: string | null;
  connected: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
  onToggleNav?: () => void;
}

export function TopHeader({ user, connected, onSignIn, onSignOut, onToggleNav }: Props) {
  return (
    <header className="sticky top-0 z-30 border-b border-outline-variant bg-surface-container-lowest px-gutter-md py-gutter-sm flex items-center justify-between gap-gutter-md">
      <div className="flex items-center gap-gutter-sm">
        <button
          type="button"
          aria-label="Toggle navigation sidebar"
          onClick={onToggleNav}
          className="lg:hidden inline-flex items-center justify-center w-8 h-8 rounded text-on-surface-variant hover:bg-surface-container-high transition-colors duration-state-change cursor-pointer"
        >
          <span className="material-symbols-outlined text-title-lg" aria-hidden="true">menu</span>
        </button>
        <div className="flex items-center gap-gutter-sm">
          <div className="w-7 h-7 rounded bg-primary-container text-on-primary-container flex items-center justify-center">
            <span className="material-symbols-outlined text-title-md" aria-hidden="true">terminal</span>
          </div>
          <span className="font-headline text-title-lg text-on-surface">Software Factory</span>
        </div>
      </div>

      <div className="hidden md:flex items-center gap-gutter-xs text-on-surface-variant">
        <span className="font-body text-body-sm">Workspace</span>
        <span className="material-symbols-outlined text-body-sm" aria-hidden="true">chevron_right</span>
        <span className="font-label text-label-lg text-on-surface">Agent workspace</span>
      </div>

      <div className="flex items-center gap-gutter-sm">
        {user ? (
          <>
            <button
              type="button"
              onClick={onSignOut}
              className="hidden sm:inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-surface-container border border-outline-variant text-on-surface hover:bg-surface-container-high transition-colors duration-state-change cursor-pointer"
            >
              <span className="material-symbols-outlined text-body-md text-primary" aria-hidden="true">account_circle</span>
              <span className="font-label text-label-sm max-w-[180px] truncate">{user}</span>
            </button>
            <div className="hidden lg:inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-surface-container-low border border-outline-variant">
              <span
                className={`w-2 h-2 rounded-full ${connected ? 'bg-success' : 'bg-warning'}`}
                aria-hidden="true"
              />
              <span className="font-mono text-mono-sm text-on-surface-variant">
                {connected ? 'Connected' : 'Offline'}
              </span>
            </div>
          </>
        ) : (
          <button
            type="button"
            onClick={onSignIn}
            className="hidden sm:inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded bg-surface-container border border-outline-variant text-on-surface hover:bg-surface-container-high transition-colors duration-state-change cursor-pointer"
          >
            <span className="material-symbols-outlined text-body-md text-primary" aria-hidden="true">account_circle</span>
            <span className="font-label text-label-sm">Sign in with Google</span>
          </button>
        )}
        <ThemeToggle />
      </div>
    </header>
  );
}
