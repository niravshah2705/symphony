'use strict';

/**
 * Context attribution — turn a finished run into the numbers the Context Inspector draws.
 *
 * The reference screen asserts one thing visually that a table cannot get away with: the
 * treemap tiles must sum to the header total. So the split is not a set of independent
 * estimates; it is a **partition of the provider-reported input tokens**, and this module
 * is where that constraint is enforced (`apportion` is the last thing that runs on every
 * number in `categories[]`).
 *
 * Two halves, and they are honest for different reasons:
 *
 *   1. **Segmenting the real message list** (`segmentSystemMessage`, `classifyMessage`).
 *      A LangGraph run returns its full history, so the system message the model actually
 *      received, every tool result and every assistant turn are observable after the fact.
 *      This half is measured, not guessed.
 *   2. **Measuring the static setup before the run** (`measureStaticContext`). Serialized
 *      tool schemas, the workflow's own prompt, the skill list. Needed because the model's
 *      `input_tokens` is a single number: it cannot tell you which part of it is the tool
 *      catalog. Where segmentation and static measurement overlap, segmentation wins.
 *
 * What is deliberately NOT here: any file content, tool argument, or credential. Char
 * counts and category ids only, because these numbers are written onto a trace that leaves
 * the process (CLAUDE.md §3). `packages/shared/src/agent/context-keys.js` owns every key
 * name and category id used below.
 *
 * One estimator: `estimateTokensForLength` in lmstudio-context.js, with
 * `CONFIG.CONTEXT_BUDGET.charsPerToken`. There is no real tokenizer in this repo
 * (`js-tiktoken` is an undeclared transitive with no bundled ranks), so every derived
 * figure is an estimate and the report says so — a screen that prints a percentage cannot
 * afford three different char/token conventions disagreeing about it.
 */

const { CONFIG } = require('../config');
const { estimateTokensForLength, contentToText } = require('./lmstudio-context');
const {
  CONTEXT_SCHEMA_VERSION,
  CONTEXT_SOURCES,
  CONTEXT_SEGMENT_MARKERS,
  CONTEXT_SECTION_HEADING,
  emptyContextCategories,
  contextNumber,
} = require('./context-keys');

/** Tool names whose RESULTS are file reads rather than code execution. */
const FILE_READING_TOOLS = new Set([
  'read_file', 'ls', 'glob', 'grep', 'read', 'list_files', 'search_files',
]);

/** Deepagents' filesystem write/edit tools — "code mode" in the reference taxonomy. */
const CODE_MODE_TOOLS = new Set([
  'write_file', 'edit_file', 'apply_patch', 'execute', 'bash', 'shell', 'task', 'create_file',
]);

function chars(value) {
  if (typeof value === 'string') return value.length;
  const text = contentToText(value);
  return typeof text === 'string' ? text.length : 0;
}

function tokens(charCount) {
  return estimateTokensForLength(charCount);
}

/**
 * Split the leading system message into categories, on the boundaries the prompt really
 * has.
 *
 * A recognised marker opens a category; the next markdown heading of any kind closes it,
 * because a workflow prompt keeps several sections after the ones we name and letting
 * `## Developer tools` run to the end of the message would charge the whole tail to the tool
 * catalog. Everything else is `system`.
 *
 * @returns {{ segments: Array<{id, charCount}>, totalChars: number }} segments in message
 *          order, adjacent same-id segments merged.
 */
