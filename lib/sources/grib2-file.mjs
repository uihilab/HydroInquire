// lib/sources/grib2-file.mjs
//
// A GRIB2 file on the open web, read one message at a time.
//
// A GRIB2 message is self-contained -- it begins with the magic "GRIB" and ends
// with "7777" -- so a byte range pulled out of a 134 MB file is itself a valid
// GRIB2 file. That is what makes this range-native without any special support:
// fetch the message the index points at, hand those bytes to the decoder, fold
// the native cells, drop them, move on. One message is about 7.6 MB decoded,
// the same order as a Zarr chunk, so the memory ceiling means the same thing
// here as it does there.
//
// The decoder is HydroSlice's wasm. `_extractArrays` is what returns native cells;
// `extractGrid` resamples to a raster and must never be used for a reduction --
// over one test bbox it collapsed 288 native cells into 8 distinct values.

import '../env.mjs';
import { fetchIdx, indexVariables, costFromIndex, selectInputs, sameDecodedGrid,
  sharedMessageReason } from './grib2-index.mjs';
import { DERIVED } from '../derived.mjs';
import { rangeEfficiency } from '../chunkstats.mjs';
import { reuseFetch, subtractReused } from '../reuse.mjs';
import { allFamiliesFor, fileCountForCost } from '../source-templates.mjs';
import {
  STREAMING, makeAcc, finish, mergeAcc, makeBucketAcc, mergeBucketAcc, finishBuckets,
  finishCellDays,
} from '../fold.mjs';
/* The pool used to live in this file, keyed to one file per task, which is why
   no other format could reach it. It is shared now; the measurements that set
   the default width are recorded there. */
import { decodeThreads, poolWidth, runPool } from './pool.mjs';
import { transcodeJpeg2000 } from './grib2-jpeg2000.mjs';
/* Which cells a bbox names, shared with the decode thread -- and the module
   that knows a Lambert grid is not two axes. */
import { selectCells, foldSelected } from './grid-select.mjs';
/* Resampling: a GRIB2 file is one cycle, so its day is known from the index
   before a byte is fetched. */
import { cycleStartMs, dayOrdinals, assertEventCellDays } from '../buckets.mjs';

/* Re-exported because server.mjs has always asked the GRIB2 reader what the
   thread setting is, and moving the pool should not move that question. */
export { decodeThreads };

const uploadWindow = (query) => allFamiliesFor(query).some(f =>
  f.id === query.source && f.singleFile) ? query.time : undefined;

/**
 * How wide to decode this series, or 0 to stay on the main thread.
 *
 * `HYDROINQUIRE_DECODE_THREADS=0` turns threading off; a number pins it. Below
 * HYDROINQUIRE_THREAD_MIN_FILES the threads cost more than they save -- spawning
 * one is tens of milliseconds and a handful of files is over before they are
 * ready.
 */
async function threadPlan(urls, query) {
  /* A caller-supplied fetch cannot cross a thread boundary, and the suite
     injects one, so that path stays on the main thread by construction. */
  if (query.fetchImpl) return 0;
  return poolWidth(urls.length,
    Number(process.env.HYDROINQUIRE_THREAD_MIN_FILES) || 16);
}

/**
 * Decode the series across threads and merge the partials.
 *
 * Each thread folds into its own accumulator and hands back only that, because
 * a decoded HRRR message is 7.6 MB and the partial is a few hundred bytes.
 * mergeAcc already exists for merging accumulators across segments and does the
 * same job here -- which is why a threaded answer is the same answer, not an
 * approximation of it.
 *
 * Returns null when threads could not be started, so the caller falls back to
 * the inline reader rather than failing the question over an infrastructure
 * problem.
 */
