// lib/sources/hdf5-store.mjs
//
// One NetCDF4/HDF5 file, served through the Zarr store interface.
//
// reduceWithStore (lib/reduce.mjs) folds a selection chunk by chunk and knows
// nothing about Zarr beyond four calls: meta(name), coord(dim), chunk(info, idx)
// and chunkSize(info, idx). HydroSlice's openChunkMap hands out exactly what those
// need for an HDF5 variable -- where every chunk lives, how big it is, and how
// to decode it -- so a NetCDF4 file can be read by everything that already
// reads Zarr: the fold, the polygon mask, resampling, derived wind, the stats
// and the cost card, with no second reducer to drift from the first.
//
// WHY THERE IS A GUARD. NLDAS-3 is one 12.7 GB file per day. A reader that
// cannot find what it wants gives up by downloading the file -- the toolkit's
// extractGrid did exactly that when a variable's header lay past the first
// 16 MB. openChunkMap never needs an un-ranged GET, so this store refuses to
// make one for remote files. A contiguous variable in an owned local upload
// is the exception: it has no chunk map and can safely be extracted whole.
//
// `store.url` is deliberately left unset. reduceWithStore threads a store only
// when a worker can reopen it from an address, and a worker would reopen it
// as Zarr -- see the note about `store.url` in lib/reduce.mjs.

import { openChunkMap, decodeChunkBytes, extract } from 'hydroslice';

/* The toolkit's dtype descriptor is a typed-array constructor and a byte order;
   chunkstats and the fold want a numpy-style string. */
const NUMPY = {
  Float32Array: 'f4', Float64Array: 'f8', Int8Array: 'i1', Uint8Array: 'u1',
  Int16Array: 'i2', Uint16Array: 'u2', Int32Array: 'i4', Uint32Array: 'u4',
  BigInt64Array: 'i8', BigUint64Array: 'u8',
};

export function zarrDtype(di) {
  const kind = NUMPY[di?.TA?.name];
  if (!kind) throw new Error(`unsupported HDF5 element type: ${di?.TA?.name ?? di}`);
  const order = di.bytes === 1 ? '|' : (di.littleEndian === false ? '>' : '<');
  return order + kind;
}

/** Does this request carry a Range header, whichever way it was written? */
function hasRange(input, init) {
  try {
    if (new Headers(init?.headers ?? {}).has('range')) return true;
    return !!(input && typeof input === 'object' && input.headers
      && new Headers(input.headers).has('range'));
  } catch { return false; }
}

/**
 * A fetch that refuses to download a whole file.
 *
 * Only a GET is refused. A HEAD moves no body, and it is how a size is learned.
 */
export function guardRanged(fetchImpl) {
  return async function guarded(input, init) {
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && !hasRange(input, init))
      throw new Error(
        `refusing an un-ranged GET of ${typeof input === 'string' ? input : input?.url ?? input}: ` +
        `NetCDF4 files here run to gigabytes, and every read must carry a Range header`);
    return fetchImpl(input, init);
  };
}

/** A failure that belongs to this FILE (missing, unmappable), so the adapter can count a lost day. */
function fileFailure(message) {
  const e = new Error(message);
  e.fileFailure = true;
  return e;
}

function uploadedLoopback(url) {
  try {
    const u = new URL(url);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
      && /^\/uploads\/[^/]+\//.test(u.pathname);
  } catch { return false; }
}

/**
 * @param url
 * @param opts.fetchImpl         defaults to the global fetch; always wrapped by the guard
 * @param opts.openChunkMapImpl  defaults to the toolkit's openChunkMap
 * @param opts.decodeImpl        defaults to the toolkit's decodeChunkBytes
 */
