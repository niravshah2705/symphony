'use strict';

/**
 * The one thing Phase B must not do: move money while it is drawing a chart.
 *
 * `normalizeUsageDetailed` exists because LangGraph buries the cache split one level down
 * (`usage_metadata.input_token_details.cache_read`), and a Context Inspector whose header
 * reads `Cache hit 0%` on an Anthropic run is a broken panel. But the flat reader
 * `normalizeUsage` sits on the billing path:
 *
 *   normalizeUsage → cachedInputTokens → pricing.tokenCountsOf → cacheReadTokens
 *     → priceRun → costTokenCredits → billing-outbox → the FlexPrice quantity
 *
 * so the same field that lights up the panel's cache tile is a priced dimension. This file
 * pins both halves of the separation: the trace path sees the nesting, the ledger does not,
 * and it is written so a future editor cannot satisfy it vacuously — the last test proves
 * the number WOULD move.
 *
 * The reason a swap is dangerous rather than merely wrong is subtler than "cache tokens are
 * cheaper". `@langchain/anthropic` and `@langchain/openai` both FOLD the cache into
 * `input_tokens`, so `inputTokens` is already the whole prompt; `tokenCountsFromTokens`
 * then adds a separately priced `cacheReadTokens` on top of it. While every card row omitted
 * `cache_read_inr_per_mtok` that overlap cost nothing, because an omitted key reads as `0`
 * (credit-rates.js:112). It no longer does: `45483010` priced the cache components on the
 * paid rows — `cache_read` on both families, `cache_write` on the claude rows — so a record
 * carrying both a folded input and a cache split now bills the cached tokens twice, and the last test pins by how much — 1,755 → 2,491
 * credits on this fixture. That is the shadow diff `costTokenCredits` was supposed to catch
 * (Context Inspector plan, step 8), and it is the reason the fix belongs on the LEDGER side:
 * keep `normalizeUsage` cache-blind, which is what the tests above hold in place. Never close
 * the gap by deleting a rate from the card — the LiteLLM callback subtracts the cache
 * components before pricing (`deploy/billing/credit-rates.yaml`), so those rows are correct
 * for the path that fills them and only the folded path overpays.
 */

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-nested-'));
process.env.SOFTWARE_FACTORY_DATA_DIR = TMP_DIR;
process.env.FLEET_ORG_ID = 'org-usage-nested';

const store = require('../store');
const { recordUsage, pickUsage } = require('../billing/usage');
const creditRates = require('@software-factory/shared-core/billing/credit-rates');
const billingOutbox = require('@software-factory/shared-core/billing/billing-outbox');
const { normalizeUsage, normalizeUsageDetailed, deepAgentUsage, deepAgentTurnUsage } = require('./harnesses/contract');
const { contextTraceFields } = require('./context-trace');

test.after(() => { try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {} });

/**
 * Three real Anthropic-via-LangGraph turns: nested details, tool messages in between, and a
 * cache that fills then grows — the shape `buildUsageMetadata` in `@langchain/anthropic`
 * actually produces (`input_tokens` 12k with 10k of it a cache write on the first call,
 * then reads).
 */
const TURNS = [
  { input_tokens: 12_000, output_tokens: 240, total_tokens: 12_240, input_token_details: { cache_read: 0, cache_creation: 10_000 }, output_token_details: { reasoning: 40 } },
  { input_tokens: 20_000, output_tokens: 310, total_tokens: 20_310, input_token_details: { cache_read: 12_000, cache_creation: 6_000 }, output_token_details: { reasoning: 60 } },
  { input_tokens: 30_000, output_tokens: 500, total_tokens: 30_500, input_token_details: { cache_read: 20_000, cache_creation: 4_000 }, output_token_details: { reasoning: 90 } },
];

function nestedMessages() {
  return [
    { type: 'human', content: 'fix the flaky test' },
    { type: 'ai', content: 'reading', tool_calls: [{ name: 'read_file', id: 'call_1', args: { path: 'src/a.js' } }], usage_metadata: TURNS[0] },
    { type: 'tool', name: 'read_file', content: 'x'.repeat(4_000) },
    { type: 'ai', content: 'editing', tool_calls: [{ name: 'edit_file', id: 'call_2', args: { path: 'src/a.js' } }], usage_metadata: TURNS[1] },
    { type: 'tool', name: 'edit_file', content: 'ok' },
    { type: 'ai', content: 'done', usage_metadata: TURNS[2] },
  ];
}

const LLM = { provider: 'anthropic', model: 'claude-sonnet-5' };

