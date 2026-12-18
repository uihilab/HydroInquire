#!/usr/bin/env node
// tools/test-buckets.mjs - time buckets, which is where a climatology starts.
//
// A climatology is two reductions with a dependency between them: every day's
// maximum must be complete before it can contribute to a percentile of daily
// maxima. These tests pin the first half -- which day a reading belongs to, and
// which days count as days at all.

import {
  dayStartMs, monthDayKey, monthKey, bucketPlan, cycleStartMs, dayOrdinals,
} from '../lib/buckets.mjs';
import {
  fold as foldOne, makeBucketAcc, mergeBucketAcc, finishBuckets,
} from '../lib/fold.mjs';
import { groupSeries, reduceSeries } from '../lib/climatology.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

const ms = (iso) => Date.parse(iso);
console.log('bucket tests\n');

console.log('[keys]');

test('a day starts at UTC midnight', () => {
  assert(dayStartMs(ms('2022-06-01T13:45:00Z')) === ms('2022-06-01T00:00:00Z'), 'mid-day');
  assert(dayStartMs(ms('2022-06-01T00:00:00Z')) === ms('2022-06-01T00:00:00Z'), 'on the boundary');
  assert(dayStartMs(ms('2022-06-01T23:59:59Z')) === ms('2022-06-01T00:00:00Z'), 'last second');
});

test('a month-day key is the date, not the ordinal', () => {
  assert(monthDayKey(ms('2022-06-01T00:00:00Z')) === 601, '1 June');
  assert(monthDayKey(ms('2020-02-29T00:00:00Z')) === 229, 'leap day');
  assert(monthDayKey(ms('2022-12-31T00:00:00Z')) === 1231, 'new year eve');
  /* The assertion ordinal day-of-year fails: 1 March is the same key in a leap
     year and a common one, where its ordinal differs by a day. */
  assert(monthDayKey(ms('2020-03-01T00:00:00Z')) === monthDayKey(ms('2021-03-01T00:00:00Z')),
    '1 March must key the same in leap and common years');
});

test('a month key is one to twelve', () => {
  assert(monthKey(ms('2022-01-15T00:00:00Z')) === 1, 'January');
  assert(monthKey(ms('2022-12-15T00:00:00Z')) === 12, 'December');
});

console.log('\n[which days count]');

/* An hourly axis, the shape both ERA5 and AORC publish. */
const hourly = (fromISO, hours) =>
  Float64Array.from({ length: hours }, (_, i) => ms(fromISO) + i * 3600000);

test('whole days become buckets, one per day', () => {
  const times = hourly('2022-06-01T00:00:00Z', 72);
  const plan = bucketPlan(times, { i0: 0, i1: 71 }, 'day',
    { start: ms('2022-06-01T00:00:00Z'), end: ms('2022-06-03T23:59:59.999Z') });
  assert(plan.count === 3, `${plan.count} buckets, expected 3`);
  assert(plan.index[0] === 0 && plan.index[23] === 0, 'first day');
  assert(plan.index[24] === 1, 'second day starts at hour 24');
  assert(plan.index[71] === 2, 'third day');
  assert(plan.starts[1] === ms('2022-06-02T00:00:00Z'), 'bucket start');
});

test('a part-day at either edge is dropped, not averaged', () => {
  /* Starts at 06:00 on the first day and ends at 05:00 on the last: neither of
     those days is whole, and a maximum over six hours is not a daily maximum. */
  const times = hourly('2022-06-01T06:00:00Z', 48);
  const plan = bucketPlan(times, { i0: 0, i1: 47 }, 'day',
    { start: ms('2022-06-01T06:00:00Z'), end: ms('2022-06-03T05:00:00Z') });
  assert(plan.count === 1, `${plan.count} whole days, expected 1 (2 June)`);
  assert(plan.index[0] === -1, 'the first part-day must be dropped');
  assert(plan.index[47] === -1, 'the last part-day must be dropped');
  assert(plan.index[18] === 0, 'hour 18 is 2 June 00:00, the only whole day');
  assert(plan.starts[0] === ms('2022-06-02T00:00:00Z'), 'the kept bucket is 2 June');
});

test('a window holding no whole day produces no buckets', () => {
  const times = hourly('2022-06-01T06:00:00Z', 6);
  const plan = bucketPlan(times, { i0: 0, i1: 5 }, 'day',
    { start: ms('2022-06-01T06:00:00Z'), end: ms('2022-06-01T11:00:00Z') });
  assert(plan.count === 0, `${plan.count} buckets, expected 0`);
});

