// lib/runner.mjs
//
// Execute a DataQuery against whichever store the planner chose. Three shapes,
// and the differences are real:
//
//   local     a zipped Zarr on disk, read as bytes
//   url       a directory-style store in the cloud, read over HTTP Range
//   perYear   one store per calendar year, so a multi-year query is several
//             reductions that must be combined
//
// Combining across stores is exact for some statistics and impossible for
// others. Refusing the impossible ones is the point: a percentile stitched
// together from per-year percentiles is not a percentile.

import './env.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { reduceSource } from './sources/index.mjs';
import { narrowQueryTime } from './reduce.mjs';
import { storeUrlsFor, findVariable } from './catalog.mjs';
import { seriesKey, loadSeries, saveSeries, missingDays } from './series-store.mjs';
import { groupSeries, reduceSeries } from './climatology.mjs';
import { poolStats, pilotSpans } from './pilot.mjs';
import { discover } from './discovery.mjs';
import { recordRead } from './reuse.mjs';
import { candidatesFor, SOURCE_FAMILIES } from './source-templates.mjs';
import { unitInfo, convert } from './units.mjs';
import { periodConcurrency, mapInOrder } from './series-read.mjs';

const bytesCache = new Map();

function localBytes(root, relPath) {
  if (!bytesCache.has(relPath)) {
    const p = resolve(root, relPath);
    if (!existsSync(p))
      throw new Error(`dataset file missing: ${relPath}. Run "npm run data" to build it.`);
    bytesCache.set(relPath, new Uint8Array(readFileSync(p)));
  }
  return bytesCache.get(relPath);
}

/* Statistics that can be recombined from per-store results without error. */
const COMBINABLE = new Set(['min', 'max', 'sum', 'count', 'mean']);

function emptyStats() {
  return {
    chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesNeeded: 0,
    valuesDecoded: 0, readAmplification: 0, bytesCompressed: 0,
    bytesCompressedIsEstimate: false,
  };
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

/**
 * Fold per-store results into one. Element-wise, so it works for a single
 * number and for a per-cell grid alike.
 */
function combine(op, parts) {
  const n = parts[0].values.length;
  const out = new Float32Array(n);

  if (op === 'mean') {
    /* A mean of means is wrong when the stores cover different numbers of
       steps. Weight by the count each store actually contributed. */
    for (let i = 0; i < n; i++) {
      let num = 0, den = 0;
      for (const p of parts) {
        const v = p.values[i], c = p.counts ? p.counts[i] : NaN;
        if (Number.isFinite(v) && Number.isFinite(c) && c > 0) { num += v * c; den += c; }
      }
      out[i] = den > 0 ? num / den : NaN;
    }
    return out;
  }

  for (let i = 0; i < n; i++) {
    let acc = NaN;
    for (const p of parts) {
      const v = p.values[i];
      if (!Number.isFinite(v)) continue;
      if (!Number.isFinite(acc)) { acc = v; continue; }
      if (op === 'min') acc = Math.min(acc, v);
      else if (op === 'max') acc = Math.max(acc, v);
      else acc += v;                       /* sum, count */
    }
    out[i] = acc;
  }
  return out;
}

/** Everything the runner needs to know about how to reach a dataset. */
export function resolveSources(dataset, query, root) {
  if (dataset.store.local)
    return { kind: 'local', sources: [{ label: 'local', get: () => localBytes(root, dataset.store.url) }] };

  if (!dataset.store.perYear)
    return { kind: 'url', sources: [{ label: dataset.store.url, get: () => dataset.store.url }] };

  const stores = storeUrlsFor(dataset, query.time.start, query.time.end);
  return {
    kind: 'perYear',
    sources: stores.map((s) => ({ label: String(s.year), year: s.year, get: () => s.url })),
  };
}

/**
 * Run a query. Returns the same shape regardless of how many stores it took.
 *
 * @throws when the requested statistic cannot be combined across stores.
 */
export async function runQuery(dataset, query, { root = '.', onProgress } = {}) {
  const { kind, sources } = resolveSources(dataset, query, root);
  const op = query.reduce.op;

  if (sources.length === 0)
    throw new Error(`no store covers ${query.time.start} to ${query.time.end}`);

  if (sources.length > 1 && !COMBINABLE.has(op))
    throw new Error(
      `"${op}" cannot be combined across ${sources.length} yearly stores. ` +
      `A ${op} stitched together from per-year results is not a ${op}. ` +
      `Narrow the question to a single year, or choose mean, min, max, sum or count.`);

  const opts = {
    variable: query.variable,
    bbox: query.bbox,
    geometry: query.geometry,
    months: query.months,
    reduce: query.reduce,
  };

  const parts = [];
  let stats = emptyStats();
  let units = null, method = 'exact', exact = true, timeStepSeconds = null;
  let lats = null, lons = null, shape = null;

  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    /* A per-year store holds only its own year. Clamp to that year while
       keeping the stride and other time fields from the query. */
    const time = kind === 'perYear'
      ? narrowQueryTime(query, {
        start: maxISO(query.time.start, `${s.year}-01-01`),
        end: minISO(query.time.end, `${s.year}-12-31`),
      }).time
      : query.time;

    const r = await reduceSource(s.get(), { ...opts, time });
    parts.push({ values: r.values });

    /* A weighted mean needs the per-store sample count as well as the mean. */
    if (op === 'mean' && sources.length > 1) {
      const c = await reduceSource(s.get(), { ...opts, time, reduce: { ...query.reduce, op: 'count' } });
      parts[parts.length - 1].counts = c.values;
      stats = addStats(stats, c.stats);
    }

    stats = addStats(stats, r.stats);
    units = units ?? r.units;
    method = r.method;
    exact = exact && r.exact;
    timeStepSeconds = timeStepSeconds ?? r.timeStepSeconds;
    lats = lats ?? r.lats; lons = lons ?? r.lons; shape = shape ?? r.shape;
    if (onProgress) onProgress({ done: i + 1, total: sources.length, store: s.label });
  }

  const values = parts.length === 1 ? parts[0].values : combine(op, parts);
  const variable = findVariable(dataset, query.variable);

  return {
    values, shape, lats, lons, stats, method, exact, units,
    timeStepSeconds,
    storesRead: sources.length,
    storeKind: kind,
    /* Whether the source counts an amount per step or already a rate. The
       units module refuses to convert between them without this. */
    accumulation: !!(variable && variable.accumulation),
  };
}

