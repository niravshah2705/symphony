import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveCatalogSelection,
  resolveOnboardConfig,
  PLUGIN_CATALOG,
  CLAUDE_MEM_MCP_NAME,
  type ModelCatalogEntry,
} from '../src/index.ts';

// Mirrors the DEPLOYED catalog (deploy/bff/configmap.yaml FLEET_MODELS, nine rows) plus
// the two appended entries the BFF layers on top of it: claude-hitl and the image-gated
// BYO rows. The qoder rows deliberately carry no `hitl` here even though
// QODER_CATALOG_ENTRY does — an explicit FLEET_MODELS row wins, and the derivation must
// read what the cluster actually offers.
const NEMOTRON = 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free';
const FLASH = 'qwen3.8-flash';

const deployed = (): ModelCatalogEntry[] => [
  { id: 'mock', label: 'Mock GPT (offline)', model: 'mock-gpt', default: true },
  { id: 'claude', label: 'Claude Sonnet 4.6', model: 'claude-sonnet-4' },
  { id: 'nemotron', label: 'Nemotron (kagent)', model: NEMOTRON },
  { id: 'nemotron-claude', label: 'Nemotron (claude)', model: NEMOTRON, runtime: 'claude' },
  { id: 'nemotron-codex', label: 'Nemotron (codex)', model: NEMOTRON, runtime: 'codex' },
  { id: 'qoder', label: 'Qoder', model: FLASH, runtime: 'qoder' },
  { id: 'qoder-a2ui', label: 'Qoder A2UI', model: FLASH, runtime: 'qoder', surfaces: 'a2ui' },
  { id: 'qoder-a2ui-mcp', label: 'Qoder A2UI over MCP', model: FLASH, runtime: 'qoder', surfaces: 'a2ui' },
  { id: 'qoder-decision', label: 'Qoder decision', model: FLASH, runtime: 'qoder', decisionHook: true },
  { id: 'claude-hitl', label: 'Claude approvals', model: NEMOTRON, runtime: 'claude', hitl: 'durable' },
  { id: 'deepagent', label: 'DeepAgent', model: NEMOTRON, runtime: 'deepagent' },
  { id: 'deepseek', label: 'DeepSeek', model: NEMOTRON, runtime: 'deepseek', experimental: true },
];

const PLUGINS_NO_MEM = PLUGIN_CATALOG.map((p) => p.id).filter((id) => id !== CLAUDE_MEM_MCP_NAME);

test('plain harness asks derive the base row', () => {
  const d = deriveCatalogSelection(deployed(), { runtime: 'qoder', model: FLASH, features: [] });
  assert.equal(d.rowId, 'qoder');
  assert.deepEqual(d.config.agentIds, ['qoder']);
  assert.deepEqual(d.notes, []);
  // memory unticked = an explicit pluginIds that drops claude-mem.
  assert.deepEqual(d.config.pluginIds, PLUGINS_NO_MEM);
});

test('kagent/claude/codex mapping rows derive per runtime', () => {
  assert.equal(deriveCatalogSelection(deployed(), { runtime: 'kagent', model: NEMOTRON, features: [] }).rowId, 'nemotron');
  assert.equal(deriveCatalogSelection(deployed(), { runtime: 'claude', model: NEMOTRON, features: [] }).rowId, 'nemotron-claude');
  assert.equal(deriveCatalogSelection(deployed(), { runtime: 'codex', model: NEMOTRON, features: [] }).rowId, 'nemotron-codex');
  assert.equal(deriveCatalogSelection(deployed(), { runtime: 'kagent', model: 'mock-gpt', features: [] }).rowId, 'mock');
  // The deployed `claude` row carries no runtime key — it is a kagent-runtime row on the
  // paid Sonnet model, which is exactly what the (runtime × model) ask must reproduce.
  assert.equal(deriveCatalogSelection(deployed(), { runtime: 'kagent', model: 'claude-sonnet-4', features: [] }).rowId, 'claude');
});

