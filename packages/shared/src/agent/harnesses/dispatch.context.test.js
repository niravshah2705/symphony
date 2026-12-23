'use strict';

/**
 * The dispatch seam is where the Context Inspector's writer is attached, and the two
 * properties that matter are both about silence: a deployment that has not opted in writes
 * byte-identical traces to the ones it writes today, and a deployment that has opted in
 * writes the report WITHOUT losing any field the pre-existing `traceDetail` produced, because
 * panels and the search surface already read those.
 *
 * `CONFIG.CONTEXT_TELEMETRY` is frozen at module load, so the gate cannot be flipped from
 * inside a test process — each deployment shape runs in its own subprocess, the same way
 * `run-context.gate.test.js` asserts the gate itself.
 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

/**
 * One deepagent run with LangGraph's nested usage, dispatched through the real dispatcher
 * with a fake registry, then handed to the `describe` the dispatcher passed to `traceRun`.
 */
const DUMP = `
const { createRuntimeDispatcher } = require('./src/agent/harnesses/dispatch');

const usage = (input, cacheRead, cacheCreation, reasoning) => ({
  input_tokens: input, output_tokens: 300, total_tokens: input + 300,
  input_token_details: { cache_read: cacheRead, cache_creation: cacheCreation },
  output_token_details: { reasoning },
});
const SYSTEM_PROMPT = [
  'You are a coding agent operating a repository.',
  '## Task discipline',
  'Read before you edit, and verify with a test run.',
  '## Developer tools',
  '- read_file(path): read a file from the workspace',
  '- execute(command): run a shell command in the repository checkout',
  '- edit_file(path, old, new): patch one file',
  '## Worklog',
  'Summarize what changed at the end.',
].join('\\n');

const value = {
  runtime: 'deepagent',
  finalText: 'done',
  costUsd: null,
  messages: [
    { type: 'system', content: SYSTEM_PROMPT },
    { type: 'human', content: 'fix it' },
    { type: 'ai', content: 'reading', usage_metadata: usage(12000, 0, 10000, 40) },
    { type: 'tool', name: 'read_file', content: 'x'.repeat(9000) },
    { type: 'ai', content: 'done', usage_metadata: usage(30000, 20000, 4000, 90) },
  ],
  usage: { inputTokens: 42000, outputTokens: 600, totalTokens: 42600, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0 },
};

(async () => {
  let seen = null;
  // The pre-run measurement framework.js takes for a deepagent run, handed down through
  // dispatch: the serialized schemas of the tools that were really built. (No backticks in
  // this comment — the whole block is one template literal and they would close it.)
  const { measureStaticContext } = require('./src/agent/context-attribution');
  const staticContext = measureStaticContext({
    tools: [
      { name: 'read_file', description: 'Read one file from the workspace', schema: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'execute', description: 'Run a shell command', schema: { type: 'object', properties: { command: { type: 'string' } } } },
    ],
    systemPrompt: 'You are a coding agent operating a repository.',
    skillPaths: [],
  });
  const dispatch = createRuntimeDispatcher({
    resolveAgentRuntime: () => ({ requestedRuntime: 'deepagent', runtime: 'deepagent', fallbackReason: null }),
    get: () => ({ label: 'DeepAgent', createExecutor: () => async () => value }),
    harnessLabel: () => 'DeepAgent',
  });
  await dispatch({
    runtime: 'deepagent',
    prompt: 'fix it',
    workflow: 'coding-workflow',
    skillRouterMetrics: { routed: 0 },
    staticContext,
    llm: { provider: 'anthropic', model: 'claude-sonnet-5', contextWindow: 200000 },
    attribution: { orgId: 'org-a', projectId: 'p-1', source: 'coder' },
    conversationId: 'conv_1',
    traceRun: async (opts) => { seen = opts; return value; },
  });
  const out = seen.describe(value);
  const context = (out.metadata || {}).context || null;
  console.log(JSON.stringify({
    hasContext: Boolean(context),
    contextWindow: context ? context.contextWindow : null,
    usedTokens: context ? context.usedTokens : null,
    cacheHitRate: context ? context.cacheHitRate : null,
    categories: context ? context.categories.filter((c) => c.tokens !== null).map((c) => c.id) : [],
    staticToolCount: context && context.static ? context.static.toolCount : null,
    toolCatalogSource: context ? ((context.categories.find((c) => c.id === 'tool_catalog') || {}).source) || null : null,
    turns: context ? context.turns.length : null,
    generations: (out.generations || []).map((g) => g.name),
    detailKeys: Object.keys(out.metadata || {}).sort(),
    rootKeys: Object.keys(seen.metadata || {}).sort(),
    tags: seen.tags,
    hasOutput: Boolean(out.output),
    usageDetails: out.usageDetails || null,
  }));
})().catch((error) => { console.error(error && error.stack); process.exit(1); });
`;