const maxISO = (a, b) => (a > b ? a : b);
const minISO = (a, b) => (a < b ? a : b);

/* ── climatology ──────────────────────────────────────────────────────────── */

/**
 * A climatology: read the days not already held, keep them, then group.
 *
 * The read is skipped entirely when the kept series already covers the window,
 * which is what makes re-cutting a threshold free -- 95th to 99th percentile is
 * arithmetic over a few hundred kilobytes rather than another pass over the
 * archive. It is also what makes running a long window in halves worth doing:
 * each half appends, and a resumed run asks only for the gaps.
 *
 * Refused per cell. One accumulator per day per cell is 10,957 grids for thirty
 * years, gigabytes before a chunk is fetched, and the guard belongs here as
 * well as in the readers because this is where a caller arrives.
 *
 * @param opts.readImpl  the reader, for tests. Defaults to reduceSource, which
 *                       is how every other caller reaches a source.
 * @returns { series, climatology, gaps, fromCache }
 */
/**
 * The longest span read before the series is written to disk.
 *
 * A thirty-year ERA5 question is about 457 GB and ten hours, because the store
 * is untiled and a regional question decodes the whole planet at every hour
 * (AI.md). Splitting does NOT reduce that -- the bytes are a property of the
 * chunking, not of how the read is issued -- but it changes an all-or-nothing
 * ten-hour gamble into a sequence of hour-long steps that each persist. A
 * failure at hour nine used to keep nothing; now it keeps eight.
 *
 * A year, because it is the natural unit of the questions this answers and it
 * keeps a thirty-year read to thirty saves of a few tens of kilobytes.
 */
export const MAX_SPAN_DAYS = Number(process.env.HYDROINQUIRE_MAX_SPAN_DAYS) || 365;

const SPAN_DAY_MS = 86400000;
const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);

