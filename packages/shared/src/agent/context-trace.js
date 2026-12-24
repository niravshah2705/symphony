'use strict';

/**
 * The writer side of the Context Inspector: what one finished run puts on its trace.
 *
 * Two things are emitted, and the split between them is deliberate.
 *
 *   **Root observation** — one compact `context` block (`context-keys.js` owns the key) with
 *   `categories[]`, `turns[]` and the truncation flags. The panel needs ONE read: Phase C's
 *   reader is a BFF on shared stores, and rebuilding a partition from N generations on every
 *   panel open is neither cheap nor the writer's job. The partition constraint
 *   (Σcategories ≡ the provider total) is enforced here, once, not re-derived per reader.
 *
 *   **One generation per model call** — the provider's own per-turn usage, so Langfuse's
 *   usage accounting is per turn instead of one aggregate row, and the trace stays useful to
 *   anyone reading it in Langfuse rather than in this panel.
 *
 * What is deliberately NOT emitted: prompt text, tool arguments, tool results, file contents,
 * credentials. Only char counts, token counts, category ids and tool NAMES. CLAUDE.md §3's
 * ingest rule was written when the sink was a hosted service; the instance is now self-hosted
 * and the rule holds for a different reason — those bytes land on your own ClickHouse disk.
 *
 * Per-harness fidelity, which is why the panel distinguishes "not collected" from zero:
 *
 *   deepagent          — LangChain messages with nested `usage_metadata` details → per turn,
 *                        cache split, thinking from `additional_kwargs`.
 *   claude-agent-sdk   — Claude-Code-compatible stream → per turn. The raw Anthropic usage
 *                        does NOT fold cache into `input_tokens` (LangChain does that in
 *                        `message_outputs.js`), so `claudeUsage()` folds it here or both the
 *                        window percentage and the cache-hit rate are wrong.
 *   qoder-sdk          — same wire shape as Claude Code, so the same view.
 *   codex-sdk          — one aggregate usage, a synthetic single assistant message → totals per
 *                        run, no cache split, everything Unattributed. Thin, and honest about it.
 *   antigravity-sdk    — no message list at all → totals only.
 *   substrate actors   — the Go side emits per-call usage onto OTel spans; until that reaches a
 *                        Node trace, the aggregate fallback is what a fleet run shows.
 */

const { CONFIG } = require('../config');
const { buildContextReport } = require('./context-attribution');
const { normalizeUsageDetailed, deepAgentTurnUsage } = require('./harnesses/contract');
const {
  CONTEXT_METADATA_KEY,
  usageDetailsOf,
  turnGenerationName,
  contextNumber,
} = require('./context-keys');

/** Runtimes whose message list is the Claude-Code stream rather than LangChain objects. */
const CLAUDE_STREAM_RUNTIMES = new Set(['claude-agent-sdk', 'qoder-sdk']);

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/** Text of a `tool_result` block, which is a string or a list of content parts. */
function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part) return '';
      if (typeof part === 'string') return part;
      if (typeof part.text === 'string') return part.text;
      // A `tool_result` whose content is an image or a structured payload still costs the
      // window, so fall back to its serialized length rather than reporting nothing.
      try {
        return JSON.stringify(part);
      } catch (_) {
        return '';
      }
    })
    .join('\n');
}

/**
 * One Anthropic usage object, in the contract's shape, with the cache fold applied.
 *
 * @returns the six normalized keys, or null when the message reported nothing.
 */
function claudeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = finite(raw.input_tokens ?? raw.inputTokens);
  const cacheRead = finite(raw.cache_read_input_tokens ?? raw.cacheReadInputTokens);
  const cacheCreation = finite(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens);
  const output = finite(raw.output_tokens ?? raw.outputTokens);
  const hasInputSide = input !== null || cacheRead !== null || cacheCreation !== null;
  const folded = hasInputSide ? (input || 0) + (cacheRead || 0) + (cacheCreation || 0) : null;
  return normalizeUsageDetailed({
    input_tokens: folded,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
    reasoning_output_tokens: raw.reasoning_output_tokens ?? raw.output_tokens_details?.reasoning_tokens ?? null,
    total_tokens: folded === null ? finite(raw.total_tokens) : folded + (output || 0),
  });
}

