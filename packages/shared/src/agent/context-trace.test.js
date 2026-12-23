'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const trace = require('./context-trace');
const { isTurnGenerationName } = require('./context-keys');

/**
 * The stream a Claude-Code-compatible harness really yields (`claude-agent-sdk`, `qoder-sdk`):
 * an init line, alternating assistant/user messages whose usage is the RAW Anthropic shape, and
 * a final `result` that repeats the aggregate. 250 input + 9 000 cache read + 500 cache write is
 * an 11 000-token prompt — the fold is the whole point of this fixture.
 */
function claudeStream() {
  return [
    { type: 'system', subtype: 'init', tools: ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'], model: 'claude-sonnet-4-5', cwd: '/repo' },
    {
      type: 'assistant',
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'p'.repeat(900) },
          { type: 'text', text: 'I will read the pricing module.' },
          { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/repo/packages/pricing.js' } },
        ],
        usage: { input_tokens: 250, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 500, output_tokens: 340 },
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        // Some SDK versions echo the parent message's usage onto the tool-result line. A turn is
        // a model call, so echoing must not add a row with `addedTokens: 0`.
        usage: { input_tokens: 250, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 500, output_tokens: 340 },
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: 'f'.repeat(12_000) }] }],
      },
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Patched. PR open.' }],
        usage: { input_tokens: 400, cache_read_input_tokens: 21_000, output_tokens: 120 },
      },
    },
    { type: 'result', subtype: 'success', result: 'Patched. PR open.', total_cost_usd: 0.04, usage: { input_tokens: 650, cache_read_input_tokens: 30_000, output_tokens: 460 } },
  ];
}

/** The message list LangGraph returns for a deepagent run (nested details, folded input). */
function langChainMessages() {
  return [
    { type: 'system', content: 'You are a CODE-WRITER.\n\n## Developer tools\nexecute, read_file, edit_file\n\n## Skills System\n- linear: work issues' },
    { type: 'human', content: 'Ship the pricing fix.' },
    {
      type: 'ai',
      content: 'reading',
      usage_metadata: {
        input_tokens: 8_000, output_tokens: 200, total_tokens: 8_200,
        input_token_details: { cache_read: 7_000, cache_creation: 1_000 },
      },
    },
    { type: 'tool', name: 'read_file', content: 'x'.repeat(6_000) },
    {
      type: 'ai',
      content: 'done',
      usage_metadata: {
        input_tokens: 14_000, output_tokens: 300, total_tokens: 14_300,
        input_token_details: { cache_read: 13_000, cache_creation: 1_000 },
        output_token_details: { reasoning: 55 },
      },
    },
  ];
}

test('a raw Anthropic usage is folded to the full prompt, which is the window being measured', () => {
  const usage = trace.claudeUsage({ input_tokens: 250, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 500, output_tokens: 340 });

  assert.equal(usage.inputTokens, 9_750, '250 + 9000 + 500: @langchain/anthropic folds it, the SDK does not');
  assert.equal(usage.cachedInputTokens, 9_000);
  assert.equal(usage.cacheCreationInputTokens, 500);
  assert.equal(usage.totalTokens, 10_090, 'the folded prompt plus the completion');
  assert.equal(trace.claudeUsage(null), null);
  assert.equal(trace.claudeUsage({}), null, 'an empty usage object is not a turn with zero tokens');
});

test('the claude stream becomes turns, tool results and thinking, with no aggregate double count', () => {
  const view = trace.claudeStreamView(claudeStream());

  assert.equal(view.turnUsage.length, 2, 'the result line repeats the aggregate and is skipped');
  assert.deepEqual(view.turnUsage.map((usage) => usage.inputTokens), [9_750, 21_400]);
  // tool_use and its tool_result are both the agent's own work; the pairing by tool_use_id is
  // what lets the Read result land in Files rather than in an unnamed bucket.
  assert.deepEqual(view.messages.map((message) => [message.type, message.name || '']), [
    ['tool', 'Read'], ['ai', ''], ['tool', 'Read'], ['ai', ''],
  ]);
  assert.equal(view.messages[2].content.length, 12_000, 'the tool result text is measured, not dropped');
  assert.ok(view.messages[1].additional_kwargs.reasoning.length === 900, 'thinking is attributed, then subtracted from the reply');
  assert.ok(view.catalogChars > 0, 'the init line is the only catalog this harness reports');
});

