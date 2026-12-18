// lib/fold.mjs
//
// The accumulator: numbers in, an answer out.
//
// Separated from the reader because it is format-agnostic. It folds values and
// knows nothing about Zarr chunks, byte ranges or HTTP, which is what lets a
// second source format reuse it without dragging the Zarr reader along.
//
// `accumulatorBytes` mirrors `makeAcc` line for line so the budget gate can
// size an accumulator without guessing. That invariant is only safe while the
// two sit in the same file -- keep them together.

import { memoryCapBytes } from './limits.mjs';
import { mergeMonthly, makeMonthly } from './monthly-store.mjs';

/** Ops that can be folded in one pass, without keeping the values around. */
export const STREAMING = new Set(['mean', 'min', 'max', 'sum', 'count', 'std', 'trend']);

/**
 * Merging percentile parts concatenates, so the result is allocated before
 * either source is released and the union is briefly held twice.
 *
 * Charged rather than hoped about: the alternative is a cap that passes a
 * selection the merge then dies on, which is the failure mode the ceilings
 * note in budget.mjs exists to prevent.
 */
export const RETAINED_MERGE_FACTOR = 2;

export function makeAcc(op, n) {
  const acc = { op, n, count: new Float64Array(n) };
  if (op === 'mean' || op === 'sum' || op === 'std') acc.sum = new Float64Array(n);
  if (op === 'std') acc.sumsq = new Float64Array(n);
  if (op === 'min') acc.min = new Float64Array(n).fill(Infinity);
  if (op === 'max') acc.max = new Float64Array(n).fill(-Infinity);
  if (op === 'percentile') acc.kept = Array.from({ length: n }, () => []);
  /* A least-squares slope needs the independent variable too, so it carries
     four sums rather than one. All four add, which is the only property that
     matters here: it is what lets a trend merge across a seam between archives
     the way mean and std do, instead of being refused like percentile once was. */
  if (op === 'trend') {
    acc.sumT = new Float64Array(n);
    acc.sumV = new Float64Array(n);
    acc.sumTV = new Float64Array(n);
    acc.sumTT = new Float64Array(n);
  }
  return acc;
}

/**
 * Fold one value into cell `i`.
 *
 * `t` is the independent variable, and only `trend` reads it. Every other op
 * ignores it, so a caller that has no notion of time passes nothing and
 * behaves exactly as before -- which is every caller that existed before the
 * trend op did.
 */
export function fold(acc, i, v, t) {
  acc.count[i]++;
  switch (acc.op) {
    case 'mean': case 'sum': acc.sum[i] += v; break;
    case 'std': acc.sum[i] += v; acc.sumsq[i] += v * v; break;
    case 'min': if (v < acc.min[i]) acc.min[i] = v; break;
    case 'max': if (v > acc.max[i]) acc.max[i] = v; break;
    case 'percentile': acc.kept[i].push(v); break;
    case 'trend':
      acc.sumT[i] += t; acc.sumV[i] += v;
      acc.sumTV[i] += t * v; acc.sumTT[i] += t * t;
      break;
    /* count needs nothing beyond the counter. */
  }
}

/**
 * How many values an accumulator actually folded, across every cell.
 *
 * Zero means the read produced nothing -- every cell was fill, missing, or
 * outside the box -- which `finish()` turns into NaN. Callers need to tell that
 * apart from a real measurement before they report it as one.
 */
export function countOf(acc) {
  let n = 0;
  for (let i = 0; i < acc.count.length; i++) n += acc.count[i];
  return n;
}

