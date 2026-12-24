'use strict';

/**
 * The Context Inspector's vocabulary — owned here, imported by the writer (the
 * harness trace path) and the readers (fleet BFF, the panel).
 *
 * CLAUDE.md states the rule for Prometheus metrics — *"never invent one in a panel or a
 * rule"* — and the same hazard exists for trace metadata keys: a writer that spells a
 * field `cache_read` and a reader that queries `cacheRead` produce a panel that shows
 * "not collected" forever, and nothing fails. One module, both sides.
 *
 * Three things are pinned here:
 *
 *   1. the category ids and their display labels, mirrored from the reference screen
 *      (Session table: Code Mode / Thinking / Files / Messages; Setup & rules: Tool
 *      catalog / Skills / System / AGENTS.md (global) / MCP instructions / Unattributed);
 *   2. the metadata shape written on the root observation (`context` → version,
 *      categories, turns, truncated);
 *   3. the one distinction the whole UI depends on: **an uncollected number is `null`,
 *      never `0`**. A zero tells the operator the category is empty; a null tells them
 *      the harness never reported it. Every helper below preserves that.
 */

/** Schema tag on the root block, so a reader can tell a v1 report from a later shape. */
const CONTEXT_SCHEMA_VERSION = 1;

/** The single metadata field the panel reads on a root observation. */
const CONTEXT_METADATA_KEY = 'context';

/** Where a tile belongs in the reference layout. */
const CONTEXT_TABLES = Object.freeze({
  SESSION: 'session',
  SETUP: 'setup',
});

/**
 * How a number was obtained. `provider` means the model reported it; `segmented` means
 * it was split out of the real system message the run sent; `static` means it was
 * measured from the code that builds the prompt before the run; `absent` means no source
 * exists (and the value is null).
 */
const CONTEXT_SOURCES = Object.freeze({
  PROVIDER: 'provider',
  SEGMENTED: 'segmented',
  STATIC: 'static',
  ABSENT: 'absent',
});

/**
 * The taxonomy, in display order. `id` is the stable wire value; `label` is what the
 * screen shows, spelled as the reference screen spells it.
 *
 * The labels come from the reference; the DEFINITIONS come from this runtime, and are
 * stated here so nobody quietly redefines a word the UI already promises:
 *
 *   code_mode   — tool RESULTS and tool-call scaffolding (execute/write/edit/task), i.e.
 *                 what the agent's own work put into the window.
 *   files       — results of the read-side filesystem tools (read_file, ls, glob, grep).
 *   thinking    — reasoning blocks echoed back into the next prompt, plus reported reasoning
 *                 output tokens.
 *   messages    — the human turns and the assistant's visible replies.
 *   tool_catalog— the serialized tool catalog the model is given: name + description + schema.
 *   skills      — the skill disclosure actually injected (name + description + path), NOT
 *                 the SKILL.md files on disk.
 *   system      — the rest of the leading system message.
 *   agents_md   — no source exists in this runtime yet; always null (see the plan, step 9).
 *   mcp_instructions — likewise: MCP tools are loaded, no instruction block is injected.
 *   unattributed— the provider total minus everything attributable above.
 */
const CONTEXT_CATEGORIES = Object.freeze(
  [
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
  ].map((category) => Object.freeze(category))
);

/** id → definition, for readers that only have the id. */
const CONTEXT_CATEGORY_BY_ID = Object.freeze(
  CONTEXT_CATEGORIES.reduce((acc, category) => Object.assign(acc, { [category.id]: category }), {})
);

/** Field names inside one `categories[]` entry. */
const CONTEXT_CATEGORY_FIELDS = Object.freeze(['id', 'label', 'table', 'tokens', 'share', 'source']);

/** Field names inside one `turns[]` entry. Nulls are meaningful (see above). */
const CONTEXT_TURN_FIELDS = Object.freeze([
  'ordinal', 'addedTokens', 'totalTokens', 'cacheReadTokens', 'cacheCreationTokens', 'outputTokens', 'reasoningTokens',
]);