test('buckets are numbered in time order, which every later stage relies on', () => {
  const times = hourly('2022-06-01T00:00:00Z', 72);
  const plan = bucketPlan(times, { i0: 0, i1: 71 }, 'day',
    { start: ms('2022-06-01T00:00:00Z'), end: ms('2022-06-03T23:59:59.999Z') });
  for (let i = 1; i < plan.count; i++)
    assert(plan.starts[i] > plan.starts[i - 1], `bucket ${i} is out of order`);
});

test('only the selected range is bucketed', () => {
  /* tR is a window on the axis, not the whole axis: an index outside it must
     not be read, or a reader would fold timesteps the question never asked
     for. */
  const times = hourly('2022-06-01T00:00:00Z', 72);
  const plan = bucketPlan(times, { i0: 24, i1: 47 }, 'day',
    { start: ms('2022-06-02T00:00:00Z'), end: ms('2022-06-02T23:59:59.999Z') });
  assert(plan.index.length === 24, `index covers ${plan.index.length}, expected 24`);
  assert(plan.count === 1, `${plan.count} buckets, expected 1`);
  assert(plan.starts[0] === ms('2022-06-02T00:00:00Z'), 'the middle day');
});

test('an unsupported cadence is refused rather than guessed at', () => {
  let threw = false;
  try {
    bucketPlan(hourly('2022-06-01T00:00:00Z', 24), { i0: 0, i1: 23 }, 'week',
      { start: ms('2022-06-01T00:00:00Z'), end: ms('2022-06-01T23:59:59.999Z') });
  } catch { threw = true; }
  assert(threw, 'week is not supported yet and must say so');
});

console.log('\n[a file series, where a cycle is a day]');

test('a cycle date becomes the day it belongs to', () => {
  assert(cycleStartMs('2022060112') === ms('2022-06-01T00:00:00Z'), 'the 12Z cycle');
  assert(cycleStartMs('2022060100') === ms('2022-06-01T00:00:00Z'), 'the 00Z cycle');
  assert(cycleStartMs('2022060123') === ms('2022-06-01T00:00:00Z'), 'the 23Z cycle');
  assert(cycleStartMs('2022060200') === ms('2022-06-02T00:00:00Z'), 'the next midnight');
});

test('a malformed cycle is refused rather than dated to 1970', () => {
  /* Date.parse would turn junk into NaN and a bare Number into the epoch,
     which would file every reading under one day and answer confidently. */
  for (const bad of ['nonsense', '20220601', '', '202206011a']) {
    let threw = false;
    try { cycleStartMs(bad); } catch { threw = true; }
    assert(threw, `"${bad}" must be refused`);
  }
});

test('the whole days of a window are numbered in order', () => {
  const d = dayOrdinals({ start: '2022-06-01', end: '2022-06-03' });
  assert(d.starts.length === 3, `${d.starts.length} days, expected 3`);
  assert(d.order.get(ms('2022-06-01T00:00:00Z')) === 0, 'first day');
  assert(d.order.get(ms('2022-06-03T00:00:00Z')) === 2, 'last day');
  assert(d.starts[1] === ms('2022-06-02T00:00:00Z'), 'starts are day starts');
});

test('a cycle outside the window belongs to no day', () => {
  const d = dayOrdinals({ start: '2022-06-02', end: '2022-06-02' });
  assert(d.order.get(cycleStartMs('2022060112')) === undefined, 'the day before');
  assert(d.order.get(cycleStartMs('2022060312')) === undefined, 'the day after');
  assert(d.order.get(cycleStartMs('2022060206')) === 0, 'the day itself');
});

console.log('\n[bucketed accumulators]');

test('each bucket accumulates on its own', () => {
  const b = makeBucketAcc('max', 1, 3);
  foldOne(b.accs[0], 0, 5); foldOne(b.accs[0], 0, 9);
  foldOne(b.accs[1], 0, 2);
  foldOne(b.accs[2], 0, 7); foldOne(b.accs[2], 0, 1);
  const out = finishBuckets(b, null);
  assert(out[0] === 9 && out[1] === 2 && out[2] === 7, `got ${[...out]}`);
});

test('an empty bucket finishes as NaN, not zero', () => {
  /* A day with no readings is a hole in the series. Averaging a zero into a
     climatology is how a missing archive becomes a cold record. */
  const b = makeBucketAcc('mean', 1, 2);
  foldOne(b.accs[0], 0, 4);
  const out = finishBuckets(b, null);
  assert(out[0] === 4, `got ${out[0]}`);
  assert(Number.isNaN(out[1]), `empty bucket gave ${out[1]}, expected NaN`);
});