function segmentSystemMessage(text) {
  const content = typeof text === 'string' ? text : contentToText(text);
  if (!content) return { segments: [], totalChars: 0 };

  const markerPositions = new Map();
  for (const { id, marker } of CONTEXT_SEGMENT_MARKERS) {
    const index = content.indexOf(marker);
    if (index >= 0) markerPositions.set(index, id);
  }
  const headings = new RegExp(CONTEXT_SECTION_HEADING.source, 'gm');
  const boundaries = new Set(markerPositions.keys());
  for (const match of content.matchAll(headings)) {
    boundaries.add(match.index || 0);
  }

  const ordered = [...boundaries].sort((a, b) => a - b);
  const segments = [];
  const push = (id, charCount) => {
    if (!(charCount > 0)) return;
    const last = segments[segments.length - 1];
    if (last && last.id === id) last.charCount += charCount;
    else segments.push({ id, charCount });
  };
  const lead = ordered.length ? ordered[0] : content.length;
  push('system', lead);
  for (let i = 0; i < ordered.length; i += 1) {
    const start = ordered[i];
    const end = i + 1 < ordered.length ? ordered[i + 1] : content.length;
    push(markerPositions.get(start) || 'system', end - start);
  }
  return { segments, totalChars: content.length };
}

/** LangChain's message type, or the plain-object role, whichever this message carries. */
function messageType(message) {
  if (typeof message !== 'object' || !message) return '';
  if (typeof message._getType === 'function') {
    try {
      return String(message._getType());
    } catch (_) {
      return '';
    }
  }
  return String(message.role || message.type || '');
}

/** Which category one non-system message's content belongs to. */
function classifyMessage(message) {
  const type = messageType(message);
  if (type === 'system') return 'system';
  if (type === 'tool') {
    const name = String((message && (message.name || message.tool)) || '').toLowerCase();
    if (FILE_READING_TOOLS.has(name)) return 'files';
    if (CODE_MODE_TOOLS.has(name)) return 'code_mode';
    // An unrecognised tool result is still agent scaffolding, not a file read or a user
    // turn. Bucketing it with code mode keeps the partition complete; the raw tool name
    // count is what `Raw` shows for anyone who wants to refine it.
    return 'code_mode';
  }
  if (type === 'human' || type === 'user') return 'messages';
  if (type === 'ai' || type === 'assistant') {
    // A reasoning block echoed back into the next prompt is thinking; the visible reply
    // is conversation. Both are counted, separately, from the same message.
    const kwargs = (message && message.additional_kwargs) || {};
    const reasoning = kwargs.reasoning_content || kwargs.reasoning || '';
    return reasoning && !contentToText(message.content) ? 'thinking' : 'messages';
  }
  return 'unattributed';
}

function thinkingChars(message) {
  const blocks = typeof message === 'object' && message && Array.isArray(message.content) ? message.content : [];
  let total = 0;
  for (const block of blocks) {
    if (block && (block.type === 'thinking' || block.type === 'reasoning')) total += chars(block.text || block.thinking || '');
  }
  const kwargs = (message && message.additional_kwargs) || {};
  return total + chars(kwargs.reasoning_content || kwargs.reasoning || '');
}

/**
 * Character weights per category for the message list, system message included.
 *
 * `counts` describes the list itself — how many turns of each kind, which tools answered —
 * because `Raw` has to show something that explains the tiles, and the tool names are the
 * only part of a run's composition this module learns rather than infers.
 *
 * @param {Array} messages the run's message list, in order
 * @returns {{ weights: Record<string, number>, counts: object }}
 */
function measureMessageList(messages) {
  const weights = {};
  const counts = { messages: 0, toolMessages: 0, aiMessages: 0, systemMessages: 0, toolNames: [] };
  const add = (id, value) => { weights[id] = (weights[id] || 0) + value; };
  for (const message of Array.isArray(messages) ? messages : []) {
    const type = messageType(message);
    const id = classifyMessage(message);
    if (id === 'system') {
      counts.systemMessages += 1;
      // The system message is partitioned by marker, not lumped together.
      for (const segment of segmentSystemMessage(message.content).segments) add(segment.id, segment.charCount);
      continue;
    }
    let body = chars(message && message.content);
    if (type === 'tool') {
      counts.toolMessages += 1;
      if (message && message.name) counts.toolNames.push(String(message.name));
    } else if (type === 'ai' || type === 'assistant') {
      counts.aiMessages += 1;
      // Reasoning is its own tile even inside a message that also has a visible reply: the
      // block rides in the next prompt separately from the text an operator reads. It is
      // subtracted from the body because `content` carries the block, and a character may
      // only be charged to one tile.
      const thought = thinkingChars(message);
      if (thought) {
        add('thinking', thought);
        body = Math.max(0, body - thought);
      }
    } else if (type === 'human' || type === 'user') {
      counts.messages += 1;
    }
    add(id, body);
  }
  counts.toolNames = [...new Set(counts.toolNames)].sort();
  return { weights, counts };
}