test('a deepagent run reports a non-zero cache hit from nested usage_metadata', () => {
  const fields = trace.contextTraceFields(
    { runtime: 'deepagent', messages: langChainMessages(), usage: null },
    { enabled: true, contextWindow: 200_000, model: 'claude-sonnet-4-5' }
  );
  const context = fields.metadata.context;

  assert.equal(context.usedTokens, 14_000, 'the last turn is the window');
  assert.equal(context.cacheHitRate, 92.86, '13000/14000 — the number the old reader could never produce');
  assert.equal(context.turns.length, 2);
  assert.deepEqual(context.turns.map((turn) => turn.cacheReadTokens), [7_000, 13_000]);
  assert.deepEqual(context.turns.map((turn) => turn.cacheCreationTokens), [1_000, 1_000]);
  assert.equal(
    context.categories.reduce((acc, category) => acc + (category.tokens || 0), 0),
    context.usedTokens,
    'one partition per harness, not one per fixture author'
  );
});

test('the claude stream is the richest path: folded window, non-zero cache, tiles that add up', () => {
  const fields = trace.contextTraceFields(
    { runtime: 'claude-agent-sdk', messages: claudeStream(), usage: trace.claudeUsage(claudeStream()[4].usage) },
    { enabled: true, contextWindow: 200_000, model: 'claude-sonnet-4-5' }
  );
  const context = fields.metadata.context;
  const byId = Object.fromEntries(context.categories.map((category) => [category.id, category]));

  assert.equal(context.usedTokens, 21_400, 'the last turn is 400 + 21 000 cache read, not the bare 400');
  assert.equal(context.cacheHitRate, 98.13, 'the fold is what makes an Anthropic run show a real hit rate');
  assert.equal(context.turns.length, 2, 'one row per assistant line, not one per stream message');
  assert.ok(byId.files.tokens > 0, 'the Read result is Files, from the tool_use_id pairing');
  assert.ok(byId.thinking.tokens > 0, 'the thinking block is its own tile');
  assert.ok(byId.tool_catalog.tokens > 0, 'the init line is the only catalog this harness has');
  assert.equal(
    context.categories.reduce((acc, category) => acc + (category.tokens || 0), 0),
    context.usedTokens,
    'the treemap sums to the header on the SDK path too'
  );
  assert.deepEqual(fields.generations.map((generation) => generation.name), ['llm #1', 'llm #2']);
});

test('one generation per model call, spelled exactly like the aggregate usage row', () => {
  const fields = trace.contextTraceFields(
    { runtime: 'claude-agent-sdk', messages: claudeStream(), usage: null },
    { enabled: true, model: 'claude-sonnet-4-5', maxTurnSpans: 24 }
  );
  const generations = fields.generations;

  assert.deepEqual(generations.map((generation) => generation.name), ['llm #1', 'llm #2']);
  assert.ok(generations.every((generation) => isTurnGenerationName(generation.name)));
  assert.deepEqual(generations[0].usageDetails, {
    input: 9_750, output: 340, total: 10_090, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 500,
  }, 'the same key names the aggregate child uses — one trace, two spellings is a reader bug');
  // Turn 2 reported no cache write, so the dimension is absent rather than booked as zero.
  assert.equal('cache_creation_input_tokens' in generations[1].usageDetails, false);
  assert.deepEqual(generations[1].metadata, { turn: 2, turn_context_tokens: 21_400, turn_added_tokens: 11_650 });
  assert.ok(generations.every((generation) => generation.model === 'claude-sonnet-4-5'));
});

test('the span ceiling bounds generations as well as the reported series', () => {
  const many = [];
  for (let i = 1; i <= 40; i += 1) {
    many.push({
      type: 'ai',
      content: 'working',
      usage_metadata: { input_tokens: i * 1_000, output_tokens: 10, total_tokens: i * 1_000 + 10, input_token_details: { cache_read: i * 900 } },
    });
  }
  const fields = trace.contextTraceFields(
    { runtime: 'deepagent', messages: many, usage: null },
    { enabled: true, maxTurnSpans: 6 }
  );

  assert.equal(fields.generations.length, 6, 'a 40-turn run does not write 40 spans');
  assert.equal(fields.metadata.context.turns.length, 6);
  assert.equal(fields.metadata.context.truncated, true);
  assert.equal(fields.metadata.context.droppedLeadingTurns, 34);
  assert.deepEqual(fields.generations.map((generation) => generation.metadata.turn), [35, 36, 37, 38, 39, 40]);
  // The rows kept are the newest, and each still carries its absolute window.
  assert.equal(fields.metadata.context.turns[5].totalTokens, 40_000);
});