async function reduceThreaded(probe, query, urls, width, onItem) {
  /* Only what a decode needs, and all of it structured-cloneable. `time` and
     `resample` travel too when the read is bucketed: a worker lays out the same
     days from the same window, so its accumulator merges with its siblings'. */
  const slim = {
    variable: query.variable, level: query.level, bbox: query.bbox,
    geometry: query.geometry,
    /* A map keeps the cells that overlap the outline; left out, the workers
       fell back to centre-inside and the Texas edge read as no data. */
    ...(query.cover ? { cover: query.cover } : {}),
    derived: query.derived,
    reduce: { op: query.reduce.op, over: query.reduce.over, q: query.reduce.q },
    ...(query.resample ? { resample: query.resample, event: query.event } : {}),
    ...((query.resample || uploadWindow(query)) ? { time: query.time } : {}),
    ...(uploadWindow(query) ? { singleFile: true } : {}),
  };

  const results = await runPool({
    workerUrl: new URL('./grib2-worker.mjs', import.meta.url),
    workerData: { query: slim, reuse: query.reuse ?? null },
    items: urls,
    width,
    onItem,
  });
  /* Null means the pool could not run, or a thread died mid-series and left a
     partial answer nobody asked for. Either way the caller retries inline. */
  if (!results) return null;

  const stats = {
    chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesNeeded: 0,
    valuesDecoded: 0, readAmplification: 0, bytesCompressed: 0,
    bytesCompressedIsEstimate: false, filesRead: 0, filesMissing: 0, missing: [],
    /* What actually happened, not what was asked for. A fallback to the inline
       reader is invisible otherwise, and an env var only says what was wanted. */
    decodeThreads: width,
  };
  let acc = null, lats = [], lons = [], units = null, shape = [0, 0], regionCells = null;
  let mask = null;
  let maskDropped = false;
  for (const r of results) {
    stats.chunksTouched += r.stats.chunksTouched;
    stats.requests += r.stats.requests;
    stats.bytesDecoded += r.stats.bytesDecoded;
    stats.valuesDecoded += r.stats.valuesDecoded;
    stats.bytesCompressed += r.stats.bytesCompressed;
    stats.filesRead += r.stats.filesRead;
    stats.filesMissing += r.stats.filesMissing;
    if (r.stats.decodeReason) stats.decodeReason ??= r.stats.decodeReason;
    stats.missing.push(...r.stats.missing);
    stats.bytesReused = (stats.bytesReused ?? 0) + (r.stats.bytesReused ?? 0);
    stats.bytesKept = (stats.bytesKept ?? 0) + (r.stats.bytesKept ?? 0);
    stats.capReached ||= !!r.stats.capReached;
    stats.reuseComplete = (stats.reuseComplete ?? true) && r.stats.reuseComplete !== false;
    if (!r.acc) continue;
    maskDropped ||= !!r.maskDropped;
    if (acc === null) {
      acc = r.acc; lats = r.lats; lons = r.lons; units = r.units;
      regionCells = r.regionCells ?? null; mask = r.mask ?? null;
      /* From the worker, not from the coordinate lengths: a curvilinear grid
         reports one coordinate per cell, not one per axis. */
      shape = r.shape ?? [lats.length, lons.length];
      if (r.grid) probe.grid = r.grid;
    } else {
      /* Throws on a cell-count mismatch, which is the right failure: two
         threads disagreeing about the grid means the series is not uniform and
         the answer would be meaningless. Bucketed, it throws on a day-count
         mismatch for the same reason. */
      if (query.resample) mergeBucketAcc(acc, r.acc);
      else mergeAcc(acc, r.acc);
    }
  }
  if (acc === null) return { empty: true, stats, urls: urls.length };

  stats.valuesNeeded = stats.chunksTouched / (query.derived?.from.length ?? 1)
    * shape[0] * shape[1];
  stats.readAmplification = stats.valuesNeeded === 0
    ? 0 : stats.valuesDecoded / stats.valuesNeeded;

  const perCell = !(query.reduce.over ?? []).includes('lat');
  const common = {
    shape: perCell ? shape : [1],
    lats, lons, stats, units, regionCells, maskDropped,
    method: 'exact', exact: true, timeStepSeconds: null,
  };

  /* Bucketed, the answer is a daily series rather than a number -- the same
     shape the Zarr reader returns, so the stage above never learns which format
     served it. */
  if (query.resample) {
    const days = dayOrdinals(query.time);
    if (query.event && perCell) assertEventCellDays(shape[0] * shape[1], days.starts.length);
    return {
      ...common,
      acc: null, values: null,
      ...(query.event && perCell ? { days: Array.from(days.starts),
        cellDays: finishCellDays(acc, query.resample.q),
        cells: shape[0] * shape[1], mask } : {}),
      series: {
        starts: Array.from(days.starts),
        values: Array.from(finishBuckets(acc, query.resample.q)),
      },
    };
  }

  return query.raw
    ? { ...common, acc, values: null }
    : { ...common, values: finish(acc, query.reduce.q) };
}

/**
 * What a GRIB2 file looks like in the wild.
 *
 * A trailing `.grib2` is the easy case; NOAA's own products mostly do not have
 * one. GFS ends its path with the forecast hour (`gfs.t00z.pgrb2.0p25.f000`),
 * so matching on extension alone handed those URLs to the Zarr adapter, which
 * failed with a Zarr-specific error about a store that was never a store. The
 * product markers below are the naming conventions the families actually use.
 */
