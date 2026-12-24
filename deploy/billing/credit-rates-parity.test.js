'use strict';

// The LiteLLM callback prices a run in Python (fleet-local/deploy/litellm/credit_rates.py)
// and the orchestrator prices the same run in JS (packages/shared-core/src/billing/credit-rates.js).
// Two implementations of one money formula is exactly the hazard this repo keeps calling out
// — three disconnected rate tables used to exist, and `scripts/flexprice-provision.js` deleted
// 14 `rate-*` prices because "a copy of a table nothing read" is worse than no table.
//
// So this file makes the copy an enforced one: same card bytes, same normalized rows, same
// integer out of the same vectors. A divergence is a test failure rather than an invoice that
// quietly disagrees with the rate card, which is the only way a second implementation is ever
// allowed to exist.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const rates = require('@software-factory/shared-core/billing/credit-rates');

const ROOT = path.resolve(__dirname, '..', '..');
const CARD_PATH = path.join(ROOT, 'deploy', 'billing', 'credit-rates.yaml');
const PY_DIR = 'fleet-local/deploy/litellm';

// The Python reader's answer for these rows and vectors, read from stdin as JSON so no
// shell quoting is involved. `-B` keeps it from writing __pycache__ into the repo.
const PY_DRIVER = `
import json, sys
sys.path.insert(0, ${JSON.stringify(PY_DIR)})
import credit_rates as cr
card = cr.load_card(sys.argv[1])
spec = json.load(sys.stdin)
out = {
    'models': card['models'],
    'providers': card['providers'],
    'defaults': card['defaults'],
    'vectors': [],
}
for v in spec['vectors']:
    prices = cr.price_for(card, model=v.get('model'), provider=v.get('provider'))
    out['vectors'].append({
        'label': v['label'],
        'match': prices['match'],
        'tokenCredits': cr.token_credits_from_tokens(v['counts'], prices),
    })
print(json.dumps(out))
`;

function python(spec) {
  const proc = spawnSync('python3', ['-B', '-c', PY_DRIVER, CARD_PATH], {
    cwd: ROOT,
    input: JSON.stringify(spec),
    encoding: 'utf8',
    env: { ...process.env, FLEET_CREDIT_RATES_FILE: '' },
  });
  if (proc.status !== 0) {
    // A missing interpreter is a failure, not a skip: a money-parity test that silently
    // does not run is coverage of a path that does not exist.
    throw new Error(`python3 failed (${proc.status}): ${String(proc.stderr || proc.error || '').trim()}`);
  }
  return JSON.parse(proc.stdout);
}

const VECTORS = [
  // The two figures the JS money path pins in packages/shared-core/src/billing/money-flow.test.js.
  { label: 'claude 100k in + 20k out', model: 'claude-sonnet-5', provider: 'claude', counts: { inputTokens: 100000, outputTokens: 20000 }, want: 5220 },
  { label: 'claude 1k out', model: 'claude-sonnet-5', provider: 'claude', counts: { outputTokens: 1000 }, want: 131 },
  // The rounding happens ONCE, at the credit boundary — not per component.
  { label: 'codex provider row', model: 'unknown-model', provider: 'codex', counts: { inputTokens: 100000, outputTokens: 20000 }, want: 3915 },
  { label: 'unpriced everything falls to defaults', model: 'zzz', provider: 'zzz', counts: { inputTokens: 1234, outputTokens: 567 }, want: null },
  { label: 'zero usage is a real zero', model: 'claude-sonnet-5', provider: 'claude', counts: {}, want: 0 },
  // Non-zero cache rates, pinned in BOTH languages: `cache_read_inr_per_mtok` and
  // `cache_write_inr_per_mtok` exist because workstream A puts Anthropic breakpoints on the served
  // rows, and an agent turn's usage arrives as four components — the fresh part of the prompt, the
  // prefix read from cache, the prefix written to it, and the completion. A card that priced the
  // cache legs at nothing would still agree with itself in two languages, so parity alone proves
  // nothing here; the figures are what make the vector say something.
  {
    label: 'cache reads at the card rate',
    model: 'claude-sonnet-5',
    provider: 'claude',
    counts: { inputTokens: 99000, cacheReadTokens: 1000, cacheWriteTokens: 500 },
    // 99000×261 + 1000×26.1 + 500×326.25 = 26.028225 INR → 2603 token credits.
    want: 2603,
  },
  {
    label: 'a cached agent turn prices on all four components',
    model: 'claude-sonnet-5',
    provider: 'claude',
    counts: { inputTokens: 40000, outputTokens: 3000, cacheReadTokens: 30000, cacheWriteTokens: 12000 },
    // The read is 10% of the input rate and the write 125%, so a turn that re-sends a 42k-token
    // prefix costs 19.053 INR instead of the 27.693 INR the same tokens cost uncached.
    want: 1905,
  },
  { label: 'free model priced at zero explicitly', model: 'free-model', provider: 'free', counts: { inputTokens: 500000, outputTokens: 500000 }, want: null },
];

