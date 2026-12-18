// lib/budget.mjs
//
// What a query costs in the two resources that are actually scarce, and
// whether to run it.
//
// This exists because the thing it replaces measured neither. The old gate
// compared `stats.bytesDecoded` -- a lifetime odometer, incremented once per
// chunk and never decremented -- against a 4 GB ceiling, as though it were a
// high-water mark. It is not: reduceRange fetches a chunk, folds it, and drops
// it, so a year of AORC over Louisiana decodes 11.5 GB while never holding more
// than 9.44 MB at once. That query was refused, and the advice was to split it
// into six passes -- which read 9.8% MORE, because every window re-fetches the
// chunks on its boundaries.
//
// So: memory is modelled from what makeAcc actually allocates, and time is
// modelled directly, since wall clock was what the byte ceiling was standing in
// for. The time model is rough by construction and is labelled as such wherever
// it is shown.

import './env.mjs';
import { findVariable } from './catalog.mjs';
import { itemsize } from './chunkstats.mjs';
import { estimateCost, selectionShape } from './explain.mjs';
import { STREAMING, accumulatorBytes, accumulatorPeakBytes } from './fold.mjs';
/* CHUNK_CONCURRENCY stays with the reader: it describes how chunks are
   fetched, not how values fold. */
import { CHUNK_CONCURRENCY, narrowQueryTime } from './reduce.mjs';
/* The memory cap lives in ./limits.mjs so the reader can size its output bands
   against the same number this gate refuses on, without importing the gate. */
import { memoryCapBytes, MEMORY_CAP_BYTES } from './limits.mjs';

export { CHUNK_CONCURRENCY, MEMORY_CAP_BYTES };

const DAY = 86400000;

/**
 * Ceilings. Under TIME_OK a query runs without asking; past TIME_CEILING it is
 * refused however patient the person is; in between they are shown the estimate
 * and allowed to decide. Memory is never negotiable, and its ceiling is
 * MEMORY_CAP_BYTES, re-exported above from ./limits.mjs.
 */
export const TIME_OK_SECONDS =
  Number(process.env.HYDROINQUIRE_TIME_OK_SECONDS) || 60;
export const TIME_CEILING_SECONDS =
  Number(process.env.HYDROINQUIRE_TIME_CEILING_SECONDS) || 1800;

/* Round-trip to first byte, per chunk. Zarr chunks are separate objects, so
   this is paid once per chunk and is the dominant term on long windows. */
const CHUNK_LATENCY_MS = Number(process.env.HYDROINQUIRE_CHUNK_LATENCY_MS) || 120;
const THROUGHPUT_BYTES_PER_S = Number(process.env.HYDROINQUIRE_THROUGHPUT_BPS) || 50e6;
const DECODE_BYTES_PER_S = Number(process.env.HYDROINQUIRE_DECODE_BPS) || 400e6;

/**
 * What the reduction holds at once.
 *
 * `concurrency` is charged twice over, because it buys two different things at
 * once. A chunk buffer is held per in-flight fetch, which it always was. An
 * accumulator is held per *thread*: the decode pool gives every worker its own
 * and merges them at the end (lib/sources/pool.mjs), so a per-cell map over a
 * wide region costs the output grid once per worker rather than once. Counting
 * it once was open bug #4 -- true of a single-threaded streaming fold, and the
 * fold has not been single-threaded since the pool landed.
 *
 * Callers that fetch wide but fold on one thread should pass the thread width
 * they actually run, not the fetch width.
 *
 * @returns { chunkBuffer, accumulator, total } in bytes, or null when the
 *          query selects nothing.
 */
export function peakMemoryBytes(ds, query, estimate, concurrency = CHUNK_CONCURRENCY) {
  const v = findVariable(ds, query.variable);
  const shape = selectionShape(ds, query);
  if (!v || !shape || !estimate) return null;

  /* Both components are decoded and live at once before the magnitude
     replaces them. The accumulator still holds one value per cell, so only
     the chunk buffer scales. */
  const components = query.derived ? query.derived.from.length : 1;
  const chunkBuffer =
    v.chunks.reduce((a, b) => a * b, 1) * itemsize(v.dtype) * concurrency * components;

  /* Reducing over lat collapses the area to one cell, matching reduceRange. */
  const perCell = !(query.reduce.over ?? []).includes('lat');
  const n = perCell ? shape.ny * shape.nx : 1;

  /* percentile is the only op whose cost is the selection rather than the
     grid: every value it folds survives until finish() sorts them.
     accumulatorPeakBytes owns the arithmetic, because the retained set is
     charged once for the pool while the streaming arrays are charged per
     worker -- and `* concurrency` across the whole thing got that wrong. */
  const retained = query.reduce.op === 'percentile' ? estimate.stats.valuesNeeded : 0;
  const accumulator = accumulatorPeakBytes(query.reduce.op, n, retained, concurrency);

  return { chunkBuffer, accumulator, total: chunkBuffer + accumulator };
}

