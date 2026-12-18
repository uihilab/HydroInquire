// lib/explain.mjs
//
// Cost a query BEFORE any byte is read. The point of the EXPLAIN card is that
// the user sees the bill before agreeing to it, so nothing here opens a store:
// it resolves index ranges arithmetically from the catalog's measured axis
// descriptions and hands them to selectChunks in ./chunkstats.mjs.
//
// Whether a query is too expensive to attempt is decided in ./budget.mjs, from
// the numbers this file produces.

import { selectChunks, chunkSpans, chunksOnAxis, axisChunkList, itemsize } from './chunkstats.mjs';
import { storeUrlsFor, findVariable } from './catalog.mjs';
import { rangeLength } from './axis-runs.mjs';



/**
 * Inclusive index range on a regular axis, centre-inside, matching HydroSlice.
 *
 * Mirrors rangeOnCoord in ./reduce.mjs, INCLUDING its sub-cell fallback. If it
 * did not, the cost card would price a read the reader does not perform -- and
 * the way that showed up was a plan card reading "Chunks to read 0, Download
 * 0 KB" for a real twenty-one-year question.
 */
function rangeOnAxis(axis, lo, hi) {
  const a = Math.min(lo, hi), b = Math.max(lo, hi);
  const { start, step, count } = axis;
  const at = (i) => {
    const v = start + i * step;
    return (axis.convention === '0-360' && v > 180) ? v - 360 : v;
  };
  let i0 = null, i1 = null;
  for (let i = 0; i < count; i++) {
    const v = at(i);
    if (v >= a && v <= b) { if (i0 === null) i0 = i; i1 = i; }
  }
  if (i0 !== null) {
    /* Reported 2026-10-17: price the two seam runs, not the whole axis. */
    if (axis.convention === '0-360' && i0 === 0 && i1 === count - 1) {
      let end = 0, start = i1;
      while (end + 1 < count && at(end + 1) >= a && at(end + 1) <= b) end++;
      while (start - 1 >= 0 && at(start - 1) >= a && at(start - 1) <= b) start--;
      if (end + 1 < start)
        return { runs: [{ i0: start, i1 }, { i0, i1: end }] };
    }
    return { i0, i1 };
  }

  const mid = (a + b) / 2;
  let best = null, bestD = Infinity;
  for (let i = 0; i < count; i++) {
    const d = Math.abs(at(i) - mid);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best === null ? null : { i0: best, i1: best, subCell: true };
}

function timeRangeOn(axis, startISO, endISO, stepsAvailable) {
  const t0 = Date.parse(axis.start);
  const stepMs = axis.stepSeconds * 1000;
  const a = Math.floor((Date.parse(startISO) - t0) / stepMs);
  const b = Math.floor((Date.parse(endISO) - t0) / stepMs);
  const i0 = Math.max(0, Math.min(a, b));
  const i1 = Math.min(stepsAvailable - 1, Math.max(a, b));
  return i1 < i0 ? null : { i0, i1 };
}

/**
 * The chunk description selectChunks needs, from what the catalog measured.
 *
 * The dtype matters as much as the shape: AORC and MUR store int16, so
 * assuming float32 would double every byte figure on the card. `compressionRatio`
 * is carried through when a store's real ratio has been measured -- MUR's
 * land-masked int16 compresses about 94x, nowhere near the blind default.
 */
function metaFor(v) {
  return {
    shape: v.shape,
    chunks: v.chunks,
    dtype: v.dtype ?? '<f4',
    compressionRatio: v.compressionRatio,
    dimension_separator: '.',
  };
}

/**
 * @returns { stats, stores, perStore } or null when the query selects nothing.
 *          `stats` is the total across every store the query touches.
 */
export function estimateCost(ds, query) {
  const v = findVariable(ds, query.variable);
  if (!v || !ds.axes) return null;

  const [minLon, minLat, maxLon, maxLat] = query.bbox;
  const latR = rangeOnAxis(ds.axes.lat, minLat, maxLat);
  const lonR = rangeOnAxis(ds.axes.lon, minLon, maxLon);
  if (!latR || !lonR) return null;

  const stores = storeUrlsFor(ds, query.time.start, query.time.end);
  if (stores.length === 0) return null;

  const meta = metaFor(v);
  let total = null;
  const perStore = [];

  for (const s of stores) {
    /* A per-year store holds only its own year, so clamp the window to it. */
    const start = s.year ? maxISO(query.time.start, `${s.year}-01-01`) : query.time.start;
    const end = s.year ? minISO(query.time.end, `${s.year}-12-31`) : query.time.end;
    const axis = s.year
      ? { start: `${s.year}-01-01`, stepSeconds: ds.axes.time.stepSeconds }
      : ds.axes.time;
    const steps = s.year ? (ds.axes.time.countPerYear || v.shape[0]) : (ds.axes.time.count || v.shape[0]);

    const tR = timeRangeOn(axis, start, end, steps);
    if (!tR) continue;

    const st = selectChunks(meta, [tR, latR, lonR]).stats;
    perStore.push({ store: s.url, year: s.year, stats: st });
    total = total ? addStats(total, st) : { ...st };
  }

  if (!total) return null;
  return { stats: total, stores: stores.length, perStore };
}

function addStats(a, b) {
  const valuesNeeded = a.valuesNeeded + b.valuesNeeded;
  const valuesDecoded = a.valuesDecoded + b.valuesDecoded;
  return {
    chunksTouched: a.chunksTouched + b.chunksTouched,
    requests: a.requests + b.requests,
    bytesDecoded: a.bytesDecoded + b.bytesDecoded,
    valuesNeeded, valuesDecoded,
    readAmplification: valuesNeeded === 0 ? 0 : valuesDecoded / valuesNeeded,
    bytesCompressed: a.bytesCompressed + b.bytesCompressed,
    bytesCompressedIsEstimate: a.bytesCompressedIsEstimate || b.bytesCompressedIsEstimate,
  };
}

/** Cost of reading the entire variable once, for the comparison line. */
export function wholeCost(ds, variableName) {
  const v = findVariable(ds, variableName);
  if (!v) return null;
  return selectChunks(metaFor(v), v.shape.map((n) => ({ i0: 0, i1: n - 1 }))).stats;
}



const maxISO = (a, b) => (a > b ? a : b);
const minISO = (a, b) => (a < b ? a : b);

/* ── measuring the download ───────────────────────────────────────────────── */

/**
 * Replace the assumed compression ratio with a measured one.
 *
 * The estimate above never opens a store, which is the point -- but it leaves
 * the download figure a guess, and the guess can be very wrong. MUR's int16 sea
 * surface temperature is mostly land, masked to a fill value that compresses to
 * almost nothing: about 94x, against a blind default of 1.5x. Telling someone
 * their question costs 40 GB to download when it costs 700 MB is not caution,
 * it is a wrong number.
 *
 * So this asks, as cheaply as the store allows:
 *   - a zipped store answers exactly and for free; the central directory
 *     already holds every chunk's compressed size
 *   - a cloud store answers by HEAD, which returns Content-Length and no body,
 *     so a handful of round trips stands in for the whole selection
 *
 * Deliberately separate from estimateCost and deliberately async: the card can
 * render the arithmetic immediately and refine this figure when it arrives.
 *
 * @returns {{ bytesCompressed, isEstimate, basis, sampled, chunks }} or null
 *          when nothing could be measured, leaving the caller's estimate alone.
 */
export async function measureDownload(ds, query, estimate, opts = {}) {
  const { samples = 6, exactLimit = 4096, openStore } = opts;
  if (!estimate || !estimate.stats.chunksTouched) return null;

  const v = findVariable(ds, query.variable);
  if (!v) return null;

  const open = openStore ?? (await import('hydroslice')).openStore;

  /* One store is enough to characterise the ratio; per-year stores of the same
     variable compress alike, and this must stay cheap. */
  const source = await firstSource(ds, query, opts);
  if (!source) return null;

  const store = open(source);
  const info = await store.meta(query.variable);

  const ranges = rangesFor(ds, v, query);
  if (!ranges) return null;

  const { spans, empty } = chunkSpans(
    { shape: info.shape, chunks: info.chunks }, ranges);
  if (empty) return null;

  const total = spans.reduce((n, s) => n * chunksOnAxis(s), 1);
  const perChunkValues = info.chunks.reduce((a, b) => a * b, 1);
  const chunkBytes = perChunkValues * itemsize(info.dtype);

  /* Exact when the store answers for free and the selection is small enough to
     enumerate; a sample otherwise. */
  const exact = store.kind === 'local' && total <= exactLimit;
  const picks = exact ? allChunks(spans) : sampleChunks(spans, samples);

  let seen = 0, bytes = 0;
  for (const idx of picks) {
    const n = await store.chunkSize(info, idx);
    if (n === null) continue;              /* store would not say; skip it */
    bytes += n;
    seen++;
  }
  if (seen === 0) return null;

  const bytesCompressed = exact
    ? Math.round(bytes)
    : Math.round((bytes / seen) * estimate.stats.chunksTouched);

  return {
    bytesCompressed,
    isEstimate: !exact,
    basis: exact ? 'exact' : 'sampled',
    sampled: seen,
    chunks: total,
    /* What the measurement implies, so a catalog entry can record it. */
    ratio: bytes === 0 ? null : (chunkBytes * seen) / bytes,
  };
}

/** Index ranges for a query, in the store's own axis order. */
function rangesFor(ds, v, query) {
  if (!ds.axes) return null;
  const [minLon, minLat, maxLon, maxLat] = query.bbox;
  const latR = rangeOnAxis(ds.axes.lat, minLat, maxLat);
  const lonR = rangeOnAxis(ds.axes.lon, minLon, maxLon);
  if (!latR || !lonR) return null;

  const steps = ds.axes.time.count || ds.axes.time.countPerYear || v.shape[0];
  const axis = ds.store.perYear
    ? { start: `${new Date(query.time.start).getUTCFullYear()}-01-01`,
      stepSeconds: ds.axes.time.stepSeconds }
    : ds.axes.time;
  const tR = timeRangeOn(axis, query.time.start, query.time.end, steps);
  return tR ? [tR, latR, lonR] : null;
}

/**
 * The size of a selection, in steps and cells.
 *
 * The budget gate sizes a per-cell accumulator from this. `steps` is per-store
 * for a per-year dataset, which is what the reducer sees on each pass; the
 * total across every store is `estimate.stats.valuesNeeded`.
 */
export function selectionShape(ds, query) {
  const v = findVariable(ds, query.variable);
  if (!v || !ds.axes) return null;
  const ranges = rangesFor(ds, v, query);
  if (!ranges) return null;
  const [tR, latR, lonR] = ranges;
  return {
    steps: tR.i1 - tR.i0 + 1,
    ny: latR.i1 - latR.i0 + 1,
    nx: rangeLength(lonR),
  };
}

async function firstSource(ds, query, { root = '.' } = {}) {
  if (ds.store.local) {
    const { readFileSync, existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const p = resolve(root, ds.store.url);
    return existsSync(p) ? new Uint8Array(readFileSync(p)) : null;
  }
  const stores = storeUrlsFor(ds, query.time.start, query.time.end);
  return stores.length ? stores[0].url : null;
}

/** Every chunk index in the selection. Only called when the count is small. */
function allChunks(spans) {
  let out = [[]];
  for (const s of spans) {
    const next = [];
    for (const prefix of out)
      for (const i of axisChunkList(s)) next.push([...prefix, i]);
    out = next;
  }
  return out;
}

/**
 * A spread of chunk indices across the selection.
 *
 * Spread rather than the first N: chunk sizes vary with content, and the first
 * corner of a satellite grid is not representative of the middle of an ocean.
 */
function sampleChunks(spans, n) {
  const picks = [];
  for (let k = 0; k < n; k++) {
    const f = n === 1 ? 0.5 : k / (n - 1);
    picks.push(spans.map((s) => {
      if (s.runs.length === 1)
        return s.first + Math.round(f * (s.last - s.first));
      const chunks = axisChunkList(s);
      return chunks[Math.round(f * (chunks.length - 1))];
    }));
  }
  /* Distinct only: a one-chunk axis collapses every pick onto the same key. */
  const seen = new Set();
  return picks.filter((p) => {
    const k = p.join(',');
    return seen.has(k) ? false : (seen.add(k), true);
  });
}
