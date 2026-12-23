import test from 'node:test';
import assert from 'node:assert/strict';
import { toContextPayload } from '../src/context/payload.ts';
import { CONTEXT_CATEGORIES } from '../src/context/keys.ts';
import type { Observation } from '../src/clients/langfuse.ts';

/**
 * The mapper, against an envelope shaped like a real v2 answer.
 *
 * Every number below comes from the reference screen's own arithmetic (61k of 200k is 30%, the
 * tiles sum to the header total, a cache hit is this-turn-read over this-turn-total) so a change
 * that breaks what the panel visually asserts fails here rather than in a screenshot review.
 */

const ORG = '11111111-1111-4111-8111-111111111111';
const PROJ = '22222222-2222-4222-8222-222222222222';

const REPORT = {
  version: 1,
  estimated: true,
  charsPerToken: 3,
  contextWindow: 200_000,
  usedTokens: 61_000,
  cacheHitRate: 87.53,
  categories: [
    { id: 'code_mode', label: 'Code Mode', table: 'session', tokens: 18_000, share: 29.51, source: 'provider' },
    { id: 'thinking', label: 'Thinking', table: 'session', tokens: 4_000, share: 6.56, source: 'provider' },
    { id: 'files', label: 'Files', table: 'session', tokens: 22_000, share: 36.07, source: 'segmented' },
    { id: 'messages', label: 'Messages', table: 'session', tokens: 3_000, share: 4.92, source: 'segmented' },
    { id: 'tool_catalog', label: 'Tool catalog', table: 'setup', tokens: 6_000, share: 9.84, source: 'segmented' },
    { id: 'skills', label: 'Skills', table: 'setup', tokens: 2_000, share: 3.28, source: 'segmented' },
    { id: 'system', label: 'System', table: 'setup', tokens: 4_000, share: 6.56, source: 'segmented' },
    { id: 'agents_md', label: 'AGENTS.md (global)', table: 'setup', tokens: null, share: null, source: 'absent' },
    { id: 'mcp_instructions', label: 'MCP instructions', table: 'setup', tokens: null, share: null, source: 'absent' },
    { id: 'unattributed', label: 'Unattributed', table: 'setup', tokens: 2_000, share: 3.28, source: 'provider' },
  ],
  turns: [
    { ordinal: 1, addedTokens: 40_000, totalTokens: 40_000, cacheReadTokens: 0, cacheCreationTokens: 10_000, outputTokens: 300, reasoningTokens: 40 },
    { ordinal: 2, addedTokens: 13_000, totalTokens: 53_000, cacheReadTokens: 40_000, cacheCreationTokens: 2_000, outputTokens: 280, reasoningTokens: 60 },
    { ordinal: 3, addedTokens: 8_000, totalTokens: 61_000, cacheReadTokens: 53_393, cacheCreationTokens: 1_500, outputTokens: 320, reasoningTokens: 90 },
  ],
  truncated: false,
  droppedLeadingTurns: 0,
  counts: { messages: 14, toolResults: 9 },
  static: { toolCount: 11, mcpToolCount: 2, skillCount: 3, skillOnDiskTokens: 41_000 },
};

function root(over: Partial<Observation> = {}): Observation {
  return {
    id: 'root-3',
    traceId: 'trace-3',
    type: 'SPAN',
    name: 'coder',
    startTime: '2026-12-23T10:03:00.000Z',
    isRootObservation: true,
    userId: 'nirav@example.com',
    sessionId: 'conv_abc',
    tags: [`org:${ORG}`, `project:${PROJ}`, 'runtime:deepagent', 'harness:DeepAgent', 'pattern:build'],
    metadata: { harness: 'deepagent', context: REPORT, usage_input_tokens: 61_000 },
    ...over,
  };
}

function payload(roots: Observation[], children: Observation[] = [], extra: Record<string, unknown> = {}) {
  const map = new Map<string, Observation[]>();
  for (const row of roots) {
    const traceId = String(row.traceId);
    const own = children.filter((child) => String(child.traceId ?? '') === traceId);
    if (own.length) map.set(traceId, own);
  }
  return toContextPayload({ sessionId: 'conv_abc', roots, children: map, now: new Date('2026-12-23T11:00:00.000Z'), ...extra });
}