/**
 * What a percentile costs when nothing about the store's layout is known.
 *
 * Only the retained values, because they are the only term that does not need
 * the chunking: `chunkBuffer` is genuinely unknown here and is reported as 0
 * rather than guessed at. That makes this a floor, not an estimate -- it can
 * only under-report, so anything it refuses would also have been refused by a
 * fuller accounting.
 *
 * @returns a memory shape for percentile, or null for every streaming op --
 *          those really do hold one message whatever the window.
 */
function retainedFloor(op, stats) {
  if (op !== 'percentile' || !Number.isFinite(stats?.valuesNeeded)) return null;
  const accumulator = accumulatorPeakBytes(op, 0, stats.valuesNeeded);
  return { chunkBuffer: 0, accumulator, total: accumulator, floor: true };
}

/**
 * Peak memory for a source with no catalog entry.
 *
 * The Zarr path sizes a chunk from the catalog's measured `chunks` and `dtype`.
 * A link has neither, so the caller passes the grid it discovered. The shape of
 * the answer is the same, and so is the point of it: `messages` does not appear
 * in the total, because a streaming fold holds one at a time whether it reads
 * one or a thousand.
 *
 * How many it reads is still not charged. How many threads decode it is: the
 * pool holds one decoded message and one accumulator per worker, so 11 threads
 * of HRRR is ~84 MB of message buffers rather than 7.6. That is the half of
 * bug #4 this function owns.
 *
 * @param grid   { nx, ny, itemsize }
 * @param op     the reduction
 * @param cells  accumulator cells: 1 for a whole-area answer, ny*nx per-cell
 * @param messages how many will be read -- recorded for the caller, not charged
 * @param threads how many decode at once. 1 is a serial fold.
 */
export function memoryForGrid(grid, op, cells, messages = 1, threads = 1) {
  const chunkBuffer = grid.nx * grid.ny * grid.itemsize * threads;
  const accumulator = accumulatorPeakBytes(op, cells, 0, threads);
  return { chunkBuffer, accumulator, total: chunkBuffer + accumulator, messages, threads };
}

/**
 * Rough wall clock: round trips, then transfer, then decode.
 *
 * Only the round trips parallelise. A local store pays no latency at all, which
 * is why the demo store answers a 31-year question in seconds.
 */
export function estimateSeconds(ds, estimate, concurrency = CHUNK_CONCURRENCY) {
  if (!estimate) return 0;
  const s = estimate.stats;
  /* Charge per REQUEST, not per chunk. A Zarr chunk is one GET and the two are
     equal, but a GRIB2 file costs an index fetch before the range read -- two
     round trips per file, measured at 276 ms and 418 ms. Counting chunks made a
     year of GFS look like 47 seconds when it is closer to 100, which is the
     difference between running it and being asked first. */
  const requests = s.requests || s.chunksTouched;
  const latency = ds.store.local
    ? 0
    : (requests * (CHUNK_LATENCY_MS / 1000)) / concurrency;
  /* A source may declare what its decoder actually manages: blosc is fast,
     GRIB2 through wasm was measured at 154 MB/s. */
  const decodeRate = s.decodeBytesPerSecond || DECODE_BYTES_PER_S;
  return latency
    + s.bytesCompressed / THROUGHPUT_BYTES_PER_S
    + s.bytesDecoded / decodeRate;
}

/** A duration a person can act on. Deliberately vague past a minute. */
export function humanSeconds(s) {
  if (s < 90) return `${Math.round(s)} seconds`;
  if (s < 5400) return `about ${Math.round(s / 60)} minutes`;
  return `about ${Math.round(s / 3600)} hours`;
}

const gb = (n) => (n / 1e9).toFixed(1) + ' GB';

/**
 * Decide whether to run, and if not, whether the person may insist.
 *
 * Three outcomes rather than two. The middle one is the point of this file: a
 * streaming fold over a long window is not impossible, it is slow, and slow is
 * a thing to be told about rather than protected from. A refusal must still
 * explain itself with the numbers and offer a way forward, or it is just a
 * failure with extra steps.
 */
