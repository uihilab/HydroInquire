// lib/digest.mjs
//
// The few kilobytes a follow-up question is answered from.
//
// A run's grid goes to the browser and the server keeps nothing. That is
// deliberate: retaining one result per dataset is ~2 MB for Mississippi at 1 km
// (248,941 cells), and a cache of them needs expiry rules, which is the exact
// class of bug left open as a release blocker on the MODIS branch. So the
// server builds this instead, hands it over with the answer, and the client
// posts it back with each question.
//
// Three things are exact here and one is not, and the difference is declared
// rather than implied: the summary, the quantiles and the ranked extremes are
// computed over every native cell, while `coarse` is a downsample that carries
// its own `degreesPerCell`. Any answer derived from `coarse` must name that
// number. A spatial claim at 0.5 degrees presented as though it were at 3 km is
// the unit-confusion bug in a different coordinate, and this project has
// already shipped that once -- see 79f75a6, "the answer wore a unit nobody
// measured".

import { summarise } from './fold.mjs';
import { seriesKey } from './series-store.mjs';

/** Largest side of the downsampled grid. 32x32 is 1,024 numbers, about 8 KB. */
const COARSE_MAX = 32;

/** How many ranked cells each end of the distribution gets. */
const EXTREME_N = 10;

const PS = [5, 10, 25, 50, 75, 90, 95];

/**
 * Quantiles over the finite values, or null when there are none.
 *
 * Sorts a copy. The alternative -- a streaming sketch -- is what `reduce.mjs`
 * uses when it must not hold the selection in memory, but the digest is built
 * from a grid that is already entirely in memory, so an exact sort is both
 * cheaper to reason about and exactly right.
 */
export function quantilesOf(values, ps = PS) {
  const finite = [];
  for (let i = 0; i < values.length; i++)
    if (Number.isFinite(values[i])) finite.push(values[i]);
  if (finite.length === 0) return null;
  finite.sort((a, b) => a - b);
  const out = {};
  for (const p of ps) {
    /* Linear interpolation between the two neighbouring order statistics, so a
       median over an even count is the average of the middle pair rather than
       whichever of them the index happened to land on. */
    const pos = (p / 100) * (finite.length - 1);
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    out[`p${p}`] = lo === hi ? finite[lo] : finite[lo] + (pos - lo) * (finite[hi] - finite[lo]);
  }
  return out;
}

/**
 * The n largest and n smallest cells, each with the coordinate it sits at.
 *
 * The coordinate is the point of this. "The maximum is 41.2" is a number the
 * summary already has; "the maximum is 41.2 at 13N 23E" is an answer, and it is
 * also where a row/column transposition becomes visible instead of looking like
 * a plausible value in the wrong place.
 */
export function extremesOf(values, lats, lons, shape, n = EXTREME_N) {
  const cols = shape[1];
  const cells = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    cells.push({ lat: lats[Math.floor(i / cols)], lon: lons[i % cols], value: v });
  }
  cells.sort((a, b) => b.value - a.value);
  return { topN: cells.slice(0, n), bottomN: cells.slice(-n).reverse() };
}

/**
 * The grid, area-averaged down to at most `maxSide` on a side.
 *
 * An area mean per block, not a sampled cell: sampling reports a real measured
 * value at a place it was not measured, which reads as precision and is the
 * worse of the two lies. A block with no finite cell in it stays a hole rather
 * than averaging to zero.
 *
 * `degreesPerCell` is returned so the answer text can say what resolution it is
 * speaking at. It is computed from the native spacing times the block size, and
 * it is the reason this function returns an object rather than an array.
 */
