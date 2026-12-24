'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const attribution = require('./context-attribution');
const { estimateTokensForLength } = require('./lmstudio-context');
const { CONTEXT_CATEGORIES } = require('./context-keys');

const { segmentSystemMessage, apportion, turnSeries, buildContextReport, measureStaticContext } = attribution;

/** The system message a coding run really sends, with the sections the markers name. */
function systemPrompt() {
  return [
    'You are a CODE-WRITER deep agent working a single tracker ticket end-to-end.',
    'You run in an isolated git workspace. Work ONLY here.',
    '',
    '## Developer tools (PREFER these over ad-hoc shell)',
    'A registry of hardened tools delegates to the standard toolchain.',
    '',
    '## Ownership of ticket state (IMPORTANT)',
    'The orchestrator OWNS the ticket workflow state.',
    '',
    '## Skills System',
    '**Available Skills:**',
    '- linear: work Linear issues (path: /skills/linear/SKILL.md)',
    '- commit: stage and commit (path: /skills/commit/SKILL.md)',
  ].join('\n');
}

function toolMessage(name, length, extra = {}) {
  return { type: 'tool', name, content: 'x'.repeat(length), ...extra };
}

function aiMessage(usage, content = 'working', extra = {}) {
  return { type: 'ai', content, usage_metadata: usage, ...extra };
}

/**
 * An eight-message run: system, task, three model turns, and the tool results between them.
 *
 * The char mass is sized to the LAST turn's reported prompt (12 000 tokens ≈ 36 000 chars at
 * the repo's 3 chars/token), because that window is what the report splits. Tool results
 * dominate for the same reason they dominate the reference screen: a coding run's context is
 * mostly its own file reads and command output, and Code Mode must come out on top of Files.
 */
function runMessages() {
  return [
    { type: 'system', content: systemPrompt() },
    { type: 'human', content: 'Ship the pricing fix.' },
    aiMessage({ input_tokens: 5_000, output_tokens: 200, total_tokens: 5_200, input_token_details: { cache_read: 4_000 } }),
    toolMessage('read_file', 9_000),
    aiMessage({
      input_tokens: 9_000, output_tokens: 300, total_tokens: 9_300,
      input_token_details: { cache_read: 8_000 }, output_token_details: { reasoning: 40 },
    }, 'editing now'),
    toolMessage('execute', 12_000),
    toolMessage('edit_file', 9_000),
    aiMessage({ input_tokens: 12_000, output_tokens: 400, total_tokens: 12_400, input_token_details: { cache_read: 11_000 } }, 'Done. PR #12 open.'),
  ];
}

function runTurnUsage() {
  return runMessages()
    .filter((message) => message.usage_metadata)
    .map((message) => require('./harnesses/contract').normalizeUsageDetailed(message.usage_metadata));
}

test('the system message partitions on real section boundaries, and the parts sum to it', () => {
  const byId = {};
  const { segments, totalChars } = segmentSystemMessage(systemPrompt());
  for (const segment of segments) byId[segment.id] = (byId[segment.id] || 0) + segment.charCount;

  assert.ok(byId.tool_catalog > 0, '## Developer tools is its own section');
  assert.ok(byId.skills > 0, '## Skills System is its own section');
  assert.ok(byId.system > byId.skills, 'the prose that is neither stays system');
  assert.equal(segments.reduce((acc, segment) => acc + segment.charCount, 0), totalChars, 'no character is lost or invented');
  // The heading AFTER the marker closes it: "## Ownership…" must not be charged to the
  // tool catalog just because it comes later in the message.
  assert.ok(byId.tool_catalog < totalChars / 3, 'a marker opens a section, it does not own the tail');
});

test('an empty or non-text system message segments to nothing rather than to a zero tile', () => {
  assert.deepEqual(segmentSystemMessage(''), { segments: [], totalChars: 0 });
  assert.deepEqual(segmentSystemMessage(null).segments, []);
});

test('apportion hands the provider total out exactly, integers only', () => {
  // Weights whose own token cost IS the window (300/3 + 600/3 + 2100/3 = 1000 tokens).
  const { slices, unattributedTokens } = apportion(1_000, { files: 300, code_mode: 600, system: 2_100 });
  const sum = slices.reduce((acc, slice) => acc + slice.tokens, 0);

  assert.equal(sum + unattributedTokens, 1_000, 'Σcategories ≡ the provider-reported total');
  for (const slice of slices) assert.ok(Number.isInteger(slice.tokens), `${slice.id} is whole tokens`);
  assert.equal(unattributedTokens, 0, 'weights that fill the window leave nothing unexplained');
});