/**
 * Hand the provider's token total out across the categories we can measure.
 *
 * Text that is in the message list is charged what the estimator says it costs, and the gap
 * between that and the provider's number becomes `unattributed` rather than being smeared
 * proportionally over the known tiles. That is the whole reason the reference screen has an
 * Unattributed tile: a run's window contains scaffolding this process cannot see (the SDK's
 * own preamble, tool-call JSON that never lands in `content`, a tokenizer denser than
 * 3 chars/token on prose), and a split that reports it as a bigger System tile is reporting a
 * measurement that was never taken.
 *
 * The one regime where scaling IS correct is overshoot: if the estimate exceeds the provider
 * total, a treemap whose slices exceed 100% cannot be drawn, so every tile is reduced by the
 * same factor and the residual is zero.
 *
 * Either way `Σcategories ≡ total` exactly, integers only — the constraint the treemap
 * visually asserts.
 *
 * @param {number|null} total the provider-reported input tokens of the turn being split
 * @param {Record<string, number>} weights char counts per category id
 * @param {Record<string, string>} [origins] how each weight was measured (segmented/static)
 * @returns {{ slices: Array<{ id, tokens, share, source }>, unattributedTokens: number|null }}
 */
function apportion(total, weights, origins = {}) {
  const target = contextNumber(total);
  if (target === null) {
    // No provider number means no partition. Report nothing rather than reporting an
    // estimate as if it summed to a real total.
    return { slices: [], unattributedTokens: null };
  }
  const entries = Object.entries(weights || {})
    .filter(([id, value]) => id !== 'unattributed' && Number.isFinite(value) && value > 0);
  const measured = entries.reduce((acc, [, value]) => acc + tokens(value), 0);
  const knownUnattributed = contextNumber(weights && weights.unattributed) || 0;
  const assigned = Math.min(measured, target);
  const scale = measured > assigned ? assigned / measured : 1;
  const shares = entries.map(([id, value]) => {
    const exact = tokens(value) * scale;
    return { id, exact, tokens: Math.floor(exact), source: origins[id] || CONTEXT_SOURCES.SEGMENTED };
  });
  // Only the rounding remainder is up for grabs here; the unmeasured bulk was already sent
  // to `unattributedTokens` by way of `assigned`.
  let leftover = assigned - shares.reduce((acc, entry) => acc + entry.tokens, 0);
  const byRemainder = [...shares].sort((a, b) => (b.exact - b.tokens) - (a.exact - a.tokens));
  for (let i = 0; leftover > 0 && byRemainder.length; i += 1, leftover -= 1) {
    byRemainder[i % byRemainder.length].tokens += 1;
  }
  const slices = shares.map((entry) => ({
    id: entry.id, tokens: entry.tokens, share: shareOf(entry.tokens, target), source: entry.source,
  }));
  const attributed = slices.reduce((acc, slice) => acc + slice.tokens, 0);
  return {
    slices,
    // Whichever is larger: the arithmetic residual, or text we positively identified as
    // unclassifiable — the residual already contains that text, so the identified amount can
    // only refine it, never add to it. Capped at the total so the partition stays exact.
    unattributedTokens: Math.min(Math.max(target - attributed, knownUnattributed), target),
  };
}

