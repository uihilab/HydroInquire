// lib/sources/grib2-worker.mjs
//
// One decode thread. Fetches a GRIB2 message, decodes it, folds it into a
// private accumulator, and asks for the next URL.
//
// Why a thread at all: the decode is wasm and it is the whole wall clock.
// Measured on an M3 Pro, one HRRR message (1.9M cells) costs 161 ms in
// extractNative against 355 ms of I/O -- but the I/O already overlaps across
// the async pool, so what is left serialized is 161 ms x however many cycles
// the window holds. A month of hourly HRRR is 744 of them: 123 s of pure
// single-threaded decode against 113 s actually measured end to end. There is
// nothing else to win in that number except more cores.
//
// Only the accumulator crosses back. A decoded message is 7.6 MB and there are
// hundreds of them; the partial result is a few hundred bytes, so the fold has
// to happen here rather than on the main thread.

import { parentPort, workerData } from 'node:worker_threads';
import { fetchIdx, costFromIndex, selectInputs, sameDecodedGrid,
  sharedMessageReason } from './grib2-index.mjs';
import { DERIVED } from '../derived.mjs';
import { makeAcc, makeBucketAcc } from '../fold.mjs';
import { assertEventCellDays } from '../buckets.mjs';
/* The same selection the inline reader uses, imported rather than copied: it
   used to be a second copy of rangeOn here, and a threaded answer that selects
   different cells from a serial one is a silent wrong number. */
import { selectCells, foldSelected } from './grid-select.mjs';
/* A cycle is a day: the same bucketing the inline reader uses, imported rather
   than repeated, for the same reason the selection is. */
import { cycleStartMs, dayOrdinals } from '../buckets.mjs';
import { reuseFetch } from '../reuse.mjs';
import { transcodeJpeg2000 } from './grib2-jpeg2000.mjs';

const { query } = workerData;
const fetchImpl = workerData.reuse ? reuseFetch(workerData.reuse) : globalThis.fetch;

const perCell = !(query.reduce.over ?? []).includes('lat');
const op = query.reduce.op;
const resample = query.resample ?? null;
const days = resample ? dayOrdinals(query.time) : null;

const stats = {
  chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesDecoded: 0,
  bytesCompressed: 0, filesRead: 0, filesMissing: 0, missing: [],
};
let acc = null, lats = [], lons = [], units = null, nx = 0, grid = null;
/* Carried back with the accumulator: on a curvilinear grid the coordinate
   arrays are one per cell, so the caller cannot derive the shape from them. */
let shape = [0, 0];

const { HydroSlice } = await import('hydroslice');

/* One transient network error must not lose the file, same as the inline
   reader: a couple of retries with a short backoff, then it is counted. */
const attempt = async (fn, tries = 3) => {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (i >= tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
};

const miss = (url) => { stats.filesMissing++; stats.missing.push(url); };

async function foldFile(url) {
  let messages = null;
  try { messages = await attempt(() => fetchIdx(url, { fetchImpl })); } catch { messages = null; }
  if (!messages || messages.length === 0) { miss(url); return; }

  const paired = query.derived ? selectInputs(messages, { from: query.derived.from,
    levels: query.derived.levels, time: query.singleFile ? query.time : undefined }) : null;
  const selected = query.derived ? [] : costFromIndex(messages, {
    variable: query.variable, level: query.level, time: query.singleFile ? query.time : undefined,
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
    if (acc === null) {
      nx = a.nx;
      units = query.derived ? DERIVED[query.derived.id].units : a.units || null;
      const sel = selectCells(a, query.bbox, query.geometry,
        { overlap: query.cover === 'overlap' });
      if (!sel) return;
      grid = { nx: a.nx, ny: a.ny, itemsize: 4 };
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
}

/* One file at a time, asking for the next when this one is folded. The pool
   drives the queue -- see ./pool.mjs for why it is shared rather than a fixed
   share per worker. */
parentPort.on('message', async (msg) => {
  if (msg.item !== undefined) {
    try { await foldFile(msg.item); }
    catch (e) {
      if (e.fatal || /cell-day cap/.test(e.message)) throw e;
      if (e.decodeReason) stats.decodeReason = e.message;
      miss(msg.item);
    }
    parentPort.postMessage({ ready: true });
    return;
  }
  if (msg.finish) {
    parentPort.postMessage({
      done: true, acc: acc ? acc.a : null,
      stats: { ...stats, ...fetchImpl.stats }, lats, lons, units, grid,
      shape,
      /* A plain accumulator carries `n`; a bucketed one carries `cells`, since
         its `n` is per bucket. */
      cells: acc ? (acc.a.n ?? acc.a.cells) : 0,
      /* Grid cells inside the region, which `cells` is not for an area answer:
         that folds them into one, so it said "1 cell" for Phoenix. */
      regionCells: acc ? acc.sel.selectedCells : 0,
      mask: acc ? acc.sel.mask ?? null : null,
      maskDropped: !!acc?.sel?.maskDropped,
    });
  }
});

parentPort.postMessage({ ready: true });