test('apportion reports a residual instead of smearing it across the known tiles', () => {
  const { slices, unattributedTokens } = apportion(10_000, { system: 300, skills: 200 });
  const byId = Object.fromEntries(slices.map((slice) => [slice.id, slice.tokens]));

  assert.ok(unattributedTokens > 8_000, 'the unmeasured bulk is Unattributed, not a bigger System tile');
  assert.equal(byId.system, 100, 'a 300-char section costs 100 tokens whatever the window is');
  assert.equal(slices.reduce((acc, s) => acc + s.tokens, 0) + unattributedTokens, 10_000);
});

test('apportion scales down rather than overflowing when the estimate exceeds the total', () => {
  const { slices, unattributedTokens } = apportion(100, { files: 4_000, code_mode: 4_000 });

  assert.equal(slices.reduce((acc, s) => acc + s.tokens, 0) + unattributedTokens, 100);
  assert.equal(unattributedTokens, 0);
  assert.deepEqual(slices.map((slice) => slice.tokens), [50, 50]);
});

test('apportion without a provider number returns nothing, not zeros', () => {
  const { slices, unattributedTokens } = apportion(null, { files: 900 });

  assert.deepEqual(slices, []);
  assert.equal(unattributedTokens, null, 'null is "unknown"; 0 would claim an empty context');
});

test('the turn series is the context growth curve, cumulative and first-differenced', () => {
  const { turns, truncated } = turnSeries(runTurnUsage(), { maxTurnSpans: 24 });

  assert.equal(truncated, false);
  assert.deepEqual(turns.map((turn) => turn.ordinal), [1, 2, 3]);
  assert.deepEqual(turns.map((turn) => turn.totalTokens), [5_000, 9_000, 12_000]);
  assert.deepEqual(turns.map((turn) => turn.addedTokens), [5_000, 4_000, 3_000]);
  assert.deepEqual(turns.map((turn) => turn.cacheReadTokens), [4_000, 8_000, 11_000]);
  assert.deepEqual(turns.map((turn) => turn.outputTokens), [200, 300, 400]);
  // Only the second turn reports reasoning; the others genuinely did not.
  assert.deepEqual(turns.map((turn) => turn.reasoningTokens), [null, 40, null]);
});

test('the span ceiling keeps the newest turns and says what it dropped', () => {
  const { turns, truncated, droppedLeadingTurns } = turnSeries(runTurnUsage(), { maxTurnSpans: 2 });

  assert.equal(truncated, true);
  assert.equal(droppedLeadingTurns, 1);
  assert.deepEqual(turns.map((turn) => turn.ordinal), [2, 3], 'the peak survives; the lead-up is what goes');
  // Absolute totals ride every row, so a truncated series still plots the real curve.
  assert.deepEqual(turns.map((turn) => turn.totalTokens), [9_000, 12_000]);
  assert.equal(turns[0].addedTokens, 4_000, 'the delta is computed before truncation');
});

test('a report is a full partition of the last turn, in the reference taxonomy', () => {
  const report = buildContextReport({
    messages: runMessages(),
    turnUsage: runTurnUsage(),
    contextWindow: 200_000,
    maxTurnSpans: 24,
    cacheKnown: true,
  });

  assert.equal(report.version, 1);
  assert.equal(report.usedTokens, 12_000, 'the header number is the provider input total, cache included');
  assert.equal(report.contextWindow, 200_000);
  assert.equal(report.estimated, true, 'there is no real tokenizer, so the screen must say so');
  assert.equal(report.categories.length, CONTEXT_CATEGORIES.length, 'every tile is present, collected or not');
  assert.equal(
    report.categories.reduce((acc, category) => acc + (category.tokens || 0), 0),
    report.usedTokens,
    'the treemap tiles sum to the header total it is drawn under'
  );
  assert.equal(report.cacheHitRate, 91.67);
  assert.deepEqual(report.turns.map((turn) => turn.totalTokens), [5_000, 9_000, 12_000]);

  const byId = Object.fromEntries(report.categories.map((category) => [category.id, category]));
  assert.ok(byId.files.tokens > 0, 'read_file results are Files');
  assert.ok(byId.code_mode.tokens > byId.files.tokens, 'tool execution results dominate, as in a real run');
  assert.ok(byId.skills.tokens > 0, 'the injected skills section is charged to Skills');
  assert.ok(byId.system.tokens > 0);
  assert.ok(byId.unattributed.tokens > 0, 'what this process cannot see is reported, not hidden');
  assert.ok(byId.unattributed.tokens < byId.code_mode.tokens, 'the residual is smaller than the measured bulk');
  // `counts` must describe the list, not one bucket of it: three tool messages answered.
  assert.equal(report.counts.toolMessages, 3);
  assert.deepEqual(report.counts.toolNames, ['edit_file', 'execute', 'read_file']);
  assert.equal(report.counts.aiMessages, 3);
});

