// lib/sources/netcdf4-file.mjs
//
// NetCDF4 / HDF5 files, as a source adapter.
//
// This is zarr-prefix.mjs's logic over openHdf5Store (./hdf5-store.mjs), plus a
// loop over files. HydroSlice maps a variable's chunks; the store serves them
// through the Zarr interface; reduceWithStore folds them. Nothing here decodes
// a value or selects a cell.
//
// THE SHAPE: ONE FILE IS ONE DAY. NLDAS-3 files 24 hourly steps per file, one
// file per day, so a window spanning days is many files folded through one
// accumulator -- the GRIB2 and COG shape, not the Zarr one. Each file is asked
// only for its own day: handing a two-day window to a file that holds one day
// would select that day's 24 hours and silently drop the rest of the request.
//
// WHOLE-FILE READS ARE REFUSED, not merely avoided. A file is 12.7 GB. The
// store's fetch throws on any GET without a Range header (see hdf5-store.mjs),
// so there is no path from here to a whole-file download.
//
// A TREND ACROSS FILES IS VALID. Like the yearly Zarr path, this adapter reads
// every file and folds absolute time (decimal years, from each file's own
// timestamps), so merging the per-day sums is the same fit as one pass.

import { openHdf5Store } from './hdf5-store.mjs';
import { zarrPrefix } from './zarr-prefix.mjs';
import { reduceWithStore, narrowQueryTime } from '../reduce.mjs';
import { selectChunks, wholeGridBytes, rangeEfficiency } from '../chunkstats.mjs';
import { makeAcc, mergeAcc, finish, countOf } from '../fold.mjs';
import { allFamiliesFor, dateOfUrl, fileCountForCost } from '../source-templates.mjs';
import { reuseFetch, subtractReused } from '../reuse.mjs';

const URL_SCHEMES = /^(https?|s3|gs):\/\//i;
const NC_EXT = /\.(nc|nc3|nc4|h5|hdf5)$/i;
const DAY_MS = 86400000;

/** The day a URL names, from whichever family's template it fits; null if none. */
function dayOfUrl(url, query) {
  for (const f of allFamiliesFor(query)) {
    const d = dateOfUrl(f, url);
    if (d) return d;
  }
  return null;
}

/** The query narrowed to one file's day, or null when that day is outside the window. */
function narrowToDay(query, day) {
  if (!day) return query;
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const end = String(query.time.end).includes('T')
    ? Date.parse(query.time.end)
    : Date.parse(`${String(query.time.end).slice(0, 10)}T23:59:59.999Z`);
  const s = Math.max(Date.parse(query.time.start), dayStart);
  const e = Math.min(end, dayStart + DAY_MS - 1);
  if (!(s <= e)) return null;
  return narrowQueryTime(query, { start: new Date(s).toISOString(), end: new Date(e).toISOString() });
}

const SCALED = ['chunksTouched', 'requests', 'bytesDecoded', 'bytesCompressed',
  'valuesDecoded', 'valuesNeeded'];

