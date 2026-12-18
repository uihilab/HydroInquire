import assert from 'node:assert/strict';
import * as analysis from '../lib/modis-analysis.mjs';

const { makeModisFold } = analysis;
const cells = (...rows) => new Map(rows.map((cell, i) => [`${i}`, cell]));
const cellArea = (lat) => {
  const r = 6371007.181, d = Math.PI / 180;
  return r * r * (0.5 * d) * (Math.sin((lat + 0.25) * d) - Math.sin((lat - 0.25) * d));
};

assert.equal(analysis.summarizeModis, undefined, 'the seasonal product has no remaining export');
assert.equal(analysis.foldDay, undefined, 'the reader has one planned fold');
assert.equal(analysis.summerTrendNote, undefined, 'short trend refusal is in planning');
assert.equal(analysis.seasonFor, undefined, 'periods come from the plan');

console.log('\nPlan-driven MODIS fold');
const planFor = (op, whole = false, extra = {}) => ({
  time: { start: '2020-06-01', end: '2020-06-30' }, months: [6],
  reduce: { op, over: whole ? ['time', 'lat', 'lon'] : ['time'],
    ...(op === 'percentile' ? { q: 75 } : {}) }, ...extra,
});
const sample = (plan) => {
  const fold = makeModisFold(plan);
  const map = cells({ lat: 0.25, lon: 0.25 }, { lat: 60.25, lon: 0.25 });
  fold.fold(map.get('0'), '2020-06-01', 10, 1);
  fold.fold(map.get('0'), '2020-06-10', 20, 1);
  fold.fold(map.get('0'), '2020-07-01', 100, 1);
  fold.fold(map.get('1'), '2020-06-01', 30, 1);
  fold.fold(map.get('1'), '2020-06-10', 40, 1);
  return fold.finish(map);
};
for (const [op, wantA, wantB] of [
  ['mean', 15, 35], ['std', 5, 5], ['min', 10, 30], ['max', 20, 40],
  ['count', 2, 2], ['percentile', 20, 40],
]) {
  const out = sample(planFor(op));
  assert.equal(out.cells.get('0').values[0], wantA, `${op} first cell`);
  assert.equal(out.cells.get('1').values[0], wantB, `${op} second cell`);
}
{
  const fold = makeModisFold(planFor('mean'));
  const cell = { lat: 0.25, lon: 0.25 };
  fold.fold(cell, '2020-06-01', 10, 1);
  assert.equal(cell.accumulators.get(0).samples.length, 0,
    'mean must keep fixed memory as more days arrive');
}
{
  const a = cellArea(0.25), b = cellArea(60.25);
  const out = sample(planFor('mean', true));
  assert.ok(Math.abs(out.periods[0].value - (15 * a + 35 * b) / (a + b)) < 1e-10);
}
{
  const geometry = { type: 'Polygon', coordinates: [[[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]]] };
  const out = sample(planFor('mean', false, { geometry }));
  assert.equal(out.cells.get('0').values[0], 15);
  assert.equal(out.cells.has('1'), false);
}
{
  const windows = [
    { label: '2020', start: '2020-01-01', end: '2020-12-31' },
    { label: '2021', start: '2021-01-01', end: '2021-12-31' },
  ];
  const fold = makeModisFold(planFor('mean', false, {
    time: { start: '2020-01-01', end: '2021-12-31' }, months: null, windows,
  }));
  const map = cells({ lat: 0.25, lon: 0.25 });
  fold.fold(map.get('0'), '2020-06-01', 10, 1);
  fold.fold(map.get('0'), '2021-06-01', 20, 1);
  assert.deepEqual(fold.finish(map).cells.get('0').values, [10, 20]);
}
{
  const fold = makeModisFold(planFor('trend', false, {
    time: { start: '2010-06-01', end: '2020-08-31' }, months: [6, 7, 8],
  }));
  const map = cells({ lat: 40.75, lon: -104.75 });
  for (let year = 2010; year <= 2020; year++) {
    fold.fold(map.get('0'), `${year}-06-01`, 300 + 0.1 * (year - 2010), 1);
    fold.fold(map.get('0'), `${year}-07-01`, 300 + 0.1 * (year - 2010), 1);
  }
  assert.ok(Math.abs(fold.finish(map).cells.get('0').values[0] - 0.1) < 1e-12,
    'the old eleven-summer fixture has a 0.1 K/year slope');
}

{
  /* Whole-area period counts are cells with valid data, after clipping dates
     and months. Empty periods retain zero, which the table can display. */
  const windows = [
    { label: '2020', start: '2020-01-01', end: '2020-12-31' },
    { label: '2021', start: '2021-01-01', end: '2021-12-31' },
    { label: '2022', start: '2022-01-01', end: '2022-12-31' },
  ];
  const fold = makeModisFold(planFor('mean', true, {
    time: { start: '2020-01-01', end: '2022-12-31' }, months: [6], windows,
  }));
  const map = cells({ lat: 0.25, lon: 0.25 }, { lat: 0.75, lon: 0.75 });
  fold.fold(map.get('0'), '2020-06-01', 10, 1);
  fold.fold(map.get('0'), '2021-06-01', 20, 1);
  fold.fold(map.get('1'), '2020-06-01', 10, 1);
  fold.fold(map.get('1'), '2021-07-01', 99, 1);
  fold.fold(map.get('1'), '2021-06-01', 99, 0);
  const periods = fold.finish(map).periods;
  assert.deepEqual(periods.map((p) => p.cells), [2, 1, 0]);
  assert.ok(Math.abs(periods[0].value - 10) < 1e-10);
  assert.ok(Math.abs(periods[1].value - 20) < 1e-10);
  assert.equal(periods[2].value, null);
}
{
  const fold = makeModisFold(planFor('mean', true, {
    time: { start: '2020-06-10', end: '2020-06-20' }, months: [6],
  }));
  const map = cells({ lat: 0.25, lon: 0.25 });
  fold.fold(map.get('0'), '2020-06-09', 99, 1);
  fold.fold(map.get('0'), '2020-06-10', 10, 0.5);
  fold.fold(map.get('0'), '2020-06-11', 20, 1);
  fold.fold(map.get('0'), '2020-06-21', 99, 1);
  assert.ok(Math.abs(fold.finish(map).periods[0].value - (10 * 0.5 + 20) / 1.5) < 1e-10,
    'only requested quality-weighted days enter the value');
}
{
  const fold = makeModisFold(planFor('count'));
  const map = cells({ lat: 0.25, lon: 0.25 });
  fold.fold(map.get('0'), '2020-06-01', 10, 1);
  fold.fold(map.get('0'), '2020-06-02', 10, 1);
  fold.fold(map.get('0'), '2020-06-09', 10, 1);
  assert.equal(fold.finish(map).cells.get('0').values[0], 2,
    'eight repeated source days count as one composite');
}
