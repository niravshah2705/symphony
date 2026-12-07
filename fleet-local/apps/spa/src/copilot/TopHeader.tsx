import { ThemeToggle } from './ThemeToggle';
import { btnQuiet } from './ui/controls';

interface Props {
  user: string | null;
  connected: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
  onToggleNav?: () => void;
}

// The chrome plane: one 56px bar, a hairline under it, and nothing filled in
// it — the only filled control on the screen is the composer's Send.
export function TopHeader({ user, connected, onSignIn, onSignOut, onToggleNav }: Props) {
  return (
    <header className="sticky top-0 z-30 h-14 shrink-0 border-b border-outline-variant bg-surface-container-low px-gutter-md flex items-center justify-between gap-gutter-md">
      <div className="flex items-center gap-gutter-sm min-w-0">
        <button
          type="button"
          aria-label="Open navigation"
          onClick={onToggleNav}
          className="lg:hidden inline-flex items-center justify-center w-8 h-8 rounded-sm text-on-surface-variant hover:bg-surface-container-high active:bg-surface-container-highest transition-colors duration-micro cursor-pointer"
        >
          <span className="material-symbols-outlined text-title-lg" aria-hidden="true">menu</span>
        </button>
        <div className="flex items-center gap-gutter-sm min-w-0">
          <div className="w-7 h-7 shrink-0 rounded-sm bg-primary-container text-on-primary-container flex items-center justify-center">
            <span className="material-symbols-outlined text-title-md" aria-hidden="true">terminal</span>
          </div>
          <span className="font-headline text-title-lg text-on-surface truncate">Software Factory</span>
        </div>
      </div>

      {/* No breadcrumb here: the sub-header one row below already names the
          project, and the rail marks the current view. */}

      <div className="flex items-center gap-gutter-sm">
        {/* Readiness is a word and a glyph, not a coloured dot: the dot said
            "green" and left the meaning to be guessed. */}
        <span className="hidden lg:inline-flex items-center gap-gutter-xs font-label text-label-sm text-on-surface-variant">
          <span className="material-symbols-outlined text-body-sm" aria-hidden="true">
            {connected ? 'cloud_done' : 'cloud_off'}
          </span>
          {connected ? 'Connected' : 'Offline'}
        </span>
        {user ? (
          <button type="button" onClick={onSignOut} title="Sign out" aria-label="Sign out" className={`${btnQuiet} max-w-64`}>
            <span className="material-symbols-outlined text-body-md" aria-hidden="true">account_circle</span>
            <span className="hidden sm:block truncate">{user}</span>
          </button>
        ) : (
          <button type="button" onClick={onSignIn} className={`${btnQuiet} whitespace-nowrap`}>
            <span className="material-symbols-outlined text-body-md" aria-hidden="true">account_circle</span>
            Sign in with Google
          </button>
        )}
        <ThemeToggle />
      </div>
    </header>
  );
}