test('two partial folds of the same buckets merge to one answer', () => {
  /* This is what a threaded read and a resumed half both rely on. */
  const a = makeBucketAcc('max', 1, 2);
  const c = makeBucketAcc('max', 1, 2);
  foldOne(a.accs[0], 0, 3); foldOne(a.accs[1], 0, 8);
  foldOne(c.accs[0], 0, 6); foldOne(c.accs[1], 0, 1);
  const out = finishBuckets(mergeBucketAcc(a, c), null);
  assert(out[0] === 6 && out[1] === 8, `got ${[...out]}`);
});

test('merging mismatched bucket counts throws rather than truncating', () => {
  let threw = false;
  try { mergeBucketAcc(makeBucketAcc('max', 1, 2), makeBucketAcc('max', 1, 3)); }
  catch { threw = true; }
  assert(threw, 'a silent truncation would lose days');
});

test('merging mismatched ops throws', () => {
  let threw = false;
  try { mergeBucketAcc(makeBucketAcc('max', 1, 2), makeBucketAcc('mean', 1, 2)); }
  catch { threw = true; }
  assert(threw, 'a max and a mean do not merge into anything meaningful');
});

test('a percentile bucket keeps its values until the end', () => {
  const b = makeBucketAcc('percentile', 1, 1);
  for (const v of [10, 20, 30, 40]) foldOne(b.accs[0], 0, v);
  const out = finishBuckets(b, 95);
  assert(Math.abs(out[0] - 38.5) < 1e-4, `95th percentile ${out[0]}, expected 38.5`);
});

console.log('\n[grouping a series into a climatology]');

/* Four years of one date, so the grouping is easy to state. */
const series4 = {
  starts: [
    ms('2017-07-04T00:00:00Z'), ms('2018-07-04T00:00:00Z'),
    ms('2019-07-04T00:00:00Z'), ms('2020-07-04T00:00:00Z'),
  ],
  values: [10, 20, 30, 40],
};

test('the same date across years becomes one group', () => {
  const g = groupSeries(series4, { by: 'monthday', op: 'mean' });
  assert(g.keys.length === 1 && g.keys[0] === 704, `keys ${g.keys}`);
  assert(g.values[0] === 25, `mean ${g.values[0]}`);
  assert(g.counts[0] === 4, `counted ${g.counts[0]} years`);
});

test('a percentile over the group is the statistic asked for', () => {
  const g = groupSeries(series4, { by: 'monthday', op: 'percentile', q: 95 });
  /* numpy's linear interpolation over [10,20,30,40] at 95% is 38.5. */
  assert(Math.abs(g.values[0] - 38.5) < 1e-4, `95th percentile ${g.values[0]}`);
});

test('a leap day groups only the leap years, which an ordinal would not', () => {
  const s = {
    starts: [
      ms('2020-02-29T00:00:00Z'), ms('2024-02-29T00:00:00Z'),
      ms('2021-03-01T00:00:00Z'),
    ],
    values: [1, 3, 99],
  };
  const g = groupSeries(s, { by: 'monthday', op: 'mean' });
  const i = g.keys.indexOf(229);
  assert(i >= 0, '29 February must have its own key');
  assert(g.counts[i] === 2, `leap day grouped ${g.counts[i]} values, expected 2`);
  assert(g.values[i] === 2, `leap day mean ${g.values[i]}`);
  /* And 1 March keeps its own value rather than absorbing the leap day, which
     is exactly what an ordinal grouping would get wrong. */
  const j = g.keys.indexOf(301);
  assert(g.counts[j] === 1 && g.values[j] === 99, `1 March ${g.values[j]}`);
});

test('a NaN day is skipped rather than poisoning its group', () => {
  /* A day the archive could not fill is a hole, not a zero and not a NaN
     answer for the whole date. */
  const s = { starts: series4.starts, values: [10, NaN, 30, 40] };
  const g = groupSeries(s, { by: 'monthday', op: 'mean' });
  assert(g.counts[0] === 3, `counted ${g.counts[0]}, expected 3`);
  assert(Math.abs(g.values[0] - 26.6667) < 1e-3, `mean ${g.values[0]}`);
});

