/**
 * The category taxonomy and its colour, on the rendering side.
 *
 * Two mirrors live here, both deliberately hand-written: the SPA does not depend on
 * `@fleet-local/shared`, and it must not import a control-plane module either (that bundle is a
 * server). `test/palette.test.ts` therefore reads `apps/control-plane/src/context/keys.ts` and
 * fails if the ids, labels or table split drift — the same reason `api.ts` mirrors the route path
 * and a contract test compares the two. Without that test the drift is invisible: a writer that
 * renames `tool_catalog` to `tools` leaves the panel showing a tile with no colour and no label.
 *
 * The labels are the reference screen's words, verbatim, including `AGENTS.md (global)`.
 */

export type ContextTableKey = 'session' | 'setup';

export interface CategoryMeta {
  id: string;
  label: string;
  table: ContextTableKey;
  /** The Tailwind-theme colour token this category is drawn with. */
  token: string;
}

/**
 * Display order, top of the treemap and the tables down.
 *
 * The colours are hues, not a ramp: eleven categories in a 340px rail cannot be a blue→green
 * gradient and stay distinguishable, and a ramp would imply an ordering the taxonomy does not have
 * (a `Files` tile is not "more" than a `Skills` tile). Each hue is re-derived per mode the way the
 * status colours in `theme/tokens.css` are — hue held, lightness and chroma moved — because a
 * mid-tone that reads on #faf8ff measures under 2:1 on #11131c.
 */
export const CATEGORIES: readonly CategoryMeta[] = [
  { id: 'code_mode', label: 'Code Mode', table: 'session', token: '--color-ctx-code-mode' },
  { id: 'thinking', label: 'Thinking', table: 'session', token: '--color-ctx-thinking' },
  { id: 'files', label: 'Files', table: 'session', token: '--color-ctx-files' },
  { id: 'messages', label: 'Messages', table: 'session', token: '--color-ctx-messages' },
  { id: 'tool_catalog', label: 'Tool catalog', table: 'setup', token: '--color-ctx-tool-catalog' },
  { id: 'skills', label: 'Skills', table: 'setup', token: '--color-ctx-skills' },
  { id: 'system', label: 'System', table: 'setup', token: '--color-ctx-system' },
  { id: 'agents_md', label: 'AGENTS.md (global)', table: 'setup', token: '--color-ctx-agents-md' },
  { id: 'mcp_instructions', label: 'MCP instructions', table: 'setup', token: '--color-ctx-mcp' },
  { id: 'unattributed', label: 'Unattributed', table: 'setup', token: '--color-ctx-unattributed' },
];

/** Anything the writer adds that this mirror has not caught up with. Neutral, never a new hue. */
export const NEUTRAL_TOKEN = '--color-ctx-neutral';

const BY_ID = new Map(CATEGORIES.map((c) => [c.id, c]));

export function categoryMeta(id: string): CategoryMeta | undefined {
  return BY_ID.get(id);
}

/**
 * The fill for a tile or a swatch, as an inline style value.
 *
 * A token name rather than a class, because Tailwind v4 can only generate a utility it can see in
 * a source file: a class assembled from a payload string at render time is never in the scan and
 * silently styles nothing. `color-mix` over `transparent` keeps the hue in the token (so dark mode
 * re-derives it in one place) while the tile stays a tint that `--color-on-surface` reads on.
 */
export function fillFor(id: string, percent = 22): string {
  return `color-mix(in srgb, var(${tokenFor(id)}) ${percent}%, transparent)`;
}

export function tokenFor(id: string): string {
  return BY_ID.get(id)?.token ?? NEUTRAL_TOKEN;
}

/** A payload id may be anything; the label falls back to the id rather than to a blank cell. */
export function labelFor(id: string, fallback?: string): string {
  return fallback || BY_ID.get(id)?.label || id;
}

export function tableFor(id: string): ContextTableKey {
  return BY_ID.get(id)?.table ?? 'setup';
}

/** How a token figure was obtained — the words that qualify a number, never a colour alone. */
export const SOURCE_LABELS: Record<string, string> = {
  provider: 'reported by the model',
  segmented: 'split from the system message the run sent',
  static: 'estimated from the prompt builder',
  absent: 'no source exists in this runtime',
};

export function sourceLabel(source: string | undefined): string {
  if (!source) return '';
  return SOURCE_LABELS[source] ?? source;
}