export function checkBudget(ds, query, estimate, opts = {}) {
  const {
    concurrency = CHUNK_CONCURRENCY,
    memoryCap = memoryCapBytes(),
    timeOk = TIME_OK_SECONDS,
    timeCeiling = TIME_CEILING_SECONDS,
  } = opts;

  const no = (reason, extra = {}) =>
    ({ ok: false, confirmable: false, reason, suggestions: [], narrower: null, ...extra });

  if (!estimate)
    return no('This query selects no data from that dataset.');

  const op = query.reduce?.op;
  if (!STREAMING.has(op) && op !== 'percentile')
    return no(`"${op}" is not a reduction this reader can compute.`);

  const stats = estimate.stats;
  /* A discovered source has no catalog entry to size a chunk from, so the
     caller may supply the figure it measured instead. When neither is
     available memory is simply not the binding constraint -- a single-file
     reader holds one message, a few megabytes, whatever the selection.

     With one exception, and it is the op this whole ceiling is about. A
     percentile retains the SELECTION rather than the grid, and the selection
     is known without knowing anything about chunks or formats, so it is the
     one cost that can still be charged here. Charging it matters: it is what
     the removed count ceiling was incidentally doing on this path, and without
     it a percentile over two billion values came back `confirmable` -- the
     person had only to insist to reach an OOM. */
  const measured = opts.memory ?? peakMemoryBytes(ds, query, estimate, concurrency);
  const memory = measured ?? retainedFloor(op, stats);
  const seconds = estimateSeconds(ds, estimate, concurrency);

  /* Memory is the one wall patience cannot get through, so it decides first.

     One check, in bytes. There used to be two: this one, and a ceiling on the
     COUNT of values a percentile retains. Two ceilings in two units cannot be
     kept in agreement, and these were not -- a percentile of Miami-Dade
     precipitation retains 88.5 million values, which is 0.7 GB, which the
     memory cap allowed and the count refused. The refusal quoted its own 0.7 GB
     figure while refusing it, which is how the disagreement was finally
     visible. peakMemoryBytes now charges the retained set, so this check covers
     what the count was there for, and reduceRange weighs the same bytes against
     the same cap -- the gate still cannot pass what the reducer will throw on. */
  const tooMuchMemory = !!(memory && memory.total > memoryCap);

  /* Answer before spending anything on advice: the common case is cheap and
     deserves to stay cheap -- this runs on every plan. */
  if (!tooMuchMemory && seconds <= timeOk)
    return { ok: true, seconds, memory, stats };

  /* Everything past here is a refusal or an offer, and both owe the person an
     explanation and something they can actually do instead. */
  const suggestions = advice(ds, estimate, stats, query, seconds);
  const narrower = fitWindow(ds, query, timeOk, concurrency);
  if (narrower)
    suggestions.push(
      `About ${narrower.label} would run without waiting: ` +
      `${narrower.time.start} to ${narrower.time.end}.`);

  if (tooMuchMemory)
    return no(
      `This would need about ${gb(memory.total)} of memory at once, ` +
      `against a ceiling of ${gb(memoryCap)}.` +
      /* Why it is that large, when a streaming fold over the same window would
         hold a few megabytes. Without this the number looks arbitrary. */
      (op === 'percentile'
        ? ` A percentile has to retain all ${stats.valuesNeeded.toLocaleString()} ` +
          `values to sort them, which a mean or a max would not.`
        : ''),
      { seconds, memory, stats, suggestions, narrower });

  if (seconds > timeCeiling)
    return no(
      `This would take ${humanSeconds(seconds)}, reading ` +
      `${stats.chunksTouched.toLocaleString()} chunks and decoding ` +
      `${gb(stats.bytesDecoded)}. The ceiling is ${humanSeconds(timeCeiling)}.`,
      { seconds, memory, stats, suggestions, narrower });

  /* Feasible, just slow. Nothing here is a reason to refuse -- the fold holds
     a few megabytes whatever the window -- so show the bill and let them say. */
  return {
    ok: false,
    confirmable: true,
    seconds, memory, stats, suggestions, narrower,
    reason:
      `This reads ${stats.chunksTouched.toLocaleString()} chunks and decodes ` +
      `${gb(stats.bytesDecoded)}` +
      (memory ? `, holding about ${(memory.total / 1e6).toFixed(0)} MB at a time` : '') +
      `. Expect ${humanSeconds(seconds)}.`,
  };
}