export function openHdf5Store(url, opts = {}) {
  const raw = opts.fetchImpl ?? globalThis.fetch;
  const fetchImpl = guardRanged(raw);
  const open = opts.openChunkMapImpl ?? openChunkMap;
  const decode = opts.decodeImpl ?? decodeChunkBytes;

  /* The promise is cached, not the result: two components of a derived read ask
     for their maps at the same moment, and a second request for the same name
     must join the first rather than start another. */
  const maps = new Map();
  const infos = new Map();

  async function mapOf(name) {
    if (!maps.has(name)) {
      const p = (async () => {
        const diag = [];
        let map;
        try {
          if (!(/\.nc3(?:\?|$)/i.test(url) && uploadedLoopback(url)))
            map = await open(url, { variable: name, fetchImpl, diag });
          else diag.push({ reason: 'NetCDF3 has no HDF5 chunk map' });
        }
        catch (e) {
          const reason = String((e && e.message) || e);
          if (uploadedLoopback(url) && /not chunked/i.test(reason)) diag.push({ reason });
          else throw fileFailure(`"${name}" could not be mapped in ${url}: ${reason}`);
        }
        if (!map && uploadedLoopback(url) && diag.some((d) => /not chunked|NetCDF3/i.test(d.reason ?? ''))) {
          try {
            const response = await raw(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const bytes = new Uint8Array(await response.arrayBuffer());
            const extracted = await extract(bytes, { variable: name });
            const { nx, ny, nt } = extracted.grid;
            const cells = nx * ny;
            const rows = extracted.results;
            if (rows.length !== nt * cells) throw new Error('extracted grid has an unexpected size');
            map = {
              meta: {
                shape: [nt, ny, nx], chunkShape: [nt, ny, nx], rank: 3,
                dtype: { TA: Float32Array, bytes: 4, littleEndian: true },
                fillValue: null, filters: null, latAxis: 1, lonAxis: 2,
                lats: Float64Array.from({ length: ny }, (_, y) => rows[y * nx].lat),
                lons: Float64Array.from({ length: nx }, (_, x) => rows[x].lon),
                times: Array.from({ length: nt }, (_, t) => rows[t * cells].time),
                units: extracted.units,
              },
              refs: new Map([['0,0,0', { size: bytes.length }]]),
              wholeValues: Float32Array.from(rows, (row) => row.value),
            };
          } catch (e) {
            throw fileFailure(`"${name}" could not be read in ${url}: ${String((e && e.message) || e)}`);
          }
        }
        if (!map)
          throw fileFailure(`"${name}" could not be mapped in ${url}: ` +
            (diag.length ? diag.map((d) => d.reason).join('; ') : 'the toolkit could not parse its layout'));
        return map;
      })();
      maps.set(name, p);
      /* A failure is not remembered: the next ask may be a retry. */
      p.catch(() => { if (maps.get(name) === p) maps.delete(name); });
    }
    return maps.get(name);
  }

  /* openChunkMap keys its refs by the chunk's first ELEMENT on each axis --
     "0,0,900" for the second chunk along a 900-wide longitude axis -- not by
     chunk index (its type comment says only "coordinates joined with commas").
     Zarr, and everything above this store, speaks chunk indices, so the
     translation lives here and nowhere else. Measured on the live NLDAS-3
     file; looking up the index form found no ref at all, every chunk read as
     absent, and the answer was "no finite values". */
  const refOf = (info, idx) =>
    info._map.refs.get(idx.map((c, i) => c * info.chunks[i]).join(','));

  const store = {
    kind: 'hdf5',
    fetchImpl,

    async meta(name) {
      if (infos.has(name)) return infos.get(name);
      const p = (async () => {
        const map = await mapOf(name);
        const m = map.meta;
        const dims = Array.from({ length: m.rank }, (_, i) =>
          (i === m.latAxis ? 'lat' : i === m.lonAxis ? 'lon' : 'time'));
        /* The ratio the cost estimate falls back on, measured from this file's
           own refs rather than assumed: decoded chunk bytes over the mean
           compressed size. */
        const perChunk = m.chunkShape.reduce((a, b) => a * b, 1) * m.dtype.bytes;
        let total = 0;
        for (const r of map.refs.values()) total += r.size;
        const info = {
          name, shape: m.shape, chunks: m.chunkShape,
          dtype: zarrDtype(m.dtype), fillValue: m.fillValue ?? null,
          compressor: { id: 'hdf5' }, filters: null, order: 'C',
          /* Both spellings: zarrstore calls it `separator`, and chunkstats
             lists chunk keys from `dimension_separator`. The map's keys are
             comma-joined either way. */
          separator: ',', dimension_separator: ',',
          attrs: { _ARRAY_DIMENSIONS: dims, units: m.units ?? null },
          compressionRatio: total > 0 ? (map.refs.size * perChunk) / total : undefined,
          _map: map,
        };
        return info;
      })();
      infos.set(name, p);
      p.catch(() => { if (infos.get(name) === p) infos.delete(name); });
      return p;
    },

    /**
     * The axis arrays, from whichever variable has been mapped. Every variable
     * in one file shares them, and openChunkMap returns them with each map, so
     * this reads the first mapped variable rather than fetching again.
     */
    async coord(dim) {
      const first = [...maps.values()][0];
      if (!first) throw new Error(`coord("${dim}") needs a variable mapped first (call meta)`);
      const { meta } = await first;
      if (/^(lat|latitude|y)$/i.test(dim)) return { values: meta.lats, attrs: { units: 'degrees_north' } };
      if (/^(lon|long|longitude|x)$/i.test(dim)) return { values: meta.lons, attrs: { units: 'degrees_east' } };
      if (/^time$/i.test(dim)) {
        if (!Array.isArray(meta.times) || meta.times.length === 0)
          throw new Error(
            `the time axis of ${url} could not be decoded (the toolkit reported no times; ` +
            `its units attribute may be unreadable). Hours cannot be placed without it.`);
        const values = Float64Array.from(meta.times, (t) => {
          const ms = t instanceof Date ? t.getTime() : Date.parse(t);
          if (!Number.isFinite(ms)) throw new Error(`time value "${t}" in ${url} is not a date`);
          return ms / 1000;
        });
        /* The toolkit hands back ISO instants, so this restates them in a unit
           decodeTime reads exactly, rather than inventing the file's own. */
        return { values, attrs: { units: 'seconds since 1970-01-01 00:00:00' } };
      }
      throw new Error(`unknown dimension "${dim}"`);
    },

    async chunk(info, idx) {
      const ref = refOf(info, idx);
      /* HDF5 does not allocate a chunk that is entirely fill, which is the same
         statement Zarr makes by omitting the key: an absent chunk, null. */
      if (!ref) return null;
      if (info._map.wholeValues)
        return { values: info._map.wholeValues, compressedLength: ref.size, requests: 1, valueOffset: 0 };
      const range = `bytes=${ref.address}-${ref.address + ref.size - 1}`;
      let r;
      try { r = await fetchImpl(url, { headers: { Range: range } }); }
      catch (e) { throw fileFailure(`fetching ${range} of ${url}: ${String((e && e.message) || e)}`); }
      /* A 200 to a ranged request means the server ignored the Range and is
         sending the whole file. Stop before reading the body. */
      if (r.status !== 206) {
        try { await r.body?.cancel?.(); } catch { /* nothing to cancel */ }
        throw fileFailure(`fetching ${range} of ${url}: HTTP ${r.status}` +
          (r.status === 200 ? ' (the server ignored the Range header)' : ''));
      }
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (bytes.length !== ref.size)
        throw fileFailure(`fetching ${range} of ${url}: got ${bytes.length} bytes, expected ${ref.size}`);
      const m = info._map.meta;
      const values = await decode(bytes, {
        filters: m.filters, dtype: m.dtype, filterMask: ref.filterMask,
      });
      return { values, compressedLength: ref.size, requests: 1, valueOffset: 0 };
    },

    chunkSize(info, idx) {
      return refOf(info, idx)?.size ?? 0;
    },
  };
  return store;
}