/** One span as a list of consecutive spans, none longer than `maxDays`. */
export function splitSpan(span, maxDays = MAX_SPAN_DAYS) {
  const from = Date.parse(`${String(span.start).slice(0, 10)}T00:00:00Z`);
  const to = Date.parse(`${String(span.end ?? span.start).slice(0, 10)}T00:00:00Z`);
  if (!(maxDays > 0) || !Number.isFinite(from) || !Number.isFinite(to)) return [span];

  const out = [];
  for (let s = from; s <= to; s += maxDays * SPAN_DAY_MS) {
    const e = Math.min(s + (maxDays - 1) * SPAN_DAY_MS, to);
    out.push({ start: isoDate(s), end: isoDate(e) });
  }
  return out.length ? out : [span];
}

/* A rung URL keeps the archive's variable spelling on its candidate. Measured
   2026-10-12: the 1.5 degree ERA5 store refused TMP; it holds 2m_temperature. */
export function climatologySourceQuery(source, q) {
  const candidate = q.candidates?.find((c) => c.url === source || c.urls?.includes(source));
  return candidate
    ? { ...q, variable: candidate.variable ?? q.variable,
        ...(candidate.derived ? { derived: candidate.derived } : {}) }
    : q;
}

export async function runClimatology(query, opts = {}) {
  if (!query.resample) throw new Error('runClimatology needs a resample stage');
  if (!(query.reduce.over ?? []).includes('lat'))
    throw new Error(
      'a per-cell map cannot be part of a climatology yet: one accumulator per ' +
      'day per cell would be gigabytes. Ask for one number over the area.');

  /* The default reader resolves the source the way every other run does, rather
     than treating `query.source` as a URL: a form names a family ("aorc"), the
     candidates for a span carry that family's own spelling of the variable
     (AORC calls precipitation APCP_surface), and discovery picks whichever URL
     actually answers. Each span gets its own candidates because a resumed half
     covers different dates than the first one did. */
  const read = opts.readImpl ?? (async (source, q) => {
    /* A URL is already a source: open it and read. Nothing to choose. */
    if (typeof source === 'string' && /:\/\//.test(source)) {
      const selected = climatologySourceQuery(source, q);
      const r = await reduceSource(source, selected);
      if (q.reuse) {
        const components = selected.derived?.from ?? [selected.variable];
        for (const variable of components) recordRead(q.reuse, {
          ...selected, source, family: selected.family ?? q.variant?.of ?? q.source,
          urls: [source], variable,
          bytes: (r.stats.bytesCompressed ?? 0) / components.length,
          bytesKept: (r.stats.bytesKept ?? 0) / components.length,
          complete: !r.stats.capReached && !r.stats.filesMissing
            && r.stats.reuseComplete !== false,
        });
      }
      return r;
    }

    /* A family id is not. It has to become a URL the way every other run does,
       and each span resolves its own: a resumed half covers different dates
       than the first one did, and the candidates carry the family's own
       spelling of the variable -- AORC calls precipitation APCP_surface while
       the form says APCP. */
    const candidates = candidatesFor({ bbox: q.bbox, variable: q.variable, time: q.time })
      .filter((c) => c.family === source);
    if (candidates.length === 0)
      throw new Error(
        `"${source}" has no file covering that place, variable and window`);
    const found = await discover(candidates, q);
    const r = await found.adapter.reduce(found.probe, { ...found.query, resample: q.resample });
    if (q.reuse) {
      const components = found.query.derived?.from ?? [found.query.variable];
      for (const variable of components) recordRead(q.reuse, {
        ...found.query, family: found.query.family ?? q.variant?.of ?? q.source,
        variable, bytes: (r.stats.bytesCompressed ?? 0) / components.length,
        bytesKept: (r.stats.bytesKept ?? 0) / components.length,
        complete: !r.stats.capReached && !r.stats.filesMissing
          && r.stats.reuseComplete !== false,
      });
    }
    return r;
  });
  const key = seriesKey(query);
  const held = loadSeries(key);
  const buckets = held ? held.buckets : new Map();
  const family = SOURCE_FAMILIES.find((f) => f.id === (query.variant?.of ?? query.source));
  const depthSum = query.resample.op === 'sum' &&
    family?.accumulated?.includes(query.variable);
  let units = held?.units ?? null;
  /* A saved series predating depth normalisation must be converted once too:
     a cache hit has no reader from which to learn a different label. */
  if (depthSum && units && units !== 'mm' && unitInfo(units)?.kind === 'depth') {
    const factor = convert(1, units, 'mm').factor;
    for (const [day, value] of buckets) buckets.set(day, value * factor);
    units = 'mm';
    saveSeries(key, query, buckets, units);
  }

  /* Only the days this series does not hold. A day that read back as nothing
     last time is not held, so it is asked for again rather than left as a
     permanent hole -- an archive that was briefly unreachable should not
     poison a climatology for good. */
  const gaps = missingDays(buckets, query.time);
  const fromCache = gaps.length === 0;

  /* Ordinary stores read gaps in bounded pieces. A keyed point request reads
     the whole window once, even when the kept series has several holes. */
  const maxSpan = opts.maxSpanDays ?? MAX_SPAN_DAYS;
  const pieces = query.variant?.keyed && gaps.length
    ? [{ start: query.time.start, end: query.time.end }]
    : gaps.flatMap((span) => splitSpan(span, maxSpan));

  /* Seeded from the kept series, because a run that reads nothing has no
     reader to ask. Without this a cached temperature came back as a bare
     296.22 with no unit beside it. */
  let maskDropped = false;
  let missingHours = null;
  /* Pieces side by side (lib/series-read.mjs). Each fills its own days of
     the buckets and the save after it is synchronous, so two finishing
     together cannot interleave. A keyed request is one piece anyway. */
  let piecesDone = 0;
  await mapInOrder(pieces, periodConcurrency({ periods: pieces.length }), async (piece) => {
    const r = await read(query.source, { ...narrowQueryTime(query, piece),
      ...(opts.signal ? { signal: opts.signal } : {}) });
    if (Number.isFinite(r.gaps)) missingHours = (missingHours ?? 0) + r.gaps;
    /* The reader knows what the numbers are; nothing downstream can work it
       out from the values. Without carrying it, the narration described 282.54
       Kelvin as 282.54 degrees Celsius -- a 273 degree error in prose, beside a
       chart that was right. */
    const convertDepth = depthSum && unitInfo(r.units)?.kind === 'depth';
    const depthFactor = convertDepth ? convert(1, r.units, 'mm').factor : 1;
    units = units ?? (convertDepth ? 'mm' : r.units ?? null);
    /* Any piece that had to drop the outline makes the whole answer "the cells
       covering the place" rather than "inside the outline". One piece is
       enough to change what the number means. */
    maskDropped = maskDropped || !!r.maskDropped;
    if (!r.series)
      throw new Error('the reader returned no series; was resample set on the query?');
    if (query.variant && !r.series.values.some(Number.isFinite))
      throw new Error(`${query.variant.title} could not read its store ` +
        `${query.source} (coverage ${query.variant.coverage.start} to ` +
        `${query.variant.coverage.end}): every cell read back as fill or missing ` +
        `for ${piece.start}..${piece.end}`);
    r.series.starts.forEach((d, j) => {
      const v = r.series.values[j];
      if (Number.isFinite(v)) buckets.set(d, v * depthFactor);
    });
    /* After each piece, not at the end. This is the whole point: a read that
       dies part way through has still bought something. */
    saveSeries(key, query, buckets, units);
    opts.onPiece?.({ done: ++piecesDone, of: pieces.length, span: piece, days: buckets.size, stats: r.stats });
  });

  /* Measured 2026-10-12: a held 1991-2020 series answered a 1991 request
     with 10,958 days and thirty years behind each date. The store keeps all
     days for later windows; only this answer is cut to the asked UTC days. */
  const from = Date.parse(`${String(query.time.start).slice(0, 10)}T00:00:00Z`);
  const to = Date.parse(`${String(query.time.end ?? query.time.start).slice(0, 10)}T00:00:00Z`);
  const starts = [...buckets.keys()]
    .filter((d) => d >= from && d <= to &&
      (!query.months?.length || query.months.includes(new Date(d).getUTCMonth() + 1)))
    .sort((a, b) => a - b);
  const series = { starts, values: starts.map((d) => buckets.get(d)) };

  return {
    series,
    climatology: query.group ? groupSeries(series, query.group) : null,
    /* The other half of the same question. A query either groups the days into
       a curve or reduces them over the window -- never both -- and only the
       first was ever computed, so a plain "mean daily temperature over three
       years" read every day and showed no number. */
    overall: query.group ? null : reduceSeries(series, query.reduce),
    gaps,
    fromCache,
    units,
    maskDropped,
    ...(missingHours !== null ? { missingHours } : {}),
  };
}

