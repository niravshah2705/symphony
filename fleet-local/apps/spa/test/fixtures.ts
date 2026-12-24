/**
 * A Context Inspector payload for the panel's tests.
 *
 * The numbers are the reference screen's arithmetic, not arbitrary: a 200k window, 61k used, a cache
 * hit of 87.53%, ten tiles whose non-null tokens sum to exactly the used total, and thirteen turns.
 * A test that asserts "the treemap's areas are proportional to the shares" is only worth writing
 * against a fixture where a broken sum would be visible, and these figures are the ones a reader can
 * check by hand.
 *
 * Two tiles are deliberately null (`AGENTS.md (global)` and `MCP instructions`): this repo has no
 * runtime that injects either, so the panel's most important case — absent, not zero — is present in
 * every test by construction rather than only in the one that names it.
 */
import type { ContextBar, ContextCategory, ContextReport, ContextRun, ContextStatic, ContextTurn } from '../src/types';

export const WINDOW = 200_000;
export const USED = 61_000;
export const CACHE_HIT = 87.53;

export function category(id: string, label: string, table: 'session' | 'setup', tokens: number | null, overrides: Partial<ContextCategory> = {}): ContextCategory {
  return {
    id,
    label,
    table,
    tokens,
    share: tokens === null ? null : Number(((tokens / USED) * 100).toFixed(2)),
    source: tokens === null ? 'absent' : 'segmented',
    ...overrides,
  };
}

/** The reference's ten tiles, in the order the panel must draw them. */
export function categories(): ContextCategory[] {
  return [
    category('code_mode', 'Code Mode', 'session', 18_000, { source: 'provider' }),
    category('thinking', 'Thinking', 'session', 9_000, { source: 'provider' }),
    category('files', 'Files', 'session', 16_000, { source: 'segmented' }),
    category('messages', 'Messages', 'session', 5_000, { source: 'provider' }),
    category('tool_catalog', 'Tool catalog', 'setup', 6_000, { source: 'static' }),
    category('skills', 'Skills', 'setup', 3_000, { source: 'static' }),
    category('system', 'System', 'setup', 2_400, { source: 'segmented' }),
    category('agents_md', 'AGENTS.md (global)', 'setup', null),
    category('mcp_instructions', 'MCP instructions', 'setup', null),
    category('unattributed', 'Unattributed', 'setup', 1_600),
  ];
}

export function turn(ordinal: number, added: number | null, total: number | null, cacheRead: number | null = null, overrides: Partial<ContextTurn> = {}): ContextTurn {
  return { ordinal, addedTokens: added, totalTokens: total, cacheReadTokens: cacheRead, cacheCreationTokens: null, outputTokens: total === null ? null : 320, reasoningTokens: null, ...overrides };
}

/** Thirteen turns: turn 1 has no cache by definition, one reports nothing at all. */
export function turns(): ContextTurn[] {
  return [
    turn(1, 24_400, 24_400, 0),
    turn(2, 2_100, 26_500, 24_400),
    turn(3, 3_400, 29_900, 26_500),
    turn(4, 1_200, 31_100, 29_900),
    turn(5, 4_800, 35_900, 31_100),
    turn(6, null, null),
    turn(7, 2_600, 38_500, 35_900),
    turn(8, 6_100, 44_600, 38_500),
    turn(9, 1_900, 46_500, 44_600),
    turn(10, 2_200, 48_700, 46_500),
    turn(11, 3_300, 52_000, 48_700),
    turn(12, 4_100, 56_100, 52_000),
    turn(13, 4_900, 61_000, 53_393),
  ];
}

export function bars(runIndex = 0): ContextBar[] {
  return turns().map((t) => ({ ...t, key: `trace-coder#${t.ordinal}`, runIndex, traceId: 'trace-coder' }));
}

export function statics(overrides: Partial<ContextStatic> = {}): ContextStatic {
  return { toolCount: 24, mcpToolCount: 3, skillCount: 2, skillOnDiskTokens: 41_200, ...overrides };
}

export function run(overrides: Partial<ContextRun> = {}): ContextRun {
  return {
    traceId: 'trace-coder',
    rootId: 'obs-root',
    name: 'coder.run',
    startedAt: '2026-12-23T09:00:00.000Z',
    harness: 'deepagent',
    runtime: 'gvisor',
    agent: 'coder',
    pattern: 'coding',
    projectId: 'proj-1',
    userId: 'user-1',
    model: 'claude-sonnet-4-5',
    hasReport: true,
    reason: 'collected',
    version: 1,
    estimated: true,
    charsPerToken: 3,
    usedTokens: USED,
    contextWindow: WINDOW,
    usagePct: Number(((USED / WINDOW) * 100).toFixed(2)),
    cacheHitRate: CACHE_HIT,
    categories: categories(),
    turns: turns(),
    truncated: false,
    droppedLeadingTurns: 0,
    counts: { Read: 9, Grep: 3, Edit: 2 },
    static: statics(),
    costUsd: 0.42,
    inputTokens: USED,
    outputTokens: 4_180,
    raw: { schemaVersion: 1, usedTokens: USED, contextWindow: WINDOW, cacheHitRate: CACHE_HIT },
    ...overrides,
  };
}

export function report(overrides: Partial<ContextReport> = {}): ContextReport {
  const current = run();
  return {
    sessionId: 'conv_1234',
    available: true,
    reason: 'collected',
    generatedAt: '2026-12-23T10:00:00.000Z',
    window: { from: '2026-12-23T08:00:00.000Z', to: '2026-12-23T10:00:00.000Z' },
    ceilings: { maxRoots: 20, maxBars: 48, truncatedRuns: false },
    current,
    runs: [current],
    bars: bars(),
    session: {
      runs: 1,
      turns: current.turns.length,
      models: ['claude-sonnet-4-5'],
      harnesses: ['deepagent'],
      firstAt: current.startedAt,
      lastAt: current.startedAt,
      usedTokens: USED,
      contextWindow: WINDOW,
      usagePct: current.usagePct,
      cacheHitRate: CACHE_HIT,
      peakTotalTokens: 61_000,
      costUsd: 0.42,
    },
    collected: { window: true, cache: true, categories: true, turns: true, cost: true },
    ...overrides,
  };
}