/**
 * Flatten a Claude-Code-compatible stream into the shape `context-attribution` measures.
 *
 * A `tool_use` block is charged to the tool that will be answered by it (name first, from the
 * call) so its argument payload lands in the same tile as its result, and the init message's
 * `tools` array is the only tool catalog this harness exposes — its tools are SDK built-ins, so
 * there is no LangChain tool list to serialize and `measureStaticContext` never runs.
 */
function claudeStreamView(streamMessages) {
  const list = Array.isArray(streamMessages) ? streamMessages : [];
  const messages = [];
  const turnUsage = [];
  const namesByCall = new Map();
  let catalogChars = 0;

  for (const message of list) {
    const type = message && message.type;
    if (type === 'system') {
      // The init line's `tools` array is the catalog the SDK actually bound. It is a list of
      // names, not schemas, so it under-states the real cost — but "under-stated and measured"
      // beats a Tool catalog tile that reads "not collected" on the richest harness we run.
      if (Array.isArray(message.tools)) catalogChars += JSON.stringify(message.tools).length;
      continue;
    }
    if (type === 'result') continue; // The aggregate row: same tokens, counted per turn instead.
    const inner = (message && message.message) || {};
    const blocks = Array.isArray(inner.content) ? inner.content : [];
    // A turn is a model call, so only an `assistant` line opens one. The `user` lines that carry
    // tool results repeat the parent message's usage on some SDK versions, and counting those
    // would add a phantom turn with `addedTokens: 0` to every tool call in the run.
    const usage = type === 'assistant' ? claudeUsage(inner.usage) : null;
    if (usage) turnUsage.push(usage);

    let text = '';
    let thinking = '';
    for (const block of blocks) {
      if (!block) continue;
      if (block.type === 'text') text += blockText(block.content ?? block.text);
      else if (block.type === 'thinking' || block.type === 'reasoning') thinking += blockText(block.thinking ?? block.text);
      else if (block.type === 'tool_use') {
        const name = String(block.name || '');
        if (block.id) namesByCall.set(String(block.id), name);
        let payload = '';
        try {
          payload = JSON.stringify(block.input || {});
        } catch (_) {
          payload = '';
        }
        messages.push({ type: 'tool', name, content: payload });
      } else if (block.type === 'tool_result') {
        const name = namesByCall.get(String(block.tool_use_id || '')) || '';
        messages.push({ type: 'tool', name, content: blockText(block.content) });
      }
    }
    if (type === 'user') {
      for (const block of blocks) {
        if (block && block.type === 'text') messages.push({ type: 'human', content: blockText(block.content ?? block.text) });
      }
      continue;
    }
    if (thinking) messages.push({ type: 'ai', content: text, additional_kwargs: { reasoning: thinking } });
    else if (text) messages.push({ type: 'ai', content: text });
  }

  return { messages, turnUsage, catalogChars };
}

/** LangChain-shaped list (deepagent): message instances or their plain-object twins. */
function langChainView(messages) {
  const list = Array.isArray(messages) ? messages : [];
  // `deepAgentTurnUsage` is the contract's own reader of a LangChain message list, so this
  // module does not get a second spelling of "where a turn's usage lives".
  return { messages: list, turnUsage: deepAgentTurnUsage(list), catalogChars: 0 };
}

/** Nothing per-turn exists: the run's aggregate usage is one row, and the split is all residual. */
function totalsView(usage) {
  const normalized = normalizeUsageDetailed(usage);
  return { messages: [], turnUsage: normalized ? [normalized] : [], catalogChars: 0 };
}

/**
 * Pick the view by runtime, then by what the execution actually carries.
 *
 * A message list without per-message usage (codex-sdk returns one synthetic assistant message;
 * `thread.run()` reports usage for the whole turn) still has a real number to show, so the
 * aggregate is appended as a single row rather than lost. That is the honest thin case: a
 * growth curve of one point, and an Unattributed tile that says so.
 */
function executionView(value) {
  const runtime = String((value && value.runtime) || '');
  const messages = (value && value.messages) || [];
  let view;
  if (CLAUDE_STREAM_RUNTIMES.has(runtime)) view = claudeStreamView(messages);
  else if (Array.isArray(messages) && messages.length) view = langChainView(messages);
  else if (Array.isArray(value && value.turnUsage) && value.turnUsage.length) {
    view = {
      messages: [],
      turnUsage: value.turnUsage.map((usage) => normalizeUsageDetailed(usage)).filter(Boolean),
      catalogChars: 0,
    };
  } else view = totalsView(value && value.usage);
  if (!view.turnUsage.length) {
    const aggregate = normalizeUsageDetailed(value && value.usage);
    if (aggregate) view = { ...view, turnUsage: [aggregate] };
  }
  return view;
}

