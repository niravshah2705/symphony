import { useCallback, useEffect, useState } from 'react';

// The theme is a class, not a media query: the design ships both palettes and a
// header toggle, and a click must outrank the OS preference. `dark` is the
// default because that is the approved Cobalt Dark source design.
const KEY = 'fleet-theme';
export type Theme = 'light' | 'dark';

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    const stored = typeof window !== 'undefined' ? window.localStorage.getItem(KEY) : null;
    return stored === 'light' ? 'light' : 'dark';
  });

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
      className="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-container border border-outline-variant text-on-surface hover:border-cobalt-accent transition-colors duration-100 cursor-pointer"
    >
      <span className="material-symbols-outlined text-title-md" aria-hidden="true">
        {theme === 'dark' ? 'dark_mode' : 'light_mode'}
      </span>
    </button>
  );
}