test('the header, the partition and the reference screen agree on one arithmetic', () => {
  const out = payload([root()]);
  const run = out.current;

  assert.equal(out.available, true);
  assert.equal(out.reason, 'collected');
  assert.equal(run?.usedTokens, 61_000);
  assert.equal(run?.contextWindow, 200_000);
  assert.equal(run?.usagePct, 30.5, '61k of 200k is 30% and the panel must not re-derive it differently');
  assert.equal(run?.cacheHitRate, 87.53, "the writer's own rate is the measurement, not a re-computation");
  assert.equal(run?.runtime, 'deepagent');
  assert.equal(run?.harness, 'DeepAgent');
  assert.equal(run?.projectId, PROJ, 'the attribution dimensions come back off the tags');
  assert.equal(run?.estimated, true, 'every derived figure is labelled derived');
  assert.equal(run?.charsPerToken, 3, 'one estimator, and the panel can say what it was');
  assert.equal(run?.static?.toolCount, 11);
  assert.equal(run?.static?.skillOnDiskTokens, 41_000, 'on-disk skills survive as a separate figure, never as the tile');

  const measured = (run?.categories ?? []).reduce((acc, category) => acc + (category.tokens ?? 0), 0);
  assert.equal(measured, run?.usedTokens, 'the treemap tiles sum to the header total — the screen asserts this visually');
  assert.equal(out.session.peakTotalTokens, 61_000);
  assert.equal(out.session.runs, 1);
  assert.equal(out.session.turns, 3);
});

test('an uncollected tile stays null, because zero is a claim about the model', () => {
  const run = payload([root()]).current;
  const byId = new Map((run?.categories ?? []).map((category) => [category.id, category]));

  for (const id of ['agents_md', 'mcp_instructions']) {
    const tile = byId.get(id);
    assert.ok(tile, `${id} ships in the taxonomy even with no runtime source`);
    assert.equal(tile?.tokens, null, 'a 0 here tells the operator the block is empty; the truth is it does not exist');
    assert.equal(tile?.share, null);
    assert.equal(tile?.source, 'absent');
  }
  // Code Mode measured exactly zero tokens is a different fact, and must survive as zero.
  const zero = payload([root({ metadata: { context: { ...REPORT, categories: REPORT.categories.map((c) => (c.id === 'code_mode' ? { ...c, tokens: 0, source: 'provider' } : c)) } } })]);
  const zeroTile = zero.current?.categories.find((category) => category.id === 'code_mode');
  assert.equal(zeroTile?.tokens, 0);
  assert.equal(zeroTile?.source, 'provider');
});

test('the tile list is the reader\'s order, and a tile it does not know is kept rather than dropped', () => {
  const withNew = root({
    metadata: {
      context: {
        ...REPORT,
        categories: [
          ...REPORT.categories,
          { id: 'subagents', label: 'Sub-agents', table: 'session', tokens: 1_000, share: 1.64, source: 'provider' },
          // A tile whose figures are not figures — a hand-edged report, a field a future writer
          // spelled differently. It must become a dashed cell, never "NaN%".
          { id: 'junk', label: 'Junk', table: 'setup', tokens: 'kind of', share: 'most of it', source: 'guessed' },
        ],
      },
    },
  });
  const categories = payload([withNew]).current?.categories ?? [];

  assert.deepEqual(
    categories.slice(0, CONTEXT_CATEGORIES.length).map((category) => category.id),
    CONTEXT_CATEGORIES.map((category) => category.id),
    'display order is the reader\'s, so a writer that reorders cannot shuffle the screen',
  );
  assert.equal(categories[CONTEXT_CATEGORIES.length]?.id, 'subagents', 'an unknown tile is shown, not silently dropped');
  assert.equal(
    categories.reduce((acc, category) => acc + (category.tokens ?? 0), 0),
    62_000,
    'and the partition still adds up, which is the only reason the treemap means anything',
  );
});

test('a block that arrives as a JSON string parses, and a truncated one says so', () => {
  const asString = root({ metadata: { context: JSON.stringify(REPORT) } });
  const parsed = payload([asString]).current;
  assert.equal(parsed?.reason, 'collected');
  assert.equal(parsed?.usedTokens, 61_000);
  assert.equal(parsed?.categories.length, CONTEXT_CATEGORIES.length);

  // Langfuse truncates a metadata string past 200 characters unless the key is named in
  // `expandMetadata`. Half a report must never be rendered as a small one.
  const clipped = root({ metadata: { context: JSON.stringify(REPORT).slice(0, 180) } });
  const out = payload([clipped]);
  assert.equal(out.current?.reason, 'unreadable');
  assert.equal(out.current?.hasReport, false);
  assert.equal(out.available, false);
  assert.equal(out.reason, 'unreadable', 'a read-side omission, not a harness that measured nothing');
  assert.equal(out.current?.usedTokens, null, 'and no partial figure is shown as if it were complete');
});