/**
 * Markers that partition the leading system message. These are strings the harnesses
 * actually inject: `## Developer tools` is a section of `buildWorkflowPrompt`
 * (workflows/coding.workflow.js), `## Skills System` is deepagents' SKILLS_SYSTEM_PROMPT.
 *
 * A marker opens a section that runs to the NEXT section boundary of any kind — see
 * `segmentSystemMessage` — because a workflow prompt holds several headings after the ones
 * we recognise, and treating the whole tail as "tool catalog" would be a confident lie.
 * Text before the first recognised marker is `system`.
 *
 * Deliberately absent: `<workflow_pattern>`, which `applyWorkflowPattern` prepends to the
 * USER prompt rather than the system message, and `<memory_context>`, which memory-middleware
 * injects into the prompt too (standing instructions, so it belongs with `system` — and the
 * memory feature is off by default in every deployment today).
 */
const CONTEXT_SEGMENT_MARKERS = Object.freeze([
  { id: 'tool_catalog', marker: '## Developer tools' },
  { id: 'skills', marker: '## Skills System' },
]);

/** A section boundary that is not itself a category: any markdown heading. */
const CONTEXT_SECTION_HEADING = /^#{2,4} \S/m;

/**
 * What one model call is called on the trace.
 *
 * The panel reads turns from the root `context` block, but the generations exist for everyone
 * who reads the trace in Langfuse itself and for Phase C's fallback path — so the name has to
 * say which turn it is, in a form a reader can sort. The prefix is also the only way a reader
 * tells a per-turn generation from the aggregate `llm` child that a run with no per-turn
 * report still emits (see `langfuse.js`).
 */
const TURN_GENERATION_PREFIX = 'llm #';

function turnGenerationName(ordinal) {
  const index = Number.isFinite(ordinal) && ordinal >= 1 ? Math.round(ordinal) : 0;
  return `${TURN_GENERATION_PREFIX}${index}`;
}

/** Is this observation name a per-turn generation? */
function isTurnGenerationName(name) {
  return String(name || '').startsWith(TURN_GENERATION_PREFIX);
}

/**
 * Langfuse `usageDetails` key ← the contract's normalized usage field.
 *
 * The aggregate generation and every per-turn one must spell these identically, or one trace
 * reports the same dimension under two names and the reader picks the wrong half. Owned here
 * for the same reason the category ids are: `dispatch.js` used to be the only writer and had
 * the table to itself.
 */
const USAGE_DETAIL_KEYS = Object.freeze([
  ['input', 'inputTokens'],
  ['output', 'outputTokens'],
  ['total', 'totalTokens'],
  ['cache_read_input_tokens', 'cachedInputTokens'],
  ['cache_creation_input_tokens', 'cacheCreationInputTokens'],
  ['reasoning', 'reasoningOutputTokens'],
]);

/**
 * The usage object in Langfuse's vocabulary, with unreported dimensions ABSENT.
 *
 * A zero is a booked zero: Langfuse would read `cache_read_input_tokens: 0` as "this provider
 * reported no cache reuse", which is a claim about the model, not about our instrumentation.
 */
function usageDetailsOf(usage) {
  const details = {};
  if (!usage || typeof usage !== 'object') return details;
  for (const [key, field] of USAGE_DETAIL_KEYS) {
    const value = contextNumber(usage[field]);
    if (value !== null) details[key] = value;
  }
  return details;
}

/** A number that survived the round trip, or null. Never coerced to 0. */
function contextNumber(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/**
 * Every category, in display order, with `tokens: null` where nothing was measured.
 * Emitting the full set is what lets the panel render "not collected" instead of
 * silently dropping a tile and making the treemap sum to a smaller whole.
 */
function emptyContextCategories() {
  return CONTEXT_CATEGORIES.map((category) => ({
    id: category.id,
    label: category.label,
    table: category.table,
    tokens: null,
    share: null,
    source: CONTEXT_SOURCES.ABSENT,
  }));
}

module.exports = {
  CONTEXT_SCHEMA_VERSION,
  CONTEXT_METADATA_KEY,
  CONTEXT_TABLES,
  CONTEXT_SOURCES,
  CONTEXT_CATEGORIES,
  CONTEXT_CATEGORY_BY_ID,
  CONTEXT_CATEGORY_FIELDS,
  CONTEXT_TURN_FIELDS,
  CONTEXT_SEGMENT_MARKERS,
  CONTEXT_SECTION_HEADING,
  TURN_GENERATION_PREFIX,
  turnGenerationName,
  isTurnGenerationName,
  USAGE_DETAIL_KEYS,
  usageDetailsOf,
  contextNumber,
  emptyContextCategories,
};
