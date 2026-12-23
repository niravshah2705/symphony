import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CATEGORIES, NEUTRAL_TOKEN, fillFor, labelFor, sourceLabel, tableFor, tokenFor } from '../src/copilot/context/palette.ts';
import { category, report, run } from './fixtures.ts';

/**
 * The two mirrors this panel cannot compile against.
 *
 * The SPA depends on neither `@fleet-local/shared` nor the control plane, so the taxonomy it prints and
 * the colour each category owns are hand-written here. A writer that renames `tool_catalog` leaves the
 * panel drawing a tile with no label and no hue and nothing anywhere failing, which is precisely the
 * class of bug the control plane's own parity test was written for. Same discipline, other side of the
 * wire.
 */

const keysPath = fileURLToPath(new URL('../../control-plane/src/context/keys.ts', import.meta.url));
const cssPath = fileURLToPath(new URL('../src/theme/tokens.css', import.meta.url));

test('the taxonomy matches the reader’s, id for id and label for label', () => {
  const source = readFileSync(keysPath, 'utf8');
  const block = source.slice(source.indexOf('CONTEXT_CATEGORIES'), source.indexOf('];', source.indexOf('CONTEXT_CATEGORIES')));
  const entries = [...block.matchAll(/\{\s*id:\s*'([^']+)',\s*label:\s*'([^']+)',\s*table:\s*CONTEXT_TABLES\.(\w+)/g)].map((m) => ({ id: m[1]!, label: m[2]!, table: m[3]!.toLowerCase() }));

  assert.ok(entries.length >= 10, `the parity target should not silently read as empty (got ${entries.length})`);
  assert.deepEqual(
    CATEGORIES.map((c) => ({ id: c.id, label: c.label, table: c.table })),
    entries,
    'order included: the treemap and the tables draw in this sequence',
  );
});

/**
 * Every hue has to exist in both modes.
 *
 * A colour declared only in the light block resolves to nothing inside `.dark`, and a treemap tile
 * whose `color-mix` falls back to transparent is an invisible category — the panel would look like the
 * run spent nothing on it. This is the check that turns "the dark theme looks off" into a red test.
 */
test('each category colour exists in light, in dark, and in the theme map', () => {
  const css = readFileSync(cssPath, 'utf8');
  // Anchored on the selector lines, not the first `.dark,`: the file opens with
  // `@custom-variant dark (&:where(.dark, .dark *));`, and slicing from that yields an empty "light"
  // block and a test that passes by reading nothing.
  const lightStart = css.indexOf(':root,\n:host {');
  const darkStart = css.indexOf('.dark,\n:host(.dark) {');
  const themeStart = css.indexOf('@theme inline {');
  assert.ok(lightStart >= 0 && darkStart > lightStart && themeStart > darkStart, 'the three blocks are found in order');
  const light = css.slice(lightStart, darkStart);
  const dark = css.slice(darkStart, themeStart);
  const theme = css.slice(themeStart);
  const names = [...new Set([...CATEGORIES.map((c) => c.token), NEUTRAL_TOKEN, '--color-ctx-remainder'])];

  for (const token of names) {
    const base = token.replace('--color-', '--c-');
    assert.ok(light.includes(`${base}:`), `${base} is missing from the light block`);
    assert.ok(dark.includes(`${base}:`), `${base} is missing from the dark block`);
    assert.ok(theme.includes(`${token}: var(${base})`), `${token} is not mapped in @theme, so var(${token}) resolves to nothing`);
  }
});

test('an unknown category is neutral and named by its id', () => {
  assert.equal(tokenFor('tool_catalog'), '--color-ctx-tool-catalog');
  assert.equal(tokenFor('a_name_the_writer_invented'), NEUTRAL_TOKEN, 'a new tile must not inherit a neighbour’s hue');
  assert.equal(labelFor('a_name_the_writer_invented'), 'a_name_the_writer_invented', 'the id is better than a blank label');
  assert.equal(labelFor('files'), 'Files');
  assert.equal(labelFor('files', 'Payload label wins'), 'Payload label wins');
  assert.equal(tableFor('a_name_the_writer_invented'), 'setup');
  assert.match(fillFor('files'), /^color-mix\(in srgb, var\(--color-ctx-files\)/);
  assert.match(fillFor('mystery', 50), /var\(--color-ctx-neutral\) 50%/);
});

test('a source is described in words, not by colour', () => {
  assert.equal(sourceLabel('provider'), 'reported by the model');
  assert.equal(sourceLabel('static'), 'estimated from the prompt builder');
  assert.equal(sourceLabel('absent'), 'no source exists in this runtime');
  assert.equal(sourceLabel('something-new'), 'something-new', 'an unrecognised source is shown rather than dropped');
  assert.equal(sourceLabel(undefined), '');
});

test('the fixture’s two null tiles are the real absent case', () => {
  const cats = [category('agents_md', 'AGENTS.md (global)', 'setup', null), category('files', 'Files', 'session', 16_000)];
  assert.equal(report({ current: run({ categories: cats }) }).current?.categories.length, 2);
  assert.equal(cats[0]!.tokens, null, 'this repo has no runtime that injects AGENTS.md, so the tile is empty by fact');
  assert.equal(cats[0]!.share, null);
  assert.equal(cats[1]!.source, 'segmented');
});
