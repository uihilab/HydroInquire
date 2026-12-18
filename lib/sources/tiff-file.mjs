// lib/sources/tiff-file.mjs
//
// GeoTIFF / Cloud-Optimized GeoTIFF, as a source adapter.
//
// A COG is range-native by construction: the IFD declares where every tile
// lives, so a bbox costs the tiles it covers and nothing else. The toolkit does
// that reading -- `scan` costs 16 bytes of magic plus an IFD prefix, `extract`
// one range request per tile -- and this file is the seam, not a rewrite.
//
// Two facts decide the shape of everything below.
//
// A COG HAS NO TIME AXIS. Surfacing the TIFF DateTime tag is on the toolkit's
// own roadmap, not in it. So a COG archive is one file per timestep, which is
// the GRIB2 shape rather than the Zarr shape: a window spanning days is many
// files folded through one accumulator, not a chunk selection.
//
// THE WINDOW ARRIVES ALREADY CLIPPED. extractGrid(url, { variable, bbox }) with
// no width/height returns the bbox window at full resolution -- selectIfd keeps
// the full IFD when either dimension is null, and the resampling loop collapses
// to identity. So this adapter does not choose the window; it masks and folds what it is given.
//
// KNOWN LIMIT, and it is in the answer rather than in the code: the toolkit
// returns the window but not per-cell coordinates, and it reports the
// requested box as the window's extent although it returns every pixel the box
// touches. So the axes here are laid across the file's own pixel grid, snapped
// from the probe (pixelWindow below). On a geographic (EPSG:4326) raster they
// are exact, and the box and the place outline are applied by cell centre, as
// the other readers do. On a projected one -- MODIS sinusoidal, Lambert -- the
// true centres curve away from a linear axis, so no mask is applied there: it
// answers the rectangle, not the outline. HydroInquire measures that difference as
// material (a rectangle around Iowa reads 10.6% high against 7.8% masked), so a
// caller that needs the outline must not use this adapter on a projected source
// until the toolkit exposes per-cell lat/lon.

import { makeAcc, fold, finish, countOf } from '../fold.mjs';
import { insideGeometry } from '../geometry.mjs';

/* Extension only, the same discipline grib2-file.mjs applies: a content sniff
   would cost a request before discovery has decided this source is worth one. */
const TIFF_HINT = /\.(tiff?)$/i;
const URL_SCHEMES = /^(https?|s3|gs):\/\//i;

/** The toolkit's grid reader, unless a caller injected one (tests do). */
async function extractorFor(query) {
  if (query.extractImpl) return query.extractImpl;
  const { extractGrid } = await import('hydroslice');
  return extractGrid;
}