/**
 * The daily stage the pilot needs, when the query does not carry one.
 *
 * runPilot measures one value per day and runClimatology is the only path that
 * produces a daily series, so a query with no resample stage -- which is every
 * ordinary "average X over this window" the planner builds -- threw
 * "runClimatology needs a resample stage" and the pilot had no working case
 * from the typed box at all.
 *
 * Only a mean. daysFor sizes a sample from the standard error of a mean and
 * /api/sampled answers with the mean of the sampled days, so deriving a daily
 * stage for a window total would report a mean daily total as the total.
 * Those ops are refused in sampleable instead, where the person is told why.
 */
export function dailyStageFor(query) {
  if (query.resample) return null;
  if (query.reduce?.op !== 'mean') return null;
  return { every: 'day', op: 'mean' };
}

/** Read scattered blocks through the same resumable path as a full daily run. */
export async function runPilot(query, { blocks = 10, blockDays = 5 } = {}) {
  if (query.time.step != null && query.time.step !== 1)
    throw new Error('runPilot needs whole days; a time stride would keep partial-day values');
  if (!Number.isInteger(blocks) || blocks < 1 || !Number.isInteger(blockDays) || blockDays < 1)
    throw new Error('runPilot needs positive integer blocks and blockDays');

  /* Where the blocks go is pure arithmetic and lives in lib/pilot.mjs, where
     it can be checked against a month filter without opening a store. It was
     wrong here: a block placed on calendar days alone landed in January for a
     June-to-August question, read nothing, and the loop below then reported
     "found no daily value" for a day it should never have asked for. */
  const spans = pilotSpans({
    start: query.time.start, end: query.time.end,
    months: query.months ?? null, blocks, blockDays,
  });
  if (spans.length === 0)
    throw new Error(
      'runPilot found no days to sample: the window holds none of the months ' +
      'this question asks for');

  const samples = [];
  const stats = { chunksTouched: 0, bytesCompressed: 0 };
  let daysRead = 0;
  /* Days the pilot actually had to FETCH, which is not the same as days it
     ended up holding: a day already in the series store costs nothing and
     contributes no bytes. Every row's price is bytes-per-day multiplied out,
     so dividing by days-held on a warm cache under-prices the whole table --
     measured over Tampa, a partly-cached pilot reported 561 MB for 50 days
     where the cold one reported 2,065 MB for 45. */
  let daysFetched = 0;

  /* Adjacent days within a block measure lag-1 autocorrelation. The gaps
     between blocks keep their spread from treating back-to-back runs as
     independent. */
  for (const span of spans) {
    const stage = dailyStageFor(query);
    const daily = stage ? { ...query, resample: stage } : query;
    const result = await runClimatology(narrowQueryTime(daily, span), {
      onPiece: ({ stats: piece, span: read }) => {
        stats.chunksTouched += piece.chunksTouched;
        stats.bytesCompressed += piece.bytesCompressed;
        /* onPiece fires once per span actually read. A block served entirely
           from the store fires not at all, and contributes nothing here. */
        daysFetched += Math.round(
          (Date.parse(`${read.end}T00:00:00Z`) - Date.parse(`${read.start}T00:00:00Z`))
          / SPAN_DAY_MS) + 1;
      },
    });

    const held = new Map(result.series.starts.map((day, j) => [day, result.series.values[j]]));
    const values = [];
    for (let day = Date.parse(`${span.start}T00:00:00Z`);
         day <= Date.parse(`${span.end}T00:00:00Z`); day += SPAN_DAY_MS) {
      const v = held.get(day);
      /* A day the reader genuinely could not produce -- a hole in the archive
         rather than a day nobody asked for. Skipped rather than fatal: one
         missing day in a fifty-day sample is not a reason to refuse an
         interval, and poolStats already ignores non-finite values. */
      if (Number.isFinite(v)) values.push(v);
    }
    if (values.length === 0) continue;
    samples.push(values);
    daysRead += values.length;
  }

  if (samples.length === 0)
    throw new Error(
      'runPilot read no usable days: every sampled block came back empty');

  return { blocks: samples, pooled: poolStats(samples), daysRead, daysFetched, stats };
}
