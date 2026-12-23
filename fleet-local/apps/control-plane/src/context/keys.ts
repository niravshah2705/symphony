/**
 * The Context Inspector's vocabulary, on the reading side.
 *
 * The writer owns these names in `packages/shared/src/agent/context-keys.js`. This file is the
 * mirror the fleet BFF needs, and it exists as a separate module rather than an inline literal
 * for the reason CLAUDE.md gives for never inventing a metric name: a writer that spells a
 * dimension `cache_read` and a reader that queries `cacheRead` produce a panel that says
 * "not collected" forever, and nothing anywhere fails. `test/context-keys-parity.test.ts` reads
 * the writer's file and compares, so the drift is a red test instead of a quietly empty screen.
 */

export const CONTEXT_SCHEMA_VERSION = 1;

/** The single root-observation metadata field the panel reads. */
export const CONTEXT_METADATA_KEY = 'context';

export type ContextTable = 'session' | 'setup';

export const CONTEXT_TABLES = { SESSION: 'session', SETUP: 'setup' } as const;

/**
 * How a number was obtained. `provider` = the model reported it; `segmented` = split out of the
 * real system message the run sent; `static` = measured from the code that builds the prompt
 * before the run; `absent` = no source exists, so the value is null.
 */
export const CONTEXT_SOURCES = {
  PROVIDER: 'provider',
  SEGMENTED: 'segmented',
  STATIC: 'static',
  ABSENT: 'absent',
} as const;

export type ContextSource = (typeof CONTEXT_SOURCES)[keyof typeof CONTEXT_SOURCES];

export interface ContextCategoryDef {
  id: string;
  label: string;
  table: ContextTable;
}

/** The taxonomy, in display order, with the reference screen's labels spelled as it spells them. */
export const CONTEXT_CATEGORIES: readonly ContextCategoryDef[] = [
  { id: 'code_mode', label: 'Code Mode', table: CONTEXT_TABLES.SESSION },
  { id: 'thinking', label: 'Thinking', table: CONTEXT_TABLES.SESSION },
  { id: 'files', label: 'Files', table: CONTEXT_TABLES.SESSION },
  { id: 'messages', label: 'Messages', table: CONTEXT_TABLES.SESSION },
  { id: 'tool_catalog', label: 'Tool catalog', table: CONTEXT_TABLES.SETUP },
  { id: 'skills', label: 'Skills', table: CONTEXT_TABLES.SETUP },
  { id: 'system', label: 'System', table: CONTEXT_TABLES.SETUP },
  { id: 'agents_md', label: 'AGENTS.md (global)', table: CONTEXT_TABLES.SETUP },
  { id: 'mcp_instructions', label: 'MCP instructions', table: CONTEXT_TABLES.SETUP },
  { id: 'unattributed', label: 'Unattributed', table: CONTEXT_TABLES.SETUP },
];

/**
 * The one distinction the whole UI depends on: an uncollected number is `null`, never `0`.
 * A zero tells the operator the category is empty; a null tells them the harness never reported
 * it. Every helper below preserves that, and `contextNumber` is the single coercion that may
 * turn a value into a number.
 */
export function contextNumber(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

/** A percentage with two decimals, or null when either side is uncollected. */
export function shareOf(part: unknown, total: unknown): number | null {
  const p = contextNumber(part);
  const t = contextNumber(total);
  if (p === null || t === null || t <= 0) return null;
  return Number(((p / t) * 100).toFixed(2));
}

/**
 * A ratio the writer measured — the one figure on this screen that is not a count.
 *
 * `contextNumber` rounds because a token count is an integer, and applying that to a rate turns
 * the reference screen's `Cache hit 87.53%` into `88%` — a lossy restatement of a number that
 * arrived exact, and one the operator cannot reconcile with Langfuse's own usage row. So the rate
 * keeps two decimals here, bounded to a percentage so a stray token count handed to the wrong
 * field cannot render as "12 480%". `null` still means uncollected.
 */
export function contextRate(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(number) || number < 0 || number > 100) return null;
  return Number(number.toFixed(2));
}