test('a harness with only aggregate usage yields one thin turn, not a confident split', () => {
  const fields = trace.contextTraceFields(
    { runtime: 'codex-sdk', messages: [{ role: 'assistant', content: 'done' }], usage: { inputTokens: 40_000, outputTokens: 900, totalTokens: 40_900 } },
    { enabled: true, contextWindow: 400_000, model: 'gpt-5-codex' }
  );
  const context = fields.metadata.context;
  const byId = Object.fromEntries(context.categories.map((category) => [category.id, category]));

  assert.equal(context.turns.length, 1, 'the aggregate stands in as one turn');
  // A message list is still a message list: what this harness shows is segmented, and the
  // 39 998 tokens it cannot explain are the residual rather than a proportionally smeared
  // "confident" split. The partition still sums to the provider total.
  assert.equal(byId.messages.tokens, 2, "'done' is four characters of visible reply");
  assert.equal(byId.unattributed.tokens, 39_998, 'size known, composition not');
  assert.equal(
    context.categories.reduce((acc, category) => acc + (category.tokens || 0), 0),
    context.usedTokens
  );
  assert.equal(byId.code_mode.tokens, null, 'never a zero for a dimension nobody reported');
  assert.equal(context.cacheHitRate, null, 'no cache split reported, so no cache rate invented');
  assert.deepEqual(fields.generations[0].usageDetails, { input: 40_000, output: 900, total: 40_900 });
});

test('the gate, an empty run and a broken value are all silent rather than noisy', () => {
  const value = { runtime: 'deepagent', messages: langChainMessages(), usage: null };

  assert.deepEqual(trace.contextTraceFields(value, { enabled: false }), {}, 'flag off writes nothing');
  assert.deepEqual(trace.contextTraceFields({ runtime: 'deepagent', messages: [], usage: null }, { enabled: true }), {},
    'a run with no tokens has no split to report');
  assert.deepEqual(trace.contextTraceFields(null, { enabled: true }), {}, 'a failure with no usage is not a zero-length context');
  assert.deepEqual(trace.contextTraceFields({}, { enabled: true }), {});
});

test('nothing that is not a count leaves this module: no prompt, no tool result, no path', () => {
  const secret = 'ghp_SUPERSECRETtokenvalue_1234567890';
  const stream = claudeStream();
  stream[2].message.content[0].content[0].text = secret;
  stream[1].message.content[2].input.file_path = `/repo/${secret}.js`;
  const fields = trace.contextTraceFields({ runtime: 'claude-agent-sdk', messages: stream, usage: null }, { enabled: true });
  const wire = JSON.stringify(fields);

  assert.doesNotMatch(wire, /ghp_SUPERSECRET/, 'a file body and a tool argument never ride a trace');
  assert.ok(wire.length < 4_000, `the block plus its generations stays compact (${wire.length} chars)`);
});

test('a system prompt measured before the run is what fills the Setup tiles', () => {
  const withStatic = trace.contextTraceFields(
    { runtime: 'deepagent', messages: langChainMessages(), usage: null },
    {
      enabled: true,
      contextWindow: 200_000,
      staticContext: { toolCount: 9, mcpToolCount: 0, skillCount: 1, skillOnDiskTokens: 6_000, weights: { tool_catalog: 9_000, system: 4_000, skills: 0 } },
    }
  );
  const byId = Object.fromEntries(withStatic.metadata.context.categories.map((category) => [category.id, category]));

  // The message list segmented its own `## Developer tools` section, so that measurement wins
  // and the static number does not silently replace it.
  assert.equal(byId.system.source, 'segmented', 'a real system message beats the pre-run estimate');
  assert.equal(byId.tool_catalog.source, 'segmented');
  assert.equal(withStatic.metadata.context.static.toolCount, 9, 'the static counts ride along for `Raw`');
});

test('mergeStreamCatalog fills a tile the static measurement never saw, and never overrides one', () => {
  const fromStream = trace.mergeStreamCatalog(null, { catalogChars: 400 });
  const fromTools = trace.mergeStreamCatalog({ weights: { tool_catalog: 9_000 }, toolCount: 9 }, { catalogChars: 400 });

  assert.equal(fromStream.weights.tool_catalog, 400);
  assert.equal(fromTools.weights.tool_catalog, 9_000, 'a serialized schema is the better figure');
  assert.equal(fromTools.toolCount, 9, 'and the rest of the measurement is untouched');
  assert.equal(trace.mergeStreamCatalog(null, { catalogChars: 0 }), null, 'nothing to add');
});