test('grouping by month collapses to twelve keys at most', () => {
  const s = {
    starts: [
      ms('2020-01-05T00:00:00Z'), ms('2020-01-20T00:00:00Z'),
      ms('2020-02-10T00:00:00Z'),
    ],
    values: [2, 4, 9],
  };
  const g = groupSeries(s, { by: 'month', op: 'mean' });
  assert(g.keys.length === 2, `keys ${g.keys}`);
  assert(g.values[0] === 3 && g.values[1] === 9, `values ${[...g.values]}`);
});

test('keys come back in calendar order, so a plot is a curve', () => {
  const s = {
    starts: [
      ms('2020-12-31T00:00:00Z'), ms('2020-01-01T00:00:00Z'),
      ms('2020-06-15T00:00:00Z'),
    ],
    values: [1, 2, 3],
  };
  const g = groupSeries(s, { by: 'monthday', op: 'mean' });
  assert(String(g.keys) === String([101, 615, 1231]), `keys ${g.keys}`);
});

test('an unknown grouping is refused rather than silently ignored', () => {
  let threw = false;
  try { groupSeries(series4, { by: 'dayofyear', op: 'mean' }); } catch { threw = true; }
  assert(threw, 'ordinal day-of-year is deliberately not offered');
});

test('an empty series groups to nothing rather than throwing', () => {
  const g = groupSeries({ starts: [], values: [] }, { by: 'monthday', op: 'mean' });
  assert(g.keys.length === 0, `keys ${g.keys}`);
});

console.log('[the window reduction, when nothing is grouped]');

/* A question like "the mean daily temperature for Tampa, 2018-2020" resamples
   to days and then reduces those days to ONE number. Only the first half was
   ever computed: groupSeries builds a day-of-year curve, and a query with no
   grouping got null and showed a card with no answer on it. */
const dayMs = (iso) => Date.parse(`${iso}T00:00:00Z`);
const seriesOf = (vals, from = '2020-01-01') => ({
  starts: vals.map((_, i) => dayMs(from) + i * 86400000),
  values: vals,
});

test('a daily series reduces to the one number the question asked for', () => {
  const r = reduceSeries(seriesOf([1, 2, 3, 4]), { op: 'mean', over: ['time'] });
  assert(r.value === 2.5, `mean ${r.value}`);
  assert(r.days === 4, `over ${r.days} days`);
  assert(reduceSeries(seriesOf([1, 2, 3, 4]), { op: 'max', over: ['time'] }).value === 4,
    'max of the daily values');
  assert(reduceSeries(seriesOf([1, 2, 3, 4]), { op: 'min', over: ['time'] }).value === 1,
    'min of the daily values');
  assert(reduceSeries(seriesOf([1, 2, 3, 4]), { op: 'sum', over: ['time'] }).value === 10,
    'sum of the daily values');
});

test('a hole is skipped, not folded as a zero', () => {
  /* The same rule groupSeries already applies: a day that folded nothing is a
     missing day, and reading it as 0 would turn an absent archive into a cold
     record. */
  const r = reduceSeries(seriesOf([10, NaN, 20]), { op: 'mean', over: ['time'] });
  assert(r.value === 15, `holes must not drag the mean: ${r.value}`);
  assert(r.days === 2, `only whole days count: ${r.days}`);
});

test('a percentile over the days is allowed, and carries its q', () => {
  const vals = Array.from({ length: 100 }, (_, i) => i + 1);
  const r = reduceSeries(seriesOf(vals), { op: 'percentile', q: 90, over: ['time'] });
  assert(r.value >= 89 && r.value <= 91, `p90 of 1..100 is about 90, got ${r.value}`);
});

test('nothing to reduce is null, never a number', () => {
  assert(reduceSeries(seriesOf([]), { op: 'mean', over: ['time'] }) === null,
    'an empty series has no answer');
  assert(reduceSeries(seriesOf([NaN, NaN]), { op: 'mean', over: ['time'] }) === null,
    'a series of holes has no answer either');
});

test('a reduction that does not cover time is not this reduction', () => {
  /* over: ['lat','lon'] means the answer is a time series, not one number.
     Returning a number here would answer a question nobody asked. */
  assert(reduceSeries(seriesOf([1, 2, 3]), { op: 'mean', over: ['lat', 'lon'] }) === null,
    'without time in `over` there is no window reduction to make');
});

test('an unsupported op is refused rather than guessed at', () => {
  let threw = null;
  try { reduceSeries(seriesOf([1, 2]), { op: 'median', over: ['time'] }); }
  catch (e) { threw = e; }
  assert(threw && /median/.test(threw.message),
    `an unknown op must name itself: ${threw && threw.message}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