export const tiffFile = {
  id: 'tiff-file',

  match(source) {
    if (typeof source !== 'string' || !URL_SCHEMES.test(source)) return false;
    return TIFF_HINT.test(source.split('?')[0]);
  },

  /**
   * Read the header. Two small range requests: the magic bytes and the IFD
   * prefix. Everything needed to list the bands and to cost a selection.
   */
  async probe(source, opts = {}) {
    const { scan } = await import('hydroslice');
    const meta = await scan(source, opts);
    return {
      format: 'tiff', kind: 'url', url: source,
      variables: meta.variable_names ?? [],
      bbox: meta.bbox ?? null,
      width: meta.width ?? null,
      height: meta.height ?? null,
      meta,
    };
  },

  /**
   * Can this file answer the question? From the header alone, so a source that
   * cannot help is dropped without reading any pixels.
   */
  covers(probe, query) {
    if (query.variable && probe.variables.length &&
        !probe.variables.includes(query.variable))
      return { ok: false, why: `band "${query.variable}" is not in this file. ` +
        `It holds: ${probe.variables.join(', ')}` };

    if (query.bbox && probe.bbox) {
      const [aW, aS, aE, aN] = probe.bbox;
      const [qW, qS, qE, qN] = query.bbox;
      if (qE < aW || qW > aE || qN < aS || qS > aN)
        return { ok: false, why: `this file covers ${probe.bbox.map((n) => n.toFixed(2)).join(', ')}, ` +
          `which does not reach the question's area` };
    }
    return { ok: true };
  },

  /**
   * What a selection costs.
   *
   * Approximate on purpose, and it says so. The IFD declares tile offsets and
   * byte counts, which would make this exact the way a GRIB2 .idx does -- but
   * the toolkit does not surface the tile table, so the figure here is the
   * window's cell count times its sample width. That understates compression
   * and ignores tile granularity, so it is marked as an estimate rather than
   * dressed up as a measurement.
   */
  costOf(probe, query) {
    const files = Math.max(1, (query.urls ?? []).length);
    /* Without the tile table the honest fallback is the whole image, since a
       bbox cannot be resolved to tiles from here. */
    const cells = (probe.width ?? 0) * (probe.height ?? 0);
    const bytesDecoded = cells * 4 * files;
    return {
      selected: [],
      stats: {
        chunksTouched: files,
        requests: 2 * files,          /* IFD prefix, then the tiles as one read */
        bytesDecoded,
        valuesDecoded: cells * files,
        valuesNeeded: cells * files,
        readAmplification: 1,
        bytesCompressed: Math.round(bytesDecoded / 2),
        bytesCompressedIsEstimate: true,
        files,
      },
    };
  },

  /**
   * Fetch, fold, drop -- once per file.
   *
   * One COG is one timestep, so a window spanning days is many files folded
   * through a single accumulator, exactly as the GRIB2 reader folds cycles.
   */
  async reduce(probe, query) {
    const op = query.reduce?.op;
    const extract = await extractorFor(query);
    const urls = query.urls?.length ? query.urls : [probe.url];
    /* Reducing over lat collapses the area to one number; reducing over time
       alone leaves a value per cell. The same rule lib/reduce.mjs applies. */
    const perCell = !(query.reduce.over ?? []).includes('lat');

    const stats = {
      chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesNeeded: 0,
      valuesDecoded: 0, readAmplification: 0, bytesCompressed: 0,
      bytesCompressedIsEstimate: true, filesRead: 0, filesMissing: 0,
      decodeThreads: 0,
    };

    let acc = null, shape = null, lats = null, lons = null, units = null;
    /* Which cells count: centre inside the box, and inside the outline when
       the raster is geographic. null keeps every cell (the old behaviour, for
       a probe that does not describe its grid). */
    let keep = null, maskDropped = false;
    /* Why files failed, not only how many. A count says an answer is short; a
       reason says whether the archive moved, the band was misnamed or the box
       missed -- and the first version of this swallowed the error entirely,
       which made a live failure indistinguishable from an empty window. */
    const failures = [];

    for (const url of urls) {
      let g;
      /* One unreadable file is one lost timestep, not a lost answer -- the
         same trade grib2-file.mjs makes for a missing cycle. */
      try { g = await extract(url, { variable: query.variable, bbox: query.bbox }); }
      /* String((e && e.message) || e), not e.message: the toolkit's decoders
         throw bare strings in places, and a string has no .message -- reading
         it directly reported an empty reason, which is worse than none. */
      catch (e) { stats.filesMissing++; failures.push(String((e && e.message) || e)); continue; }
      if (!g || !g.data) { stats.filesMissing++; failures.push('reader returned no data'); continue; }

      const ny = g.height, nx = g.width;
      if (acc === null) {
        shape = [ny, nx];
        acc = makeAcc(op, perCell ? ny * nx : 1);
        units = g.units ?? null;
        [lats, lons] = axesFor(pixelWindow(probe, query.bbox, ny, nx) ?? g.bbox, ny, nx);
        if (geographic(probe) && pixelWindow(probe, query.bbox, ny, nx)) {
          const [w, s, e, n] = query.bbox;
          const inBox = (x, y) => lons[x] >= w && lons[x] <= e && lats[y] >= s && lats[y] <= n;
          keep = new Uint8Array(ny * nx);
          for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++)
            keep[y * nx + x] = inBox(x, y) ? 1 : 0;
          if (query.geometry) {
            const outlined = keep.map((k, i) =>
              k && insideGeometry(query.geometry, lons[i % nx], lats[Math.floor(i / nx)]) ? 1 : 0);
            /* The same rule lib/reduce.mjs applies: an outline that holds no
               cell centre (a place smaller than a cell) answers from the cells
               in its box and says so, rather than answering nothing. */
            if (outlined.some(Boolean)) keep = outlined; else maskDropped = true;
          }
          if (!keep.some(Boolean)) keep = null;
        }
      } else if (perCell && (shape[0] !== ny || shape[1] !== nx)) {
        /* Two windows of different shapes cannot be a map: cell i of one is not
           cell i of the other. An area figure merges fine, which is why this
           refuses only for per-cell. */
        throw new Error(
          `cannot stitch a per-cell map across different windows: ${shape[0]}x${shape[1]} ` +
          `then ${ny}x${nx}. Ask for a single figure over the area.`);
      }

      const kept = keep ? keep.reduce((a, k) => a + k, 0) : g.data.length;
      for (let i = 0; i < g.data.length; i++) {
        if (keep && !keep[i]) continue;
        const v = g.data[i];
        if (!Number.isFinite(v)) continue;
        /* Reported 2026-10-17: each TIFF is one timestep; divide before the
           fold so files with different window sizes still add correctly. */
        fold(acc, perCell ? i : 0,
          !perCell && op === 'sum' ? v / kept : v);
      }

      stats.filesRead++;
      stats.chunksTouched++;
      stats.requests += 2;
      stats.valuesDecoded += ny * nx;
      stats.bytesDecoded += ny * nx * 4;
    }

    if (acc === null)
      throw new Error(
        `nothing could be read: ${stats.filesMissing} of ${urls.length} files ` +
        `were missing or held no matching band` +
        (failures.length ? `. First reason: ${failures[0]}` : ''));

    /* A fold that counted nothing is a failure, not a measurement. An all-fill
       window returns finite-looking zeros from finish() otherwise, and a
       confident 0 is the worst answer this project can give. */
    if (!countOf(acc))
      throw new Error(
        `no finite values in ${stats.filesRead} file(s): every cell read back ` +
        `as fill or outside the box`);

    stats.valuesNeeded = stats.valuesDecoded;
    stats.readAmplification = stats.valuesNeeded === 0 ? 0 : 1;

    const common = {
      shape: perCell ? shape : [1],
      lats, lons, stats, units, maskDropped,
      method: 'exact', exact: true, timeStepSeconds: null,
    };

    /* The same contract as the Zarr and GRIB2 readers: raw means an unfinished
       accumulator, so a window spanning formats can merge them and finish once. */
    return query.raw
      ? { ...common, acc, values: null }
      : { ...common, values: finish(acc, query.reduce.q) };
  },
};

