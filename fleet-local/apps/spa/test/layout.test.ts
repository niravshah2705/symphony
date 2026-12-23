import test from 'node:test';
import assert from 'node:assert/strict';
import { barGeometry, barHeight, barSeries, countFits, fitLabel, labelFits, labelStride, treemap, windowLayout, MIN_LABEL_SHARE, type TreemapInput } from '../src/copilot/context/layout.ts';
import { bars, categories, report, run } from './fixtures.ts';
import type { ContextBar } from '../src/types.ts';

/**
 * The geometry the panel's two charts are drawn from, checked as arithmetic.
 *
 * A treemap makes one promise with its body: a tile twice another's area is twice its tokens. That is
 * exactly the claim a reader eyeballs, and it is exactly the claim a "tidy up the layout" change
 * breaks first. The same goes for the bar series, whose nulls must stay null on the way to the screen.
 */

const EPS = 1e-6;
const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  a.x + a.w > b.x + EPS && b.x + b.w > a.x + EPS && a.y + a.h > b.y + EPS && b.y + b.h > a.y + EPS;

const area = (r: { w: number; h: number }) => r.w * r.h;
const aspect = (r: { w: number; h: number }) => (r.h > 0 ? Math.max(r.w / r.h, r.h / r.w) : Infinity);

function inputs(values: [string, number][]): TreemapInput[] {
  return values.map(([key, value]) => ({ key, label: key, value }));
}

test('a tile’s area is its share of the total, to the pixel', () => {
  const cats = categories();
  const items: TreemapInput[] = cats
    .filter((c) => c.tokens !== null)
    .map((c) => ({ key: c.id, label: c.label, value: c.tokens as number }));
  const rects = treemap(items, 340, 272);
  const total = items.reduce((sum, i) => sum + (i.value ?? 0), 0);

  assert.equal(rects.length, items.length, 'every measured category is drawn, including the 1% ones');
  for (const rect of rects) {
    const expected = ((rect.value as number) / total) * 340 * 272;
    assert.ok(Math.abs(area(rect) - expected) / expected < 1e-6, `${rect.key}: area ${area(rect)} should be ${expected}`);
  }
});

test('rects do not overlap, stay in the box, and cover it', () => {
  const rects = treemap(inputs([['a', 18_000], ['b', 9_000], ['c', 16_000], ['d', 5_000], ['e', 6_000], ['f', 3_000], ['g', 2_400], ['h', 1_600], ['i', 400], ['j', 60]]), 340, 272);
  for (const rect of rects) {
    assert.ok(rect.x >= -EPS && rect.y >= -EPS, `${rect.key} starts inside the box`);
    assert.ok(rect.x + rect.w <= 340 + EPS && rect.y + rect.h <= 272 + EPS, `${rect.key} ends inside the box`);
  }
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      assert.ok(!overlaps(rects[i]!, rects[j]!), `${rects[i]!.key} overlaps ${rects[j]!.key}`);
    }
  }
  const covered = rects.reduce((sum, r) => sum + area(r), 0);
  assert.ok(Math.abs(covered - 340 * 272) < 1, `the tiles fill the plot (${covered} of ${340 * 272})`);
});

test('squarified, because a 1% row would be one pixel tall', () => {
  const items = inputs([['a', 18_000], ['b', 9_000], ['c', 16_000], ['d', 5_000], ['e', 6_000], ['f', 3_000], ['g', 2_400], ['h', 1_600]]);
  const rects = treemap(items, 340, 272);
  // The naive alternative: full-width rows stacked by share, which is what a first implementation writes.
  const total = items.reduce((sum, i) => sum + (i.value ?? 0), 0);
  const naive = items.map((i) => ({ w: 340, h: ((i.value as number) / total) * 272 }));
  const worstNaive = Math.max(...naive.map(aspect));
  const worstSquared = Math.max(...rects.map(aspect));

  assert.ok(worstSquared < worstNaive / 4, `squarified worst aspect ${worstSquared.toFixed(1)} should beat rows at ${worstNaive.toFixed(1)}`);
  assert.ok(worstSquared < 8, 'no tile is a stripe');
  const smallest = rects.reduce((a, b) => (area(a) < area(b) ? a : b));
  assert.ok(Math.min(smallest.w, smallest.h) >= 5, 'the smallest tile is still a visible square, not a hairline');
});

