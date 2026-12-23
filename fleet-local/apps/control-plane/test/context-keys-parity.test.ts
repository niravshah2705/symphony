import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CONTEXT_CATEGORIES, CONTEXT_SOURCES, contextNumber, shareOf } from '../src/context/keys.ts';
import { TURN_GENERATION_PREFIX } from '../src/clients/langfuse.ts';

/**
 * The writer owns the Context Inspector's vocabulary in `packages/shared/src/agent/context-keys.js`;
 * this file is the reader's mirror of it. The hazard the mirror creates is drift — a tile renamed on
 * one side and not the other produces a panel that says "not collected" for a number that is being
 * written, and nothing anywhere fails. So the parity is a test rather than a code review note.
 *
 * The comparison is textual on purpose. The two projects are separate npm workspaces with different
 * module systems (CommonJS under `packages/`, type-stripped ESM under `fleet-local/`), and a runtime
 * require across the boundary would make the BFF's tests depend on the platform's install.
 */

// test/ → control-plane → apps → fleet-local → the repository root.
const WRITER = path.resolve(import.meta.dirname, '../../../../packages/shared/src/agent/context-keys.js');
const present = fs.existsSync(WRITER);

function writerCategories(source: string): Array<{ id: string; label: string; table: string }> {
  // The entries are one per line in the writer's array, in display order.
  const lines = source.split('\n').filter((line) => /^\s*\{ id: '[a-z_]+', label: '/.test(line));
  return lines.map((line) => {
    const id = /id: '([a-z_]+)'/.exec(line)?.[1] ?? '';
    const label = /label: '([^']+)'/.exec(line)?.[1] ?? '';
    const table = /table: CONTEXT_TABLES\.([A-Z]+)/.exec(line)?.[1] ?? '';
    return { id, label, table: table.toLowerCase() };
  });
}

test('the reader mirrors the writer\'s taxonomy exactly, in order', { skip: !present && 'packages/shared is not installed beside this project' }, () => {
  const source = fs.readFileSync(WRITER, 'utf8');
  const writer = writerCategories(source);
  assert.ok(writer.length >= 10, `the writer's list parsed into ${writer.length} rows — the shape of context-keys.js changed`);
  assert.deepEqual(
    writer,
    CONTEXT_CATEGORIES.map((category) => ({ id: category.id, label: category.label, table: category.table })),
    'a tile renamed, relabelled or reordered on one side is a red test, not an empty panel',
  );
});

test('the source and turn-ordinal spellings agree across the boundary', { skip: !present }, () => {
  const source = fs.readFileSync(WRITER, 'utf8');
  for (const value of Object.values(CONTEXT_SOURCES)) {
    assert.match(source, new RegExp(`'${value}'`), `${value} is not in the writer's CONTEXT_SOURCES`);
  }
  const writerPrefix = /const TURN_GENERATION_PREFIX = '([^']+)'/.exec(source)?.[1];
  assert.equal(writerPrefix, TURN_GENERATION_PREFIX, 'a reader that cannot tell llm #3 from llm double-counts a run');
});

test('contextNumber never invents a zero', () => {
  assert.equal(contextNumber(null), null);
  assert.equal(contextNumber(undefined), null);
  assert.equal(contextNumber(''), null);
  assert.equal(contextNumber(Number.NaN), null);
  assert.equal(contextNumber(-1), null);
  assert.equal(contextNumber(true), null);
  assert.equal(contextNumber(12.6), 13, 'the writer rounds the same way');
  assert.equal(contextNumber('4200'), 4200, 'a number that arrived over JSON as a string is still a number');
  assert.equal(contextNumber(0), 0, 'a booked zero survives as zero — that is the distinction the UI renders');
});

test('shareOf is null when either side is uncollected', () => {
  assert.equal(shareOf(61_000, 200_000), 30.5);
  assert.equal(shareOf(61_000, 0), null);
  assert.equal(shareOf(null, 200_000), null);
  assert.equal(shareOf(61_000, null), null);
});
