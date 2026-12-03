import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  DEEPSEEK_CATALOG_ENTRY,
  QODER_CATALOG_ENTRY,
  normalizeAgentSelection,
  selectCatalog,
  type ModelCatalogEntry,
} from '../src/index.ts';

const catalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { ...DEEPAGENT_CATALOG_ENTRY },
  { ...DEEPSEEK_CATALOG_ENTRY },
];
const ids = (list: readonly ModelCatalogEntry[]) => list.map((m) => m.id);

test('an empty selection is the whole catalog, in catalog order', () => {
  assert.deepEqual(ids(selectCatalog(catalog, [])), ids(catalog));
  // A subset follows the catalog, never the order the operator ticked.
  assert.deepEqual(ids(selectCatalog(catalog, ['deepseek', 'qoder', 'mock'])), ['mock', 'qoder', 'deepseek']);
});

test('ids the deployment does not have are dropped, not fatal', () => {
  // The UI list is fixed while FLEET_MODELS is configured per deployment, so a
  // retired or never-configured id must degrade to the rows that do exist.
  assert.deepEqual(ids(selectCatalog(catalog, ['qoder', 'deepagent-nemotron'])), ['qoder']);
});

test('a selection that matches nothing falls back to the catalog', () => {
  // An org with zero rows has no default agent to attach and no chat model to
  // offer, which is a worse outcome than provisioning what it declined.
  const selected = selectCatalog(catalog, ['gone', 'also-gone']);
  assert.deepEqual(ids(selected), ids(catalog));
  assert.ok(selected.length > 0);
});

test('an empty catalog has nothing to restrict and nothing to fall back to', () => {
  assert.deepEqual(selectCatalog([], []), []);
  assert.deepEqual(selectCatalog([], ['qoder']), []);
});

test('the selection does not mutate the catalog it filters', () => {
  const before = ids(catalog);
  selectCatalog(catalog, ['mock', 'claude']).pop();
  assert.deepEqual(ids(catalog), before);
});

test('normalizeAgentSelection stores nothing when every catalog row is ticked', () => {
  const all = catalog.map((m) => m.id);
  assert.deepEqual(normalizeAgentSelection(all, catalog), { ids: [], unknown: [] });
  // The SPA ticks its fixed list; extra ids that the deployment has no row for are
  // unknown, but the ids it does have still cover the whole catalog.
  assert.deepEqual(normalizeAgentSelection([...all, 'not-here'], catalog), { ids: [], unknown: ['not-here'] });
});

test('normalizeAgentSelection dedupes, trims, and keeps catalog ids only', () => {
  const r = normalizeAgentSelection(['qoder', ' qoder ', '', 'mock', 'ghost', 'deepseek'], catalog);
  assert.deepEqual(r.ids, ['qoder', 'mock', 'deepseek']);
  assert.deepEqual(r.unknown, ['ghost']);
});

test('a partial selection that misses the default row still persists', () => {
  const r = normalizeAgentSelection(['qoder'], catalog);
  assert.deepEqual(r.ids, ['qoder']);
  assert.equal(selectCatalog(catalog, r.ids).length, 1);
});