const GRIB_HINT = /\.(gri?b2?)(\.|$)|pgrb2?|wrfsfc|wrfprs|wrfnat|awphys|awp\d/i;

export const grib2File = {
  id: 'grib2-file',

  match(source) {
    if (typeof source !== 'string') return false;
    return GRIB_HINT.test(source.split('?')[0]);
  },

  /**
   * Read the index. One request, about 9 KB -- everything needed to list the
   * variables and to cost any selection exactly.
   */
  async probe(source, opts = {}) {
    const messages = await fetchIdx(source, opts);
    if (!messages || messages.length === 0)
      throw new Error(`no .idx sidecar for ${source}; this reader needs one to cost a selection`);
    return {
      format: 'grib2', kind: 'url', url: source,
      messages, variables: indexVariables(messages), grid: null,
    };
  },

  /**
   * Cost without reading data. The grid dimensions are not in the index, so
   * until one message has been decoded the per-message cell count is unknown;
   * callers that need `bytesDecoded` before any read should pass a `grid`.
   */
  costOf(probe, query) {
    const grid = query.grid ?? probe.grid ?? { nx: 0, ny: 0, itemsize: 4 };
    const per = costFromIndex(probe.messages, {
      variable: query.variable, level: query.level, time: uploadWindow(query), grid, derived: query.derived,
    });
    /* Every cycle of a family holds the same messages, so one index describes
       the whole series and the figures are per-file times its length. That
       keeps the estimate a single 9 KB request even for a year of 1,460 files
       -- an estimate that had to read 1,460 indexes would cost more than some
       of the answers it describes. */
    const { files, scaledFromWindow } = fileCountForCost(query, 'grib2');
    const s = per.stats;
    const result = {
      selected: per.selected,
      stats: {
        ...s,
        chunksTouched: s.chunksTouched * files,
        /* One index fetch per file, then one range read per message. Both are
           round trips and the estimate must say so. */
        requests: files + s.requests * files,
        bytesDecoded: s.bytesDecoded * files,
        valuesDecoded: s.valuesDecoded * files,
        bytesCompressed: s.bytesCompressed * files,
        /* Exact for one file; across a series it assumes every cycle packs to
           about the same size, which is true within a few percent and is
           declared rather than hidden. */
        bytesCompressedIsEstimate: files > 1,
        /* Measured: 4.15 MB decoded in 27 ms through the wasm decoder. */
        decodeBytesPerSecond: 154e6,
        files,
        ...(scaledFromWindow ? { scaledFromWindow: true } : {}),
        /* Exact on both sides, which is unusual: the index declares every
           message's length, so this compares real bytes against real bytes
           rather than two compression guesses. Short only by the final
           message, whose length the index omits -- so the saving is
           understated by at most one message, never overstated. */
        efficiency: rangeEfficiency({
          bytesSelected: s.bytesCompressed * files,
          bytesWhole: probe.messages.reduce((a, m) => a + (m.length ?? 0), 0) * files,
        }),
      },
    };
    subtractReused(result.stats, query.reuse, query, { indexRequests: files });
    return result;
  },

  /**
   * Can this file answer the question? Decided from the index alone, so a
   * source that cannot help is dropped without reading any data.
   */
  covers(probe, query) {
    /* A trend needs each reading's instant, and this reader folds values
       without carrying one -- foldSelected takes (acc, i, v) and nothing else.
       Refused here rather than in reduce() so discovery moves on to a source
       that CAN answer it, instead of returning a grid of NaN that looks like a
       data problem. */
    if (query.reduce?.op === 'trend')
      return { ok: false, why: 'this reader cannot compute a trend: it folds ' +
        'values without the time they were taken, so there is nothing to fit ' +
        'a slope against' };

    const inputs = query.derived?.from ?? [query.variable];
    for (const name of inputs)
      if (name && !probe.variables.includes(name))
        return { ok: false, why: `variable "${name}" is not in this file` };

    const paired = selectInputs(probe.messages, { from: inputs,
      levels: query.derived?.levels ?? [query.level], time: query.time });
    const shared = sharedMessageReason(probe.messages, paired.byFile);
    if (shared) return { ok: false, why: shared };

    const { selected } = costFromIndex(probe.messages, {
      variable: query.variable, level: query.level, time: query.time, derived: query.derived,
      grid: { nx: 0, ny: 0, itemsize: 4 },
    });
    if (selected.length === 0) {
      const hasLevel = query.derived || probe.messages.some(m =>
        m.variable === query.variable && m.level === query.level);
      return { ok: false, why: !hasLevel
        ? `no ${query.variable} at ${query.level} in this file`
        : query.time
          ? `no message falls in the window ${query.time.start}..${query.time.end}`
          : 'no message matches that variable and level' };
    }

    /* One GRIB2 file is one cycle. Answering a year from it would read a single
       hour and report that as the year's answer -- which is how "wettest day in
       Florida in 2024" came back as 0.000 mm: it did not rain in the first hour
       of January. Folding across cycles is real work and is not done yet, so
       the honest move is to decline rather than to answer a different question
       than the one asked. */
    if (query.time && (query.urls ?? []).length <= 1) {
      const days = Math.round(
        (Date.parse(query.time.end) - Date.parse(query.time.start)) / 86400000) + 1;
      const cycles = new Set(probe.messages.map((m) => m.date)).size;
      if (days > 1 && cycles <= 1)
        return { ok: false, why:
          `this file holds one cycle, and you asked about ${days} days. ` +
          `Reading it would answer about a single hour. Ask about one day, ` +
          `or use a source that stores a whole archive` };
    }

    return { ok: true };
  },

  /**
   * Fetch, decode, fold, drop -- once per message, across every file in the
   * series.
   *
   * One GRIB2 file is one cycle, so a window spanning days is many files. They
   * are fetched several at a time and folded through a single accumulator:
   * fetching and decoding overlap, folding is synchronous, and one decoded
   * message is held per worker rather than per series.
   */
  async reduce(probe, query) {
    const op = query.reduce?.op;
    if (!STREAMING.has(op))
      throw new Error(`grib2: unsupported reduction "${op}"`);

    const urls = query.urls?.length ? query.urls : [probe.url];

    /* The counter /api/run streams, one tick a file whether it was read or
       missing. Without it an HRRR read showed only a climbing clock. */
    const progress = query.progress ?? null;
    if (progress) {
      progress.total = (progress.total ?? 0) + urls.length;
      progress.startedAt = progress.startedAt ?? Date.now();
    }
    const doneBefore = progress?.done ?? 0;
    const tick = progress ? () => { progress.done = (progress.done ?? 0) + 1; } : undefined;

    /* Across threads when there is enough work to pay for them. The decode is
       the whole wall clock -- 161 ms of wasm per HRRR message against I/O that
       already overlaps -- so this is the only lever left on read time. Falls
       through to the inline reader below when threads are off, too few files to
       be worth it, a fetch was injected, or a thread could not start. */
    const threads = await threadPlan(urls, query);
    if (threads) {
      const t = await reduceThreaded(probe, query, urls, threads, tick);
      /* A pool that could not finish is retried inline below, which counts
         every file again. */
      if (!t && progress) progress.done = doneBefore;
      if (t && t.empty)
        throw new Error(t.stats.decodeReason ?? (
          `nothing could be read: ${t.stats.filesMissing} of ${t.urls} files ` +
          `were missing or held no matching message`));
      if (t) {
        if (probe.reuseFetch?.stats) {
          t.stats.bytesReused = (t.stats.bytesReused ?? 0) + probe.reuseFetch.stats.bytesReused;
          t.stats.bytesKept = (t.stats.bytesKept ?? 0) + probe.reuseFetch.stats.bytesKept;
          t.stats.capReached ||= probe.reuseFetch.stats.capReached;
          t.stats.reuseComplete = (t.stats.reuseComplete ?? true)
            && probe.reuseFetch.stats.reuseComplete !== false;
        }
        return t;
      }
    }

    const { HydroSlice } = await import('hydroslice');
    const fetchImpl = query.reuse
      ? (probe.reuseFetch ?? reuseFetch(query.reuse, query.fetchImpl ?? globalThis.fetch))
      : (query.fetchImpl ?? globalThis.fetch);

    const stats = {
      chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesNeeded: 0,
      valuesDecoded: 0, readAmplification: 0, bytesCompressed: 0,
      bytesCompressedIsEstimate: false, filesRead: 0, filesMissing: 0,
      decodeThreads: 0,
      /* Which cycles were absent, not only how many. A count says an answer
         is short; the list is what lets another archive be asked for the
         part this one did not have. Bounded, because a badly broken window
         should not be held in memory in full -- filesMissing stays exact. */
      missing: [],
    };
    const MISSING_KEPT = Number(process.env.HYDROINQUIRE_MISSING_KEPT) || 5000;
    const miss = (url) => {
      stats.filesMissing++;
      if (stats.missing.length < MISSING_KEPT) stats.missing.push(url);
    };

    /* Reducing over lat collapses the area to one value, matching the Zarr
       path's convention exactly. */
    const perCell = !(query.reduce.over ?? []).includes('lat');

    /* Resampling folds one accumulator per whole day of the window instead of
       one for the window. A GRIB2 file is one cycle, so unlike a Zarr chunk its
       day is known from the index and the buckets can be laid out up front. */
    const resample = query.resample ?? null;
    if (resample && perCell && !query.event)
      throw new Error(
        'a per-cell map cannot be resampled yet: one accumulator per day per cell ' +
        'would be gigabytes. Ask for one number over the area, or drop the resampling.');
    const days = resample ? dayOrdinals(query.time) : null;

    /* `shape` is carried rather than derived from the coordinate lengths: on a
       curvilinear grid they are one per cell, not one per axis, so
       lats.length x lons.length would square the answer. */
    let acc = null, lats = [], lons = [], units = null, nx = 0, shape = [0, 0];
    let decodeReason = null;

    /* Fold one file into the shared accumulator. Whichever file lands first
       defines the grid; every cycle of a family shares one. */
    /* One transient network error must not lose a 4,000-file answer, so every
       request is retried a couple of times with a short backoff and a file that
       still will not come is counted rather than thrown. `fetch` rejects on DNS
       and socket failures -- not only on bad status codes -- and an unhandled
       rejection here would reject the whole pool. */
    const attempt = async (fn, tries = 3) => {
      for (let i = 0; ; i++) {
        try { return await fn(); }
        catch (e) {
          if (i >= tries - 1) throw e;
          await new Promise((r) => setTimeout(r, 150 * (i + 1)));
        }
      }
    };

    const foldFile = async (url) => {
      let messages = null;
      try { messages = await attempt(() => fetchIdx(url, { fetchImpl })); }
      catch { messages = null; }
      /* Archives have gaps. One missing cycle out of a year is a number to
         report, not a reason to abandon the answer. */
      if (!messages || messages.length === 0) { miss(url); return; }

      const paired = query.derived ? selectInputs(messages, { from: query.derived.from,
        levels: query.derived.levels, time: uploadWindow(query) }) : null;
      const selected = query.derived ? [] : costFromIndex(messages, {
        variable: query.variable, level: query.level, time: uploadWindow(query),
        grid: { nx: 0, ny: 0, itemsize: 4 },
      }).selected;
      const groups = paired ? paired.byFile : selected.map(m => ({ date: m.date, messages: [m] }));
      if (!groups.length) { miss(url); return; }
      const shared = sharedMessageReason(messages, groups);
      if (shared) {
        const error = new Error(shared);
        error.fatal = true;
        throw error;
      }

      for (const group of groups) {
        const arrays = [];
        for (const m of group.messages) {
          const end = m.length === null ? '' : m.offset + m.length - 1;
          let bytes;
          try {
            bytes = await attempt(async () => {
              const res = await fetchImpl(url, { headers: { Range: `bytes=${m.offset}-${end}` } });
              if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
              return new Uint8Array(await res.arrayBuffer());
            });
          } catch { miss(url); return; }

          const lib = new HydroSlice();
          await lib.read(await transcodeJpeg2000(bytes));
          const v = lib.vars[0];
          let a;
          try {
            a = typeof lib.extractNative === 'function'
              ? await lib.extractNative(v, 0)
              : await lib._extractArrays(v, 0);
          } catch (e) {
            /* HydroSlice logs the unsupported template in WASM but throws only
               "Failed to decode variable" in JS. Its scan metadata retains N. */
            if (/Failed to decode variable/.test(e.message) &&
                v?.data_template != null && ![0, 3].includes(v.data_template)) {
              const error = new Error(`packed with GRIB2 data template 5.${v.data_template}, which this reader cannot unpack`);
              error.decodeReason = true;
              throw error;
            }
            throw e;
          }
          if (arrays.length && !sameDecodedGrid(arrays[0], a)) {
            const error = new Error(`cannot combine ${query.derived.id}: input ${m.variable} has a different grid`);
            error.fatal = true;
            throw error;
          }
          arrays.push(a);
          stats.chunksTouched++;
          stats.requests++;
          stats.bytesCompressed += bytes.length;
          stats.valuesDecoded += a.sliceData.length;
          stats.bytesDecoded += a.sliceData.length * 4;
        }

        const a = arrays[0];
        let values = a.sliceData;
        if (query.derived) {
          values = new Float64Array(a.sliceData.length);
          DERIVED[query.derived.id].recipes[query.derived.recipe ?? 0]
            .compute(values, arrays.map(input => input.sliceData));
        }
        /* No await from here to the end of the fold, so two workers cannot
           interleave building the accumulator and folding into it. */
        if (acc === null) {
          nx = a.nx;
          units = query.derived ? DERIVED[query.derived.id].units : a.units || null;
          const sel = selectCells(a, query.bbox, query.geometry,
            { overlap: query.cover === 'overlap' });
          if (!sel) return;
          probe.grid = { nx: a.nx, ny: a.ny, itemsize: 4 };
          lats = sel.lats; lons = sel.lons;
          shape = [sel.ny, sel.nx];
          if (query.event && perCell)
            assertEventCellDays(sel.ny * sel.nx, days.starts.length);
          acc = {
            sel,
            a: resample
              ? makeBucketAcc(resample.op, perCell ? sel.ny * sel.nx : 1, days.starts.length)
              : makeAcc(op, perCell ? sel.ny * sel.nx : 1),
          };
        }

        if (resample) {
          const b = days.order.get(cycleStartMs(group.date));
          if (b !== undefined) foldSelected(acc.sel, values, nx, acc.a.accs[b], perCell);
        } else {
          foldSelected(acc.sel, values, nx, acc.a, perCell);
        }
      }
      stats.filesRead++;
    };

    /* A bounded pool over the series, the same shape as the chunk pool in
       ../reduce.mjs and for the same reason: only the fetches need to overlap. */
    const width = Math.max(1, Math.min(urls.length,
      Number(process.env.HYDROINQUIRE_FILE_CONCURRENCY) || 8));
    const queue = urls[Symbol.iterator]();
    await Promise.all(Array.from({ length: width }, async () => {
      for (;;) {
        const next = queue.next();
        if (next.done) return;
        /* A decode failure on one cycle is one lost cycle, not a lost answer. */
        try { await foldFile(next.value); }
        catch (e) {
          if (e.fatal) throw e;
          const unsupported = /data template (\d+) not supported/.exec(e.message);
          if (unsupported)
            decodeReason = `packed with GRIB2 data template 5.${unsupported[1]}, which this reader cannot unpack`;
          if (e.decodeReason) decodeReason = e.message;
          miss(next.value);
        }
        tick?.();
      }
    }));

    if (acc === null)
      throw new Error(decodeReason ?? (
        `nothing could be read: ${stats.filesMissing} of ${urls.length} files ` +
        `were missing or held no matching message`));

    stats.valuesNeeded = stats.chunksTouched / (query.derived?.from.length ?? 1)
      * shape[0] * shape[1];
    stats.readAmplification = stats.valuesNeeded === 0
      ? 0 : stats.valuesDecoded / stats.valuesNeeded;
    if (fetchImpl.stats) Object.assign(stats, fetchImpl.stats);

    const common = {
      shape: perCell ? shape : [1],
      lats, lons, stats, units, maskDropped: !!acc?.sel?.maskDropped,
      /* Grid cells inside the region; see grib2-worker.mjs. */
      regionCells: acc?.sel?.selectedCells ?? null,
      method: 'exact', exact: true, timeStepSeconds: null,
    };
    /* A resampled read answers with one value per whole day, the same shape the
       Zarr reader returns, so a climatology does not care which format served
       it. */
    if (resample) return {
      ...common,
      acc: null, values: null,
      ...(query.event && perCell ? { days: Array.from(days.starts),
        cellDays: finishCellDays(acc.a, resample.q),
        cells: shape[0] * shape[1], mask: acc.sel.mask ?? null } : {}),
      series: {
        starts: Array.from(days.starts),
        values: Array.from(finishBuckets(acc.a, resample.q)),
      },
    };

    /* The same contract as the Zarr reader in ../reduce.mjs: raw means an
       unfinished accumulator, for a caller that will merge several of them. The
       two readers must agree about this or a stitched window could not mix
       formats, which is exactly what a window spanning AORC and HRRR does. */
    return query.raw
      ? { ...common, acc: acc.a, values: null }
      : { ...common, values: finish(acc.a, query.reduce.q) };
  },
};