test('thinking is the echoed block when there is one, and the provider number when there is not', () => {
  const noBlocks = buildContextReport({ messages: runMessages(), turnUsage: runTurnUsage(), cacheKnown: true });
  const byId = Object.fromEntries(noBlocks.categories.map((category) => [category.id, category]));
  // The fixture reports 40 reasoning tokens on turn 2 and keeps no thinking text in `content`,
  // so the provider number is the only source — and turn 3's own reasoning is output, not window.
  assert.equal(byId.thinking.tokens, 40, 'the definition in context-keys.js says "plus reported tokens"');
  assert.equal(byId.thinking.source, 'provider');

  // A message that carries the block in `content` must not be charged twice: once as thinking
  // and again as the reply it is part of.
  const echoed = runMessages().map((message) => (
    message.type === 'ai' && message.content === 'editing now'
      ? { ...message, content: [{ type: 'thinking', text: 'z'.repeat(600) }, { type: 'text', text: 'editing now' }] }
      : message
  ));
  const measured = buildContextReport({ messages: echoed, turnUsage: runTurnUsage(), cacheKnown: true });
  const measuredById = Object.fromEntries(measured.categories.map((category) => [category.id, category]));
  assert.equal(measuredById.thinking.tokens, 200, '600 chars at the one estimator, and no fallback');
  assert.equal(measuredById.thinking.source, 'segmented');
  assert.equal(
    measured.categories.reduce((acc, category) => acc + (category.tokens || 0), 0),
    measured.usedTokens,
    'a real thinking block does not break the partition'
  );
});

test('two tiles have no source in this runtime, and they are null rather than reassuring zeros', () => {
  const report = buildContextReport({ messages: runMessages(), turnUsage: runTurnUsage() });
  const byId = Object.fromEntries(report.categories.map((category) => [category.id, category]));

  for (const id of ['agents_md', 'mcp_instructions']) {
    assert.equal(byId[id].tokens, null, `${id} has no runtime source yet (plan step 9)`);
    assert.equal(byId[id].share, null);
    assert.equal(byId[id].source, 'absent');
  }
});

test('a harness that reports no message list yields no partition and no cache rate', () => {
  // antigravity/codex shape: totals only, nothing to segment.
  const report = buildContextReport({ messages: [], turnUsage: [], cacheKnown: false });

  assert.equal(report.usedTokens, null);
  assert.equal(report.cacheHitRate, null);
  for (const category of report.categories) {
    assert.equal(category.tokens, null, `${category.id} is not collected, not zero`);
  }
  assert.deepEqual(report.turns, []);
});

test('a run with usage but no messages puts the whole window in Unattributed', () => {
  const report = buildContextReport({
    messages: [],
    turnUsage: [{ inputTokens: 8_000, outputTokens: 100, totalTokens: 8_100, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null }],
  });
  const byId = Object.fromEntries(report.categories.map((category) => [category.id, category]));

  assert.equal(report.usedTokens, 8_000);
  assert.equal(byId.unattributed.tokens, 8_000, 'size is known, composition is not');
  assert.equal(byId.unattributed.source, 'provider');
});

