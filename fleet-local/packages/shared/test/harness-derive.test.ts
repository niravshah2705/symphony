import test from 'node:test';
import assert from 'node:assert/strict';
import {
  A2UI_TOOLS_MCP,
  CLAUDE_MEM_MCP_NAME,
  DECISION_MCP,
  defaultSetupPluginIds,
  deriveCatalogSelection,
  MARKITDOWN_MCP,
  PLUGIN_CATALOG,
  resolveOnboardConfig,
  SYSTEM_MESSAGE_PRESETS,
  WEBFETCH_MCP,
  type HarnessSetupAnswer,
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

const ALL_PLUGINS = PLUGIN_CATALOG.map((p) => p.id);

/** The answer the New-org form sends: plugin ticks, not feature ticks. */
const answer = (over: Partial<HarnessSetupAnswer> = {}): HarnessSetupAnswer => ({
  runtime: 'qoder',
  model: FLASH,
  pluginIds: defaultSetupPluginIds(),
  ...over,
});

test('the default plugin answer derives the base row and asks for no row-level flag', () => {
  const d = deriveCatalogSelection(deployed(), answer());
  assert.equal(d.rowId, 'qoder');
  assert.deepEqual(d.config.agentIds, ['qoder']);
  assert.deepEqual(d.notes, []);
  assert.deepEqual(d.config.pluginIds, [WEBFETCH_MCP.name, MARKITDOWN_MCP.name]);
});

test('defaultSetupPluginIds pre-ticks only what every harness can bind', () => {
  const defaults = defaultSetupPluginIds();
  // A row-requiring tick would silently demand a catalog row nobody asked for (qoder-a2ui's
  // objects may be hand-applied examples), and claude-mem's server only exists when the
  // deployment carries CLAUDE_MEM_URL — a checkbox cannot conjure it.
  assert.ok(!defaults.includes(A2UI_TOOLS_MCP.name));
  assert.ok(!defaults.includes(DECISION_MCP.name));
  assert.ok(!defaults.includes(CLAUDE_MEM_MCP_NAME));
  assert.deepEqual(defaults, [WEBFETCH_MCP.name, MARKITDOWN_MCP.name]);
  // Everything it returns is a real catalog id, in catalog order.
  assert.deepEqual(defaults, ALL_PLUGINS.filter((id) => defaults.includes(id)));
});

test('kagent/claude/codex mapping rows derive per runtime', () => {
  assert.equal(deriveCatalogSelection(deployed(), answer({ runtime: 'kagent', model: NEMOTRON })).rowId, 'nemotron');
  assert.equal(deriveCatalogSelection(deployed(), answer({ runtime: 'claude', model: NEMOTRON })).rowId, 'nemotron-claude');
  assert.equal(deriveCatalogSelection(deployed(), answer({ runtime: 'codex', model: NEMOTRON })).rowId, 'nemotron-codex');
  assert.equal(deriveCatalogSelection(deployed(), answer({ runtime: 'kagent', model: 'mock-gpt' })).rowId, 'mock');
  // The deployed `claude` row carries no runtime key — it is a kagent-runtime row on the
  // paid Sonnet model, which is exactly what the (runtime × model) ask must reproduce.
  assert.equal(deriveCatalogSelection(deployed(), answer({ runtime: 'kagent', model: 'claude-sonnet-4' })).rowId, 'claude');
});

test('the a2ui-tools plugin tick derives the supported twin, never the hand-applied -mcp row', () => {
  const d = deriveCatalogSelection(
    deployed(),
    answer({ pluginIds: [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name] }),
  );
  assert.equal(d.rowId, 'qoder-a2ui');
  assert.match(d.notes.join(' '), /qoder-a2ui-mcp/);
  assert.match(d.notes.join(' '), /collide/);
  assert.deepEqual(d.config.pluginIds, [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name]);
});

test('the decision plugin tick derives the hook row', () => {
  const d = deriveCatalogSelection(
    deployed(),
    answer({ pluginIds: [...defaultSetupPluginIds(), DECISION_MCP.name] }),
  );
  assert.equal(d.rowId, 'qoder-decision');
  assert.deepEqual(d.notes, []);
});

test('an uncovered plugin/row combination drops by priority, keeping a2ui over decision', () => {
  const d = deriveCatalogSelection(
    deployed(),
    answer({ pluginIds: [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name, DECISION_MCP.name] }),
  );
  assert.equal(d.rowId, 'qoder-a2ui');
  // The dropped requirement is said out loud, and the server binding survives the drop:
  // the tick was for a server the tenant can dial, the row flag is the prompt that uses it.
  assert.deepEqual(d.config.pluginIds, [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name, DECISION_MCP.name]);
  // one note for the dropped hook, one for the hand-applied twin the row shares a model with
  assert.equal(d.notes.filter((n) => /decision hook/.test(n)).length, 1);
  assert.equal(d.notes.filter((n) => /collide/.test(n)).length, 1);
});

test('a decision tick on a runtime with no hook row still binds the server', () => {
  const d = deriveCatalogSelection(
    deployed(),
    answer({ runtime: 'claude', model: NEMOTRON, pluginIds: [...defaultSetupPluginIds(), DECISION_MCP.name] }),
  );
  assert.equal(d.rowId, 'nemotron-claude');
  assert.ok(d.config.pluginIds?.includes(DECISION_MCP.name));
  assert.match(d.notes.join(' '), /Laya decision hook/);
});

test('hitl derives the claude-hitl row; runtimes without one drop with a note', () => {
  assert.equal(deriveCatalogSelection(deployed(), answer({ runtime: 'claude', model: NEMOTRON, hitl: true })).rowId, 'claude-hitl');
  const codex = deriveCatalogSelection(deployed(), answer({ runtime: 'codex', model: NEMOTRON, hitl: true }));
  assert.equal(codex.rowId, 'nemotron-codex');
  assert.match(codex.notes.join(' '), /pause for approvals/);
  // `hitl` is a row requirement, not a config field: nothing is stored for it.
  assert.deepEqual(Object.keys(codex.config).sort(), ['agentIds', 'pluginIds']);
});

test('a note is about the row the tenant gets, not the requirement the search gave up', () => {
  // The live shape this caught: claude × nemotron with a2ui, decision and hitl all asked. No
  // claude row renders A2UI, so the loop shrinks to kept=0 and lands on claude-hitl — which
  // pauses durably. `wanted.slice(kept)` still listed hitl, so the dialog created an approvals
  // agent and then told the operator it auto-approves.
  const d = deriveCatalogSelection(
    deployed(),
    answer({
      runtime: 'claude',
      model: NEMOTRON,
      pluginIds: [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name, DECISION_MCP.name],
      hitl: true,
    }),
  );
  assert.equal(d.rowId, 'claude-hitl');
  assert.equal(d.notes.filter((n) => /pause for approvals/.test(n)).length, 0);
  // The two that are genuinely unmet still say so.
  assert.match(d.notes.join(' '), /A2UI surfaces/);
  assert.match(d.notes.join(' '), /Laya decision hook/);
});

test('a whole-list tick stores pluginIds absent, so the deployment decides', () => {
  const d = deriveCatalogSelection(deployed(), answer({ pluginIds: ALL_PLUGINS }));
  assert.equal(d.config.pluginIds, undefined);
  // Every plugin includes a2ui-tools, so the row requirement follows: this is the a2ui twin,
  // and the hand-applied -mcp collision is still what the note warns about.
  assert.deepEqual(d.config.agentIds, ['qoder-a2ui']);
  assert.match(d.notes.join(' '), /qoder-a2ui-mcp/);
});

test('plugin ids are canonicalised: click order and duplicates cannot change the bytes', () => {
  const a = deriveCatalogSelection(deployed(), answer({ pluginIds: [MARKITDOWN_MCP.name, WEBFETCH_MCP.name, WEBFETCH_MCP.name] }));
  const b = deriveCatalogSelection(deployed(), answer({ pluginIds: [WEBFETCH_MCP.name, MARKITDOWN_MCP.name] }));
  assert.deepEqual(a.config, b.config);
  assert.deepEqual(a.config.pluginIds, [WEBFETCH_MCP.name, MARKITDOWN_MCP.name]);
});

test('systemMessage rides into the same config field the Harness tab writes', () => {
  const d = deriveCatalogSelection(deployed(), answer({ systemMessage: 'Plan first, then act.' }));
  assert.equal(d.config.systemMessage, 'Plan first, then act.');
  assert.deepEqual(resolveOnboardConfig(d.config), d.config);
});

test('the platform default prompt is not pinned into the row', () => {
  const d = deriveCatalogSelection(deployed(), answer({ systemMessage: SYSTEM_MESSAGE_PRESETS[0]!.text }));
  assert.equal(d.config.systemMessage, undefined);
  // Whitespace-only means "no override", same rule resolveOnboardConfig applies to a PUT.
  assert.equal(deriveCatalogSelection(deployed(), answer({ systemMessage: '   ' })).config.systemMessage, undefined);
});

test('experimental rows are picked when alone but lose ties to settled ones', () => {
  const d = deriveCatalogSelection(deployed(), answer({ runtime: 'deepseek', model: NEMOTRON }));
  assert.equal(d.rowId, 'deepseek');
  const both: ModelCatalogEntry[] = [
    ...deployed(),
    { id: 'opencode-beta', label: 'beta', model: NEMOTRON, runtime: 'opencode', experimental: true },
    { id: 'opencode', label: 'stable', model: NEMOTRON, runtime: 'opencode' },
  ];
  assert.equal(deriveCatalogSelection(both, answer({ runtime: 'opencode', model: NEMOTRON })).rowId, 'opencode');
});

test('unknown runtime x model throws naming the offered pairs', () => {
  assert.throws(() => deriveCatalogSelection(deployed(), answer({ model: 'gpt-6' })), /no qoder row for model gpt-6[\s\S]*kagent × mock-gpt/);
});

test('invalid shape is rejected, and the derived config passes resolveOnboardConfig', () => {
  assert.throws(() => deriveCatalogSelection(deployed(), answer({ runtime: 'nope' as never })), /unknown runtime/);
  assert.throws(() => deriveCatalogSelection(deployed(), answer({ pluginIds: ['teleport'] })), /unknown plugin/);
  assert.throws(() => deriveCatalogSelection(deployed(), { runtime: 'qoder', model: FLASH } as never), /setup\.pluginIds must be a list/);
  assert.throws(() => deriveCatalogSelection(deployed(), answer({ model: '  ' })), /setup\.model/);
  assert.throws(() => deriveCatalogSelection(deployed(), answer({ systemMessage: 'x'.repeat(4001) })), /too long/);
  assert.throws(() => deriveCatalogSelection(deployed(), answer({ systemMessage: 'a\u0000b' })), /control characters/);
  const d = deriveCatalogSelection(deployed(), answer({ pluginIds: [...defaultSetupPluginIds(), A2UI_TOOLS_MCP.name] }));
  assert.deepEqual(resolveOnboardConfig(d.config), d.config);
});
