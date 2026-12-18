// lib/sources/zarr-prefix.mjs
//
// Zarr v2, as a source adapter.
//
// A Zarr store is a prefix, not a file: every chunk is a separate object, so
// there is nothing to issue a byte range against. Selecting a small window means
// resolving it to a handful of chunk keys and fetching those objects whole,
// which is what HydroSlice's reader already does. This file is the seam, not a
// rewrite -- it opens the store and hands it to the reader.

import '../env.mjs';
import { openStore, decodeTime } from 'hydroslice';
import { reduceWithStore, narrowQueryTime, rangeOnCoord, rangeOnTime, axisOrder } from '../reduce.mjs';
import { selectChunks, chunkSpans, axisChunkList, savingVsWholeChunk,
  wholeGridBytes, rangeEfficiency, itemsize, DEFAULT_COMPRESSION_RATIO } from '../chunkstats.mjs';
import { rowAxisFor } from 'hydroslice';
import { reuseFetch, subtractReused } from '../reuse.mjs';
import { SOURCE_FAMILIES, fillTemplate } from '../source-templates.mjs';
import { finish } from '../fold.mjs';
import { memoryCapBytes } from '../limits.mjs';

const URL_SCHEMES = /^(https?|s3|gs):\/\//i;

/* AORC's 2015-06-01..2017-08-31 Phoenix mean came back 305.946 K,
   exactly its 2015-only mean rather than including 2017's 307.494 K.
   Derive each yearly boundary from the family template and keep the same
   sub-windows for both cost and read, so neither can silently stop at the
   first store again. */
