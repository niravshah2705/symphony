import test from 'node:test';
import assert from 'node:assert/strict';
import { compactTokens, pctCell, span, tokenCell, usdCell, wholePct, listCell } from '../src/copilot/context/format.ts';

/**
 * The formatter that decides whether a figure appears at all.
 *
 * These two cases — a null and a zero — are the whole integrity of the panel, so they are asserted
 * here before anything draws them: `tokenCell(0)` prints `0` and `tokenCell(null)` prints nothing and
 * says it is absent. A formatter that returned `'0'` for null would put a confident false statement on
 * screen for every substrate actor and every pre-cutover conversation, and no other test would notice.
 */
test('an uncollected figure is absent, and zero is a number', () => {
  assert.equal(tokenCell(null).absent, true);
  assert.equal(tokenCell(undefined).absent, true);
  assert.equal(tokenCell(Number.NaN).absent, true, 'a NaN that escaped the mapper must not print as NaN');

  assert.equal(tokenCell(0).absent, false);
  assert.equal(tokenCell(0).text, '0');
  assert.equal(tokenCell(61_000).text, '61,000');
  assert.equal(tokenCell(61_000).title, '61,000 tokens', 'the exact figure is one attribute away');
});

test('the header’s compact form keeps a digit where it still means something', () => {
  assert.equal(compactTokens(999), '999');
  assert.equal(compactTokens(1_480), '1.5k', 'a third of the figure is not lost below 10k');
  assert.equal(compactTokens(2_000), '2k', '.0 is precision nobody measured');
  assert.equal(compactTokens(61_000), '61k');
  assert.equal(compactTokens(200_000), '200k');
  assert.equal(compactTokens(1_400_000), '1.4M');
});

test('a measured rate keeps its decimals, a fill percentage does not', () => {
  assert.equal(pctCell(87.53).text, '87.53%', 'the writer’s rate is not rounded off into a different claim');
  assert.equal(pctCell(30).text, '30%');
  assert.equal(pctCell(null).absent, true);
  assert.equal(pctCell(0).text, '0%', 'a run that hit no cache is a measurement of zero, not an absence');
  assert.equal(wholePct(30.5), '31%', 'a rate rounds');
  assert.equal(wholePct(30.5, true), '30%', 'the fill truncates: the panel never claims tokens the trace did not measure');
  assert.equal(wholePct(99.9, true), '99%', 'and it truncates at the top of the window too, not just at the bottom');
  assert.equal(wholePct(null), '');
});

test('a cost below one cent is still a cost', () => {
  assert.equal(usdCell(0).text, '$0.00');
  assert.equal(usdCell(0.0042).text, '$0.0042', 'a sub-cent turn must not render as free');
  assert.equal(usdCell(1.234).text, '$1.23');
  assert.equal(usdCell(null).absent, true, 'unpriced and free are different sentences');
});

test('a span is stated in the unit that reads without scrolling', () => {
  assert.equal(span('2026-12-23T09:00:00.000Z', '2026-12-23T09:04:00.000Z').text, '4 min');
  assert.equal(span('2026-12-23T09:00:00.000Z', '2026-12-23T11:30:00.000Z').text, '2h 30m');
  assert.equal(span('2026-12-23T09:00:00.000Z', '2026-12-23T09:00:00.000Z').text, '0 min');
  assert.equal(span(null, '2026-12-23T09:00:00.000Z').absent, true);
  assert.equal(span('2026-12-23T10:00:00.000Z', '2026-12-23T09:00:00.000Z').absent, true, 'a negative span is a broken payload, not a duration');
});

test('an empty list is absent, not a blank cell', () => {
  assert.equal(listCell([]).absent, true);
  assert.equal(listCell(['deepagent', 'claude']).text, 'deepagent, claude');
});
