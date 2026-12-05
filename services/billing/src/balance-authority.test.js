'use strict';

/**
 * The money-authority grep gate (plan Phase 3: "grep gate finds no readable
 * first-party balance").
 *
 * FlexPrice's wallet is the only spendable balance in this product. That is only
 * true while nothing else holds a number that looks like one, and the way a second
 * balance comes back is quiet: someone stores `balanceTokenCredits` on the billing account
 * for convenience, a page reads it, the gate and the wallet disagree, and a tenant
 * is admitted or blocked on a figure no money ever moved. Three of those already
 * existed here and were deleted in Phase 3 (`ledger.balanceFromLedger`,
 * `billingAccounts.balanceTokenCredits`, the sweep's aggregated debit).
 *
 * So this is a source scan, not a behaviour test: there is no function left to call
 * that would produce the wrong number, which is exactly what it is asserting.
 */

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
// Only shipped source: tests legitimately write the fields this forbids, in order
// to prove they are ignored. The e2e suites are in the scan because a stubbed or
// asserted response is a contract claim too — when it goes stale it says the old
// money model is still true, to whoever reads it next.
const SCAN_ROOTS = ['packages', 'services', 'public', 'scripts', 'e2e', 'e2e-live'];
const SKIP_DIR_NAMES = new Set(['node_modules', 'docs', 'graphify-out', '.code-review-graph', 'test-data', 'dist']);

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return SKIP_DIR_NAMES.has(entry.name) ? [] : sourceFiles(absolute);
    }
    if (!entry.isFile() || !entry.name.endsWith('.js')) return [];
    if (entry.name.endsWith('.test.js') || absolute.includes(`${path.sep}public${path.sep}vendor${path.sep}`)) return [];
    return [absolute];
  });
}

const FILES = SCAN_ROOTS
  .map((root) => path.join(REPO_ROOT, root))
  .filter((dir) => fs.existsSync(dir))
  .flatMap(sourceFiles);

function matchesPerFile(predicate) {
  const hits = [];
  for (const file of FILES) {
    const source = fs.readFileSync(file, 'utf8');
    const found = predicate(source, file);
    if (found) hits.push(`${path.relative(REPO_ROOT, file)}: ${found}`);
  }
  return hits;
}

test('the scan actually covers the money code', () => {
  // A gate that silently stops matching files passes for the rest of its life, so
  // the file list is itself an assertion.
  const relative = FILES.map((file) => path.relative(REPO_ROOT, file));
  for (const expected of [
    'packages/shared-core/src/billing/gate.js',
    'packages/shared-core/src/billing/ledger.js',
    'packages/shared-core/src/billing/sweep.js',
    // The two halves of the FlexPrice path: the façade that names the money
    // operations and the transport that will or will not carry them.
    'packages/shared-core/src/billing/flexprice-client.js',
    'packages/shared-core/src/billing/flexprice-sdk.js',
    // The metered-event writer: it is the only reader-visible namer of an event's
    // provenance fields, so the gate below needs it to actually be in the scan.
    'packages/shared-core/src/billing/billing-outbox.js',
    'services/billing/src/billing-api.js',
    'services/billing/src/auto-recharge-job.js',
    'services/billing/src/recharge-settle.js',
    // The gateway-spend reconciler reads usage records for a past window, so it is exactly
    // where a provenance field would get re-read as money; the scan has to prove it is in scope.
    'services/billing/src/reconcile-gateway-spend.js',
    // The second debit authority: allowlisted below, so the walker has to prove it reaches
    // the file the allowlist names.
    'services/billing/src/usage-debit-job.js',
    'public/js/views/cost.js',
    'e2e/persistent-footer.spec.js',
    'e2e-live/scripts/audit.js',
  ]) {
    assert.ok(relative.includes(expected), `${expected} is not being scanned`);
  }
  assert.ok(FILES.length > 100, `only ${FILES.length} files scanned — the walker is broken`);
});

test('no account-shaped object carries a balance', () => {
  // `status.balanceTokenCredits` is fine and expected: that is the gate's wallet reading.
  // Anything named like the billing *account* is the stored document, and the
  // stored document has no balance field. `[\w$]` not `\w`: JS identifiers take $.
  const read = /(?:^|[^\w$])(?:account|acct|acc|existing|refreshed|stored|billingAccount|patch)\s*\.\s*balanceTokenCredits\b/;
  const violations = matchesPerFile((source) => {
    const hit = source.match(read);
    return hit ? hit[0] : null;
  });
  assert.deepEqual(violations, []);
});