test('a small tile keeps its area and loses only its label', () => {
  const rects = treemap(inputs([['big', 90], ['thin', 1.2], ['tiny', 0.4]]), 340, 272);
  const thin = rects.find((r) => r.key === 'thin')!;
  const big = rects.find((r) => r.key === 'big')!;

  assert.ok(thin.share < MIN_LABEL_SHARE, 'the case is the sub-1.5% one the legend exists for');
  assert.equal(labelFits(thin), false, 'no room for words');
  assert.equal(labelFits(big), true);
  assert.ok(area(thin) > 0, 'and yet it is drawn: dropping it would make every other area a lie');
});

test('a tile names itself, or it does not speak at all', () => {
  assert.deepEqual(fitLabel('Files', 60), { text: 'Files', cut: false, readable: true });
  const mutilated = fitLabel('Tool catalog', 54);
  assert.equal(mutilated.text, 'Tool…');
  assert.equal(mutilated.readable, false, 'a five-letter prefix of a twelve-letter name is a colour with no name');
  const tail = fitLabel('Messages', 60);
  assert.ok(tail.cut && tail.readable, `a cut that keeps the recognition is still a label (${tail.text})`);
  assert.equal(fitLabel('Code Mode', 76).readable, true);
  assert.equal(fitLabel('Skills', 0).readable, false, 'an unmeasured box is not a place for words');
  assert.equal(fitLabel('AGENTS.md (global)', 90).readable, false, 'the longest taxonomy name needs a real tile, not a sliver');
});

test('nothing measured draws nothing', () => {
  assert.deepEqual(treemap([], 340, 272), []);
  assert.deepEqual(treemap(inputs([['a', 0], ['b', 10], ['c', Number.NaN], ['d', null as unknown as number]]), 0, 272), [], 'a zero-width box has no geometry');
  const only = treemap(inputs([['a', 10]]), 200, 100);
  assert.equal(only.length, 1);
  assert.deepEqual({ x: only[0]!.x, y: only[0]!.y, w: only[0]!.w, h: only[0]!.h }, { x: 0, y: 0, w: 200, h: 100 });
  assert.equal(countFits(only[0]!), true);
});

/* --------------------------------------------------------------- window bar */

test('with a window, the bar is the window and the rest is free', () => {
  const layout = windowLayout(categories(), 61_000, 200_000);
  const drawn = layout.segments.reduce((sum, s) => sum + s.pct, 0);

  assert.equal(layout.basis, 'window');
  assert.equal(layout.segments.length, 8, 'the two uncollected tiles contribute no segment');
  assert.ok(Math.abs(drawn + layout.remainderPct + (layout.freePct ?? 0) - 100) < 0.1, `segments, remainder and free fill the bar (${drawn}+${layout.remainderPct}+${layout.freePct})`);
  assert.equal(layout.freePct, 69.5, '61k of 200k leaves 69.5%');
  const skills = layout.segments.find((s) => s.id === 'skills')!;
  assert.equal(skills.pct, Number(((3_000 / 200_000) * 100).toFixed(2)));
});

test('without a window the bar is the used context, and it says so', () => {
  const layout = windowLayout(categories(), 61_000, null);
  assert.equal(layout.basis, 'used');
  assert.equal(layout.freePct, null, 'no invented slack: an unknown window is not an empty one');
  const drawn = layout.segments.reduce((sum, s) => sum + s.pct, 0);
  assert.ok(Math.abs(drawn - 100) < 0.5, `the measured tiles fill the bar they are the whole of (${drawn})`);
});

test('a run that reported more than its window is scaled, not drawn off the edge', () => {
  const layout = windowLayout([{ id: 'files', label: 'Files', table: 'session', tokens: 240_000, share: 100, source: 'provider' }], 240_000, 200_000);
  assert.equal(layout.segments[0]!.pct, 100);
  assert.equal(layout.freePct, 0);
  assert.ok(layout.remainderPct <= 0.001);
});

