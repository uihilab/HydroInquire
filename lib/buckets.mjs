// lib/buckets.mjs
//
// Time buckets: which day a reading belongs to, and which days count.
//
// A climatology is two reductions with a dependency between them -- every day's
// maximum must be complete before it can contribute to a percentile of daily
// maxima -- so the fold needs one accumulator per day rather than one per
// window. This file decides the "per day" part and nothing else.
//
// Month-day rather than ordinal day-of-year, deliberately. February 29 shifts
// every ordinal after it, so "day 200" names 18 July in a common year and 19
// July in a leap one, and thirty years of that averages two different dates
// together for three years in four.
//
// Everything here is UTC. Both readers already decode time to epoch
// milliseconds, and a local-time day would make the same question answer
// differently depending on where the server is.

import './env.mjs';

const DAY_MS = 86400000;

/* Event reads retain one daily value per selected cell. This ceiling bounds
   both the accumulator and the finished grid before either is allocated. */
export function assertEventCellDays(cells, days) {
  const cap = Number(process.env.HYDROINQUIRE_MAX_CELL_DAYS) || 5_000_000;
  if (cells * days > cap)
    throw new Error(`an event read needs ${(cells * days).toLocaleString()} cell-days, ` +
      `above the ${cap.toLocaleString()} cell-day cap. Narrow the window or region.`);
}

/** UTC midnight of the day containing `ms`. */
export function dayStartMs(ms) {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/** `MM * 100 + DD`: 1 June is 601, 29 February is 229. */
export function monthDayKey(ms) {
  const d = new Date(ms);
  return (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

/** 1..12. */
export function monthKey(ms) {
  return new Date(ms).getUTCMonth() + 1;
}

/**
 * The bucket a GRIB2 cycle belongs to, from the index's own `YYYYMMDDHH`.
 *
 * A GRIB2 file is one cycle, so its bucket is known before a byte is fetched --
 * unlike a Zarr chunk, which spans many timesteps and has to be bucketed inside
 * the fold.
 *
 * @throws on anything that is not ten digits, rather than letting Date.parse
 *         turn a malformed cycle into 1970 and silently file every reading
 *         under the same day.
 */
export function cycleStartMs(yyyymmddhh) {
  const s = String(yyyymmddhh);
  if (!/^\d{10}$/.test(s)) throw new Error(`not a cycle date: ${yyyymmddhh}`);
  const t = Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T00:00:00Z`);
  if (Number.isNaN(t)) throw new Error(`not a cycle date: ${yyyymmddhh}`);
  return t;
}

/**
 * The whole days of a window, numbered in order.
 *
 * The file readers' counterpart to `bucketPlan`: a GRIB2 series is a list of
 * cycles rather than an axis, so its buckets come from the window alone and are
 * known before anything is fetched. A cycle that falls outside the window is
 * simply not in the map, which is how a file the series should not have folded
 * gets skipped.
 *
 * @param time { start, end } date strings, as a query carries them
 * @returns { order: Map<dayStartMs, ordinal>, starts: number[] }
 */
export function dayOrdinals(time) {
  const from = Date.parse(`${String(time.start).slice(0, 10)}T00:00:00Z`);
  const to = Date.parse(`${String(time.end ?? time.start).slice(0, 10)}T00:00:00Z`);
  const order = new Map();
  const starts = [];
  for (let d = from; d <= to; d += DAY_MS) {
    order.set(d, starts.length);
    starts.push(d);
  }
  return { order, starts };
}

/**
 * Which bucket each selected timestep belongs to.
 *
 * A bucket whose whole span is not inside the requested window is dropped: a
 * day holding six hours has no meaningful maximum, and reporting one would put
 * a biased number into the climatology at both ends of every window. This is
 * the same rule the cadence feature already applies with "whole periods only".
 *
 * Note what this does NOT check: whether every hour of a kept day was actually
 * read. A missing archive file leaves a day short, and that shows up as a low
 * maximum rather than as a gap. `stats.filesMissing` is where that is visible;
 * see the gap reporting in lib/stitch.mjs.
 *
 * @param times   epoch ms per timestep, the whole axis
 * @param tR      { i0, i1 } the selected range within it
 * @param every   'day' -- the only cadence supported
 * @param window  { start, end } epoch ms, the window as asked for
 * @returns { index, starts, count } where index[t - tR.i0] is a bucket ordinal
 *          or -1, starts[b] is the bucket's first instant, and count is how
 *          many buckets survived. Ordinals run in time order.
 */
export function bucketPlan(times, tR, every, window) {
  if (every !== 'day') throw new Error(`unsupported resample cadence: ${every}`);

  const n = tR.i1 - tR.i0 + 1;
  const index = new Int32Array(n).fill(-1);
  const kept = new Map();          /* day start -> ordinal */
  const starts = [];

  for (let i = 0; i < n; i++) {
    const t = times[tR.i0 + i];
    const start = dayStartMs(t);
    /* Whole buckets only: the day must lie entirely within the window. */
    if (start < window.start || start + DAY_MS - 1 > window.end) continue;
    let b = kept.get(start);
    if (b === undefined) {
      b = starts.length;
      kept.set(start, b);
      starts.push(start);
    }
    index[i] = b;
  }

  return { index, starts: Float64Array.from(starts), count: starts.length };
}
