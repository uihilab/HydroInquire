// lib/climatology.mjs
//
// The second reduction: many days become one value per date of the year.
//
// The first stage -- lib/buckets.mjs and the two readers -- turns a window into
// one value per day. This turns thirty years of those into the shape a
// threshold is actually read from: the 95th percentile of the daily maxima that
// fall on each calendar date, one number per date, plotted across the year.
//
// The two stages are separate because the dependency between them is real. A
// day's maximum must be complete before it can contribute to a percentile of
// daily maxima, and the percentile of the hourly values is a different and
// lower number -- several degrees lower over a city. Collapsing both into one
// reduction is the mistake that makes a climatology wrong without making it
// look wrong.
//
// Keys are month-day (601 for 1 June), never ordinal day-of-year. February 29
// shifts every ordinal after it, so an ordinal grouping averages 18 July
// together with 19 July for three years in four.

import { monthDayKey, monthKey } from './buckets.mjs';
import { makeAcc, fold, finish, STREAMING } from './fold.mjs';

const KEYS = {
  monthday: monthDayKey,
  month: monthKey,
};

/**
 * Reduce a daily series to the one number the question asked for.
 *
 * The other half of the same arithmetic as `groupSeries`, and it was missing.
 * A question resamples to days and then does ONE of two things with them:
 * group them by date of the year into a curve, or reduce them over the whole
 * window into a single value. Only the first was built, so "the mean daily
 * temperature for Tampa, 2018-2020" read all 1,096 days, kept them, and
 * displayed nothing -- the reduction its own `reduce.over` asked for was never
 * performed.
 *
 * `null` rather than a number whenever there is nothing honest to return: an
 * empty series, a series of holes, or a reduction that does not cover time.
 * `over: ['lat','lon']` means the answer IS the series, and collapsing it to
 * one number would answer a question nobody asked.
 *
 * Holes are skipped exactly as `groupSeries` skips them. A day that folded
 * nothing is a missing day, and folding it as a zero turns an absent archive
 * into a cold record.
 */
export function reduceSeries(series, reduce) {
  if (!reduce || !Array.isArray(reduce.over) || !reduce.over.includes('time'))
    return null;
  if (!STREAMING.has(reduce.op) && reduce.op !== 'percentile')
    throw new Error(`"${reduce.op}" is not a reduction this reader can compute`);

  const acc = makeAcc(reduce.op, 1);
  let days = 0;
  for (const v of series.values) {
    if (!Number.isFinite(v)) continue;
    fold(acc, 0, v);
    days++;
  }
  if (days === 0) return null;
  return { value: finish(acc, reduce.q)[0], days };
}

/**
 * Group a daily series into a climatology.
 *
 * @param series { starts, values } from a resampled read -- one value per day
 * @param group  { by: 'monthday' | 'month', op, q }
 * @returns { keys, values, counts } in calendar order. `counts` is how many
 *          days went into each key, which is what tells a reader whether a
 *          threshold rests on thirty years or on two -- and a 95th percentile
 *          of three values is not one.
 */
export function groupSeries(series, group) {
  const keyOf = KEYS[group.by];
  if (!keyOf)
    throw new Error(
      `unsupported grouping "${group.by}": use monthday or month. ` +
      `Ordinal day-of-year is deliberately not offered -- a leap year shifts it.`);
  if (!STREAMING.has(group.op) && group.op !== 'percentile')
    throw new Error(`"${group.op}" is not a reduction this reader can compute`);

  const accs = new Map();
  for (let i = 0; i < series.values.length; i++) {
    const v = series.values[i];
    /* A day that folded nothing is a hole, not a zero: skipping it keeps a
       missing archive from being read as a cold record, and keeps one absent
       day from turning its whole date into NaN for thirty years. */
    if (!Number.isFinite(v)) continue;
    const k = keyOf(series.starts[i]);
    let a = accs.get(k);
    if (!a) { a = makeAcc(group.op, 1); accs.set(k, a); }
    fold(a, 0, v);
  }

  const keys = [...accs.keys()].sort((a, b) => a - b);
  const values = new Float32Array(keys.length);
  const counts = new Int32Array(keys.length);
  keys.forEach((k, i) => {
    const a = accs.get(k);
    values[i] = finish(a, group.q)[0];
    counts[i] = a.count[0];
  });
  return { keys, values, counts };
}

/** `601` reads back as `06-01`, for a label or an axis tick. */
export function labelOf(key, by = 'monthday') {
  if (by === 'month') return String(key).padStart(2, '0');
  const s = String(key).padStart(4, '0');
  return `${s.slice(0, 2)}-${s.slice(2)}`;
}