/** Dataset-shaped observations worth making whatever the verdict. */
function advice(ds, estimate, stats, query, seconds) {
  const out = [];
  if (!ds.chunking.tiled)
    out.push(
      `${ds.title} stores each timestep as one chunk covering the whole grid, ` +
      `so a small region still decodes a global field every step ` +
      `(${stats.readAmplification.toFixed(0)}x more than needed). A dataset ` +
      `chunked by area would answer this cheaply.`);
  if (estimate.stores > 1)
    out.push(`This spans ${estimate.stores} yearly stores. One year reads ${estimate.stores}x less.`);

  /* Reading fewer timesteps is the only thing that reduces the bytes here.
     Folding hours into days does not: the fold decides what is KEPT, and every
     hour still has to be decoded to know which one was the maximum. So the
     honest option to offer is a coarser sample, with its cost stated.

     The cost is not symmetrical and that has to be said. A maximum taken from
     fewer readings can only ever be too LOW -- it cannot overshoot a peak it
     did not look at -- so a threshold built this way is biased cool, every
     time, rather than noisy about the right answer.

     MEASURED, not modelled: 288 real hourly reads of ERA5 2m_temperature over
     Paris, 12 days spread across January to June 2020, on 2026-09-21. For the
     daily maximum against all 24 hours:

       every 3rd hour   mean -0.10 K   worst -0.31 K    no loss on 6 of 12 days
       every 6th hour   mean -0.58 K   worst -1.56 K    no loss on 2 of 12 days
       00Z only         mean -6.82 K   worst -12.82 K   no loss on 0 of 12 days

     The modelled figures these replace were three times too pessimistic
     (-0.29 and -1.49), which would have talked somebody out of a trade that is
     nearly free. Paris, one variable, half a year: a different latitude or a
     variable with a sharper diurnal cycle will differ, so re-probe rather than
     quote these elsewhere. */
  const everyHour = ds.cadenceHours === 1 || ds.cadenceHours == null;
  if (!ds.chunking.tiled && everyHour && query?.resample?.op) {
    const mins = (f) => Math.max(1, Math.round((seconds / f) / 60));
    out.push(
      `Reading every 3rd hour instead of every hour would decode about ` +
      `${gb(stats.bytesDecoded / 3)} instead of ${gb(stats.bytesDecoded)}, ` +
      `roughly ${mins(3)} minutes. Measured against ERA5 over Paris, a daily ` +
      `${query.resample.op} from 3-hourly samples runs 0.10 K low on average ` +
      `(worst 0.31 K); every 6th hour is about ${gb(stats.bytesDecoded / 6)}, ` +
      `0.58 K low on average (worst 1.56 K). One reading a day is not a ` +
      `fallback at all -- it runs 6.8 K low, because a fixed hour lands nowhere ` +
      `near the peak. The error is one-sided: a sampled maximum can only ` +
      `understate. Offered as a rung on the cost card: "every 12th hour" and ` +
      `"one reading a day" read this store with a stride rather than pointing ` +
      `at a coarser one, because ERA5 publishes no such store.`);
  }
  return out;
}

/**
 * The longest window starting at the same date that runs without a wait.
 *
 * Bisects on the real estimator rather than extrapolating, so chunk-boundary
 * effects are accounted for. Note this is now offered as an option beside the
 * full query, not as a replacement for it: splitting a window re-reads every
 * boundary chunk, so six narrow passes cost about 10% more than one wide one.
 */
function fitWindow(ds, query, timeOk, concurrency) {
  const t0 = Date.parse(query.time.start);
  const t1 = Date.parse(query.time.end);
  const fullDays = Math.max(1, Math.round((t1 - t0) / DAY));

  let lo = 0, hi = fullDays, best = null;
  for (let iter = 0; iter < 12 && lo < hi; iter++) {
    const mid = Math.max(1, Math.floor((lo + hi + 1) / 2));
    const end = new Date(t0 + mid * DAY).toISOString().slice(0, 10);
    const narrowed = narrowQueryTime(query, { start: query.time.start, end });
    const est = estimateCost(ds, narrowed);
    if (est && estimateSeconds(ds, est, concurrency) <= timeOk) {
      best = { days: mid, time: narrowed.time }; lo = mid;
    } else hi = mid - 1;
  }
  if (!best || best.days >= fullDays) return null;

  const d = best.days;
  const label = d >= 365 ? `${(d / 365).toFixed(1)} years`
    : d >= 60 ? `${Math.round(d / 30)} months`
      : d >= 14 ? `${Math.round(d / 7)} weeks`
        : `${d} day${d === 1 ? '' : 's'}`;
  return { days: d, label, time: best.time };
}