export function coarsen(values, lats, lons, shape, maxSide = COARSE_MAX) {
  if (!Array.isArray(values) || values.length === 0 || !lats || !lons) return null;

  /* Two dimensions, both whole and positive, and their product must be the
     number of values handed over. Checked here rather than trusted, because
     this is exported and a caller holding a shape that is not a grid is
     exactly how it was reached: a reduction over time, lat and lon returns one
     value and `shape: [1]`, so `[rows, cols] = [1]` left cols undefined, the
     block size came out NaN, and `new Array(NaN)` threw RangeError: Invalid
     array length -- after the read had been paid for. Reported 2026-10-04 on
     a five-year New Orleans percentile. */
  if (!Array.isArray(shape) || shape.length !== 2) return null;
  const [rows, cols] = shape;
  if (!Number.isInteger(rows) || !Number.isInteger(cols)
    || rows <= 0 || cols <= 0 || rows * cols !== values.length) return null;
  const block = Math.max(1, Math.ceil(Math.max(rows, cols) / maxSide));
  const outRows = Math.ceil(rows / block), outCols = Math.ceil(cols / block);

  const sums = new Float64Array(outRows * outCols);
  const counts = new Float64Array(outRows * outCols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const v = values[r * cols + c];
      if (!Number.isFinite(v)) continue;
      const o = Math.floor(r / block) * outCols + Math.floor(c / block);
      sums[o] += v;
      counts[o]++;
    }
  }
  const out = new Array(outRows * outCols);
  for (let i = 0; i < out.length; i++) out[i] = counts[i] ? sums[i] / counts[i] : NaN;

  /* Native spacing from the first neighbouring pair on each axis. A single-cell
     axis has no spacing to measure, and 0 is the honest answer there. */
  const dLat = lats.length > 1 ? Math.abs(lats[1] - lats[0]) : 0;
  const dLon = lons.length > 1 ? Math.abs(lons[1] - lons[0]) : 0;

  const pick = (axis) => {
    const o = [];
    for (let i = 0; i < axis.length; i += block) {
      /* The block's centre, not its first cell: a coarse value is the mean over
         the block, so the coordinate that labels it must be the block's middle
         or the map is shifted half a block. */
      const end = Math.min(i + block, axis.length);
      let s = 0;
      for (let j = i; j < end; j++) s += axis[j];
      o.push(s / (end - i));
    }
    return o;
  };

  return {
    shape: [outRows, outCols],
    lats: pick(lats),
    lons: pick(lons),
    values: out.map((v) => (Number.isFinite(v) ? v : null)),
    degreesPerCell: Math.max(dLat, dLon) * block,
  };
}

