import test from 'node:test';
import assert from 'node:assert/strict';
import { barCaption, caveats, costCell, emptySplitWords, formatCounts, headerLine, NO_TURNS_SENTENCE, panelState, sessionFacts, tableRows, traceRef } from '../src/copilot/context/report.ts';
import { category, report, run } from './fixtures.ts';

/**
 * What the panel says about a payload, asserted as strings.
 *
 * These are the sentences that decide whether an operator trusts a number or re-runs a job that traced
 * fine, so they are tested rather than eyeballed: the header's meaning when a window is missing, the
 * five different absences that must not collapse into "no data", and the notes that qualify an estimate.
 */

test('the header reads as the reference does, when every figure exists', () => {
  const header = headerLine(run());
  assert.equal(header.present, true);
  assert.equal(header.pct, '30%', '61k of 200k truncates to the reference’s 30%, not to a claimed 31%');
  assert.equal(header.used, '61k / 200k');
  assert.equal(header.cache, 'Cache hit 87.53%', 'the writer’s rate survives at full precision');
  assert.equal(header.note, '');
});

test('an unknown window is stated, not inferred from the catalog', () => {
  const header = headerLine(run({ contextWindow: null, usagePct: null }));
  assert.equal(header.pct, '', 'no fill without a window: a percentage needs a denominator the trace reported');
  assert.equal(header.used, '61k used');
  assert.match(header.note, /no context window/i);
});

test('a harness with no cache split shows nothing, not 0%', () => {
  const header = headerLine(run({ cacheHitRate: null }));
  assert.equal(header.cache, '');
  assert.match(header.note, /no cache split/i);
});

test('a run that reported no total has no header at all', () => {
  const header = headerLine(run({ usedTokens: null, usagePct: null, cacheHitRate: null }));
  assert.equal(header.present, false);
  assert.equal(header.used, '');
  assert.match(header.note, /no context total/i);
  assert.equal(headerLine(null).present, false);
});

test('five absences stay five sentences', () => {
  assert.equal(panelState({ loading: false, error: '', report: null, started: false }).kind, 'empty');
  assert.equal(panelState({ loading: true, error: '', report: null, started: true }).kind, 'loading');
  assert.equal(panelState({ loading: false, error: 'BFF unreachable', report: null, started: true }).kind, 'error');

  const forReason = (reason: string) => panelState({ loading: false, error: '', report: report({ reason: reason as never, available: reason === 'collected' }), started: true });
  assert.equal(forReason('collected').kind, 'ready');
  assert.equal(forReason('no-traces').kind, 'empty');
  assert.match(forReason('no-traces').detail, /predates|retention/, 'the two reasons a conversation has no traces, both named');
  assert.equal(forReason('unattributed').kind, 'unattributed');
  assert.match(forReason('unattributed').detail, /org tag|tenant/i);
  assert.equal(forReason('not-instrumented').kind, 'uninstrumented');
  assert.match(forReason('not-instrumented').detail, /tokens per call/i);
  assert.equal(forReason('unreadable').kind, 'unreadable');
  assert.match(forReason('unreadable').detail, /cut off|Raw/i, 'the escape hatch is named in the explanation');
});

test('the tables list every category, with a dashed cell where nothing was collected', () => {
  const session = tableRows(run(), 'session');
  assert.deepEqual(session.map((r) => r.label), ['Code Mode', 'Thinking', 'Files', 'Messages']);
  assert.equal(session[0]!.tokens.text, '18,000');
  assert.equal(session[0]!.share.text, '29.51%');
  assert.equal(session[0]!.source, 'reported');
  assert.equal(session[2]!.source, 'segmented');

  const setup = tableRows(run(), 'setup');
  assert.deepEqual(setup.map((r) => r.label), ['Tool catalog', 'Skills', 'System', 'AGENTS.md (global)', 'MCP instructions', 'Unattributed']);
  const agentsMd = setup.find((r) => r.id === 'agents_md')!;
  assert.equal(agentsMd.absent, true, 'no runtime in this repo injects AGENTS.md, so the row exists and is empty');
  assert.equal(agentsMd.tokens.text, '', 'and it prints no digit — not 0, not “—”, nothing a reader can misread');
  assert.equal(agentsMd.tokensValue, null);
});

test('a run with no split renders the taxonomy, unmeasured', () => {
  const rows = tableRows(run({ categories: [] }), 'setup');
  assert.equal(rows.length, 6);
  assert.ok(rows.every((r) => r.absent && r.tokensValue === null && r.shareValue === null));
  assert.equal(tableRows(null, 'session').length, 4, 'even with no run at all the panel names what it could not read');
});

test('a payload category keeps its own label and table', () => {
  const rows = tableRows(run({ categories: [category('vector_store', 'Vector recall', 'setup', 900, { source: 'static' })] }), 'setup');
  assert.deepEqual(rows.map((r) => r.label), ['Vector recall'], 'the writer’s words win; the mirror only fills the empty case');
  assert.equal(rows[0]!.source, 'estimated', 'a static figure is labelled as one');
});