test('python and js read the same normalized rows from the same card bytes', () => {
  const card = rates.loadCard({ file: CARD_PATH });
  const py = python({ vectors: [] });
  const plain = (rows) => Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, {
    input: v.input, output: v.output, cacheRead: v.cacheRead, cacheWrite: v.cacheWrite,
  }]));
  assert.deepEqual(py.models, plain(card.models), 'models rows diverged');
  assert.deepEqual(py.providers, plain(card.providers), 'providers rows diverged');
  assert.deepEqual(py.defaults, { model: {
    input: card.defaults.model.input, output: card.defaults.model.output,
    cacheRead: card.defaults.model.cacheRead, cacheWrite: card.defaults.model.cacheWrite,
  } }, 'defaults.model diverged');
});

test('every token vector prices identically in both languages', () => {
  const card = rates.loadCard({ file: CARD_PATH });
  const js = VECTORS.map((v) => {
    const prices = rates.priceFor({ model: v.model, provider: v.provider }, { card });
    return { label: v.label, match: prices.match, tokenCredits: rates.tokenCreditsFromTokens(v.counts, prices) };
  });
  const py = python({ vectors: VECTORS.map(({ label, model, provider, counts }) => ({ label, model, provider, counts })) });
  assert.deepEqual(py.vectors, js, 'the two rate-card readers disagree about money');
});

test('the pinned figures are the ones the money-flow test asserts', () => {
  const card = rates.loadCard({ file: CARD_PATH });
  for (const v of VECTORS) {
    if (v.want === null) continue;
    const prices = rates.priceFor({ model: v.model, provider: v.provider }, { card });
    assert.equal(rates.tokenCreditsFromTokens(v.counts, prices), v.want, `${v.label} (js)`);
    const py = python({ vectors: [v] });
    assert.equal(py.vectors[0].tokenCredits, v.want, `${v.label} (python)`);
  }
});

test('the python reader falls back through the same ladder and says so', () => {
  const py = python({ vectors: [
    { label: 'card', model: 'claude-sonnet-5', provider: 'codex', counts: { outputTokens: 1 } },
    { label: 'provider', model: 'not-a-model', provider: 'codex', counts: { outputTokens: 1 } },
    { label: 'default', model: 'not-a-model', provider: 'not-a-provider', counts: { outputTokens: 1 } },
  ] });
  assert.deepEqual(py.vectors.map((v) => v.match), ['Card', 'Provider', 'Default'],
    'match is how an operator counts unpriced traffic; the ladder must be identical');
});

test('a missing card yields a loud zero rather than an invented price', () => {
  const proc = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, ${JSON.stringify(PY_DIR)})
import credit_rates as cr
try:
    cr.load_card('/nonexistent/credit-rates.yaml')
except cr.CreditRatesError as exc:
    print(exc.kind)
`], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(proc.stdout.trim(), 'missing',
    'the callback turns this into token_credits=0 with rate_match=Missing instead of pricing from a guess');
});
