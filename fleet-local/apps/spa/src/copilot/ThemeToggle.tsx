import { useCallback, useEffect, useState } from 'react';

// The theme is a class, not a media query: the design ships both palettes and a
// header toggle, and a click must outrank the OS preference. `dark` is the
// default because that is the approved Cobalt Dark source design.
// index.html applies the stored choice before the first paint (so no tab
// flashes light, and the tabs with no toggle still get their palette), so the
// class on <html> is the state this reads — localStorage is only its carrier.
const KEY = 'fleet-theme';
export type Theme = 'light' | 'dark';

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() =>
    typeof window !== 'undefined' && document.documentElement.classList.contains('dark') ? 'dark' : 'light',
  );

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    window.localStorage.setItem(KEY, theme);
  }, [theme]);

  const toggle = useCallback(() => setTheme((t) => (t === 'dark' ? 'light' : 'dark')), []);
  return { theme, toggle };
}

export function ThemeToggle() {
  const { theme, toggle } = useTheme();
  return (
    <button
      type="button"
      aria-label="Theme settings"
      onClick={toggle}
      className="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-container border border-outline-variant text-on-surface hover:border-cobalt-accent transition-colors duration-state-change cursor-pointer"
    >
      <span className="material-symbols-outlined text-title-md" aria-hidden="true">
        {theme === 'dark' ? 'dark_mode' : 'light_mode'}
      </span>
    </button>
  );
}