test('a2ui asks derive the supported twin, never the hand-applied -mcp row', () => {
  const d = deriveCatalogSelection(deployed(), { runtime: 'qoder', model: FLASH, features: ['a2ui'] });
  assert.equal(d.rowId, 'qoder-a2ui');
  assert.match(d.notes.join(' '), /qoder-a2ui-mcp/);
  assert.match(d.notes.join(' '), /collide/);
});

test('decision asks derive the hook row', () => {
  const d = deriveCatalogSelection(deployed(), { runtime: 'qoder', model: FLASH, features: ['decision'] });
  assert.equal(d.rowId, 'qoder-decision');
  assert.deepEqual(d.notes, []);
});

test('uncovered combinations drop by priority, keeping a2ui over decision', () => {
  const d = deriveCatalogSelection(deployed(), { runtime: 'qoder', model: FLASH, features: ['a2ui', 'decision'] });
  assert.equal(d.rowId, 'qoder-a2ui');
  // one note for the dropped hook, one for the hand-applied twin the row shares a model with
  assert.equal(d.notes.filter((n) => /decision hook/.test(n)).length, 1);
  assert.equal(d.notes.filter((n) => /collide/.test(n)).length, 1);
});

test('durable hitl derives the claude-hitl row; runtimes without one drop with a note', () => {
  assert.equal(deriveCatalogSelection(deployed(), { runtime: 'claude', model: NEMOTRON, features: ['hitl'] }).rowId, 'claude-hitl');
  const codex = deriveCatalogSelection(deployed(), { runtime: 'codex', model: NEMOTRON, features: ['hitl'] });
  assert.equal(codex.rowId, 'nemotron-codex');
  assert.match(codex.notes.join(' '), /pause for approvals/);
});

test('memory is a plugin answer, not a row predicate', () => {
  const d = deriveCatalogSelection(deployed(), { runtime: 'qoder', model: FLASH, features: ['memory'] });
  assert.equal(d.rowId, 'qoder');
  assert.equal(d.config.pluginIds, undefined);
  assert.deepEqual(d.notes, []);
});

test('experimental rows are picked when alone but lose ties to settled ones', () => {
  const d = deriveCatalogSelection(deployed(), { runtime: 'deepseek', model: NEMOTRON, features: [] });
  assert.equal(d.rowId, 'deepseek');
  const both: ModelCatalogEntry[] = [
    ...deployed(),
    { id: 'opencode-beta', label: 'beta', model: NEMOTRON, runtime: 'opencode', experimental: true },
    { id: 'opencode', label: 'stable', model: NEMOTRON, runtime: 'opencode' },
  ];
  assert.equal(deriveCatalogSelection(both, { runtime: 'opencode', model: NEMOTRON, features: [] }).rowId, 'opencode');
});

test('unknown runtime x model throws naming the offered pairs', () => {
  assert.throws(
    () => deriveCatalogSelection(deployed(), { runtime: 'qoder', model: 'gpt-6', features: [] }),
    /no qoder row for model gpt-6[\s\S]*kagent × mock-gpt/,
  );
});

test('invalid shape is rejected, and the derived config passes resolveOnboardConfig', () => {
  assert.throws(() => deriveCatalogSelection(deployed(), { runtime: 'nope' as never, model: FLASH, features: [] }), /unknown runtime/);
  assert.throws(() => deriveCatalogSelection(deployed(), { runtime: 'qoder', model: FLASH, features: ['teleport' as never] }), /unknown feature/);
  assert.throws(() => deriveCatalogSelection(deployed(), { runtime: 'qoder', model: '  ', features: [] }), /setup\.model/);
  const d = deriveCatalogSelection(deployed(), { runtime: 'qoder', model: FLASH, features: ['a2ui', 'memory'] });
  assert.deepEqual(resolveOnboardConfig(d.config), d.config);
});

test('duplicate feature entries collapse, and full-coverage selection semantics are untouched', () => {
  const d = deriveCatalogSelection(deployed(), { runtime: 'qoder', model: FLASH, features: ['a2ui', 'a2ui'] });
  assert.equal(d.rowId, 'qoder-a2ui');
  assert.equal(d.notes.filter((n) => /collide/.test(n)).length, 1);
});
