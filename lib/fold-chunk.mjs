// lib/fold-chunk.mjs
//
// One decoded Zarr chunk, folded into an accumulator.
//
// This exists as its own module for one reason: a decode thread and the inline
// reader must fold identically. Two copies of this loop would agree on the day
// they were written and drift on the day one of them is fixed -- and a threaded
// answer that differs from a serial one in the last decimal is a correctness
// bug that no timing test would catch. The handoff already records the same
// duplication going wrong for `rangeOn`, which now exists twice.
//
// So the loop lives here, both callers import it, and tools/test-threads.mjs
// asserts the two paths agree value-for-value rather than within a tolerance.
//
// The selection is resolved by the caller, never here: a worker deriving its
// own ranges would have to read the coordinate arrays, and ERA5's time axis is
// 1,323,648 values -- eleven workers each fetching 10.6 MB would cost more than
// the threading saves.

import { fold } from './fold.mjs';
import { rowAxisFor } from 'hydroslice';
import { rangeRuns } from './axis-runs.mjs';
import { foldMonthly } from './monthly-store.mjs';

function chunkBounds(range, index, size) {
  return {
    i0: Math.max(range.i0, index * size),
    i1: Math.min(range.i1, index * size + size - 1),
  };
}

/**
 * The chunk-local span along the contiguous row axis, or no safe hint.
 *
 * Chunk-local because blocksForRows counts from the start of the chunk while
 * the plan's ranges are absolute. Which axis that is comes from rowAxisFor,
 * which the cost card asks too: the hint and the promised saving have to agree
 * about whether a block read applies at all.
 */
export function rowsFor(plan, idx) {
  const axes = plan.axes ?? { t: 0, y: 1, x: 2 };
  const rowAxis = rowAxisFor({ chunks: plan.chunks, axes });
  if (rowAxis === null) return null;
  /* rowAxisFor has already established that the axis is y or x. */
  const range = axes.y === rowAxis ? plan.yR : plan.xR;
  const size = plan.chunks[rowAxis], origin = idx[rowAxis] * size;
  const parts = rangeRuns(range).filter((run) => run.i0 < origin + size && run.i1 >= origin);
  /* A block hint is one interval. A chunk straddling both seam runs needs its
     full payload, then the fold below keeps only the selected columns. */
  if (parts.length !== 1) return null;
  const { i0, i1 } = chunkBounds(parts[0], idx[rowAxis], size);
  return { y0: i0 - origin, y1: i1 - origin };
}

/**
 * A folder for one selection.
 *
 * @param plan.tR,yR,xR  index ranges of the selection, `{ i0, i1 }`
 * @param plan.yFull     `i0` of the whole selection's y range. Differs from
 *                       `yR.i0` only when the output is split into bands: the
 *                       accumulator is band-relative while the polygon mask is
 *                       indexed against the whole grid, and conflating the two
 *                       would mask the wrong cells.
 * @param plan.nx        width of the selection in cells
 * @param plan.monthOK   1 per timestep that survives the month filter
 * @param plan.monthBase absolute time index of `monthOK[0]`, so a worker can be
 *                       sent a slice instead of the whole axis
 * @param plan.mask      polygon mask over the whole selection, or null
 * @returns (idx, chunk, acc, stats) => void
 */