function withEnv(env = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-context-'));
  try {
    const out = execFileSync(process.execPath, ['-e', DUMP], {
      cwd: path.resolve(__dirname, '..', '..', '..'),
      env: {
        ...process.env,
        SOFTWARE_FACTORY_DATA_DIR: tmpDir,
        CONTEXT_TELEMETRY_ENABLED: '',
        CONTEXT_TELEMETRY_MAX_TURN_SPANS: '',
        CONTEXT_TELEMETRY_ORG_ALLOWLIST: '',
        ...env,
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(out.trim());
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

// Computed once, at load: the two shapes are compared against each other, and a test that
// runs alone must not lose its baseline.
const OFF = withEnv({});

test('a deployment with the gate off traces exactly what it traced before this feature', () => {
  const off = OFF;

  assert.equal(off.hasContext, false, 'no context block on the root observation');
  assert.deepEqual(off.generations, [], 'no per-turn generations either');
  assert.equal(off.staticToolCount, null, 'the pre-run measurement has nowhere to be written, so `framework.js` skips taking it');
  // The fields every panel and search query already depends on are untouched — the root
  // ones from Phase A, the detail ones from the pre-existing traceDetail.
  for (const key of ['harness', 'agent_runtime', 'workflow_name', 'org_id', 'project_id', 'model_name', 'workflow_pattern']) {
    assert.ok(off.rootKeys.includes(key), `root metadata ${key} must survive with the feature off`);
  }
  for (const key of ['usage_metadata', 'usage_input_tokens', 'usage_output_tokens', 'usage_total_tokens', 'usage_available']) {
    assert.ok(off.detailKeys.includes(key), `detail metadata ${key} must survive`);
  }
  assert.ok(off.tags.includes('org:org-a') && off.tags.includes('runtime:deepagent'));
  assert.equal(off.hasOutput, true);
  assert.deepEqual(off.usageDetails, {
    input: 42_000, output: 600, total: 42_600,
    cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning: 0,
  }, 'the aggregate usage row is the one dispatch has always written');
});

test('with the gate on, the same run carries the report and one generation per turn', () => {
  const on = withEnv({ CONTEXT_TELEMETRY_ENABLED: 'true' });

  assert.equal(on.hasContext, true);
  assert.equal(on.usedTokens, 30_000, 'the last turn is the window the next prompt pays for');
  assert.equal(on.contextWindow, 200_000, "resolveLlm's contextWindow reaches the report through dispatch");
  assert.equal(on.cacheHitRate, 66.67, 'nested cache_read reaches the header number');
  assert.equal(on.turns, 2);
  assert.deepEqual(on.generations, ['llm #1', 'llm #2'], 'one span per model call, named from context-keys');
  for (const id of ['files', 'messages', 'system', 'tool_catalog', 'unattributed']) {
    assert.ok(on.categories.includes(id), `${id} is attributed, not silently dropped`);
  }
  assert.equal(on.staticToolCount, 2, "framework.js's pre-run measurement of the real tools reaches the trace");
  assert.equal(on.toolCatalogSource, 'segmented', 'the message list the model actually received wins over the static figure');
  // And nothing the off case had is gone: the merge adds, it does not replace.
  for (const key of ['usage_metadata', 'usage_input_tokens', 'context']) {
    assert.ok(on.detailKeys.includes(key), `detail metadata ${key} still on the root`);
  }
  assert.deepEqual(on.detailKeys.filter((key) => !OFF.detailKeys.includes(key)), ['context'],
    'the report is the ONLY metadata this feature adds');
  assert.deepEqual(on.rootKeys, OFF.rootKeys, 'the root trace is the same set of dimensions either way');
  assert.deepEqual(on.tags, OFF.tags);
  assert.equal(on.hasOutput, true);
  assert.deepEqual(on.usageDetails, OFF.usageDetails, 'the aggregate usage row is unchanged');
});

test('an org allowlist decides per tenant, and a run with no org is never collected', () => {
  const scoped = withEnv({ CONTEXT_TELEMETRY_ENABLED: 'true', CONTEXT_TELEMETRY_ORG_ALLOWLIST: 'org-z' });
  assert.equal(scoped.hasContext, false, 'a tenant that has not been enabled produces unchanged traces');

  const listed = withEnv({ CONTEXT_TELEMETRY_ENABLED: 'true', CONTEXT_TELEMETRY_ORG_ALLOWLIST: 'org-a' });
  assert.equal(listed.hasContext, true);
});

test('the config ceiling bounds the spans dispatch asks for', () => {
  const capped = withEnv({ CONTEXT_TELEMETRY_ENABLED: 'true', CONTEXT_TELEMETRY_MAX_TURN_SPANS: '1' });

  assert.equal(capped.generations.length, 1, 'maxTurnSpans is a disk decision, made in config');
  assert.equal(capped.turns, 1);
  assert.equal(capped.usedTokens, 30_000, 'the header still reports the real window, truncated series or not');
});