export const netcdf4File = {
  id: 'netcdf4-file',

  /** An http(s)/s3/gs URL ending .nc, .nc4, .h5 or .hdf5. Local paths and bytes are not claimed. */
  match(source) {
    if (typeof source !== 'string' || !URL_SCHEMES.test(source)) return false;
    return NC_EXT.test(source.split('?')[0].replace(/\/+$/, ''));
  },

  /** No network until the store's meta is asked for. */
  async probe(source, opts = {}) {
    const deps = {
      fetchImpl: opts.fetchImpl, openChunkMapImpl: opts.openChunkMapImpl, decodeImpl: opts.decodeImpl,
    };
    return { format: 'netcdf4', kind: 'url', url: source, store: openHdf5Store(source, deps), deps };
  },

  /**
   * Can the first file map the variable? Every file in a family has the same
   * layout, so one answers for all; a day that turns out to be missing is
   * counted at read time, not refused here.
   */
  async covers(probe, query) {
    if (!query.variable) return { ok: true };
    try {
      await probe.store.meta(query.variable);
      /* A derived read opens both components, and a file missing the second is
         no use for it. */
      if (query.derived)
        for (const v of query.derived.from) await probe.store.meta(v);
      return { ok: true };
    } catch (e) {
      return { ok: false, why: e.message };
    }
  },

  /** zarr-prefix's geometry, on the first file's store: same axes, same ranges, same chunk grid. */
  async geometryOf(probe, query) {
    return zarrPrefix.geometryOf(probe, query);
  },

  /**
   * What a selection costs.
   *
   * The chunk counts come from zarr-prefix over the FIRST file; the compressed
   * bytes come from that file's real ref sizes rather than from a compression
   * ratio, because NLDAS-3 chunks run 0.5 MB to 6.4 MB depending on the
   * variable and the weather. Then everything is scaled by the number of files.
   * That scaling is an estimate and says so: the first file's hours in the
   * window can differ from the others' (a window that starts at noon).
   */
  async costOf(probe, query) {
    const { files, scaledFromWindow } = fileCountForCost(query, 'netcdf4');
    /* The first file only, as said above: zarr-prefix now splits a list of
       URLs into yearly stores, which a file-per-day family is not. */
    const base = await zarrPrefix.costOf(probe, { ...query, urls: query.urls?.slice(0, 1), reuse: null });
    const geom = await zarrPrefix.geometryOf(probe, query);
    const stats = { ...base.stats };

    if (geom) {
      const names = query.derived ? query.derived.from : [query.variable];
      let real = 0, ok = true;
      for (const name of names) {
        const info = await probe.store.meta(name);
        try {
          const { keys } = selectChunks(info, geom.ranges, { keys: true });
          for (const k of keys) real += probe.store.chunkSize(info, k.split(',').map(Number));
        } catch { ok = false; break; }   /* too many keys to list: keep the estimate */
      }
      if (ok) {
        stats.bytesCompressed = real;
        stats.bytesCompressedIsEstimate = false;
        const info = await probe.store.meta(query.variable);
        stats.efficiency = rangeEfficiency({
          bytesSelected: real,
          bytesWhole: wholeGridBytes(info, geom.ranges, { timeAxis: geom.timeAxis }) * names.length,
          blockSaving: null,
        });
      }
    }

    if (files > 1) {
      for (const k of SCALED) stats[k] *= files;
      stats.bytesCompressedIsEstimate = true;
      if (stats.efficiency) {
        stats.efficiency = { ...stats.efficiency,
          bytesToFetch: stats.efficiency.bytesToFetch * files,
          bytesWhole: stats.efficiency.bytesWhole * files, isEstimate: true };
      }
    }
    stats.files = files;
    if (scaledFromWindow) stats.scaledFromWindow = true;
    subtractReused(stats, query.reuse, query);
    return { stats, selected: [] };
  },

  /**
   * Fold a window, file by file.
   *
   * One unreadable file is one lost day, not a lost answer -- the same trade
   * tiff-file.mjs and grib2-file.mjs make. Only a failure that belongs to the
   * FILE (a missing object, a layout that will not map) is counted that way; a
   * query the reader itself refuses (an unsupported reduction, a percentile too
   * big for memory) is the question's problem and propagates.
   */
  async reduce(probe, query) {
    const fetchImpl = probe.reuseFetch ?? (query.reuse ? reuseFetch(query.reuse) : null);
    if (query.reuse) probe.deps = { ...probe.deps, fetchImpl };
    const urls = query.urls?.length ? query.urls : [probe.url];
    const op = query.reduce?.op;
    if (query.collect && urls.length > 1)
      throw new Error('collecting values across several NetCDF4 files is not supported');

    const stats = {
      chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesNeeded: 0,
      valuesDecoded: 0, readAmplification: 0, bytesCompressed: 0,
      bytesCompressedIsEstimate: false, decodeThreads: 0, bands: 1,
      filesRead: 0, filesMissing: 0,
    };
    const failures = [];
    let acc = null, first = null, folded = 0;
    const series = { starts: [], values: [] };
    const resample = !!query.resample;
    const eventDays = [], eventRows = [];

    for (const url of urls) {
      const day = dayOfUrl(url, query);
      const q = narrowToDay(query, day);
      if (!q) continue;                       /* a day outside the window */

      const store = url === probe.url ? probe.store : openHdf5Store(url, probe.deps ?? {});
      let r;
      try { r = await reduceWithStore(store, { ...q, raw: true }); }
      catch (e) {
        if (!e || !e.fileFailure) throw e;
        stats.filesMissing++; failures.push(String(e.message)); continue;
      }

      stats.filesRead++;
      for (const k of ['chunksTouched', 'requests', 'bytesDecoded', 'bytesCompressed', 'valuesDecoded', 'valuesNeeded'])
        stats[k] += r.stats[k];
      if (!first || (first.lats.length === 0 && r.lats.length > 0)) first = r;
      if (resample) {
        series.starts.push(...r.series.starts);
        series.values.push(...r.series.values);
        if (query.event) {
          eventDays.push(...r.days);
          eventRows.push(...r.cellDays);
        }
        continue;
      }
      folded += r.folded ?? 0;
      /* A file whose day selects no cell has nothing to add, and its
         accumulator is a different size from the real ones. */
      if (r.lats.length === 0) continue;
      if (acc === null) acc = r.acc; else mergeAcc(acc, r.acc);
    }

    if (first === null)
      throw new Error(
        `nothing could be read: ${stats.filesMissing} of ${urls.length} files ` +
        `were missing or could not be mapped` +
        (failures.length ? `. First reason: ${failures[0]}` : ''));

    stats.readAmplification = stats.valuesNeeded === 0 ? 0 : stats.valuesDecoded / stats.valuesNeeded;
    if (fetchImpl?.stats) Object.assign(stats, fetchImpl.stats);

    const common = {
      shape: first.shape, lats: first.lats, lons: first.lons, stats,
      /* The cells the region keeps; an area answer's accumulator holds one. */
      regionCells: first.regionCells ?? null,
      units: first.units, method: 'exact', exact: true,
      timeStepSeconds: first.timeStepSeconds, maskDropped: first.maskDropped,
      filesRead: stats.filesRead, failures,
    };

    if (resample) return { ...common, acc: null, values: null, series,
      ...(query.event ? { days: eventDays, cellDays: Float32Array.from(eventRows),
        cells: first.cells, mask: first.mask ?? null } : {}) };

    /* A fold that counted nothing is a failure, not a measurement: finish()
       would turn it into NaN, and an all-fill day read as a number is the worst
       answer this project can give. */
    if (acc === null || !countOf(acc))
      throw new Error(
        `no finite values in ${stats.filesRead} file(s): every cell read back ` +
        `as fill or outside the box`);

    return query.raw
      ? { ...common, acc, folded, values: null }
      : { ...common, folded, values: finish(acc, query.reduce.q) };
  },
};