test('the facts block reads the payload, and a missing cost is absent', () => {
  const facts = new Map(sessionFacts(report()).map((f) => [f.label, f.value]));
  assert.equal(facts.get('Runs')!.text, '1');
  assert.equal(facts.get('Model turns')!.text, '13');
  assert.equal(facts.get('Models')!.text, 'claude-sonnet-4-5');
  assert.equal(facts.get('Harnesses')!.text, 'deepagent');
  assert.equal(facts.get('Cost')!.text, '$0.42');
  assert.equal(costCell(null).absent, true);
  assert.equal(costCell(0).text, '$0.00', 'free is a real answer');
  assert.equal(costCell(0.0042).text, '$0.0042');

  const nothing = report({ session: { ...report().session, runs: 0, turns: 0, models: [], harnesses: [], firstAt: null, lastAt: null, costUsd: null, usedTokens: null, contextWindow: null, usagePct: null, cacheHitRate: null, peakTotalTokens: null } });
  const empty = new Map(sessionFacts(nothing).map((f) => [f.label, f.value]));
  assert.equal(empty.get('Models')!.absent, true);
  assert.equal(empty.get('First trace')!.absent, true);
  assert.equal(empty.get('Runs')!.text, '0', 'no runs is a count, not an absence');
});

test('the tool tally reads as a sentence', () => {
  assert.equal(formatCounts({ Read: 9, Grep: 3, Edit: 2 }), '9 Read, 3 Grep, 2 Edit');
  assert.equal(formatCounts({}), '');
  assert.equal(formatCounts(undefined), '');
});

test('notes appear exactly when the payload says they should', () => {
  assert.deepEqual(caveats(report()), ['Token counts are estimated at 3 characters per token; the provider’s own usage row is the measured figure.']);

  const cut = report({ ceilings: { maxRoots: 20, maxBars: 48, truncatedRuns: true }, bars: [] });
  const notes = caveats({ ...cut, current: run({ truncated: true, droppedLeadingTurns: 41 }), runs: [run({ truncated: true, droppedLeadingTurns: 41 })] });
  assert.ok(notes.some((n) => n.includes('newest 20 runs')), 'a capped read has to say the totals are not the session’s');
  assert.ok(notes.some((n) => n.includes('oldest 41 were dropped')));

  const thin = report({
    collected: { window: false, cache: false, categories: false, turns: false, cost: false },
    current: run({ reason: 'derived-from-children', estimated: false, cacheHitRate: null, categories: [] }),
  });
  const thinNotes = caveats(thin);
  assert.ok(thinNotes.some((n) => /no cache split/i.test(n)));
  assert.ok(thinNotes.some((n) => /no per-category split/i.test(n)));
  assert.ok(thinNotes.some((n) => /summed from the per-turn generations/i.test(n)));
  assert.ok(!thinNotes.some((n) => /characters per token/i.test(n)), 'nothing is estimated here, so nothing says so');
});

test('a cap that emptied the turn list says that, instead of counting from zero', () => {
  const emptied = run({ turns: [], truncated: true, droppedLeadingTurns: 41 });
  const notes = caveats(report({ current: emptied, runs: [emptied], bars: [] }));
  const note = notes.find((n) => /cap/.test(n)) ?? '';

  assert.match(note, /No turns of this run survived/, 'the reader needs the reason the chart is empty, not another empty chart');
  assert.match(note, /oldest 41/, 'and how much fell outside the window');
  assert.equal(/reported 0 of/.test(note), false, '"reported 0 of more turns" is not a sentence anyone can act on');
});

test('the empty chart names an absence and offers no number to misread', () => {
  assert.match(NO_TURNS_SENTENCE, /^No per-turn usage/, 'it says which half is missing, not that the run was empty');
  assert.match(NO_TURNS_SENTENCE, /per trace/, 'and where the figures do live, so the reader knows the trace exists');
  assert.equal(/\d/.test(NO_TURNS_SENTENCE), false, 'a digit in an empty state is the zero this panel exists to refuse');
});

test('the empty treemap names which of its three absences it is showing', () => {
  assert.match(emptySplitWords(true, true), /too small to draw/, 'tiles were reported; the box has no room for them');
  assert.match(emptySplitWords(false, true), /the total is known, the breakdown is not/);

  const nothing = emptySplitWords(false, false);
  assert.match(nothing, /neither a total nor a split/);
  assert.equal(/is known/.test(nothing), false, 'a run with no total must not promise one — that is the sentence an operator then hunts the number for');
});

test('the window bar explains a width only when it drew one', () => {
  assert.equal(barCaption('window', true), 'Full width is the context window.');
  assert.match(barCaption('used', true), /no window on this trace/);

  const bare = barCaption('used', false);
  assert.match(bare, /no width to explain/);
  assert.equal(/used context/.test(bare), false, 'an empty rule over that sentence is the panel describing a quantity it never received');
});

test('a trace id is copyable, and there is no dead anchor', () => {
  const dark = traceRef('');
  assert.equal(dark.href, '', 'the self-hosted console is unexposed by invariant: an anchor to it would read as a bug');
  assert.match(dark.words, /copy the trace id/i);

  const open = traceRef('https://langfuse.example/');
  assert.equal(open.href, 'https://langfuse.example/project');
  assert.equal(traceRef('   ').href, '', 'whitespace is not a deployment that exposes a console');
});