test('normalizeUsage, the billing reader, still cannot see the nesting', () => {
  const usage = normalizeUsage(TURNS[1]);

  assert.equal(usage.inputTokens, 20_000, 'the folded prompt size is real');
  assert.equal(usage.outputTokens, 310);
  assert.equal(usage.cachedInputTokens, null, 'the flat key is absent, and nothing dereferences input_token_details');
  assert.equal(usage.cacheCreationInputTokens, null);
  assert.equal(usage.reasoningOutputTokens, null);
  assert.equal(usage.totalTokens, 20_310);
});

test('the sibling reads the same object with the nesting resolved', () => {
  const usage = normalizeUsageDetailed(TURNS[1]);

  assert.deepEqual(usage, {
    inputTokens: 20_000,
    outputTokens: 310,
    cachedInputTokens: 12_000,
    cacheCreationInputTokens: 6_000,
    reasoningOutputTokens: 60,
    totalTokens: 20_310,
  }, 'the same six keys, so mergeUsage and usageDetailsOf still work on it');

  // A provider that reports a flat cache number keeps it; the nesting is a fallback, not an
  // override, so the two spellings cannot double-count.
  const flat = normalizeUsageDetailed({ input_tokens: 1_000, output_tokens: 10, cache_read_input_tokens: 900, input_token_details: { cache_read: 700 } });
  assert.equal(flat.cachedInputTokens, 900);

  // camelCase is what some adapters hand over (and what the OpenAI details use).
  const camel = normalizeUsageDetailed({ inputTokens: 500, outputTokens: 5, inputTokenDetails: { cacheRead: 400, cacheCreation: 50 }, outputTokenDetails: { reasoning: 2 } });
  assert.equal(camel.cachedInputTokens, 400);
  assert.equal(camel.cacheCreationInputTokens, 50);
  assert.equal(camel.reasoningOutputTokens, 2);

  assert.equal(normalizeUsageDetailed(null), null, 'no usage is null, not a zero-filled row');
  assert.deepEqual(
    normalizeUsageDetailed({ input_token_details: { cache_read: 300 } }),
    { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: 300, cacheCreationInputTokens: null, reasoningOutputTokens: null }
  );
});

test('the collapse that reaches billing stays cache-blind; the per-turn series does not', () => {
  const messages = nestedMessages();

  assert.deepEqual(deepAgentUsage(messages), {
    inputTokens: 62_000,
    outputTokens: 1_050,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 63_050,
  }, 'deepAgentUsage is mergeUsage over normalizeUsage — unchanged by Phase B');

  const turns = deepAgentTurnUsage(messages);
  assert.deepEqual(turns.map((usage) => usage.cachedInputTokens), [0, 12_000, 20_000], 'the trace path keeps its own numbers');
});

test('a deepagent run reports a non-zero cache hit from the nested fixture', () => {
  const messages = nestedMessages();
  const fields = contextTraceFields(
    { runtime: 'deepagent', messages, usage: deepAgentUsage(messages) },
    { enabled: true, contextWindow: 200_000, model: 'claude-sonnet-5' }
  );
  const context = fields.metadata.context;

  assert.equal(context.usedTokens, 30_000, 'the header is the last turn\'s full prompt');
  assert.equal(context.cacheHitRate, 66.67, '20k of a 30k prompt was a cache read');
  assert.deepEqual(context.turns.map((turn) => turn.cacheReadTokens), [0, 12_000, 20_000]);
  assert.deepEqual(context.turns.map((turn) => turn.cacheCreationTokens), [10_000, 6_000, 4_000]);
  assert.deepEqual(context.turns.map((turn) => turn.reasoningTokens), [40, 60, 90]);
  assert.ok(fields.generations.length === 3 && fields.generations.every((g) => g.usageDetails.cache_read_input_tokens !== undefined),
    'each span carries the cache dimension the panel plots');
});

