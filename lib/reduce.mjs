// lib/reduce.mjs
//
// Fold a time x lat x lon selection down to an answer, chunk by chunk.
//
// The shape of this file follows from one decision: nothing is materialised.
// A chunk is fetched, folded into the accumulator, and dropped. That is what
// makes a 40 TB variable answerable in a few hundred megabytes of traffic, and
// it is why the stats reported here are measured rather than predicted --
// every chunk's compressed length is seen on the way past.
//
// It reports the same stats vocabulary that selectChunks predicts, so the
// EXPLAIN card's "you will decode 2.3 GB" and the answer's "you decoded 2.3 GB"
// are counted by the same rules and are honestly comparable.

import './env.mjs';
import { openStore, decodeTime } from 'hydroslice';
import { axisChunkList, chunkSpans, itemsize } from './chunkstats.mjs';
import {
  STREAMING, makeAcc, finish, mergeAcc, spliceAcc, accumulatorBytes,
  accumulatorPeakBytes, RETAINED_MERGE_FACTOR,
  makeBucketAcc, mergeBucketAcc, finishBuckets, finishCellDays,
} from './fold.mjs';
/* Resampling: one accumulator per whole day rather than one per window. */
import { bucketPlan, assertEventCellDays } from './buckets.mjs';
/* The fold itself lives next door, so a decode thread and this reader cannot
   drift apart -- see the note at the top of ./fold-chunk.mjs. */
import { makeChunkFolder, rowsFor } from './fold-chunk.mjs';
import { makeMonthly, monthlyBlockSize } from './monthly-store.mjs';
import { poolWidth, runPool } from './sources/pool.mjs';
import { memoryCapBytes } from './limits.mjs';
import { DERIVED, sameGeometry, combineChunks } from './derived.mjs';
import { rangeLength, rangeIndex } from './axis-runs.mjs';
import { insideGeometry, cellTouches } from './geometry.mjs';
import { rawMissingValues } from './missing-values.mjs';

/* The accumulator lives in ./fold.mjs now. Re-exported here because the budget
   gate and the tests have always imported these from the reader. */
export { STREAMING, accumulatorBytes, accumulatorPeakBytes, RETAINED_MERGE_FACTOR }
  from './fold.mjs';

/**
 * Chunks fetched at once.
 *
 * Zarr chunks are separate objects, so a long window pays one round trip each:
 * a year of AORC over Louisiana is 1220 of them, about 146 seconds of latency
 * before a byte of payload. Folding is order-insensitive for every op here --
 * min, max, sum and count trivially, mean and std because they fold into
 * order-free sums, percentile because finish() sorts -- so completions may
 * arrive in any order.
 *
 * The budget model imports this to size the chunk buffers it charges for, so
 * the number the gate reasons about is the number the reader actually holds.
 */
export const CHUNK_CONCURRENCY =
  Number(process.env.HYDROINQUIRE_CHUNK_CONCURRENCY) || 8;

/* One mean Gregorian year, so a trend's units are per YEAR rather than per
   365-day block. The difference over an eighteen-year window is four days,
   which is a tenth of a percent on the slope -- small, and free to get right. */
const YEAR_MS = 31556952000;

/* ── geometry ─────────────────────────────────────────────────────────────── */

export function polygonMask(geometry, lats, lons, { overlap = false, cellDeg = null } = {}) {
  if (!geometry) return null;
  const mask = new Uint8Array(lats.length * lons.length);
  for (let y = 0; y < lats.length; y++) {
    for (let x = 0; x < lons.length; x++) {
      if (!overlap) {
        mask[y * lons.length + x] = insideGeometry(geometry, lons[x], lats[y]) ? 1 : 0;
        continue;
      }
      const dy = cellDeg ?? (lats.length > 1
        ? Math.abs(lats[Math.min(y + 1, lats.length - 1)] - lats[Math.max(y - 1, 0)]) /
          (y > 0 && y < lats.length - 1 ? 2 : 1)
        : lons.length > 1 ? Math.abs(lons[1] - lons[0]) : 0);
      const dx = cellDeg ?? (lons.length > 1
        ? Math.abs(lons[Math.min(x + 1, lons.length - 1)] - lons[Math.max(x - 1, 0)]) /
          (x > 0 && x < lons.length - 1 ? 2 : 1)
        : lats.length > 1 ? Math.abs(lats[1] - lats[0]) : 0);
      /* Seven samples along each edge can miss a sliver narrower than 1/7 cell. */
      mask[y * lons.length + x] = cellTouches(geometry, lons[x], lats[y], dx / 2, dy / 2) ? 1 : 0;
    }
  }
  return mask;
}

/* ── axis resolution ──────────────────────────────────────────────────────── */

const LAT = /^(lat|latitude|y)$/i;
const LON = /^(lon|long|longitude|x)$/i;

/**
 * [time, lat, lon] from whatever order a store declares them in.
 *
 * Reading `_ARRAY_DIMENSIONS` positionally was safe while every store in the
 * catalog wrote [time, lat, lon]. The coarse ARCO-ERA5 stores write
 * ["time","longitude","latitude"], and positionally that swaps the two spatial
 * axes: the reader asks for Paris and folds cells near 2 degrees north, off the
 * coast of Africa. There is no error, because a transposed grid is still a
 * grid, and the answer is simply about somewhere else.
 *
 * Names first, position only when the names give nothing to go on.
 */