/**
 * Linear lat/lon axes across a window's WGS84 bbox.
 *
 * Exact for a geographic raster, approximate for a projected one -- see the
 * limit recorded at the top of this file. Cell CENTRES, not edges, so a
 * one-cell window reports the middle of its box rather than a corner.
 */
function axesFor(bbox, ny, nx) {
  if (!bbox || !ny || !nx) return [[], []];
  const [w, s, e, n] = bbox;
  const dy = (n - s) / ny, dx = (e - w) / nx;
  const lats = Array.from({ length: ny }, (_, i) => n - (i + 0.5) * dy);
  const lons = Array.from({ length: nx }, (_, i) => w + (i + 0.5) * dx);
  return [lats, lons];
}

/** EPSG:4326 (or a CRS HydroSlice names as WGS 84 geographic): axes are exact. */
function geographic(probe) {
  const crs = probe?.meta?.crs;
  return crs?.epsg === 4326 || crs?.epsg === 4269 || /^WGS ?84$/i.test(crs?.name ?? '');
}

/**
 * The extent of the pixels a box read returns.
 *
 * HydroSlice hands back every pixel the box touches but reports the requested
 * box as the window's bbox, so axes laid across that box put every centre in
 * the wrong place (measured 2026-12-11: rows at 33.86..33.35 that were really
 * 33.92..33.28). Snapping the box outward to the file's own pixel grid gives
 * the true edges. Returns null when the probe does not describe its grid, or
 * when the snapped window is not the size the reader returned -- then the old
 * axes stand rather than a guess.
 */
function pixelWindow(probe, bbox, ny, nx) {
  if (!bbox || !probe?.bbox || !probe.width || !probe.height) return null;
  const [fW, fS, fE, fN] = probe.bbox;
  const dx = (fE - fW) / probe.width, dy = (fN - fS) / probe.height;
  const eps = 1e-9;
  const c0 = Math.max(0, Math.floor((bbox[0] - fW) / dx + eps));
  const c1 = Math.min(probe.width, Math.ceil((bbox[2] - fW) / dx - eps));
  const r0 = Math.max(0, Math.floor((fN - bbox[3]) / dy + eps));
  const r1 = Math.min(probe.height, Math.ceil((fN - bbox[1]) / dy - eps));
  if (c1 - c0 !== nx || r1 - r0 !== ny) return null;
  return [fW + c0 * dx, fN - r1 * dy, fW + c1 * dx, fN - r0 * dy];
}