test('the ledger is byte-identical with the sibling in place', () => {
  const nested = recordUsage(
    { projectId: 'p-nested', source: 'coder', runId: 'run-nested' },
    { usage: deepAgentUsage(nestedMessages()), costUsd: 0.04 },
    LLM
  );
  // The same run as a caller that has never heard of cache would meter it — the control is
  // the pre-Phase-B code path expressed as data, so the comparison does not depend on which
  // normalizer the harness happened to use.
  const control = recordUsage(
    { projectId: 'p-control', source: 'coder', runId: 'run-control' },
    { usage: { inputTokens: 62_000, outputTokens: 1_050, totalTokens: 63_050 }, costUsd: 0.04 },
    LLM
  );

  assert.ok(nested && control, 'both runs metered');
  assert.deepEqual(nested.usage, control.usage);
  assert.equal(JSON.stringify(nested.usage), JSON.stringify(control.usage), 'byte-identical, key order included');
  assert.deepEqual(nested.usage, {
    inputTokens: 62_000, outputTokens: 1_050, cacheReadTokens: 0, cacheWriteTokens: 0,
    totalTokens: 63_050, reasoningOutputTokens: 0,
  });
  assert.equal(nested.costTokenCredits, control.costTokenCredits);
  assert.equal(nested.costTokenCredits, 1755, '₹261/1M in + ₹1,305/1M out on the card, rounded once at the credit boundary');
  assert.equal(nested.inrCost, control.inrCost);
  assert.equal(nested.rateMatch, 'Card');

  const stored = store.listUsageRecords({ orgId: 'org-usage-nested' }).find((row) => row.runId === 'run-nested');
  assert.equal(JSON.stringify(stored.usage), JSON.stringify(nested.usage), 'what the ledger holds is what was metered, not a re-read');
});

test('not vacuous: the detailed usage would move the record, and a priced cache row would move the money', () => {
  const detailed = {
    inputTokens: 62_000, outputTokens: 1_050, totalTokens: 63_050,
    cachedInputTokens: 32_000, cacheCreationInputTokens: 20_000, reasoningOutputTokens: 190,
  };
  const record = recordUsage({ projectId: 'p-detailed', source: 'coder', runId: 'run-detailed' }, { usage: detailed }, LLM);

  assert.deepEqual(record.usage, {
    inputTokens: 62_000, outputTokens: 1_050, cacheReadTokens: 32_000, cacheWriteTokens: 20_000,
    totalTokens: 63_050, reasoningOutputTokens: 190,
  }, 'so the guard above is about a field that really reaches the ledger');
  assert.equal(record.costTokenCredits, 2491,
    'the card prices both cache components now, so a record whose folded input ALSO carries '
    + 'the split bills the cached tokens twice — this is the delta step 8 shadow-diffs');

  // `withoutCache` is the world this file was written into: a row that omits both cache keys,
  // where the overlap above reads as nothing. `priced` is a dearer read row than the card's
  // (0.2x input against the card's 0.1x), so the three totals must sit in that order — each
  // cache key moves money UP. The ordering is the point, not the specific rate.
  const priced = creditRates.tokenCreditsFromTokens(pickUsage(detailed), {
    input: '261', output: '1305', cacheRead: '52.2', cacheWrite: '326.25',
  });
  const withoutCache = creditRates.tokenCreditsFromTokens(pickUsage(detailed), {
    input: '261', output: '1305', cacheRead: '0', cacheWrite: '0',
  });
  assert.ok(priced > record.costTokenCredits && record.costTokenCredits > withoutCache,
    `a cache row raises this bill, never lowers it: ${withoutCache} (no cache rates) `
    + `-> ${record.costTokenCredits} (the card) -> ${priced} (0.2x read)`);
});

test('context categories and turns never enter the billing payload', () => {
  const report = contextTraceFields(
    { runtime: 'deepagent', messages: nestedMessages(), usage: deepAgentUsage(nestedMessages()) },
    { enabled: true, contextWindow: 200_000 }
  ).metadata.context;
  assert.ok(report.categories.length && report.turns.length, 'the block exists, with the vocabulary this file must not leak');

  const record = recordUsage(
    { projectId: 'p-whitelist', source: 'coder', runId: 'run-whitelist' },
    { usage: deepAgentUsage(nestedMessages()), context: report },
    LLM
  );
  assert.deepEqual(Object.keys(record.usage).sort(),
    ['cacheReadTokens', 'cacheWriteTokens', 'inputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens']);

  const row = billingOutbox.enqueueLlmCost(record, { enabled: true });
  assert.ok(row, 'a nonzero debit queues an outbox row, so the assertions below are not skipped');
  const event = billingOutbox.toEvent(row);
  for (const payload of [record, row, event]) {
    const wire = JSON.stringify(payload);
    for (const forbidden of ['categories', 'cacheHitRate', 'addedTokens', 'unattributed', 'tool_catalog', 'contextWindow', 'charsPerToken']) {
      assert.ok(!wire.includes(forbidden), `${forbidden} is a context word, not a billing property`);
    }
  }
  if (event) {
    assert.deepEqual(Object.keys(event.properties).sort(), [
      'cache_read_tokens', 'cache_write_tokens', 'fx_rate_to_inr', 'input_tokens', 'inr_cost',
      'org_id', 'output_tokens', 'project_id', 'token_credits',
    ], 'the event fields are EVENT_PROPERTIES plus the meter quantity, nothing else');
  }
});
