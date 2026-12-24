import test from 'node:test';
import assert from 'node:assert/strict';
import { contextExport, contextJson, exportFilename } from '../src/copilot/context/export.ts';
import { tableRows } from '../src/copilot/context/report.ts';
import { report, run } from './fixtures.ts';

/**
 * The export, checked against the screen rather than against itself.
 *
 * The claim worth testing is the one an operator acts on: the file they downloaded says what the panel
 * showed. So the row labels and order are compared to the same derivation the tables render, and the
 * numbers are the payload's own — with nulls still null, because a spreadsheet cannot tell a dashed cell
 * from a zero, which is exactly why the distinction has to survive the serialisation.
 */

test('the exported tables are the rendered tables', () => {
  const payload = report();
  const exported = contextExport(payload, 'thread_1') as { sessionTable: { id: string; label: string; tokens: number | null }[]; setupTable: { id: string; label: string }[] };

  assert.deepEqual(exported.sessionTable.map((r) => r.label), tableRows(payload.current, 'session').map((r) => r.label));
  assert.deepEqual(exported.setupTable.map((r) => r.label), tableRows(payload.current, 'setup').map((r) => r.label));
  assert.deepEqual(exported.sessionTable.map((r) => r.tokens), [18_000, 9_000, 16_000, 5_000]);
});

test('nulls survive the trip, and nothing becomes a confident zero', () => {
  const text = contextJson(report({ current: run({ categories: [ { id: 'agents_md', label: 'AGENTS.md (global)', table: 'setup', tokens: null, share: null, source: 'absent' } ] }) }), 'thread_1');
  const parsed = JSON.parse(text) as { sessionTable: { id: string; collected: boolean; tokens: number | null }[]; setupTable: { id: string; collected: boolean; tokens: number | null }[] };
  const agents = parsed.setupTable.find((r) => r.id === 'agents_md')!;

  assert.equal(agents.tokens, null);
  assert.equal(agents.collected, false, 'the file says it was unmeasured, not that it was empty');
  assert.ok(text.includes('"tokens": null'), 'a serialised null, not an omitted field a reader cannot distinguish from zero');
});

test('the file carries the figures the panel drew and the caveats it printed', () => {
  const payload = report();
  const exported = contextExport(payload, 'thread_9') as Record<string, any>;

  assert.equal(exported.threadId, 'thread_9');
  assert.equal(exported.sessionId, 'conv_1234');
  assert.equal(exported.reason, 'collected');
  assert.equal(exported.header.usedTokens, 61_000);
  assert.equal(exported.header.contextWindow, 200_000);
  assert.equal(exported.header.cacheHitRate, 87.53);
  assert.equal(exported.header.estimated, true);
  assert.equal(exported.windowBar.basis, 'window');
  assert.equal(exported.windowBar.freePct, 69.5);
  assert.equal(exported.windowBar.segments.length, 8);
  assert.equal(exported.turns.length, 13);
  assert.equal(exported.turns[5].totalTokens, null, 'the turn with no usage stays empty in the file');
  assert.equal(exported.turns[12].cacheHitPct, Number(((53_393 / 61_000) * 100).toFixed(2)), 'the cache column is the same definition the chart uses');
  assert.equal(exported.taxonomy.length, 10);
  assert.deepEqual(exported.collected, payload.collected);
  assert.equal(exported.raw.usedTokens, 61_000);
});

test('a thin run exports what is known and nothing more', () => {
  const exported = contextExport(report({ current: run({ categories: [], reason: 'derived-from-children', contextWindow: null }), runs: [run({ categories: [] })], collected: { window: false, cache: false, categories: false, turns: true, cost: true } }), 'thread_9') as Record<string, any>;

  assert.deepEqual(exported.windowBar.segments, []);
  assert.equal(exported.windowBar.basis, 'used');
  assert.equal(exported.header.contextWindow, null);
  assert.equal(exported.sessionTable.length, 4, 'the tables still name the categories they could not measure');
  assert.ok(exported.sessionTable.every((r: { collected: boolean }) => r.collected === false));
});

test('the file name survives a thread handle with punctuation in it', () => {
  assert.match(exportFilename('conv_1234', '2026-12-23T10:00:00.000Z'), /^context-conv_1234-20261223-1000\.json$/);
  assert.equal(exportFilename('../../etc/passwd', '2026-12-23T10:00:00.000Z').includes('/'), false, 'the handle is client-supplied; it cannot walk out of the download name');
  assert.match(exportFilename('', '2026-12-23T10:00:00.000Z'), /^context-thread-/);
  assert.match(exportFilename('a'.repeat(200), undefined), /^context-a{64}-/, 'a long handle is cut, not wrapped');
});