test('nothing reads the ledger journal', () => {
  // `ledgerEntries` is a write-only developer trace since Phase 3. The moment
  // something reads it, a summed balance exists again — and a sum of local rows is
  // the number that used to disagree with the wallet in both directions.
  const ALLOWED = ['packages/shared-core/src/store.js'];
  const violations = matchesPerFile((source, file) => {
    if (ALLOWED.includes(path.relative(REPO_ROOT, file))) return null;
    const hit = source.match(/\blistLedgerEntries\s*\(/);
    return hit ? hit[0] : null;
  });
  assert.deepEqual(violations, []);
});

test('only approved money paths may move credits in FlexPrice', () => {
  // Anything that can add credits without a quoted intent is the double-credit loop this
  // repo had a "manual add credits" button for. The debit side needs a finer rule than
  // "one debit site", because there are genuinely two kinds of debit and collapsing them
  // is how a run ends up charged twice:
  //   - platform-charge-job debits ONE monthly statement, keyed on the billing period, and
  //     its quantity is an invoice total assembled from usage records.
  //   - usage-debit-job debits ONE time window, keyed on `start--end`, and its quantity is
  //     the meter SUM FlexPrice already computed from the gateway-posted events.
  // They are distinct authorities with distinct replay keys, and they are mutually
  // exclusive by price, not by this list: the only money-carrying `ai.usage` meter is
  // `ai-llm-token-credits`, and the ₹83-per-USD `LLM Passthrough Cost` line that used to sit
  // beside it is retired from the seed (see docs/BILLING_FLEXPRICE.md), so the month-end
  // charge and the per-window charge cannot both be live on the same tokens. A THIRD
  // debiter — one that re-derived a price or keyed on something else — is what this gate
  // exists to stop.
  const ALLOWED = [
    'packages/shared-core/src/billing/flexprice-client.js', // the transport itself
    'services/billing/src/recharge-settle.js', // quoted intent → credits, once
    'services/billing/src/platform-charge-job.js', // monthly statement → debit, once
    'services/billing/src/usage-debit-job.js', // metered window → debit, once, idempotent on the window
    'scripts/flexprice-phase5-verify.js', // destructive local money-boundary fixture
    'scripts/flexprice-provision.js', // operator bootstrap: FREE_CREDIT_GRANT
    'scripts/flexprice-phase1-probes.js', // contract probes, no product traffic
    'scripts/flexprice-spike/run.js', // the Phase 0 measurements the probes restate
  ];
  const offenders = new Set();
  for (const file of FILES) {
    const rel = path.relative(REPO_ROOT, file);
    if (ALLOWED.includes(rel)) continue;
    const hit = fs.readFileSync(file, 'utf8').match(/\.(?:topUpWallet|grantPromo|debitWallet)\s*\(/);
    if (hit) offenders.add(`${rel}: ${hit[0]}`);
  }
  assert.deepEqual([...offenders], []);
});

test('the deleted first-party money functions stay deleted', () => {
  const BANNED = ['postEntry', 'refreshBalance', 'balanceFromLedger', 'currentBalanceTokenCredits', 'maybeAutoRecharge'];
  const violations = matchesPerFile((source) => {
    const hit = source.match(new RegExp(`\\b(?:${BANNED.join('|')})\\b`));
    return hit ? hit[0] : null;
  });
  assert.deepEqual(violations, []);
});

test('the browser never does token-credit arithmetic', () => {
  // The SPA renders `balanceInr` / `fundState` from the billing API. A client-side
  // balance comparison is a second place the "is this org out of money" rule can
  // live, and it is the one that can be edited in devtools.
  const violations = matchesPerFile((source, file) => {
    if (!file.startsWith(path.join(REPO_ROOT, 'public'))) return null;
    const hit = source.match(/\bbalance(?:Paise|TokenCredits)\b/);
    return hit ? hit[0] : null;
  });
  assert.deepEqual(violations, []);
});

test('nothing claims the deleted ledger route still exists', () => {
  // `GET /api/billing/ledger` was the browser's window onto the local journal. A
  // stub that still answers it keeps a test green against an endpoint no server
  // has, which is worse than a failure: it looks like coverage of a money path.
  const violations = matchesPerFile((source) => {
    const hit = source.match(/['"]\/api\/billing\/ledger|billing\.getLedger\b/);
    return hit ? hit[0] : null;
  });
  assert.deepEqual(violations, []);
});

// An event's provenance tuple — what the runtime said it billed, the currency it said it
// in, the FX the card stamped, and the rupee value of THIS debit — exists so a human can
// audit a charge after the fact. None of it is a money source: the debit is
// `token_credits`, computed once from the rate card. Sum any of these and you have
// rebuilt the FX multiplication this stage removed, out of the least trustworthy side of
// the boundary (a number the runtime reported). So the name may appear only where the
// tuple is authored, persisted or checked — never where a figure is read back.
test('event provenance is written and audited, never read as money', () => {
  const ALLOWED = [
    'packages/shared-core/src/billing/pricing.js', // computes it from the card + the SDK result
    'packages/shared-core/src/billing/usage.js', // puts it on the usage record
    'packages/shared-core/src/store.js', // re-asserts it on an already-queued outbox row
    'packages/shared-core/src/billing/billing-outbox.js', // stamps it onto the event
    'scripts/flexprice-usage-verify.js', // asserts the stamped payload equals the record
    // No production READER is exempted any more. The one that was — the gateway-spend
    // reconciler, reading the rate a row was priced at so a past window could be compared at
    // the rate it carried — went away with markup pricing: the gateway accrues credits now,
    // the same unit the ledger holds, so a rate moves neither side and the join needs nothing
    // but the multiplier constant. Re-exempting this file means reintroducing a currency
    // conversion into a money read path.
  ];
  const names = ['providerCost', 'providerCurrency', 'fxRateToInr', 'inrCost',
    'provider_cost', 'provider_currency', 'fx_rate_to_inr', 'inr_cost'];
  const violations = matchesPerFile((source, file) => {
    const rel = path.relative(REPO_ROOT, file);
    if (ALLOWED.includes(rel)) return null;
    const hit = source.match(new RegExp(`\\b(?:${names.join('|')})\\b`));
    return hit ? hit[0] : null;
  });
  assert.deepEqual(violations, []);
});

// The credit surfaces render credits. ₹ belongs to the two places money is actually
// denominated: the Cashfree payable and the GST line of the quote/invoice, plus the admin
// run column the server gates. A view that formats a balance through the rupee formatter is
// the second balance this gate exists to make impossible, and it is a lie by construction —
// ₹2,360 bought 3,500 credits, so the ₹ figure beside a credit count is a different
// quantity that happens to share a name.
const RUPEE_VIEWS = [
  'public/js/views/usage.js',
  'public/js/views/cost.js',
  'public/js/views/organization.js',
  'services/billing/src/ui.js',
];
// The formatter's own parameter, i.e. the declaration rather than a use of it.
const FORMATTER_PARAM = /^(?:value|val|amount|tokenCredits|n)$/;

test('a rupee formatter is declared once per credit surface and only ever wraps a rupee-named field', () => {
  for (const rel of RUPEE_VIEWS) {
    const file = path.join(REPO_ROOT, rel);
    assert.ok(FILES.includes(file), `${rel} is not being scanned`);
    const source = fs.readFileSync(file, 'utf8');

    const formatters = source.match(/style:\s*['"]currency['"]/g) || [];
    assert.ok(formatters.length <= 1,
      `${rel} declares ${formatters.length} currency formatters — one ` + "`inr()`" + ' for the payable/GST lines is all a credits page may have');

    for (const [, arg] of source.matchAll(/\binr\(\s*([^()]*)\)/g)) {
      const trimmed = arg.trim();
      if (!trimmed || FORMATTER_PARAM.test(trimmed)) continue; // the declaration, not a call
      // The last name in the expression is the field being formatted: `q.totalInr` and
      // `c.inr` (a GST component) are rupee money, `summary.balanceCredits` is not.
      assert.ok(/[A-Za-z0-9_]*(?:inr|paise)$/i.test(trimmed) && !/credits?\b|balance/i.test(trimmed),
        `${rel}: inr(${trimmed}) formats a credit figure as rupees`);
    }
  }
});