test('no split means an empty bar, not a full one', () => {
  const layout = windowLayout([], 61_000, 200_000);
  assert.deepEqual(layout.segments, []);
  assert.equal(layout.freePct, 100, 'the window is known, the breakdown is not');
});

/* ---------------------------------------------------------------- the bars */

test('the three readings of the same thirteen turns', () => {
  const rows = bars();
  const added = barSeries(rows, 'added');
  const total = barSeries(rows, 'total');
  const cache = barSeries(rows, 'cache');

  assert.equal(added.rows[3]!.value, 1_200);
  assert.equal(total.rows[3]!.value, 31_100);
  assert.equal(cache.rows[3]!.value, Number(((29_900 / 31_100) * 100).toFixed(2)), 'the cache reading is a rate');
  assert.equal(cache.unit, 'percent');
  assert.equal(added.unit, 'tokens');
});

test('an unreported turn is a gap, and a real zero is a bar', () => {
  const series = barSeries(bars(), 'added');
  const gap = series.rows.find((r) => r.ordinal === 6)!;
  assert.equal(gap.value, null);
  assert.equal(gap.measured, false);
  assert.equal(gap.title, 'Turn 6: no per-turn usage reported');
  assert.equal(series.turnsAbsent, 1);
  assert.equal(series.turnsMeasured, 12);

  const first = barSeries(bars(), 'cache').rows.find((r) => r.ordinal === 1)!;
  assert.equal(first.value, 0, 'turn 1 has nothing cached — that is a measurement, not an absence');
  assert.equal(first.measured, true);
});

test('the peak is labelled once and the scale leaves room for it', () => {
  const series = barSeries(bars(), 'total');
  assert.equal(series.peakKey, 'trace-coder#13');
  assert.ok(series.max > 61_000, 'the peak figure is not drawn against its own ceiling');
  assert.equal(series.max, 70_150, '15% headroom above the tallest turn');
  assert.equal(barHeight(61_000, series.max, 112), 97, 'the tallest bar stops short so its label has air');
  assert.equal(barHeight(null, series.max, 112), 0, 'a gap is drawn by the component, not by height 0 of a bar');
  assert.ok(barHeight(0, series.max, 112) > 0, 'a measured zero still shows as a hairline');
});

test('turns from two runs mark a seam', () => {
  const rows: ContextBar[] = [...bars(0), ...bars(1).map((b) => ({ ...b, key: `b:${b.key}`, ordinal: b.ordinal + 13 }))];
  const series = barSeries(rows, 'added');
  assert.equal(series.multiRun, true);
  assert.deepEqual(series.seams, [13]);
  assert.equal(barSeries(bars(0), 'added').multiRun, false);
});

test('the axis labels only what fits', () => {
  assert.equal(labelStride(13, 320), 1, 'thirteen turns in a 320px plot are all nameable');
  assert.equal(labelStride(48, 320), 5);
  assert.equal(labelStride(200, 320), 10);
  assert.equal(labelStride(0, 320), 1);
  const wide = barGeometry(13, 320);
  assert.ok(wide.barWidth > 2 && wide.barWidth <= 26, 'a bar is never wider than its slot nor thinner than a hairline');
  assert.deepEqual(barGeometry(0, 320), { barWidth: 0, step: 0 });
});

test('a report with no turns yields an empty series rather than a division by zero', () => {
  const empty = barSeries([], 'added');
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.max, 1);
  assert.equal(empty.peakKey, null);
  const cacheEmpty = barSeries([], 'cache');
  assert.equal(cacheEmpty.max, 100, 'a percent axis keeps its full domain when there is nothing on it');
});

test('a derived run has no categories, so the bar has no segments to draw', () => {
  const thin = run({ categories: [], contextWindow: null, reason: 'derived-from-children' });
  const layout = windowLayout(thin.categories, thin.usedTokens, thin.contextWindow);
  assert.deepEqual(layout.segments, []);
  assert.equal(report({ current: thin, runs: [thin] }).available, true, 'the total is still known, so the panel is still on');
});