function yearlyWindows(query) {
  if ((query.urls?.length ?? 0) <= 1) return null;
  const family = SOURCE_FAMILIES.find((f) => f.id === query.family);
  if (!family || !/\{YYYY\}/.test(family.url) || /\{YYYYMM/.test(family.url))
    throw new Error('multiple Zarr stores need a per-year source family');
  const urls = new Set(query.urls);
  const parts = [];
  const firstYear = Number(String(query.time.start).slice(0, 4));
  const lastYear = Number(String(query.time.end).slice(0, 4));
  const months = query.months?.length ? new Set(query.months) : null;
  for (let year = firstYear; year <= lastYear; year++) {
    const url = fillTemplate(family, { date: `${year}-01-01`, hour: 0 });
    if (!urls.has(url)) continue;
    if (!months) {
      parts.push({ url, time: {
        start: year === firstYear ? query.time.start : `${year}-01-01`,
        end: year === lastYear ? query.time.end : `${year}-12-31`,
      } });
      continue;
    }
    let previousMonth = 0;
    for (let month = 1; month <= 12; month++) {
      if (!months.has(month)) continue;
      const mm = String(month).padStart(2, '0');
      const start = `${year}-${mm}-01`;
      const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
      const lo = start <= query.time.start.slice(0, 10) ? query.time.start : start;
      const hi = end >= query.time.end.slice(0, 10) ? query.time.end : end;
      if (lo.slice(0, 10) > hi.slice(0, 10)) continue;
      const previous = parts.at(-1);
      if (previous?.url === url && previousMonth === month - 1)
        previous.time.end = hi;
      else parts.push({ url, time: { start: lo, end: hi } });
      previousMonth = month;
    }
  }
  const expectedUrls = new Set(Array.from({ length: lastYear - firstYear + 1 }, (_, i) =>
    fillTemplate(family, { date: `${firstYear + i}-01-01`, hour: 0 })));
  if ([...urls].some((url) => !expectedUrls.has(url)))
    throw new Error('yearly Zarr URLs do not match the requested source and window');
  if (parts.length === 0)
    throw new Error('no selected months fall within the requested window');
  return parts;
}

/* HydroSlice exposes chunk(info, indices), but no URL/key method. Rebuild the
   key from its normalized metadata, including the v3 chunk key prefix. */
function chunkUrl(store, variable, meta, indices) {
  const v3 = meta.zarr_format === 3;
  const separator = meta.dimension_separator
    ?? meta.chunk_key_encoding?.configuration?.separator ?? (v3 ? '/' : '.');
  const prefix = meta._chunkKeyPrefix ?? (v3 && meta.chunk_key_encoding?.name !== 'v2' ? 'c' : '');
  const key = prefix ? `${prefix}${separator}${indices.join(separator)}`
    : indices.join(separator);
  return `${store.url.replace(/\/+$/, '')}/${variable}/${key}`;
}

async function sampledRatio(store, variable, meta, ranges, fetchImpl) {
  const { spans } = chunkSpans(meta, ranges);
  const axes = spans.map(axisChunkList);
  const count = axes.reduce((n, axis) => n * axis.length, 1);
  if (!count) return null;
  const positions = [...new Set([0, 1, 2, 3].map((i) =>
    Math.round(i * (count - 1) / 3)))];
  const decoded = meta.chunks.reduce((n, size) => n * size, itemsize(meta.dtype));
  let largest = 0;
  for (const position of positions) {
    let ordinal = position;
    const indices = new Array(axes.length);
    for (let axis = axes.length - 1; axis >= 0; axis--) {
      indices[axis] = axes[axis][ordinal % axes[axis].length];
      ordinal = Math.floor(ordinal / axes[axis].length);
    }
    const url = chunkUrl(store, variable, meta, indices);
    const response = await fetchImpl(url, { headers: { Range: 'bytes=0-0' } });
    if (response.status === 404) continue;
    if (!response.ok) throw new Error('chunk size request failed');
    const range = /^bytes\s+0-0\/(\d+)$/i.exec(response.headers.get('Content-Range') ?? '');
    await response.body?.cancel();
    let size = range ? Number(range[1]) : null;
    if (size === null) {
      const head = await fetchImpl(url, { method: 'HEAD' });
      if (head.status === 404) size = 0;
      else if (head.ok && head.headers.has('Content-Length'))
        size = Number(head.headers.get('Content-Length'));
    }
    if (!Number.isFinite(size) || size < 0) throw new Error('chunk size unavailable');
    largest = Math.max(largest, size);
  }
  return { ratio: Math.max(1, Math.min(1000, largest ? decoded / largest : 1000)),
    samples: positions.length };
}

/* Extensions that name a file this adapter cannot read. A Zarr store is a
   prefix and usually has no extension at all, so the test is negative: claim
   anything that is not obviously somebody else's format. Matching on scheme
   alone made this adapter claim every URL, including GRIB2 files, and then fail
   with a Zarr-specific error that told the user nothing. */
const NOT_ZARR = /\.(gri?b2?|nc|nc4|hdf5?|h5|parquet|tif|tiff|json|csv)$/i;

export const zarrPrefix = {
  id: 'zarr-prefix',

  /** Raw zip bytes, or a URL in a scheme the store backend understands. */
  match(source) {
    if (source instanceof Uint8Array) return true;
    if (typeof source !== 'string' || !URL_SCHEMES.test(source)) return false;
    const path = source.split('?')[0].replace(/\/+$/, '');
    return !NOT_ZARR.test(path);
  },

  /**
   * Open the store and report what kind it is. Cheap: the backend does not
   * fetch anything until a variable is asked for.
   */
  async probe(source, opts = {}) {
    const store = openStore(source, opts);
    const threadedReuse = !!opts.threadedReuse && typeof source === 'string';
    if (threadedReuse) store.url = source;
    return { format: 'zarr-v2', kind: store.kind, store, fetchImpl: opts.fetchImpl,
      threadedReuse };
  },

  /**
   * Ask the store for the variable's metadata. One request, and the store
   * caches it, so a probe that passes here costs the reader nothing later.
   */
  async covers(probe, query) {
    /* A trend merges because each store folds absolute decimal years. */
    if (!query.variable) return { ok: true };
    try {
      await probe.store.meta(query.variable);
      return { ok: true };
    } catch (e) {
      return { ok: false, why: e.message };
    }
  },

  /**
   * What a selection costs, from the store's own metadata.
   *
   * Asynchronous because a Zarr store publishes its shape in `.zarray` and its
   * coordinates as arrays, so the ranges cannot be resolved without reading
   * them -- unlike a GRIB2 index, which declares everything in one file. The
   * reads are small and the store caches them, so the reduction that follows
   * pays nothing for this.
   */
  async geometryOf(probe, query) {
    const store = probe.store;
    const info = await store.meta(query.variable);
    const dims = info.attrs._ARRAY_DIMENSIONS ?? ['time', 'lat', 'lon'];
    const [tDim, yDim, xDim] = axisOrder(dims);

    /* By NAME, not by position. Destructuring dims.map() in dim order and then
       using the results as [t, lat, lon] resolved the latitude range against a
       longitude array on every coarse ARCO-ERA5 store -- all of which write
       [time, longitude, latitude]. reduceWithStore resolves its axes the same
       way, and the two must agree or the card prices a read the fold will not
       perform. */
    const [tc, yc, xc] = await Promise.all(
      [tDim, yDim, xDim].map((d) => store.coord(d)));

    const times = decodeTime(tc.values, tc.attrs);
    const wrap360 = Array.prototype.some.call(xc.values, (v) => v > 180);
    const [minLon, minLat, maxLon, maxLat] = query.bbox;

    /* Keep the step the reader uses, or the card prices chunks a time rung
       never fetches and makes that cheaper rung look unchanged. */
    const tR = rangeOnTime(times, query.time.start, query.time.end,
      query.time.step ?? 1);
    const yR = rangeOnCoord(yc.values, minLat, maxLat, false);
    const xR = rangeOnCoord(xc.values, minLon, maxLon, wrap360);
    if (!tR || !yR || !xR) return null;

    /* Ranges in STORE axis order, because selectChunks walks meta.shape. */
    const ranges = [];
    ranges[dims.indexOf(tDim)] = tR;
    ranges[dims.indexOf(yDim)] = yR;
    ranges[dims.indexOf(xDim)] = xR;

    const axes = { t: dims.indexOf(tDim), y: dims.indexOf(yDim),
      x: dims.indexOf(xDim) };
    const stats = selectChunks(info, ranges).stats;
    /* Both arrays share the chunk grid (lib/derived.mjs), so the component
       count says how many arrays this read opens. */
    const components = query.derived ? query.derived.from.length : 1;
    return { meta: info, ranges, components, timeAxis: axes.t,
      hoursPerStep: times.length > 1 ? (times[1] - times[0]) / 3600000 : 1,
      bytesPerChunk: stats.chunksTouched > 0
        ? stats.bytesCompressed / stats.chunksTouched : 0,
      axes };
  },

  async costOf(probe, query) {
    const parts = yearlyWindows(query);
    if (parts) {
      const { addStats } = await import('../stitch.mjs');
      let stats = null;
      const perStore = [];
      for (const part of parts) {
        const store = part.url === probe.store.url ? probe.store
          : openStore(part.url, { fetchImpl: query.fetchImpl ?? probe.fetchImpl ?? probe.reuseFetch });
        const q = narrowQueryTime({ ...query, urls: [part.url],
          fetchImpl: query.fetchImpl ?? probe.fetchImpl }, part.time);
        const cost = await this.costOf({ ...probe, store }, q);
        perStore.push({ store: part.url, year: Number(part.time.start.slice(0, 4)), stats: cost.stats });
        stats = stats ? addStats(stats, cost.stats) : { ...cost.stats };
      }
      const whole = perStore.reduce((n, p) => n + (p.stats.efficiency?.bytesWhole ?? 0), 0);
      const fetch = perStore.reduce((n, p) => n + (p.stats.efficiency?.bytesToFetch ?? 0), 0);
      if (whole) stats.efficiency = { bytesWhole: whole, bytesToFetch: fetch,
        saved: 1 - fetch / whole,
        isEstimate: perStore.some((p) => p.stats.efficiency?.isEstimate) };
      stats.ratioSampled = perStore.reduce((n, p) => n + (p.stats.ratioSampled ?? 0), 0);
      return { stats, stores: new Set(parts.map((part) => part.url)).size,
        perStore, selected: [] };
    }
    const geom = await this.geometryOf(probe, query);
    if (!geom) {
      const stats = selectChunks(await probe.store.meta(query.variable),
        [null, null, null]).stats;
      stats.ratioSampled = 0;
      return { stats, selected: [] };
    }
    const { meta: info, ranges, timeAxis, axes, components } = geom;
    const store = probe.store;
    let ratio = info.compressionRatio || DEFAULT_COMPRESSION_RATIO;
    let ratioSampled = 0;
    if (process.env.HYDROINQUIRE_COST_SAMPLE !== '0' && store.kind === 'url' && store.url) {
      const fetchImpl = probe.reuseFetch ?? (query.reuse
        ? reuseFetch(query.reuse, query.fetchImpl ?? globalThis.fetch)
        : query.fetchImpl ?? globalThis.fetch);
      const fetchStatsBefore = fetchImpl.stats ? { ...fetchImpl.stats } : null;
      try {
        const sample = await sampledRatio(store, query.variable, info, ranges, fetchImpl);
        if (sample) { ratio = sample.ratio; ratioSampled = sample.samples; }
      } catch { /* Preserve the metadata estimate when size probes cannot answer. */ }
      finally {
        if (fetchStatsBefore) Object.assign(fetchImpl.stats, fetchStatsBefore);
      }
    }
    const costMeta = ratioSampled ? { ...info, compressionRatio: ratio } : info;
    const stats = selectChunks(costMeta, ranges).stats;
    stats.compressionRatio = ratio;
    stats.ratioSampled = ratioSampled;
    /* One 1040-byte range request buys a MEASURED blocksize. This route
       already opens the store and reads three coordinate arrays, so the cost
       is in keeping; /api/prepare is the route that must stay arithmetic, and
       it does not come through here. Asked only when the layout could matter,
       so a store this cannot help pays nothing. */
    if (rowAxisFor({ chunks: info.chunks, axes }) !== null
      && typeof store.blockLayout === 'function') {
      const { spans } = chunkSpans(info, ranges);
      const idx = spans.map((span) => axisChunkList(span)[0]);
      const layout = await store.blockLayout(info, idx);
      if (layout) {
        const saving = savingVsWholeChunk({ meta: costMeta, ranges,
          blocksize: layout.blocksize, axes });
        /* savingVsWholeChunk already marks it an estimate: it is read from one
           chunk's layout before any chunk is fetched. */
        if (saving) stats.blockSaving = saving;
      }
    }
    if (components > 1) {
      stats.chunksTouched *= components;
      stats.requests *= components;
      stats.bytesDecoded *= components;
      stats.bytesCompressed *= components;
      stats.valuesDecoded *= components;
      /* valuesNeeded stays one value per selected cell; decoding both arrays
         raises amplification while the question's selection stays fixed. */
    }
    /* What the card leads with: what we will actually fetch against what the
       whole grid would cost over the same timesteps. Block reads count toward
       it, because they are the only reason ERA5 saves anything at all -- its
       chunks span the globe, so byte ranges alone save nothing here. */
    stats.efficiency = rangeEfficiency({
      bytesSelected: stats.bytesCompressed,
      bytesWhole: wholeGridBytes(costMeta, ranges, { timeAxis }) * components,
      blockSaving: stats.blockSaving ?? null,
    });
    subtractReused(stats, query.reuse, query);
    return { stats, selected: [] };
  },

  /** Fold a selection. The reader is unchanged; this only supplies the store. */
  async reduce(probe, query) {
    const parts = yearlyWindows(query);
    if (parts) {
      const { runSegments } = await import('../stitch.mjs');
      const fetchImpl = query.fetchImpl ?? probe.fetchImpl ?? probe.reuseFetch;
      let first = null;
      const collectedParts = [];
      const segments = parts.map((part) => ({ family: null, title: query.family,
        urls: [part.url], time: part.time }));
      const result = await runSegments({ effort: 'store', segments,
        gaps: [], clamped: null, notes: [] }, { ...query, raw: true }, {
        families: [], strict: true,
        reduceImpl: async (segment) => {
          const url = segment.urls[0];
          const store = url === probe.store.url ? probe.store : openStore(url, { fetchImpl });
          const q = narrowQueryTime({ ...query, urls: [url], raw: true }, segment.time);
          const r = await reduceWithStore(store, q);
          first ??= r;
          if (r.collected) collectedParts.push(r.collected);
          return r;
        },
      });
      const collected = query.collect ? (() => {
        const count = collectedParts.reduce((n, part) => n + part.values.length, 0);
        if (count * 8 > memoryCapBytes())
          throw new Error('collect across yearly stores exceeds the memory ceiling');
        const values = new Float64Array(count), hours = new Int32Array(count);
        let offset = 0;
        for (const part of collectedParts) {
          values.set(part.values, offset);
          hours.set(part.hours, offset);
          offset += part.values.length;
        }
        return { values, hours };
      })() : undefined;
      if (query.resample) return { ...result, ...(collected ? { collected } : {}) };
      const { acc, ...merged } = result;
      const { acc: _firstAcc, ...firstFields } = first;
      const folded = Array.from(acc.count).reduce((n, count) => n + count, 0);
      return { ...firstFields, ...merged, folded,
        regionCells: first.regionCells,
        ...(collected ? { collected } : {}),
        ...(query.raw ? { acc } : { values: finish(acc, query.reduce.q) }) };
    }
    const fetchImpl = probe.reuseFetch ?? (query.reuse ? reuseFetch(query.reuse) : null);
    const store = query.reuse && probe.store.url
      ? openStore(probe.store.url, { fetchImpl }) : probe.store;
    if (probe.threadedReuse) store.url = probe.store.url;
    return reduceWithStore(store, { ...query, reuseFetch: fetchImpl });
  },
};