test('the static measurement counts serialized tool schemas, which only a count used to exist for', () => {
  const tools = [
    { name: 'read_file', description: 'Read a file from the workspace.', schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
    { name: 'execute', description: 'Run a shell command.', parameters: { command: { type: 'string' } } },
  ];
  const mcpTools = [{ name: 'playwright_navigate', description: 'Go to a URL.', schema: {} }];
  const staticContext = measureStaticContext({ tools, mcpTools, systemPrompt: systemPrompt(), skillPaths: [], ctx: {} });

  assert.equal(staticContext.toolCount, 2);
  assert.equal(staticContext.mcpToolCount, 1, 'MCP tools are disclosed elsewhere; the catalog tile must not double-count them');
  assert.ok(staticContext.toolCatalogTokens > 0, 'the Tool catalog tile is a real number now');
  assert.ok(
    staticContext.toolCatalogTokens > estimateTokensForLength('read_file'.length + 'execute'.length),
    'a description and a schema are part of the cost, not just the name'
  );
  assert.equal(staticContext.skillCount, 0);
  assert.equal(staticContext.weights.system, systemPrompt().length);
});

test('an MCP tool that is already in the built tool list is measured once', () => {
  // framework.js hands MCP tools to buildAgent as extraTools, so `tools` contains them and
  // `mcpTools` names the same objects. The production shape, and the double-count shape.
  const mcpTool = { name: 'playwright_navigate', description: 'Go to a URL.', schema: {} };
  const native = { name: 'execute', description: 'Run a shell command.', schema: {} };
  const counted = measureStaticContext({ tools: [native, mcpTool], mcpTools: [mcpTool], ctx: {} });
  const withoutMcp = measureStaticContext({ tools: [native], ctx: {} });

  assert.equal(counted.toolCount, 1, 'one native tool');
  assert.equal(counted.mcpToolCount, 1, 'still reported as an MCP tool');
  assert.ok(counted.toolCatalogTokens > withoutMcp.toolCatalogTokens, 'its schema is in the catalog once');
  // name + description + JSON.stringify({}) — the same three parts the catalog cost is built from.
  const mcpChars = 'playwright_navigate'.length + 'Go to a URL.'.length + 2;
  assert.equal(
    counted.weights.tool_catalog,
    withoutMcp.weights.tool_catalog + mcpChars,
    'and it is exactly one tool of extra cost, not two'
  );
});

test('a function systemPrompt is resolved the way buildAgent resolves it', () => {
  const staticContext = measureStaticContext({ systemPrompt: (ctx) => `Rooted at ${ctx.rootDir}`, ctx: { rootDir: '/tmp/work' } });
  assert.equal(staticContext.weights.system, 'Rooted at /tmp/work'.length);
});

test('a throwing systemPrompt factory measures nothing instead of failing the run', () => {
  const staticContext = measureStaticContext({ systemPrompt: () => { throw new Error('needs a repo'); }, ctx: {} });
  assert.equal(staticContext.weights.system, 0);
});

test('the Skills tile is the disclosure, not the SKILL.md files on disk', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-attribution-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const skillDir = path.join(tmpDir, 'big-skill');
  fs.mkdirSync(skillDir);
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: big-skill\ndescription: Summarises a long document.\n---\n${'BODY '.repeat(4_000)}`
  );

  const staticContext = measureStaticContext({ tools: [], skillPaths: [skillDir], rootDir: tmpDir, ctx: {} });

  assert.equal(staticContext.skillCount, 1);
  // The bound is against the file, not an absolute: a tmpdir path is 50-90 chars depending on
  // the OS, and the disclosure legitimately carries it. What must not happen is charging the
  // 20 KB SKILL.md body to a tile that gets ~120 chars injected.
  assert.ok(staticContext.skillTokens < 60, `the disclosure is tens of tokens (${staticContext.skillTokens})`);
  assert.ok(
    staticContext.skillTokens * 50 < staticContext.skillOnDiskTokens,
    'the file on disk is two orders of magnitude more — that figure is the Raw extra, never the tile'
  );
  assert.ok(staticContext.skillOnDiskTokens > 4_000);
});

test('nothing but counts and category ids leaves the module: no prompt copy, no tool output', () => {
  const secret = 'ghp_SUPERSECRETtokenvalue_1234567890';
  const messages = runMessages().concat([{ type: 'tool', name: 'read_file', content: secret }]);
  const report = buildContextReport({ messages, turnUsage: runTurnUsage(), staticContext: measureStaticContext({ tools: [], ctx: {} }) });
  const wire = JSON.stringify(report);

  assert.doesNotMatch(wire, /ghp_SUPERSECRET/, 'a file body never rides a trace');
  assert.ok(wire.length < 12_000, `the block is compact (${wire.length} chars) — one read, not N`);
  for (const category of report.categories) assert.deepEqual(Object.keys(category), ['id', 'label', 'table', 'tokens', 'share', 'source']);
});

test('every token number on the screen comes from the one estimator', () => {
  assert.equal(attribution.tokens(3_000), estimateTokensForLength(3_000));
  assert.equal(attribution.tokens(0), 0);
  assert.equal(attribution.tokens(-5), 0, 'a negative char count is not a negative tile');
});