export function axisOrder(dims) {
  const lat = dims.find((d) => LAT.test(d));
  const lon = dims.find((d) => LON.test(d));
  if (!lat || !lon || lat === lon) return dims;
  const time = dims.find((d) => d !== lat && d !== lon);
  return [time ?? dims[0], lat, lon];
}

/**
 * Indices of a coordinate axis falling inside [lo, hi]. Centre-inside.
 *
 * A box smaller than one cell selects the cell it sits in, rather than nothing.
 * Centre-inside alone returns null there, and null reads as "no data": the cost
 * card said 0 chunks and 0 KB for Paris over twenty-one years, and a run would
 * have folded no cells at all. OpenStreetMap's outline for Paris is 0.08 deg
 * tall against ERA5's 0.25 deg spacing, so no latitude centre falls inside it --
 * and that is true of most cities on a 0.25 deg grid, not an edge case.
 * The honest answer for a place smaller than the grid is the cell covering it;
 * verify() adds a note saying so, because a single cell is not an average over
 * the city and a reader must not think it is.
 */
export function rangeOnCoord(values, lo, hi, wrap360) {
  const a = Math.min(lo, hi), b = Math.max(lo, hi);
  const at = (i) => { const v = values[i]; return (wrap360 && v > 180) ? v - 360 : v; };
  let i0 = null, i1 = null;
  for (let i = 0; i < values.length; i++) {
    const v = at(i);
    if (v >= a && v <= b) { if (i0 === null) i0 = i; i1 = i; }
  }
  if (i0 !== null) {
    /* Reported 2026-10-17: London matched both ends of ERA5's 0..360 axis.
       A single interval read all 1440 columns. Keep ordinary ranges as before;
       the two runs follow ascending signed longitude for map placement. */
    if (wrap360 && i0 === 0 && i1 === values.length - 1) {
      let end = 0, start = i1;
      while (end + 1 < values.length && at(end + 1) >= a && at(end + 1) <= b) end++;
      while (start - 1 >= 0 && at(start - 1) >= a && at(start - 1) <= b) start--;
      if (end + 1 < start)
        return { runs: [{ i0: start, i1 }, { i0, i1: end }] };
    }
    return { i0, i1 };
  }

  /* No centre inside the box. That is either a place smaller than one cell --
     the common case, most cities are -- or a box nowhere near this grid. The
     two must not be answered the same way: snapping the first to its nearest
     centre is the point of this rule, and snapping the second returns a cell
     sixty degrees away and calls it the answer. Measured on the demo store, a
     box over Kazakhstan read 64.72 mm of Gulf-coast rain.

     A centre is the middle of a cell, so the grid covers half a spacing beyond
     the outermost centre on each side. Inside that, snap. Outside it, nothing.
     The half-spacing is taken per end rather than assumed uniform, because a
     coarse store's axis need not be regular. */
  const n = values.length;
  if (n === 0) return null;
  let lowI = 0, highI = 0;
  for (let i = 1; i < n; i++) {
    if (at(i) < at(lowI)) lowI = i;
    if (at(i) > at(highI)) highI = i;
  }
  const halfAt = (i) => {
    if (n < 2) return 0;
    const j = i === 0 ? 1 : i === n - 1 ? n - 2 : i + 1;
    return Math.abs(at(j) - at(i)) / 2;
  };
  if (b < at(lowI) - halfAt(lowI) || a > at(highI) + halfAt(highI)) return null;

  const mid = (a + b) / 2;
  let best = null, bestD = Infinity;
  for (let i = 0; i < values.length; i++) {
    const d = Math.abs(at(i) - mid);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best === null ? null : { i0: best, i1: best, subCell: true };
}

/** A window can carry a stride and other fields; rebuilding it from endpoints drops them. */
export function narrowQueryTime(query, span) {
  return { ...query, time: { ...query.time, start: span.start, end: span.end } };
}

/**
 * Indices of the time axis inside [start, end].
 *
 * A date with no time on it means the whole of that day, not the instant it
 * begins. Without that, "rain on 28 August 2021" against an hourly store
 * selected exactly one timestep -- midnight UTC -- and reported it as the day.
 * Over New Orleans the day before Hurricane Ida made landfall, that read 0 mm
 * and looked like an answer.
 *
 * grib2-index.mjs applies the same rule to its own window. The two readers must
 * agree about what a date means, or the same question gives different answers
 * depending on which source happens to serve it.
 */
export function rangeOnTime(times, startISO, endISO, step = 1) {
  const a = Date.parse(startISO);
  const b = String(endISO).includes('T')
    ? Date.parse(endISO)
    : Date.parse(`${String(endISO).slice(0, 10)}T23:59:59.999Z`);
  let i0 = null, i1 = null;
  for (let i = 0; i < times.length; i++) {
    if (times[i] >= a && times[i] <= b) { if (i0 === null) i0 = i; i1 = i; }
  }
  /* Keep the stride on the range so chunk selection and folding cannot lose
     it as a separate argument. Normalize invalid values before later chunk
     arithmetic can receive a zero, negative, or nonfinite stride. */
  if (i0 === null) return null;
  const stride = Math.floor(step);
  return { i0, i1, step: Number.isFinite(stride) ? Math.max(1, stride) : 1 };
}

/* ── accumulator ──────────────────────────────────────────────────────────── */

/* ── the reduction ────────────────────────────────────────────────────────── */

export async function zarrThreadWidth(store, chunkCount,
  { wantCollect, inFlight, chunkBytes, cap }) {
  let threads = (!wantCollect && store.url && process.env.HYDROINQUIRE_THREAD_ZARR !== '0')
    ? await poolWidth(chunkCount,
        Number(process.env.HYDROINQUIRE_THREAD_MIN_CHUNKS) || 16)
    : 0;
  /* A narrower pool loses the serial reader's fetch concurrency. */
  if (threads && threads < inFlight) threads = 0;
  /* One chunk buffer per worker must fit under the memory cap. */
  if (threads && threads * chunkBytes > cap) {
    threads = Math.floor(cap / chunkBytes);
    if (threads < inFlight) threads = 0;
  }
  return threads;
}

/**
 * The reduction, against a store that is already open.
 *
 * Split out from reduceRange so a source adapter can open the store its own way
 * and still fold through this one path. The body below is unchanged.
 */
export async function reduceWithStore(store, opts = {}) {
  const { variable, bbox, geometry, months, time, reduce } = opts;
  const op = reduce?.op;
  if (!variable) throw new Error('reduceRange: options.variable is required');
  if (!STREAMING.has(op) && op !== 'percentile')
    throw new Error(`reduceRange: unsupported reduction "${op}"`);

  const info = await store.meta(variable);
  /* A derived variable reads its inputs and folds one value per cell. The
     components are resolved here, together, so a store that chunks them
     differently is refused before a byte is fetched -- combining misaligned
     buffers would produce a plausible number from the wrong cells. */
  /* Where this read reports how far it has got.
     A live object carried ON THE QUERY rather than a callback threaded through
     runQuery, stitch, reduceSource and the adapter: every one of those hops
     does `{...query}`, so the reference survives all of them untouched and no
     signature changes. The route holds the same object and reads it on a
     timer. Absent for every caller that does not ask, which is all of them
     except /api/run. */
  const progress = opts.progress ?? null;

  const derived = opts.derived ?? null;
  const infos = derived ? [info, ...await Promise.all(
    derived.from.slice(1).map(name => store.meta(name)))] : [info];
  if (derived) {
    for (let i = 1; i < infos.length; i++) {
      const agree = sameGeometry(info, infos[i]);
      if (!agree.ok) throw new Error(`cannot read ${derived.id} input ${derived.from[i]}: ${agree.why}`);
    }
  }
  if (info.shape.length !== 3)
    throw new Error(`"${variable}" has ${info.shape.length} dimensions; expected time, lat, lon`);

  /* Zarr does not name its dimensions; xarray writes them into .zattrs and
     every store in the catalog does so. */
  const dims = info.attrs._ARRAY_DIMENSIONS ?? ['time', 'lat', 'lon'];
  const [tDim, yDim, xDim] = axisOrder(dims);

  /* Which STORE axis holds each logical axis. The data is laid out in the
     store's own order, so every offset below -- chunkSpans, the chunk folder,
     the chunk key -- has to be expressed in it rather than in [t, lat, lon].
     This used to refuse a transposed store instead, which was the honest
     answer while the fold could not read one. Every coarse ARCO-ERA5 store is
     [time, longitude, latitude], so refusing meant the whole coarse ladder was
     unreachable. */
  const tAx = dims.indexOf(tDim), yAx = dims.indexOf(yDim), xAx = dims.indexOf(xDim);
  if (tAx < 0 || yAx < 0 || xAx < 0 || new Set([tAx, yAx, xAx]).size !== 3)
    throw new Error(
      `"${variable}" is stored as [${dims.join(', ')}], which does not name a ` +
      `time, a latitude and a longitude axis distinctly. This reader needs all ` +
      `three to place a value, so it declines rather than guessing.`);

  const [tc, yc, xc] = await Promise.all(
    [tDim, yDim, xDim].map((d) => store.coord(d)));

  const times = decodeTime(tc.values, tc.attrs);
  const lonsAll = xc.values;
  const wrap360 = lonsAll.some((v) => v > 180);

  const [minLon, minLat, maxLon, maxLat] = bbox;
  const tR = rangeOnTime(times, time.start, time.end, time.step ?? 1);
  const yR = rangeOnCoord(yc.values, minLat, maxLat, false);
  const xR = rangeOnCoord(lonsAll, minLon, maxLon, wrap360);

  const ny = yR ? yR.i1 - yR.i0 + 1 : 0;
  const nx = xR ? rangeLength(xR) : 0;
  const lats = yR ? Array.from({ length: ny }, (_, i) => yc.values[yR.i0 + i]) : [];
  const lons = xR ? Array.from({ length: nx }, (_, i) => {
    const v = lonsAll[rangeIndex(xR, i)];
    return wrap360 && v > 180 ? v - 360 : v;
  }) : [];

  /* Reducing over lat and lon collapses the area to one number; reducing over
     time alone leaves a value per cell. */
  const perCell = !(reduce.over ?? []).includes('lat');
  const n = perCell ? ny * nx : 1;

  const stats = {
    chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesNeeded: 0,
    valuesDecoded: 0, readAmplification: 0, bytesCompressed: 0,
    bytesCompressedIsEstimate: false,
    /* Set once the fold has happened, so an early return still reports a
       shape the terminal line can read rather than an absent field. */
    decodeThreads: 0, bands: 1,
  };
  const fetchStats = opts.reuseFetch?.stats;

  if (!tR || !yR || !xR) {
    const empty = {
      shape: perCell ? [0, 0] : [1], lats: [], lons: [], stats,
      units: derived ? DERIVED[derived.id].units : (info.attrs.units ?? null), method: 'exact', exact: true,
      timeStepSeconds: null,
    };
    /* A resampled read owes a series even when it selects nothing -- an empty
       one. The caller resuming a long window asks for the days it is missing,
       and a span the archive simply does not cover must come back as "no days"
       rather than as a result with no series field at all, which reads as a
       reader that ignored the resample. */
    if (opts.resample)
      return { ...empty, acc: null, values: null, series: { starts: [], values: [] },
        ...(opts.event ? { days: [], cellDays: new Float32Array(0), cells: 0,
          mask: null } : {}) };

    /* An empty selection still owes a mergeable accumulator: one segment of a
       stitched window may legitimately select nothing, and that must merge as a
       zero contribution rather than as a missing field. */
    return opts.raw
      ? { ...empty, acc: makeAcc(op, perCell ? 0 : 1), values: null }
      : { ...empty, values: new Float32Array(perCell ? 0 : 1).fill(NaN) };
  }

  if (op === 'percentile') {
    /* Weighed in bytes against the one ceiling, so this can never refuse what
       the gate passed -- which a second ceiling in a second unit could, and
       did: the gate's own 0.7 GB figure was under the cap and over the count. */
    const values = n * (tR.i1 - tR.i0 + 1);
    const bytes = accumulatorPeakBytes(op, n, values);
    const cap = memoryCapBytes();
    if (bytes > cap)
      throw new Error(
        `a percentile over ${values.toLocaleString()} values would have to hold ` +
        `them all in memory, about ${(bytes / 1e9).toFixed(1)} GB, against a ` +
        `ceiling of ${(cap / 1e9).toFixed(1)} GB. Narrow the window or the region.`);
  }

  /* An outline finer than the grid cannot subtract anything.
   *
   * rangeOnCoord already refuses to let a sub-cell box select nothing -- "a box
   * smaller than one cell selects the cell it sits in, rather than nothing",
   * because null reads as no data and the card said 0 chunks for Paris over
   * twenty-one years. The mask re-introduced exactly that failure one step
   * later: over Tampa, whose 0.395 x 0.359 box is wider than a 0.25 cell and so
   * is NOT flagged sub-cell, a single centre is selected, that centre lies
   * outside the city's own MultiPolygon where it wraps around Hillsborough Bay,
   * and every day came back NaN -- from the ordinary climatology path, not just
   * from a pilot.
   *
   * verify() has already told the person this is "the value of the single cell
   * covering it rather than an average across the place". Throwing that cell
   * away afterwards contradicts the promise and returns nothing instead.
   *
   * So a mask that keeps no cell at all is dropped, and says it was, rather
   * than silently answering NaN. A mask that keeps some is applied unchanged --
   * this is not "outlines are ignored". */
  let mask = polygonMask(geometry, lats, lons,
    opts.cover === 'overlap' && perCell ? { overlap: true } : {});
  let maskDropped = false;
  if (mask && !mask.some((m) => m)) { mask = null; maskDropped = true; }
  /* Reported 2026-10-17: whole-area rainfall sums used to add every cell-hour.
     Scale each selected cell before folding so the segment's additive sum can
     merge with another grid's sum, even when their cell counts differ. */
  const sumDivisor = !perCell && (op === 'sum' || opts.resample?.op === 'sum')
    ? (mask ? mask.reduce((n, kept) => n + kept, 0) : ny * nx) : 1;
  const monthSet = months?.length ? new Set(months) : null;
  /* Assigned below: threaded when the pool runs, inline when it declines. */
  let acc = null;

  /* Resampling folds into one accumulator per whole day rather than one per
     window, because a percentile of daily maxima needs each day finished
     first -- it is not the percentile of the hourly values, and over Paris the
     two differ by several degrees.

     Refused per cell: one accumulator per day per cell is 10,957 grids for
     thirty years, which is gigabytes before a chunk is fetched. The area
     answer is tens of bytes a day. */
  const resample = opts.resample ?? null;
  if (resample && perCell && !opts.event)
    throw new Error(
      'a per-cell map cannot be resampled yet: one accumulator per day per cell ' +
      'would be gigabytes. Ask for one number over the area, or drop the resampling.');

  const fill = rawMissingValues(info);
  const scale = info.attrs.scale_factor ?? null;
  const offset = info.attrs.add_offset ?? null;

  /* Ranges and chunk sizes indexed by STORE axis, so chunkSpans and the chunk
     keys agree with the layout on disk. */
  const ranges = [];
  ranges[tAx] = tR; ranges[yAx] = yR; ranges[xAx] = xR;
  const { spans } = chunkSpans(info, ranges);
  const St = spans[tAx], Sy = spans[yAx], Sx = spans[xAx];
  /* The reader must use the same selected time chunks as the cost card, or it
     fetches bytes the card never priced and a stride saves no traffic. */
  const timeChunks = axisChunkList(St);
  const xChunks = axisChunkList(Sx);
  const Ct = info.chunks[tAx], Cy = info.chunks[yAx], Cx = info.chunks[xAx];
  const size = itemsize(info.dtype);

  /* The selected values themselves, for measuring what a fidelity trade
     costs: lib/fidelity.mjs evaluates a trade as a subset of these, so one
     read measures every candidate instead of one read per candidate.
     Capped by the ceiling that already governs the accumulator -- a second
     ceiling in a different unit is the mistake lib/limits.mjs:17 records. */
  const wantCollect = !!opts.collect;
  const selectedValues = (tR.i1 - tR.i0 + 1) * (yR.i1 - yR.i0 + 1) * nx;
  if (wantCollect && selectedValues * 8 > memoryCapBytes())
    throw new Error(
      `collect would hold ${selectedValues.toLocaleString()} values, over the memory ceiling`);
  const collected = wantCollect
    ? { values: new Float64Array(selectedValues), hours: new Int32Array(selectedValues), n: 0 }
    : null;

  /* Element stride of each axis inside one C-order chunk. For the usual
     [t, lat, lon] store these are Cy*Cx, Cx and 1 -- the constants the fold
     used to hardcode. */
  const cstr = new Array(info.chunks.length);
  cstr[cstr.length - 1] = 1;
  for (let d = cstr.length - 2; d >= 0; d--) cstr[d] = cstr[d + 1] * info.chunks[d + 1];
  const muls = { t: cstr[tAx], y: cstr[yAx], x: cstr[xAx] };
  const axes = { t: tAx, y: yAx, x: xAx };

  /* Precompute which timesteps survive the month filter, so the inner loop
     does not re-derive a calendar month per cell. */
  const monthOK = new Uint8Array(times.length);
  for (let t = tR.i0; t <= tR.i1; t++)
    monthOK[t] = !monthSet || monthSet.has(new Date(times[t]).getUTCMonth() + 1) ? 1 : 0;
  const monthlyWindow = opts.monthly?.window ?? time;
  const firstMonth = new Date(monthlyWindow.start), lastMonth = new Date(monthlyWindow.end);
  const monthCount = (lastMonth.getUTCFullYear() - firstMonth.getUTCFullYear()) * 12 +
    lastMonth.getUTCMonth() - firstMonth.getUTCMonth() + 1;
  const monthlyShape = perCell ? [ny, nx] : [1, 1];
  const monthlySpec = opts.monthly && !resample
    ? { shape: monthlyShape, blockSize: monthlyBlockSize(monthlyShape, Math.max(1, monthCount)) }
    : null;
  const monthlyKeys = monthlySpec
    ? Array.from({ length: tR.i1 - tR.i0 + 1 }, (_, i) => {
      const d = new Date(times[tR.i0 + i]);
      return d.getUTCFullYear() * 100 + d.getUTCMonth() + 1;
    }) : null;

  /* The independent variable, for the one reduction that needs it.
   *
   * Decimal years rather than epoch milliseconds, so a slope reads as "degrees
   * per year" instead of "degrees per millisecond" -- a number with fourteen
   * leading zeros is not an answer anybody can check.
   *
   * Built over the SELECTION, not the axis, and sent with a base the way
   * monthOK already is: ERA5's time axis is 1,323,648 values, and the note at
   * the top of fold-chunk.mjs records what happens when every decode thread
   * fetches all of it. Eighteen years of hourly data is 1.26 MB here, and only
   * a trend allocates it at all.
   *
   * Indexed by absolute t minus tR.i0, so a strided read lands on the right
   * entry: the array simply carries unread timesteps it never looks at. */
  const tYears = op === 'trend'
    ? Float64Array.from({ length: tR.i1 - tR.i0 + 1 },
      (_, k) => times[tR.i0 + k] / YEAR_MS)
    : null;

  /* Chunk indices, in the order the serial reader visited them, each tuple in
     STORE axis order because store.chunk builds the key with idx.join(). A
     band narrows the y range; unbanded, it is the whole selection. */
  function* chunkIndices(cy0 = Sy.first, cy1 = Sy.last) {
    for (const ct of timeChunks)
      for (let cy = cy0; cy <= cy1; cy++)
        for (const cx of xChunks) {
          const idx = [];
          idx[tAx] = ct; idx[yAx] = cy; idx[xAx] = cx;
          yield idx;
        }
  }

  /* Everything a fold needs, resolved once here rather than derived in each
     worker: ERA5's time axis is 1,323,648 values and eleven threads re-reading
     10.6 MB of it would cost more than the threading saves.
     `band` replaces the y range for one pass of a split output, while `yFull`
     stays the whole selection's origin so the polygon mask keeps its own
     indexing. */
  /* The window as asked for, in epoch ms, with a date-only end meaning the
     whole of that day -- the same rule rangeOnTime applies, and the two must
     agree or a day could be selected for reading and then dropped as a
     part-bucket. */
  const windowMs = {
    start: Date.parse(time.start),
    end: String(time.end).includes('T')
      ? Date.parse(time.end)
      : Date.parse(`${String(time.end).slice(0, 10)}T23:59:59.999Z`),
  };
  const buckets = resample
    ? bucketPlan(times, tR, resample.every, windowMs)
    : null;
  if (resample && perCell && opts.event) assertEventCellDays(n, buckets.count);

  const planFor = (band = null) => ({
    tR, yR: band ?? yR, xR, yFull: yR.i0, nx,
    chunks: info.chunks, itemsize: size,
    /* The layout, resolved once here rather than in each worker. */
    axes, muls,
    monthOK, monthBase: 0,
    monthlyKeys, monthlyBase: tR.i0,
    monthlySpec,
    tYears, tYearBase: tR.i0,
    mask, fill: derived ? [] : fill, scale: derived ? null : scale,
    offset: derived ? null : offset, perCell, sumDivisor,
    collected,
    buckets: buckets ? buckets.index : null, bucketBase: tR.i0,
  });

  /* One accumulator, or one per day. Both merge the same way, which is what
     lets the decode pool stay untouched by resampling. */
  const newAcc = () => {
    const acc = resample ? makeBucketAcc(resample.op, n, buckets.count) : makeAcc(op, n);
    if (monthlySpec) acc.monthly = makeMonthly(monthlySpec.shape, monthlySpec.blockSize);
    return acc;
  };
  const mergeInto = (a, b) => (resample ? mergeBucketAcc(a, b) : mergeAcc(a, b));

  const chunkCount = timeChunks.length * (Sy.last - Sy.first + 1)
    * xChunks.length;
  const chunkBytes = Ct * Cy * Cx * infos.reduce((n, input) => n + itemsize(input.dtype), 0);
  const tSteps = tR.i1 - tR.i0 + 1;

  /* Read the width per call rather than trusting the module-load constant, so a
     caller (and the test suite) can vary it without reloading the module. */
  const inFlight = wantCollect ? 1 : Math.max(1,
    Number(process.env.HYDROINQUIRE_CHUNK_CONCURRENCY) || CHUNK_CONCURRENCY);

  /* On by default, at the owner's instruction, and `HYDROINQUIRE_THREAD_ZARR=0`
   * turns it off.
   *
   * What to expect, so nobody re-measures this to find out: threading a chunked
   * store is roughly free rather than fast. Measured on an M3 Pro against the
   * live stores, 2026-09-15, 11 threads against serial:
   *
   *     AORC Iowa, 12 days, one number     5.3s -> 4.4s   1.20x
   *     AORC Iowa, 4 months, one number    9.7s -> 9.9s   0.98x
   *     AORC central US, 6 days, per cell  8.5s -> 9.9s   0.85x
   *
   * Two structural reasons. The fold walks only the bbox's intersection with
   * each chunk, not the whole chunk, so a state-sized box over a 1 km store
   * leaves little CPU to move off the main thread. And a per-cell map sends
   * every worker's accumulator back across the thread boundary -- 34 MB a band
   * there, eleven of them -- which can cost more than the decode it saves.
   *
   * The GRIB2 path is the opposite case and always was: a wasm message decode
   * is the whole wall clock, and the same pool gives it 3.21x.
   *
   * Threading also needs a store a worker can reopen: a zip lives in this
   * process and an injected fetch cannot cross a thread boundary, and both
   * leave `store.url` unset -- the same rule the GRIB2 pool applies. */
  /* A collector filled in a worker is filled in the wrong heap. A probe window
     is a dozen chunks, so there is nothing for threads to win here. */
  /* A collector cannot be filled in a worker -- the buffer would be in the
     wrong heap -- but a DERIVED read can: the worker fetches every input
     and folds the computed value, exactly as the inline path does, through the same
     combineChunks. Excluding it here was a mistake carried over from the
     collector's reasoning, and an expensive one: every wind read fell to the
     serial path and decoded on the main thread, so a 1,462-chunk question the
     card priced at two minutes blocked the event loop for tens of minutes and
     looked like a hang. Reported 2026-10-04. */
  if (progress) {
    progress.total = (progress.total ?? 0) + chunkCount;
    progress.startedAt = progress.startedAt ?? Date.now();
  }

  const cap = memoryCapBytes();
  let threads = await zarrThreadWidth(store, chunkCount,
    { wantCollect, inFlight, chunkBytes, cap });
  /* Bucketed maps cannot use the ordinary output-band splice, which splices
     one accumulator rather than one per day. Keep the bounded inline path. */
  if (opts.event && perCell) threads = 0;

  /* Output bands.
   *
   * Every worker folds into its own accumulator, so a per-cell map costs the
   * output grid once per worker: Iowa at AORC's 1 km is 3.6 MB a thread, but a
   * CONUS map is 280 MB a thread and 3 GB across eleven.
   *
   * Splitting the chunk list is the intuitive fix and it does not work -- a
   * worker handed half the hours still needs every cell, because any chunk may
   * touch any of them. So the split is on the *output*, in whole chunk rows, so
   * that no chunk is read by two passes and the re-fetch cost is zero. */
  const accBytes = op === 'percentile' ? tSteps * n * 8 : accumulatorBytes(op, n);
  let bands = 1;
  if (threads && perCell) {
    const room = cap / threads - chunkBytes;
    if (room > 0 && accBytes > room)
      bands = Math.min(Sy.last - Sy.first + 1, Math.ceil(accBytes / room));
  }
  if (monthlySpec && bands > 1) { threads = 0; bands = 1; }

  const addStats = (s) => {
    stats.chunksTouched += s.chunksTouched;
    stats.requests += s.requests;
    stats.valuesDecoded += s.valuesDecoded;
    stats.bytesDecoded += s.bytesDecoded;
    stats.bytesCompressed += s.bytesCompressed;
    stats.bytesReused = (stats.bytesReused ?? 0) + (s.bytesReused ?? 0);
    stats.bytesKept = (stats.bytesKept ?? 0) + (s.bytesKept ?? 0);
    stats.capReached ||= !!s.capReached;
    stats.reuseComplete = (stats.reuseComplete ?? true) && s.reuseComplete !== false;
  };

  /* One pass of the pool over one band, merged down to a single accumulator.
     Null when the pool could not run, which the caller reads as "fold it
     inline" rather than as a failed question. */
  const workerUrl = new URL('./sources/zarr-worker.mjs', import.meta.url);
  async function foldBand(band, cy0, cy1) {
    const cells = perCell ? (band.i1 - band.i0 + 1) * nx : 1;
    const results = await runPool({
      onItem: progress ? () => { progress.done = (progress.done ?? 0) + 1; } : undefined,
      workerUrl,
      workerData: {
        url: store.url, info, plan: planFor(band), op, cells, reuse: opts.reuse ?? null,
        /* The input metadata travels with a derived read. The worker uses the
           same recipe as the inline path. */
        infos, derived,
        /* Sized here so a worker never re-derives the bucket plan. */
        bucketCount: buckets ? buckets.count : 0,
        resampleOp: resample ? resample.op : null,
      },
      items: chunkIndices(cy0, cy1),
      width: threads,
    });
    if (!results) return null;

    let out = null;
    for (const r of results) {
      addStats(r.stats);
      /* Throws on a cell-count mismatch, which is the right failure: two
         threads disagreeing about the grid means the answer would be
         meaningless. */
      if (!out) out = r.acc; else mergeInto(out, r.acc);
    }
    return out;
  }

  if (threads) {
    const rows = Math.ceil((Sy.last - Sy.first + 1) / bands);
    const whole = newAcc();
    let ok = true;
    for (let cy = Sy.first; cy <= Sy.last; cy += rows) {
      const cy1 = Math.min(Sy.last, cy + rows - 1);
      const band = {
        i0: Math.max(yR.i0, cy * Cy),
        i1: Math.min(yR.i1, cy1 * Cy + Cy - 1),
      };
      const part = await foldBand(band, cy, cy1);
      if (!part) { ok = false; break; }
      if (perCell) spliceAcc(whole, part, (band.i0 - yR.i0) * nx);
      else mergeInto(whole, part);
    }
    if (ok) acc = whole;
    else {
      /* A pool that died partway leaves a partial fold and partial counters.
         Both are discarded: the question is answered whole, inline, rather
         than from whatever survived. */
      threads = 0;
      bands = 1;
      stats.chunksTouched = 0; stats.requests = 0; stats.valuesDecoded = 0;
      stats.bytesDecoded = 0; stats.bytesCompressed = 0;
      stats.bytesReused = 0; stats.bytesKept = 0; stats.capReached = false;
      stats.reuseComplete = true;
    }
  }

  /* The inline fold: a bounded pool of fetches, each folded and dropped the
     moment it lands. Folding is synchronous and single-threaded here, so the
     accumulator needs no coordination -- only the fetches overlap, and only
     they need to. Also the fallback for every decline above. */
  if (acc === null) {
    acc = newAcc();
    const plan = planFor();
    const foldChunk = makeChunkFolder(plan);
    const indices = chunkIndices();
    await Promise.all(Array.from({ length: inFlight }, async () => {
      for (;;) {
        const next = indices.next();
        if (next.done) return;
        const rows = rowsFor(plan, next.value);
        let chunk = await store.chunk(info, next.value,
          rows ? { rows } : undefined);
        if (derived && chunk) {
          /* The SAME rows to every input. They share a chunk grid -- it is
             checked above -- so rowsFor gives each the identical row window,
             the two buffers come back the same length and the same layout, and
             index i of one is index i of the other.
             Reading full chunks instead would be correct too, and was tried:
             ERA5's row axis is 1 (measured via HydroSlice's rowAxisFor), so a
             block read fetches a row window out of a 4.15 MB global chunk.
             Dropping that for derived reads would have fetched roughly four
             times what the cost card prices, because the card doubles a
             block-saved figure. */
          const chunks = [chunk];
          for (let i = 1; i < infos.length; i++) {
            const other = await store.chunk(infos[i], next.value,
              rows ? { rows } : undefined);
            if (!other) { chunk = null; break; }
            chunks.push(other);
            stats.bytesDecoded += other.values.length * itemsize(infos[i].dtype);
          }
          if (chunk) chunk = combineChunks(chunks, infos, derived);
        }
        foldChunk(next.value, chunk, acc, stats);
        if (progress) progress.done = (progress.done ?? 0) + 1;
      }
    }));
  }

  /* What actually happened, not what was asked for: a fallback to the inline
     fold is invisible otherwise, and an env var only says what was wanted. */
  stats.decodeThreads = threads;
  stats.bands = bands;
  if (fetchStats) {
    stats.bytesReused = (stats.bytesReused ?? 0) + fetchStats.bytesReused;
    stats.bytesKept = (stats.bytesKept ?? 0) + fetchStats.bytesKept;
    stats.capReached ||= fetchStats.capReached;
    stats.reuseComplete = (stats.reuseComplete ?? true) && fetchStats.reuseComplete !== false;
  }

  /* Values needed is the selection, not what survived the mask: it is the
     denominator the read amplification is measured against, and it must mean
     the same thing here as it does in the estimate. */
  const steps = Math.floor((tR.i1 - tR.i0) / tR.step) + 1;
  stats.valuesNeeded = steps * ny * nx;
  stats.readAmplification = stats.valuesNeeded === 0
    ? 0 : stats.valuesDecoded / stats.valuesNeeded;

  const dt = times.length > 1 ? (times[1] - times[0]) / 1000 : null;

  /* `raw` hands back the accumulator instead of an answer, so a caller spanning
     several archives can merge the accumulators and finish once. Combining
     finished numbers is what used to make percentile and std impossible across
     stores; see mergeAcc in ./fold.mjs. Unset -- every existing caller -- and
     the shape below is exactly what it has always been. */
  /* A slope is not in the source's unit, and saying it is would be the same
     mistake as calling Kelvin degrees Celsius: the number is a RATE, so the
     label has to carry the time. K becomes "K/year". A source that declared no
     unit still declares none -- deriving "per year" from nothing would invent
     the half we do not have. */
  const measured = info.attrs.units ?? null;
  const reportedUnits = (op === 'trend' && measured) ? `${measured}/year` : measured;

  const common = {
    shape: perCell ? [ny, nx] : [1],
    lats, lons, stats,
    /* Grid cells the region keeps. An area answer folds them into one, so the
       accumulator's count said "1 cell" for 3,648 cells of AORC over Phoenix. */
    regionCells: mask ? mask.reduce((n, kept) => n + kept, 0) : ny * nx,
    units: derived ? DERIVED[derived.id].units : reportedUnits,
    method: 'exact',
    exact: true,
    timeStepSeconds: dt,
    /* Carried out so a caller can say so. An answer that quietly stopped being
       "inside the outline" and became "the cell covering the place" is a
       different answer, and the person is owed the difference. */
    maskDropped,
    ...(acc?.monthly ? { monthly: acc.monthly } : {}),
    collected: collected
      ? { values: collected.values.subarray(0, collected.n),
          hours: collected.hours.subarray(0, collected.n) }
      : undefined,
  };
  /* A resampled read answers with a series -- one value per whole day -- rather
     than with a number. The second stage (lib/climatology.mjs) groups it; the
     series itself is also what gets kept on disk, so a long window can be read
     in halves and a threshold re-cut without touching the network. */
  if (resample) return {
    ...common,
    acc: null,
    values: null,
    ...(opts.event && perCell ? { days: Array.from(buckets.starts),
      cellDays: finishCellDays(acc, resample.q), cells: n, mask } : {}),
    series: {
      starts: Array.from(buckets.starts),
      values: Array.from(finishBuckets(acc, resample.q)),
    },
  };

  /* How many readings the answer was computed FROM.
     A whole-area reduction returns one number, and the digest then described
     it as a distribution of itself: "values run from 7.86 to 7.86, averaging
     7.86, over 1 readings". The one readings is the answer, not the data. This
     is the count the fold actually accepted -- fill, NaN, the month filter and
     the polygon mask all already applied -- so an answer can say what it was
     made of rather than describing itself. */
  const folded = acc?.count
    ? Array.from(acc.count).reduce((a, b) => a + b, 0) : null;

  return opts.raw
    ? { ...common, acc, folded, values: null }
    : { ...common, folded, values: finish(acc, reduce.q) };
}

/**
 * @param source Uint8Array of a zipped store, or a gs://, s3:// or https:// URL.
 * @param opts   { variable, bbox, geometry, months, time:{start,end},
 *                 reduce:{ op, q, over } }
 * @returns { values, shape, lats, lons, stats, units, method, exact,
 *            timeStepSeconds }
 */
export async function reduceRange(source, opts = {}) {
  /* opts is forwarded so a caller-supplied `fetchImpl` reaches the store. It
     also decides whether this read can be threaded: a store opened on an
     injected fetch reports no url, because a function cannot cross a thread
     boundary. */
  return reduceWithStore(openStore(source, opts), opts);
}
