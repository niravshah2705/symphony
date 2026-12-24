import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toContextPayload } from '../src/context/payload.ts';
import { CONTEXT_CATEGORIES, CONTEXT_SOURCES } from '../src/context/keys.ts';
import type { Observation } from '../src/clients/langfuse.ts';

/**
 * The BFF payload against the type the panel declares.
 *
 * The SPA cannot import from the control plane, so `apps/spa/src/types.ts` mirrors these interfaces
 * by hand — the same arrangement as `aguiRunPath`, which `FleetAgUiAgent.ts` also mirrors. A drift in
 * a path is a 404 someone notices the same day; a drift in a field name is `undefined` in a cell,
 * which renders as a blank and reads as "the model used nothing here". That is the exact failure this
 * panel exists to prevent, so it gets a test rather than a review.
 *
 * The comparison runs against an object the mapper actually produced, not against the TypeScript
 * interface, so it also catches a field the payload declares and never fills.
 */

const SPA_TYPES = readFileSync(new URL('../../spa/src/types.ts', import.meta.url), 'utf8');

interface Declared {
  keys: string[];
  nested: Map<string, string[]>;
  extends: string[];
}

/** Top-level members of each `export interface`, plus the members of an inline object member. */
function declaredInterfaces(source: string): Map<string, Declared> {
  const out = new Map<string, Declared>();
  const header = /export interface (\w+)([^{]*)\{/g;
  for (const match of source.matchAll(header)) {
    const name = match[1] as string;
    const inherited = (match[2] ?? '').includes('extends')
      ? String(match[2]).replace(/^.*extends\s+/, '').split(',').map((part) => part.trim()).filter(Boolean)
      : [];
    let index = (match.index as number) + match[0].length;
    let depth = 1;
    const body: string[] = [];
    while (index < source.length && depth > 0) {
      const char = source[index] as string;
      if (char === '{') depth += 1;
      if (char === '}') depth -= 1;
      if (depth > 0) body.push(char);
      index += 1;
    }
    out.set(name, { ...members(body.join('')), extends: inherited });
  }
  return out;
}

/** An interface's own members plus everything it extends — a bar IS a turn with three keys added. */
function declaredKeys(source: Map<string, Declared>, name: string): string[] {
  const entry = source.get(name);
  if (!entry) return [];
  return [...entry.keys, ...entry.extends.flatMap((parent) => declaredKeys(source, parent))];
}

function members(body: string): Declared {
  const keys: string[] = [];
  const nested = new Map<string, string[]>();
  let depth = 0;
  let owner: string | null = null;
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*') || line.startsWith('/*') || line.startsWith('//')) continue;
    const named = /^(\w+)\??\s*:/.exec(line);
    if (depth === 0 && named) {
      const key = named[1] as string;
      keys.push(key);
      if (line.includes('{')) {
        owner = key;
        nested.set(key, []);
      }
    } else if (depth > 0 && owner && named) {
      (nested.get(owner) as string[]).push(named[1] as string);
    }
    for (const char of line) {
      if (char === '{') depth += 1;
      if (char === '}') {
        depth -= 1;
        if (depth === 0) owner = null;
      }
    }
  }
  return { keys, nested };
}

function union(name: string): string {
  const line = new RegExp(`export type ${name}\\s*=([^;]*);`).exec(SPA_TYPES)?.[1] ?? '';
  return line;
}

const ORG = '11111111-1111-4111-8111-111111111111';
const PROJ = '22222222-2222-4222-8222-222222222222';

const root: Observation = {
  id: 'root-1',
  traceId: 'trace-1',
  name: 'coder',
  startTime: '2026-12-23T10:00:00.000Z',
  isRootObservation: true,
  userId: 'nirav@example.com',
  sessionId: 'conv_abc',
  tags: [`org:${ORG}`, `project:${PROJ}`, 'runtime:deepagent', 'harness:DeepAgent'],
  metadata: {
    context: {
      version: 1,
      estimated: true,
      charsPerToken: 3,
      contextWindow: 200_000,
      usedTokens: 61_000,
      cacheHitRate: 87.53,
      categories: CONTEXT_CATEGORIES.map((category) => ({
        ...category,
        tokens: category.id === 'agents_md' || category.id === 'mcp_instructions' ? null : 6_100,
        share: null,
        source: CONTEXT_SOURCES.SEGMENTED,
      })),
      turns: [{ ordinal: 1, addedTokens: 61_000, totalTokens: 61_000, cacheReadTokens: 53_393, cacheCreationTokens: 1_500, outputTokens: 320, reasoningTokens: 90 }],
      counts: { messages: 14 },
      static: { toolCount: 11, mcpToolCount: 2, skillCount: 3, skillOnDiskTokens: 41_000 },
    },
  },
};

const payload = toContextPayload({
  sessionId: 'conv_abc',
  roots: [root],
  children: new Map([['trace-1', [{ traceId: 'trace-1', name: 'llm #1', model: 'claude-sonnet-5', usageDetails: { input: 61_000, output: 320, cache_read_input_tokens: 53_393 }, totalCost: 0.42 }]]]),
});
const declared = declaredInterfaces(SPA_TYPES);

function same(actual: string[], expected: string[], label: string): void {
  assert.deepEqual([...actual].sort(), [...expected].sort(), `${label}: ${JSON.stringify({ onlyPayload: actual.filter((k) => !expected.includes(k)), onlyTypes: expected.filter((k) => !actual.includes(k)) })}`);
}

test('the panel declares exactly the members the payload emits', () => {
  same(Object.keys(payload), declaredKeys(declared, 'ContextReport'), 'ContextReport');
  same(Object.keys(payload.current ?? {}), declaredKeys(declared, 'ContextRun'), 'ContextRun');
  same(Object.keys(payload.runs[0]?.categories[0] ?? {}), declaredKeys(declared, 'ContextCategory'), 'ContextCategory');
  same(Object.keys(payload.runs[0]?.turns[0] ?? {}), declaredKeys(declared, 'ContextTurn'), 'ContextTurn');
  same(Object.keys(payload.runs[0]?.static ?? {}), declaredKeys(declared, 'ContextStatic'), 'ContextStatic');
  same(Object.keys(payload.bars[0] ?? {}), declaredKeys(declared, 'ContextBar'), 'ContextBar');
});

test('the two tables the header sits above are declared member for member', () => {
  const report = declared.get('ContextReport')?.nested ?? new Map();
  same(Object.keys(payload.session), report.get('session') ?? [], 'ContextReport.session');
  same(Object.keys(payload.collected), report.get('collected') ?? [], 'ContextReport.collected');
});

test('every reason and source the reader can answer is one the panel can render', () => {
  const payloadReasons = ['collected', 'no-traces', 'unattributed', 'not-instrumented', 'unreadable'];
  for (const reason of payloadReasons) {
    assert.ok(union('ContextPayloadReason').includes(`'${reason}'`), `the SPA union is missing '${reason}'`);
  }
  for (const reason of ['collected', 'not-instrumented', 'unreadable', 'derived-from-children']) {
    assert.ok(union('ContextRunReason').includes(`'${reason}'`), `the SPA run-reason union is missing '${reason}'`);
  }
  for (const source of Object.values(CONTEXT_SOURCES)) {
    assert.ok(union('ContextSource').includes(`'${source}'`), `the SPA source union is missing '${source}'`);
  }
  assert.equal(payload.reason, 'collected');
});

test('the mirrored type file actually exists and says what it mirrors', () => {
  // Not pedantry: every other check above passes vacuously if the interface names were renamed on
  // one side, because an absent key in `declared` reads as an empty list.
  for (const name of ['ContextReport', 'ContextRun', 'ContextCategory', 'ContextTurn', 'ContextStatic', 'ContextBar']) {
    assert.ok((declared.get(name)?.keys.length ?? 0) > 0, `${name} was not found in apps/spa/src/types.ts`);
  }
  assert.match(SPA_TYPES, /context\/payload\.ts/, 'the mirror says which module it mirrors, so a rename is noticed');
});

test('the URL the panel dials is the URL the route is mounted on', async () => {
  const { contextPath } = await import('@fleet-local/shared');
  const api = readFileSync(new URL('../../spa/src/api.ts', import.meta.url), 'utf8');

  // `contextPath` proves the shared builder and the mounted route agree (see context-route.test.ts);
  // the SPA mirrors it by hand because that bundle does not depend on the package, so the mirror is
  // what needs pinning here — a renamed segment on one side is a 404 the panel shows as "no data".
  assert.ok(
    api.includes('/api/agui/orgs/${orgId}/projects/${projectId}/context?'),
    'apps/spa/src/api.ts no longer dials the context path the BFF mounts',
  );
  const built = new URL(contextPath('https://app.fleet.dev', 'org-uuid', 'proj-uuid', 'conv_abc'));
  assert.equal(built.pathname, '/api/agui/orgs/org-uuid/projects/proj-uuid/context');
  assert.equal(built.searchParams.get('threadId'), 'conv_abc');
});