/**
 * The static setup, measured before (or independently of) a run: what the tool catalog and
 * the workflow prompt cost on their own.
 *
 * Tool schemas are the number the reference screen calls "Tool catalog", and until now only
 * a tool COUNT existed anywhere in this codebase (`tools/index.js` exports names, not sizes),
 * which is why this serializes the real LangChain tool objects.
 *
 * MCP tools are bound into the SAME LangChain list (`framework.js` passes them as
 * `extraTools`), so the catalog is the union of the two lists, deduped by object identity:
 * counting a tool twice would inflate the tile that the partition then has to shrink. The
 * split counts stay separate because `Raw` shows them and because a run with MCP tools
 * connected is a different cost story from one without.
 *
 * @param {object} [input]
 * @param {Array}  [input.tools]        built LangChain tools (registry + extra + MCP)
 * @param {Array}  [input.mcpTools]     the MCP subset — counted, never double-counted
 * @param {string|Function} [input.systemPrompt]
 * @param {object} [input.ctx]          passed to a function systemPrompt, as buildAgent does
 * @param {string[]} [input.skillPaths] skills the run was given
 * @param {string} [input.rootDir]
 */
function measureStaticContext(input = {}) {
  const tools = Array.isArray(input.tools) ? input.tools : [];
  const mcp = new Set(Array.isArray(input.mcpTools) ? input.mcpTools.filter(Boolean) : []);
  const counted = new Set();
  let catalogChars = 0;
  let mcpToolCount = 0;
  let toolCount = 0;
  for (const tool of [...tools, ...mcp]) {
    if (!tool || counted.has(tool)) continue;
    counted.add(tool);
    if (mcp.has(tool)) mcpToolCount += 1;
    else toolCount += 1;
    catalogChars += chars(tool.name) + chars(tool.description) + chars(schemaOf(tool));
  }

  const prompt = typeof input.systemPrompt === 'function' ? safeCall(input.systemPrompt, input.ctx || {}) : input.systemPrompt;
  const systemChars = chars(prompt);

  const skills = Array.isArray(input.skillPaths) ? input.skillPaths.filter(Boolean) : [];
  // deepagents discloses name + description + path per skill (SKILLS_SYSTEM_PROMPT says so
  // outright: "you only read the full instructions when needed"), so the honest injected
  // slice is bounded by the SDK's own caps — NOT the whole SKILL.md on disk, which is what
  // skill-router/metrics.js measures and which over-states this tile by an order of
  // magnitude. The on-disk figure is kept separately for `Raw`.
  const limits = skillLimits();
  let skillChars = 0;
  for (const path of skills) {
    const meta = safeCall(() => require('./skill-router').extractSkillMetadata(path, input.rootDir), null);
    const description = String((meta && meta.description) || '').slice(0, limits.description);
    const name = String((meta && meta.id) || String(path).split('/').pop() || '').slice(0, limits.name);
    skillChars += name.length + description.length + String(path).length + 8;
  }

  let onDiskTokens = null;
  try {
    const { measureSkillContextSize } = require('./skill-router/metrics');
    const onDisk = measureSkillContextSize(skills, input.rootDir || null);
    onDiskTokens = contextNumber(onDisk && onDisk.estimatedTokens);
  } catch (_) {
    /* on-disk size is a `Raw` extra, never a reason to fail a measurement */
  }

  return {
    toolCount,
    mcpToolCount,
    toolCatalogTokens: tokens(catalogChars),
    systemTokens: tokens(systemChars),
    skillCount: skills.length,
    skillTokens: tokens(skillChars),
    skillOnDiskTokens: onDiskTokens,
    weights: {
      tool_catalog: catalogChars,
      system: systemChars,
      skills: skillChars,
    },
  };
}

function schemaOf(tool) {
  const schema = tool && (tool.schema ?? tool.parameters);
  if (!schema) return '';
  if (typeof schema === 'string') return schema;
  try {
    return JSON.stringify(schema);
  } catch (_) {
    return '';
  }
}

