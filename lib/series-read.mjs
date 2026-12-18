// lib/series-read.mjs - reading the periods of a series side by side.
//
// A series used to read one period after another, and a period is mostly
// waiting: opening its store, reading its coordinates, starting threads,
// then 32 chunks at about 20 MB/s. Four Phoenix summers took 20.3 s that way
// and 11.1 s side by side (2026-10-30); more decode threads or more fetches
// in flight inside one period changed nothing, because the cost is per period.
//
// How many at once comes from the size of a period, not a fixed number: an
// HRRR summer is 2,208 files and already fills every decode thread on its
// own, so it stays one at a time.

import './env.mjs';

/* Chunks or files in flight across all periods before another period waits. */
const UNITS_IN_FLIGHT = 256;
const MAX_PERIODS = 4;
/* A period whose size the card could not state. */
const UNKNOWN = 2;

export function periodConcurrency({ unitsPerPeriod, perCell = false, periods = Infinity } = {}) {
  const ceiling = Math.max(1, Math.floor(Number(process.env.HYDROINQUIRE_PERIOD_CONCURRENCY))
    || MAX_PERIODS);
  const units = Number(unitsPerPeriod);
  let n = Number.isFinite(units) && units > 0
    ? Math.floor(UNITS_IN_FLIGHT / units) : UNKNOWN;
  /* A per-cell map holds a grid for every period in flight. */
  if (perCell) n = Math.min(n, 2);
  return Math.max(1, Math.min(n, ceiling, periods));
}

/**
 * fn over items, at most `limit` at a time, results in the order of items.
 *
 * A failure is thrown once the periods already started have settled, so
 * nothing is left reading in the background after the caller has moved on.
 */
export async function mapInOrder(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0, failure = null;
  const lane = async () => {
    while (failure === null && next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); }
      catch (e) { failure ??= e; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  if (failure !== null) throw failure;
  return out;
}