/**
 * Fold the stream's own catalog measurement into the static one.
 *
 * An SDK harness builds its tool list itself, so `measureStaticContext` never saw it. The
 * stream number fills that tile — and never overrides a serialized-schema measurement, which is
 * the better figure where both exist.
 */
function mergeStreamCatalog(staticContext, view) {
  if (!view.catalogChars) return staticContext || null;
  const base = staticContext || {};
  const weights = { ...(base.weights || {}) };
  if (!weights.tool_catalog) weights.tool_catalog = view.catalogChars;
  return { ...base, weights };
}

/**
 * Per-turn generations for the trace, in call order.
 *
 * No timestamps: a harness that returns one message list at the end of the run never told us
 * when any turn happened, and inventing a spread across the root's duration would put a false
 * waterfall on a trace whose whole purpose is measurement. Ordinal order is the real ordering.
 *
 * @param {Array} turns  `turnSeries()` rows
 * @param {object} [options]
 * @param {string} [options.model]
 * @param {number} [options.maxTurnSpans]
 */
function turnGenerations(turns, options = {}) {
  const model = options.model ? String(options.model).slice(0, 200) : undefined;
  const cap = Math.max(1, Number(options.maxTurnSpans) || CONFIG.CONTEXT_TELEMETRY.maxTurnSpans);
  const generations = [];
  // `turnSeries` already capped the list at this same ceiling and kept the tail; the slice is
  // the second bound, with the same rule, for a caller that hands over an uncapped series.
  for (const row of (Array.isArray(turns) ? turns : []).slice(-cap)) {
    const usageDetails = usageDetailsOf({
      inputTokens: row.totalTokens,
      outputTokens: row.outputTokens,
      totalTokens: row.totalTokens === null ? null : contextNumber(row.totalTokens + (row.outputTokens || 0)),
      cachedInputTokens: row.cacheReadTokens,
      cacheCreationInputTokens: row.cacheCreationTokens,
      reasoningOutputTokens: row.reasoningTokens,
    });
    if (!Object.keys(usageDetails).length) continue;
    generations.push({
      name: turnGenerationName(row.ordinal),
      ...(model ? { model } : {}),
      usageDetails,
      metadata: {
        turn: row.ordinal,
        turn_context_tokens: row.totalTokens,
        turn_added_tokens: row.addedTokens,
      },
    });
  }
  return generations;
}

/**
 * The trace fields one run adds for the panel: `{ metadata, generations }`, or `{}` when there
 * is nothing to say.
 *
 * @param {object} value   the normalized execution (or a wrapped error)
 * @param {object} [options]
 * @param {boolean} [options.enabled]        the CONTEXT_TELEMETRY gate, decided by the caller
 * @param {object}  [options.staticContext]  measureStaticContext() output, when one was taken
 * @param {number}  [options.contextWindow]  the resolved descriptor's window
 * @param {string}  [options.model]
 * @param {number}  [options.maxTurnSpans]
 */
function contextTraceFields(value, options = {}) {
  if (!options.enabled) return {};
  const view = executionView(value);
  const report = buildContextReport({
    messages: view.messages,
    turnUsage: view.turnUsage,
    staticContext: mergeStreamCatalog(options.staticContext, view),
    contextWindow: options.contextWindow,
    maxTurnSpans: options.maxTurnSpans,
    cacheKnown: view.turnUsage.some((usage) => usage && usage.cachedInputTokens !== null),
  });
  // An empty run has nothing to say. Emitting a block of nulls would look like a measurement
  // that found no context, which is the opposite of the truth.
  if (report.usedTokens === null && !report.turns.length) return {};
  return {
    metadata: { [CONTEXT_METADATA_KEY]: report },
    generations: turnGenerations(report.turns, options),
  };
}

module.exports = {
  CLAUDE_STREAM_RUNTIMES,
  blockText,
  claudeUsage,
  claudeStreamView,
  langChainView,
  totalsView,
  executionView,
  mergeStreamCatalog,
  turnGenerations,
  contextTraceFields,
};