function skillLimits() {
  try {
    const deepagents = require('deepagents');
    return {
      description: Number(deepagents.MAX_SKILL_DESCRIPTION_LENGTH) || 1024,
      name: Number(deepagents.MAX_SKILL_NAME_LENGTH) || 64,
    };
  } catch (_) {
    return { description: 1024, name: 64 };
  }
}

function safeCall(fn, arg) {
  try {
    return typeof fn === 'function' ? fn(arg) : fn;
  } catch (_) {
    return '';
  }
}

/**
 * Per-turn series from the harness's own usage objects, in call order.
 *
 * `totalTokens` is the prompt size the provider reported for that call (cache included), so
 * the series IS the growth curve; `addedTokens` is its first difference. A dimension a
 * harness never reports stays null — antigravity has no per-turn usage at all, and codex
 * reports totals without a cache split.
 *
 * @param {Array<{inputTokens,outputTokens,cachedInputTokens,cacheCreationInputTokens,reasoningOutputTokens}>} turnUsage
 * @param {object} [options]
 * @param {number} [options.maxTurnSpans] ceiling on emitted entries; the newest are kept
 */
function turnSeries(turnUsage, options = {}) {
  const list = Array.isArray(turnUsage) ? turnUsage : [];
  const rows = [];
  let previous = 0;
  for (let i = 0; i < list.length; i += 1) {
    const usage = list[i] || {};
    const input = contextNumber(usage.inputTokens);
    const output = contextNumber(usage.outputTokens);
    const total = input ?? contextNumber(usage.totalTokens);
    const row = {
      ordinal: i + 1,
      addedTokens: total === null ? null : Math.max(0, total - previous),
      totalTokens: total,
      cacheReadTokens: contextNumber(usage.cachedInputTokens),
      cacheCreationTokens: contextNumber(usage.cacheCreationInputTokens),
      outputTokens: output,
      reasoningTokens: contextNumber(usage.reasoningOutputTokens),
    };
    if (total !== null) previous = total;
    rows.push(row);
  }
  const cap = Math.max(1, Number(options.maxTurnSpans) || 24);
  if (rows.length <= cap) return { turns: rows, truncated: false, droppedLeadingTurns: 0 };
  // Keep the tail: in a growth chart the peak and the last delta are what an operator reads,
  // and every surviving row carries an absolute total, so dropping the leading rows costs
  // history, never correctness.
  return { turns: rows.slice(rows.length - cap), truncated: true, droppedLeadingTurns: rows.length - cap };
}

/**
 * The one object the panel reads, shaped for the root observation's metadata.
 *
 * @param {object} input
 * @param {Array}  [input.messages]      the run's message list (deepagent / claude SDK)
 * @param {Array}  [input.turnUsage]     per-turn detailed usage, in call order
 * @param {object} [input.staticContext] measureStaticContext() output
 * @param {number|null} [input.contextWindow]
 * @param {number} [input.maxTurnSpans]
 * @param {boolean} [input.cacheKnown]   whether this harness reports a cache split at all
 */