test('a run traced before the context seam still reports cost, and says the rest was not collected', () => {
  const pre = root({ metadata: { harness: 'deepagent' } });
  const children = [{ traceId: 'trace-3', name: 'llm', model: 'claude-sonnet-4-5', usageDetails: { input: 61_000, output: 900, total: 61_900 }, totalCost: 0.42 }];
  const out = payload([pre], children);

  assert.equal(out.available, false);
  assert.equal(out.reason, 'not-instrumented');
  assert.equal(out.current?.reason, 'not-instrumented');
  assert.equal(out.current?.usedTokens, 61_000, 'the aggregate generation still says how big the window was');
  assert.equal(out.current?.contextWindow, null, 'but nothing reported the limit, so the percentage is not knowable');
  assert.equal(out.current?.usagePct, null);
  assert.equal(out.current?.costUsd, 0.42);
  assert.deepEqual(out.current?.categories, [], 'no tiles, which the panel renders as "not collected"');
  assert.deepEqual(out.bars, []);
  assert.equal(out.collected.cost, true);
  assert.equal(out.collected.cache, false, 'a harness that never reported a cache split is not a 0% cache hit');
});

test('the aggregate child and its per-turn children are the same tokens, and are counted once', () => {
  const pre = root({ metadata: { harness: 'deepagent' } });
  const children = [
    { traceId: 'trace-3', name: 'llm', usageDetails: { input: 61_000, output: 900, total: 61_900 }, totalCost: 0.42 },
    { traceId: 'trace-3', name: 'llm #1', usageDetails: { input: 40_000, output: 300, total: 40_300 }, totalCost: 0.2 },
    { traceId: 'trace-3', name: 'llm #2', usageDetails: { input: 61_000, output: 600, total: 61_600 }, totalCost: 0.22 },
  ];
  const out = payload([pre], children);

  assert.equal(out.current?.costUsd, 0.42, 'summing the aggregate and the turns would report roughly twice the run');
  assert.equal(out.current?.outputTokens, 900);
  assert.equal(out.bars.length, 2, 'the turns are still the series — they are detail, not extra cost');
});

test('a run with generations but no report block yields a series and no tiles', () => {
  const thin = root({ metadata: { harness: 'codex-sdk' } });
  const children = [
    { traceId: 'trace-3', name: 'llm #1', usageDetails: { input: 12_000, output: 120 } },
    { traceId: 'trace-3', name: 'llm #2', usageDetails: { input: 30_000, output: 240, cache_read_input_tokens: 20_000 } },
  ];
  const out = payload([thin], children);

  assert.equal(out.available, true, 'bars exist, so this is a real report of a thin harness');
  assert.equal(out.current?.reason, 'derived-from-children');
  assert.equal(out.current?.usedTokens, 30_000, 'the last turn is the window the next prompt pays for');
  assert.deepEqual(
    out.bars.map((bar) => [bar.ordinal, bar.totalTokens, bar.addedTokens]),
    [[1, 12_000, 12_000], [2, 30_000, 18_000]],
    'the delta is derived from the totals, clamped at zero',
  );
  assert.equal(out.current?.cacheHitRate, 66.67, '20000 of 30000 — only the turn that reported it');
  assert.equal(out.collected.cache, true);
  assert.deepEqual(out.current?.categories, [], 'nothing measured the split, so nothing is invented for it');
});