/** Linear interpolation between order statistics, matching numpy's default. */
function percentileOf(sorted, q) {
  if (sorted.length === 0) return NaN;
  const pos = (q / 100) * (sorted.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function finish(acc, q) {
  const out = new Float32Array(acc.n);
  for (let i = 0; i < acc.n; i++) {
    const c = acc.count[i];
    if (c === 0 && acc.op !== 'count') { out[i] = NaN; continue; }
    switch (acc.op) {
      case 'mean': out[i] = acc.sum[i] / c; break;
      case 'sum': out[i] = acc.sum[i]; break;
      case 'count': out[i] = c; break;
      case 'min': out[i] = acc.min[i]; break;
      case 'max': out[i] = acc.max[i]; break;
      /* Population standard deviation: this is the spread of the cells that
         were read, not a sample estimate of a wider population. */
      case 'std': out[i] = Math.sqrt(Math.max(0, acc.sumsq[i] / c - (acc.sum[i] / c) ** 2)); break;
      case 'percentile': out[i] = percentileOf(acc.kept[i].sort((a, b) => a - b), q); break;
      /* Least-squares slope. NaN rather than 0 in the two cases where no line
         exists: fewer than two readings, and every reading at the same instant
         (zero variance in t, so the denominator vanishes). Zero would read as
         "measured, and it did not change" -- a claim, sitting on a map beside
         cells where that claim was actually earned. */
      case 'trend': {
        const denom = c * acc.sumTT[i] - acc.sumT[i] * acc.sumT[i];
        out[i] = (c < 2 || denom === 0)
          ? NaN
          : (c * acc.sumTV[i] - acc.sumT[i] * acc.sumV[i]) / denom;
        break;
      }
    }
  }
  return out;
}

/**
 * Fold `b` into `a`, in place.
 *
 * This is what lets a window be answered from several archives without losing
 * a statistic. The runner used to combine finished numbers -- each store's
 * `values`, folded element-wise -- and by then the raw material was gone, so
 * percentile and standard deviation had to be refused across stores. That
 * refusal read like a fact about statistics. It was not: it was an artefact of
 * combining after finish() rather than before.
 *
 * Merging the accumulators instead is exact for all seven ops, because every
 * one of them reduces to counters that add. sum, sumsq and count are additive,
 * min and max are element-wise, and percentile keeps its values until the end.
 *
 * Throws rather than degrading on a mismatch: two accumulators of different ops
 * or different shapes cannot be merged into a meaningful answer, and a caller
 * that tries has a bug worth surfacing.
 */
export function mergeAcc(a, b) {
  if (a.op !== b.op)
    throw new Error(`cannot merge accumulators: op "${a.op}" against "${b.op}"`);
  if (a.n !== b.n)
    throw new Error(`cannot merge accumulators: ${a.n} cells against ${b.n}`);

  /* Checked before anything is joined, because the union is what has to fit --
     two halves that each clear the ceiling can exceed it together. */
  if (a.op === 'percentile') {
    let total = 0;
    for (let i = 0; i < a.n; i++) total += a.kept[i].length + b.kept[i].length;
    const bytes = accumulatorBytes('percentile', a.n, total) * RETAINED_MERGE_FACTOR;
    const cap = memoryCapBytes();
    if (bytes > cap)
      throw new Error(
        `a percentile across these segments would hold ${total.toLocaleString()} ` +
        `values in memory, about ${(bytes / 1e9).toFixed(1)} GB, against a ceiling of ` +
        `${(cap / 1e9).toFixed(1)} GB. Narrow the window or the region.`);
  }

  for (let i = 0; i < a.n; i++) {
    a.count[i] += b.count[i];
    switch (a.op) {
      case 'mean': case 'sum': a.sum[i] += b.sum[i]; break;
      case 'std': a.sum[i] += b.sum[i]; a.sumsq[i] += b.sumsq[i]; break;
      case 'min': if (b.min[i] < a.min[i]) a.min[i] = b.min[i]; break;
      case 'max': if (b.max[i] > a.max[i]) a.max[i] = b.max[i]; break;
      case 'percentile': a.kept[i] = a.kept[i].concat(b.kept[i]); break;
      case 'trend':
        a.sumT[i] += b.sumT[i]; a.sumV[i] += b.sumV[i];
        a.sumTV[i] += b.sumTV[i]; a.sumTT[i] += b.sumTT[i];
        break;
      /* count needs nothing beyond the counter added above. */
    }
  }
  if (a.monthly || b.monthly) {
    /* A source without monthly counters can still contribute to the number.
       The partial store cannot answer later periods, so leave none behind. */
    if (a.monthly && b.monthly) mergeMonthly(a.monthly, b.monthly);
    else delete a.monthly;
  }
  return a;
}

/**
 * Write `part` into `into` at `offset` cells, for an output assembled in bands.
 *
 * Merging is the wrong operation here and mergeAcc would be the wrong tool: the
 * bands of a split output are disjoint by construction -- each covers whole
 * chunk rows of the grid and no cell belongs to two -- so this assigns rather
 * than adds. Adding would be indistinguishable from correct on `sum` and
 * `count` (the target cells are zero) and silently wrong on `min` and `max`,
 * whose empty cells hold +/-Infinity.
 *
 * Throws on an overrun, because a band landing outside the grid means the band
 * arithmetic is wrong and a truncated write would answer with a grid that is
 * quietly missing a stripe.
 */
export function spliceAcc(into, part, offset) {
  if (into.op !== part.op)
    throw new Error(`cannot splice accumulators: op "${into.op}" against "${part.op}"`);
  if (offset < 0 || offset + part.n > into.n)
    throw new Error(
      `a band of ${part.n} cells at ${offset} does not fit ${into.n} cells`);

  for (let i = 0; i < part.n; i++) {
    const j = offset + i;
    into.count[j] = part.count[i];
    switch (into.op) {
      case 'mean': case 'sum': into.sum[j] = part.sum[i]; break;
      case 'std': into.sum[j] = part.sum[i]; into.sumsq[j] = part.sumsq[i]; break;
      case 'min': into.min[j] = part.min[i]; break;
      case 'max': into.max[j] = part.max[i]; break;
      case 'percentile': into.kept[j] = part.kept[i]; break;
      case 'trend':
        into.sumT[j] = part.sumT[i]; into.sumV[j] = part.sumV[i];
        into.sumTV[j] = part.sumTV[i]; into.sumTT[j] = part.sumTT[i];
        break;
      /* count needs nothing beyond the counter above. */
    }
  }
  if (part.monthly) {
    if (offset !== 0 || part.n !== into.n)
      throw new Error('cannot splice monthly cells across output bands');
    into.monthly = part.monthly;
  }
  return into;
}

/* ── bucketed accumulators ────────────────────────────────────────────────── */

/**
 * One accumulator per time bucket.
 *
 * A climatology needs each day finished before the next stage can use it -- the
 * 95th percentile of daily maxima is not the 95th percentile of hourly values,
 * and the difference is several degrees -- so the fold cannot collapse a window
 * into a single accumulator.
 *
 * The shape is deliberately an array of the ordinary kind rather than a new
 * kind: makeAcc, fold, mergeAcc and finish all keep working unchanged, which is
 * what lets a bucketed read merge across decode threads and across archives
 * with no new merge logic at all.
 *
 * `cells` is 1 for a whole-area answer. A per-cell map with buckets is refused
 * upstream -- 10,957 daily accumulators times a grid is gigabytes -- so nothing
 * here needs to be clever about it.
 */
export function makeBucketAcc(op, cells, buckets) {
  return {
    op, cells, buckets,
    accs: Array.from({ length: buckets }, () => makeAcc(op, cells)),
  };
}

/**
 * Merge `b` into `a`, bucket by bucket.
 *
 * Throws on a mismatch rather than merging what it can: two folds that disagree
 * about how many days they hold cannot be combined into a series, and a silent
 * truncation would drop days off the end without saying so.
 */
export function mergeBucketAcc(a, b) {
  if (a.op !== b.op)
    throw new Error(`cannot merge bucket accumulators: op "${a.op}" against "${b.op}"`);
  if (a.buckets !== b.buckets)
    throw new Error(
      `cannot merge bucket accumulators: ${a.buckets} buckets against ${b.buckets}`);
  for (let i = 0; i < a.buckets; i++) mergeAcc(a.accs[i], b.accs[i]);
  return a;
}

/**
 * One finished value per bucket.
 *
 * A bucket that folded nothing finishes as NaN rather than zero, because a day
 * with no readings is a hole in the series -- and averaging a zero into a
 * climatology is how a missing archive becomes a cold record.
 */
export function finishBuckets(bucketAcc, q) {
  const out = new Float32Array(bucketAcc.buckets);
  for (let i = 0; i < bucketAcc.buckets; i++) out[i] = finish(bucketAcc.accs[i], q)[0];
  return out;
}

/** Day-major values for an event profile; an empty cell finishes as NaN. */
export function finishCellDays(bucketAcc, q) {
  const out = new Float32Array(bucketAcc.buckets * bucketAcc.cells);
  for (let i = 0; i < bucketAcc.buckets; i++)
    out.set(finish(bucketAcc.accs[i], q), i * bucketAcc.cells);
  return out;
}

/**
 * A copy of `acc` with every value scaled, for reconciling units before a
 * merge -- kg m-2 to mm is a factor of 1, but m to mm is 1000, and mixing an
 * unconverted archive into a merge answers a number in no real unit at all.
 *
 * `count` is untouched: it counts readings, not a magnitude, and scaling it
 * would be double-counting the conversion. `sumsq` scales by factor^2,
 * because it is a sum of squares. A positive factor is monotonic, so scaling
 * a percentile's kept values cannot reorder them or invent a collision that
 * was not already there.
 */
export function scaleAcc(acc, factor) {
  if (!Number.isFinite(factor) || factor <= 0)
    throw new Error(`a scale factor must be finite and positive, got ${factor}`);

  const out = makeAcc(acc.op, acc.n);
  for (let i = 0; i < acc.n; i++) {
    out.count[i] = acc.count[i];
    switch (acc.op) {
      case 'mean': case 'sum': out.sum[i] = acc.sum[i] * factor; break;
      case 'std':
        out.sum[i] = acc.sum[i] * factor;
        out.sumsq[i] = acc.sumsq[i] * factor * factor; break;
      case 'min': out.min[i] = acc.min[i] * factor; break;
      case 'max': out.max[i] = acc.max[i] * factor; break;
      case 'percentile': out.kept[i] = acc.kept[i].map((v) => v * factor); break;
      /* Only the VALUE sums scale. Time is not being converted -- sumT and
         sumTT describe when the readings happened, which no unit change can
         alter -- so scaling them would tilt the slope by the factor squared.
         Omitting this case entirely was worse still: makeAcc zeroes the four
         sums, count was copied over them, and every cell finished as NaN
         because the denominator vanished. */
      case 'trend':
        out.sumT[i] = acc.sumT[i];
        out.sumTT[i] = acc.sumTT[i];
        out.sumV[i] = acc.sumV[i] * factor;
        out.sumTV[i] = acc.sumTV[i] * factor;
        break;
      /* count needs nothing beyond the copy above. */
    }
  }
  /* The monthly cells are the same values in the same unit, so they convert
     with the answer. Left behind, a two-archive merge joined an AORC month in
     mm with a GFS month in kg m-2 s-1 and no error said so. Positive factors
     only (checked above), so min stays min and max stays max. */
  if (acc.monthly) {
    out.monthly = makeMonthly(acc.monthly.shape, acc.monthly.blockSize);
    for (const [key, m] of acc.monthly.months)
      out.monthly.months.set(key, { sum: m.sum.map((v) => v * factor), count: m.count.slice(),
        min: m.min.map((v) => v * factor), max: m.max.map((v) => v * factor) });
  }
  return out;
}

/**
 * Bytes makeAcc allocates for n cells, holding `retained` values.
 *
 * This exists so the budget gate can size the accumulator without guessing, and
 * it mirrors makeAcc above line for line -- if one changes, so must the other.
 *
 * `percentile` used to be deliberately absent, on the grounds that its cost is
 * a function of the selection rather than of n, with a separate ceiling on the
 * COUNT of retained values guarding it. Two ceilings in different units is one
 * too many: a count is a proxy for memory, and this proxy disagreed with what
 * it stood for -- 88.5 million values is 0.7 GB, which the memory cap allows
 * and the count refused. So the selection is a parameter now, and there is one
 * ceiling, in bytes, in ./limits.mjs.
 *
 * @param retained how many values the fold keeps -- percentile's `kept` arrays.
 *                 Zero for every streaming op, which keeps none.
 */
export function accumulatorBytes(op, n, retained = 0) {
  let bytes = 8 * n;                                                /* count */
  if (op === 'mean' || op === 'sum' || op === 'std') bytes += 8 * n; /* sum */
  if (op === 'std') bytes += 8 * n;                                  /* sumsq */
  if (op === 'min' || op === 'max') bytes += 8 * n;
  /* count plus four sums: the gate charges what the fold actually holds, so a
     per-cell trend over a wide region is refused before it is attempted rather
     than after. */
  if (op === 'trend') bytes += 8 * n * 4;
  /* A kept value is a double in a packed array: eight bytes, the same figure
     the old ceiling's "~80 MB of Float64" for ten million was built on. */
  bytes += 8 * retained;
  return bytes;
}

/**
 * Bytes the decode pool peaks at: `threads` accumulators plus one retained set.
 *
 * The streaming arrays are per-worker -- the pool holds one accumulator each,
 * which is the half of bug #4 memoryForGrid records. The retained values are
 * not. The workers hold PARTITIONS of one set and foldBand merges them into a
 * single `whole`, so charging them per worker multiplied a percentile by the
 * thread count: 0.7 GB of values weighed as 5.7 GB against the cap, and the
 * raised ceiling alone would not have let it through.
 *
 * @param cells    accumulator cells: 1 for a whole-area answer, ny*nx per-cell
 * @param retained values the fold keeps across the whole selection
 * @param threads  how many decode at once. 1 is a serial fold.
 */
export function accumulatorPeakBytes(op, cells, retained = 0, threads = 1) {
  return accumulatorBytes(op, cells) * threads
    + 8 * retained * RETAINED_MERGE_FACTOR;
}

/**
 * Min, max, mean and count over a result grid.
 *
 * A loop rather than `Math.min(...values)`, because spreading an array makes
 * every element a function argument and engines cap that somewhere between
 * 65,000 and 125,000. A per-cell answer over Mississippi is 248,941 cells at
 * 1 km and 23,760 at 3 km, so the spread version worked on coarse sources and
 * threw "Maximum call stack size exceeded" on fine ones -- which is the worst
 * shape for a bug, since it looks like a data problem rather than a code one.
 *
 * @returns { count, min, max, mean } over the finite values, or null when none
 *          are finite -- an all-NaN grid has no summary, and reporting
 *          Infinity would be worse than reporting nothing.
 */
export function summarise(values) {
  let count = 0, min = Infinity, max = -Infinity, sum = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    count++;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  return count === 0 ? null : { count, min, max, mean: sum / count };
}