function buildContextReport(input = {}) {
  const { weights, counts } = measureMessageList(input.messages);
  const staticContext = input.staticContext || null;
  const series = turnSeries(input.turnUsage, { maxTurnSpans: input.maxTurnSpans });

  const last = [...series.turns].reverse().find((row) => row.totalTokens !== null) || null;
  const providerInput = last ? last.totalTokens : null;

  const merged = { ...weights };
  const origins = {};
  for (const id of Object.keys(weights)) origins[id] = CONTEXT_SOURCES.SEGMENTED;
  if (staticContext) {
    for (const [id, value] of Object.entries(staticContext.weights || {})) {
      // The real message list wins: it shows what was actually sent, including whatever
      // the SDK prepended. The static figure stands in only where nothing was observed.
      if (!merged[id]) {
        merged[id] = value;
        origins[id] = CONTEXT_SOURCES.STATIC;
      }
    }
  }
  if (!merged.thinking) {
    // `context-keys.js` defines Thinking as "reasoning blocks echoed back into the next
    // prompt, PLUS reported reasoning output tokens", and a harness that keeps thinking out of
    // `content` leaves the first half unobservable. The provider's own number then stands in,
    // converted to char-equivalents so the single estimator turns it back into that number.
    // Summing every turn before the split window over-attributes if a runtime strips stale
    // thinking blocks — that error moves tokens out of Unattributed and can never push the
    // partition past the total, because `apportion` caps there.
    const reported = reportedReasoningTokens(series.turns);
    if (reported) {
      merged.thinking = reported * CONFIG.CONTEXT_BUDGET.charsPerToken;
      origins.thinking = CONTEXT_SOURCES.PROVIDER;
    }
  }
  const { slices, unattributedTokens } = apportion(providerInput, merged, origins);
  const byId = new Map(slices.map((slice) => [slice.id, slice]));

  const categories = emptyContextCategories().map((category) => {
    const slice = byId.get(category.id);
    if (slice) return { ...category, tokens: slice.tokens, share: slice.share, source: slice.source };
    if (category.id === 'unattributed') {
      return unattributedTokens === null
        ? { ...category, tokens: null, share: null, source: CONTEXT_SOURCES.ABSENT }
        : {
          ...category,
          tokens: unattributedTokens,
          share: shareOf(unattributedTokens, providerInput),
          source: CONTEXT_SOURCES.PROVIDER,
        };
    }
    // Genuinely uncollected — `AGENTS.md (global)` and `MCP instructions` have no runtime
    // source in this codebase at all. null, so the panel renders "not collected" rather
    // than a reassuring 0.
    return { ...category, tokens: null, share: null, source: CONTEXT_SOURCES.ABSENT };
  });

  return {
    version: CONTEXT_SCHEMA_VERSION,
    estimated: true,
    charsPerToken: CONFIG.CONTEXT_BUDGET.charsPerToken,
    contextWindow: contextNumber(input.contextWindow),
    usedTokens: providerInput,
    cacheHitRate: input.cacheKnown === false || !last || !last.totalTokens
      ? null
      : rate(last.cacheReadTokens, last.totalTokens),
    categories,
    turns: series.turns,
    truncated: series.truncated,
    droppedLeadingTurns: series.droppedLeadingTurns,
    counts,
    static: staticContext
      ? {
        toolCount: staticContext.toolCount,
        mcpToolCount: staticContext.mcpToolCount,
        skillCount: staticContext.skillCount,
        skillOnDiskTokens: staticContext.skillOnDiskTokens,
      }
      : null,
  };
}

/**
 * Reasoning tokens the provider reported for the turns whose output is inside the window being
 * split — that is, every turn but the last, whose own reasoning is output, not context.
 *
 * A run over `maxTurnSpans` reports less here, because the rows it dropped carried the oldest
 * thinking. Under-counting into Unattributed is the honest direction; inventing tokens is not.
 */
function reportedReasoningTokens(turns) {
  let total = 0;
  for (const row of (Array.isArray(turns) ? turns : []).slice(0, -1)) total += row.reasoningTokens || 0;
  return total;
}

function shareOf(tokensValue, total) {
  if (!Number.isFinite(tokensValue) || !Number.isFinite(total) || total <= 0) return null;
  return Number(((tokensValue / total) * 100).toFixed(2));
}

function rate(part, whole) {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return null;
  return Number(((part / whole) * 100).toFixed(2));
}

module.exports = {
  FILE_READING_TOOLS,
  CODE_MODE_TOOLS,
  chars,
  tokens,
  messageType,
  segmentSystemMessage,
  classifyMessage,
  thinkingChars,
  measureMessageList,
  apportion,
  measureStaticContext,
  turnSeries,
  buildContextReport,
  shareOf,
};