test('several runs of one conversation order oldest first and the header describes the newest', () => {
  const older = root({ traceId: 'trace-1', id: 'root-1', startTime: '2026-12-23T10:01:00.000Z', name: 'plan' });
  const middle = root({ traceId: 'trace-2', id: 'root-2', startTime: '2026-12-23T10:02:00.000Z' });
  // `rootsForSession` answers newest first; the mapper owns the flip.
  const out = payload([root(), middle, older]);

  assert.deepEqual(out.runs.map((run) => run.traceId), ['trace-1', 'trace-2', 'trace-3']);
  assert.equal(out.current?.traceId, 'trace-3');
  assert.equal(out.bars.length, 9);
  assert.deepEqual([...new Set(out.bars.map((bar) => bar.runIndex))], [0, 1, 2], 'a bar knows which run it came from');
  assert.equal(out.session.firstAt, older.startTime);
  assert.equal(out.session.lastAt, root().startTime);
  assert.equal(out.session.turns, 9);
});

test('the bar ceiling keeps the tail, and says it did', () => {
  const out = payload([root()], [], { ceilings: { maxBars: 2 } });

  assert.deepEqual(out.bars.map((bar) => bar.ordinal), [2, 3], 'the peak and the last delta are what an operator reads');
  assert.equal(out.ceilings.truncatedRuns, true);
  assert.equal(out.session.turns, 3, 'the reported turn count is the real one, not the number of bars');
});

test('the root ceiling keeps the newest runs, and marks that history was dropped', () => {
  const roots = [3, 2, 1].map((index) => root({ traceId: `trace-${index}`, id: `root-${index}`, startTime: `2026-12-23T10:0${index}:00.000Z` }));
  const out = payload(roots, [], { ceilings: { maxRoots: 2 } });

  assert.deepEqual(out.runs.map((run) => run.traceId), ['trace-2', 'trace-3']);
  assert.equal(out.ceilings.maxRoots, 2);
  assert.equal(out.ceilings.truncatedRuns, true);
});

test('a rate keeps its decimals, and a token count never masquerades as one', () => {
  // The tenant gate is upstream — `read.ts` drops a foreign-org root before this mapper sees it,
  // and `context-read.test.ts` proves that. What the mapper owns is precision: the header prints
  // "Cache hit 87.53%", so a rate that arrives exact must not leave rounded, and a stray count in
  // the rate field must not render as "40 000%".
  const rederived = payload([root({ metadata: { context: { ...REPORT, cacheHitRate: null } } })]);
  assert.equal(rederived.current?.cacheHitRate, 87.53, 'no writer rate: 53 393 of 61 000, which is the same measurement');

  const nonsense = payload([root({ metadata: { context: { ...REPORT, cacheHitRate: 40_000 } } })]);
  assert.equal(nonsense.current?.cacheHitRate, 87.53, 'out of percentage range, so the series is trusted instead');

  const uncollected = payload([root({ metadata: { context: { ...REPORT, cacheHitRate: null, turns: [] } } })]);
  assert.equal(uncollected.current?.cacheHitRate, null, 'a harness with no cache split is absent, not 0%');
});

test('an absent trace list and an unattributable one are different answers', () => {
  const empty = toContextPayload({ sessionId: 'conv_x', roots: [], untagged: 0 });
  assert.equal(empty.available, false);
  assert.equal(empty.reason, 'no-traces');
  assert.equal(empty.current, null);
  assert.equal(empty.session.runs, 0);

  const unattributed = toContextPayload({ sessionId: 'conv_x', roots: [], untagged: 3 });
  assert.equal(unattributed.reason, 'unattributed', 'traces exist but carry no org tag: an attribution fault, not an empty conversation');
  assert.equal(unattributed.available, false);
});

test('raw is the report when there is one, and the shape of what exists when there is not', () => {
  const collected = payload([root()]).current?.raw as Record<string, unknown>;
  assert.equal((collected?.categories as unknown[]).length, CONTEXT_CATEGORIES.length);

  const bare = payload([root({ metadata: { harness: 'deepagent', prompt_chars: 40 } })], [
    { traceId: 'trace-3', name: 'llm', model: 'claude-sonnet-4-5', usageDetails: { input: 61_000 }, totalCost: 0.42 },
  ]);
  const raw = bare.current?.raw as { metadataKeys: string[]; children: Array<Record<string, unknown>> };
  assert.deepEqual(raw.metadataKeys, ['harness', 'prompt_chars']);
  assert.equal(raw.children.length, 1);
  assert.deepEqual(Object.keys(raw.children[0] ?? {}).sort(), ['model', 'name', 'totalCost', 'usageDetails']);
  assert.equal(JSON.stringify(raw).includes('x'.repeat(10)), false, 'the Raw view echoes metadata KEY names, never a value it did not review');
});