export function makeChunkFolder(plan) {
  const {
    tR, yR, xR, nx, monthOK, mask, fill, scale, offset, perCell, collected,
    sumDivisor = 1,
    monthBase = 0,
    yFull = yR.i0,
    /* Which bucket each timestep folds into, or -1 when its day is not whole.
       Null for an unbucketed read, which is every read that existed before
       climatology -- and then `acc` is one accumulator rather than many. */
    buckets = null,
    /* Buckets are indexed from the selection's first timestep, while monthOK
       may be a slice with its own base. Two bases rather than one because a
       worker is sent a sliced monthOK and a whole bucket array. */
    bucketBase = tR.i0,
    /* Which store axis holds each logical axis, and each one's element stride
       inside a chunk. Defaulted to the [t, lat, lon] layout every caller
       assumed before a transposed store had to be read, so an old caller is
       unchanged. */
    axes = { t: 0, y: 1, x: 2 },
    muls = null,
    /* The independent variable, present only for a trend. Null for every other
       op, which is every op that existed before one needed it. */
    tYears = null,
    tYearBase = tR.i0,
    monthlyKeys = null,
    monthlyBase = tR.i0,
  } = plan;
  const fills = Array.isArray(fill) ? fill : typeof fill === 'number' ? [fill] : [];
  const Ct = plan.chunks[axes.t], Cy = plan.chunks[axes.y], Cx = plan.chunks[axes.x];
  const M = muls ?? { t: Cy * Cx, y: Cx, x: 1 };
  /* Values per chunk is the product over every axis, not Ct*Cy*Cx in some
     order -- they are the same number, but saying it this way survives a store
     with a fourth axis arriving later. */
  const perChunk = plan.chunks.reduce((a, b) => a * b, 1);
  const size = plan.itemsize;
  const tStep = tR.step ?? 1;
  let xOffset = 0;
  const xRuns = rangeRuns(xR).map((run) => {
    const part = { ...run, offset: xOffset };
    xOffset += run.i1 - run.i0 + 1;
    return part;
  });

  return function foldChunk(idx, chunk, acc, stats) {
    const ct = idx[axes.t], cy = idx[axes.y], cx = idx[axes.x];

    /* A derived read folds one combined chunk per position; it was read from
       every input, and the estimate counts them all (lib/derived.mjs). */
    stats.chunksTouched += chunk?.chunksRead ?? 1;
    /* What the read actually cost in round trips. A block read makes two -- the
       header probe and the block run -- and budget.mjs prices this count as
       latency, so one chunk is not always one request. A reader that does not
       say falls back to one, which is what every non-blosc path spends. */
    stats.requests += chunk?.requests ?? 1;
    const decoded = chunk ? chunk.values.length : perChunk;
    stats.valuesDecoded += decoded;
    stats.bytesDecoded += decoded * size;
    stats.bytesCompressed += chunk ? chunk.compressedLength : 0;

    /* An absent chunk is all fill_value, and fill contributes nothing to any
       of these reductions, so there is nothing to fold. */
    if (!chunk) return;

    const t0 = Math.max(tR.i0, ct * Ct), t1 = Math.min(tR.i1, ct * Ct + Ct - 1);
    const { i0: y0, i1: y1 } = chunkBounds(yR, cy, Cy);
    const xParts = xRuns.filter((run) => run.i0 < (cx + 1) * Cx && run.i1 >= cx * Cx)
      .map((run) => ({ ...chunkBounds(run, cx, Cx), offset: run.offset, start: run.i0 }));

    for (let t = t0; t <= t1; t++) {
      /* Phase starts at the selection's first timestep, or a chunk boundary
         shifts the hours read. On six-hourly ERA5, a step of 4 must land on
         00Z; budget.mjs measured the wrong daily maximum 6.8 K low. */
      if (tStep > 1 && (t - tR.i0) % tStep) continue;
      if (!monthOK[t - monthBase]) continue;
      /* A timestep whose day is not wholly inside the window folds nowhere: a
         maximum over six hours is not a daily maximum. */
      const bucket = buckets ? buckets[t - bucketBase] : 0;
      if (bucket < 0) continue;
      const into = buckets ? acc.accs[bucket] : acc;
      /* Resolved once per timestep rather than per cell: every cell in this
         slice shares the same instant, and the inner loop is the hot one. */
      const tv = tYears ? tYears[t - tYearBase] : undefined;
      const tOff = (t - ct * Ct) * M.t;
      for (let y = y0; y <= y1; y++) {
        const yOff = tOff + (y - cy * Cy) * M.y;
        const row = (y - yR.i0) * nx;
        const maskRow = (y - yFull) * nx;
        for (const part of xParts) for (let x = part.i0; x <= part.i1; x++) {
          const col = part.offset + x - part.start;
          const cell = row + col;
          if (mask && !mask[maskRow + col]) continue;

          let v = Number(chunk.values[yOff + (x - cx * Cx) * M.x
            - (chunk.valueOffset ?? 0)]);
          if (fills.includes(v) || Number.isNaN(v)) continue;
          if (scale !== null || offset !== null)
            v = v * (scale ?? 1) + (offset ?? 0);

          fold(into, perCell ? cell : 0,
            into.op === 'sum' ? v / sumDivisor : v, tv);
          if (acc.monthly && monthlyKeys)
            foldMonthly(acc.monthly, monthlyKeys[t - monthlyBase], perCell ? cell : 0,
              !perCell && into.op === 'sum' ? v / sumDivisor : v);
          /* The value as well as its fold, when a probe asked for it.
             lib/fidelity.mjs evaluates every candidate trade as a subset of
             these, so one read measures all of them instead of one read per
             candidate. Written here rather than re-derived later because this
             is the only place that knows which values the fold actually
             accepted -- fill, NaN, the month filter, the stride phase and the
             polygon mask have all already been applied above. */
          if (collected) {
            collected.values[collected.n] = v;
            collected.hours[collected.n] = t;
            collected.n++;
          }
        }
      }
    }
  };
}