const ORDINAL = (n) => {
  const t = n % 100;
  if (t >= 11 && t <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] ?? 'th'}`;
};

/**
 * What statistic a day-of-year curve actually is, in the query's own words.
 *
 * Read off `query.group`, never guessed. This exists because it was missing:
 * the curve was a 95th percentile, the digest said nothing about that, and the
 * model told the person "the current result only contains the mean climatology,
 * not the 95th-percentile curve, so a new run is required". The belief was
 * wrong and the run would have been paid for. A curve that cannot say what it
 * is invites exactly that.
 *
 * Returns null when no grouping was declared. "Unknown" is a fact; "mean" would
 * be a guess.
 */
function statOf(group) {
  if (!group || !group.op) return null;
  const op = group.op;
  const q = op === 'percentile' ? (group.q ?? 95) : null;
  const label = op === 'percentile'
    ? `${ORDINAL(q)} percentile per calendar date`
    : `${op} per calendar date`;
  return { op, q, by: group.by ?? null, label };
}

/**
 * Everything a follow-up needs that is not already on disk.
 *
 * Time-axis questions are NOT served from here -- the daily series is kept by
 * lib/series-store.mjs and is loaded straight off disk by key, so it never has
 * to travel. This digest exists for the spatial questions, which have no other
 * source once the response has left the server.
 *
 * `key` is `seriesKey(query)`, which deliberately excludes the window. Two
 * halves of one question are one dataset with one budget, which is the whole
 * reason that function drops the window.
 *
 * Note what is NOT copied out of the query: the source. A signed href has
 * reached a query object before, and a digest travels to the browser and back,
 * so the safe construction is to carry only the four fields named below rather
 * than to filter a copy of everything.
 */
export function buildDigest(result, query) {
  const { values, lats, lons, shape, units, gaps, fileGaps, series, climatology } = result;

  const base = {
    key: seriesKey(query),
    variable: query.variable ?? null,
    /* Whatever the reader measured, or nothing. Never query.units_out: ERA5
       publishes precipitation in metres, and a query declaring "mm" would have
       labelled metres as millimetres. */
    units: units ?? null,
    window: query.time ?? null,
    bbox: query.bbox ?? null,
    /* What was traded to get this number, and what that was measured to cost.
       lib/followup.mjs answers from this digest, so a number read with a
       stride has to arrive labelled or the follow-up presents an estimate as
       the exact answer. */
    approximated: result.approximated ?? null,
  };

  /* A climatology holds time in full and no space at all -- runClimatology
     refuses a per-cell map outright (runner.mjs:243). What it does hold is the
     day-of-year curve, and that curve has to travel.

     It did not, once: the digest carried `values: []` and nothing else, so a
     question about "the steepest positive change in the day-of-year curve" had
     no curve to look at. The follow-up fell through to a record-wide least
     squares fit and answered a different question confidently, with a point
     count where the date should have been. 366 keys is about 8 KB.

     The daily values are NOT copied in. They are on disk under this same key
     and lib/followup.mjs loads them there, so a thirty-year series never makes
     the round trip. */
  if (climatology) {
    const cv = (climatology.values ?? []).map((v) => (Number.isFinite(v) ? v : null));
    return {
      ...base,
      kind: 'climatology',
      shape: null,
      /* Over the curve, which is what a person looking at this card sees. An
         empty grid summarised to null and made the card look like it held
         nothing. */
      summary: summarise(cv.map((v) => (v == null ? NaN : v))),
      quantiles: quantilesOf(cv.map((v) => (v == null ? NaN : v))),
      topN: [], bottomN: [],
      coarse: null,
      /* Keys stay in place, holes included: the keys are a calendar, and closing
         a gap would shift every date after it. */
      curve: {
        keys: [...(climatology.keys ?? [])],
        values: cv,
        counts: [...(climatology.counts ?? [])],
        /* What these numbers ARE. Without it the model has to guess, and it
           guessed wrong on the first real question. */
        stat: statOf(query.group),
      },
      coverage: {
        finite: cv.filter((v) => v != null).length,
        total: cv.length,
        gaps: gaps ?? [], fileGaps: fileGaps ?? [],
      },
      series: null,
    };
  }

  if (Array.isArray(series)) return {
    ...base,
    kind: 'series',
    shape: null,
    summary: summarise(series.map((w) => (w && w.value != null ? w.value : NaN))),
    quantiles: null,
    topN: [], bottomN: [],
    coarse: null,
    coverage: {
      finite: series.filter((w) => w && Number.isFinite(w.value)).length,
      total: series.length,
      gaps: gaps ?? [], fileGaps: fileGaps ?? [],
    },
    curve: null,
    /* Small enough to carry whole: one number per period, and the labels are
       what a bar chart is drawn from. */
    series: series.map((w) => ({ label: w.label, value: w.value ?? null,
      start: w.start ?? null, end: w.end ?? null })),
  };

  const vals = values ?? [];
  let finite = 0;
  for (let i = 0; i < vals.length; i++) if (Number.isFinite(vals[i])) finite++;
  /* A grid, or one number? Decided from the SHAPE, not from whether
     coordinate arrays came back -- because a whole-area reduction returns
     both: one value, `shape: [1]`, and the selection's own lats and lons.
     Reading the coordinates as proof of a grid is what crashed coarsen with
     "Invalid array length", and what would otherwise have told the follow-up
     model it was looking at "a 1 by undefined grid" (followup.mjs:239). */
  const isGrid = Array.isArray(shape) && shape.length === 2
    && Number.isInteger(shape[0]) && Number.isInteger(shape[1])
    && shape[0] > 0 && shape[1] > 0 && shape[0] * shape[1] === vals.length;

  const ext = isGrid && lats && lons
    ? extremesOf(vals, lats, lons, shape, EXTREME_N)
    : { topN: [], bottomN: [] };

  return {
    ...base,
    /* One number over the whole area is its own kind. It has no cells and no
       time axis, so every question about either needs a new run -- which is
       what lib/followup.mjs decides from this. */
    kind: isGrid ? 'grid' : 'value',
    shape: isGrid ? shape : null,
    summary: summarise(vals),
    quantiles: quantilesOf(vals),
    topN: ext.topN,
    bottomN: ext.bottomN,
    coarse: isGrid && lats && lons ? coarsen(vals, lats, lons, shape, COARSE_MAX) : null,
    coverage: { finite, total: vals.length, gaps: gaps ?? [], fileGaps: fileGaps ?? [] },
    curve: null,
    series: null,
  };
}
