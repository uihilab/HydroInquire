import '../env.mjs';
import { signAsset, redactUrls } from '../stac.mjs';
import { makeModisFold } from '../modis-analysis.mjs';
import { foldPixels } from './modis-fold.mjs';
import { decodeThreads } from './pool.mjs';
import { createModisDecodePool } from './modis-decode-pool.mjs';

const R = 6371007.181;
const DEG = Math.PI / 180;
const PIXEL_KM = 926.6254331383334;
const SCALE = 0.02;
const BANDS = ['LST_Day_1km', 'QC_Day', 'Clear_sky_days'];

function bad(message) { throw new Error(message); }

/** An error as something a person can read, even when it carries no message. */
function describeError(e) {
  const msg = typeof e?.message === 'string' ? e.message.trim() : '';
  if (msg) return redactUrls(msg);
  if (e?.name) return `${e.name} with no message`;
  const str = redactUrls(String(e ?? '').trim());
  return str || 'the read failed without reporting a reason';
}

function intersects(a, b) {
  return Array.isArray(a) && a.length >= 4 &&
    a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function validateItem(item) {
  if (item?.type !== 'Feature' || item.collection !== 'modis-11A2-061' || !item.id)
    bad('MODIS item has an invalid identity or collection');
  if (String(item.properties?.platform).toLowerCase() !== 'terra')
    bad(`MODIS item ${item.id} is not from Terra`);
  if (!Array.isArray(item.bbox) || item.bbox.length < 4 || !item.bbox.slice(0, 4).every(Number.isFinite))
    bad(`MODIS item ${item.id} has no valid bbox`);
  for (const band of BANDS) {
    if (typeof item.assets?.[band]?.href !== 'string')
      bad(`MODIS item ${item.id} is missing mandatory ${band} asset`);
  }
  const p = item.properties ?? {};
  const transform = p['proj:transform'];
  const shape = p['proj:shape'];
  const epsg = p['proj:epsg'];
  const wkt = p['proj:wkt2'] ?? '';
  if (!(Number(epsg) === 32767 || /sinusoidal/i.test(wkt)))
    bad(`MODIS item ${item.id} has an unknown or non-sinusoidal projection`);
  if (!Array.isArray(transform) || transform.length < 6 || !transform.slice(0, 6).every(Number.isFinite))
    bad(`MODIS item ${item.id} has an invalid proj:transform`);
  if (!Array.isArray(shape) || shape.length < 2 || !shape.slice(0, 2).every((n) => Number.isInteger(n) && n > 0))
    bad(`MODIS item ${item.id} has an invalid proj:shape`);
  const [sx, rx, x0, ry, sy, y0] = transform;
  if (sx <= 0 || sy >= 0 || Math.abs(rx) > 1e-9 || Math.abs(ry) > 1e-9)
    bad(`MODIS item ${item.id} has an unsupported pixel orientation or affine transform`);
  const datetime = Date.parse(p.datetime ?? p.start_datetime ?? '');
  if (!Number.isFinite(datetime)) bad(`MODIS item ${item.id} has no valid datetime`);
  const end = Math.min(datetime + 8 * 86400000, Date.UTC(new Date(datetime).getUTCFullYear() + 1, 0, 1));
  return { transform: [sx, 0, x0, 0, sy, y0], width: shape[1], height: shape[0], start: datetime, end };
}

function sameTransform(a, b) {
  return a.length >= 6 && b.length >= 6 && a.slice(0, 6).every((n, i) =>
    Number.isFinite(Number(n)) && Math.abs(Number(n) - b[i]) < 1e-7);
}

function native(lat, lon) {
  const phi = lat * DEG;
  return { x: R * lon * DEG * Math.cos(phi), y: R * phi };
}

/* Match HydroSlice extractGrid's four-corner projected bbox window exactly. */
function cropFor(item, bbox) {
  const [sx, , x0, , sy, y0] = item.transform;
  const corners = [
    native(bbox[1], bbox[0]), native(bbox[1], bbox[2]),
    native(bbox[3], bbox[0]), native(bbox[3], bbox[2]),
  ];
  const xs = corners.map((p) => p.x), ys = corners.map((p) => p.y);
  const c0 = Math.max(0, Math.floor((Math.min(...xs) - x0) / sx));
  const c1 = Math.min(item.width, Math.ceil((Math.max(...xs) - x0) / sx));
  const r0 = Math.max(0, Math.floor((y0 - Math.max(...ys)) / -sy));
  const r1 = Math.min(item.height, Math.ceil((y0 - Math.min(...ys)) / -sy));
  return { col: c0, row: r0, width: Math.max(0, c1 - c0), height: Math.max(0, r1 - r0) };
}

function rasterInfo(item, name, base) {
  const asset = item.assets[name];
  const transform = asset['proj:transform'] ?? item.properties['proj:transform'];
  if (!sameTransform(transform ?? [], base.transform))
    bad(`MODIS ${name} transform does not match the LST grid`);
  const shape = asset['proj:shape'] ?? item.properties['proj:shape'];
  if (!Array.isArray(shape) || shape[0] !== base.height || shape[1] !== base.width)
    bad(`MODIS ${name} dimensions do not match the LST grid`);
  return asset;
}

function rawScale(asset) {
  const band = asset['raster:bands']?.[0];
  const scale = band?.scale ?? SCALE;
  const offset = band?.offset ?? 0;
  if (Math.abs(scale - SCALE) > 1e-12 || Math.abs(offset) > 1e-12)
    bad('MODIS LST scale/offset differs from the verified MOD11A2 encoding');
  return { scale, nodata: band?.nodata ?? band?._FillValue ?? 0 };
}

function popcount(byte) {
  let value = byte, count = 0;
  while (value) { count += value & 1; value >>>= 1; }
  return count;
}

async function resolveReader() {
  const toolkit = await import('hydroslice');
  return toolkit.extractGrid;
}

async function fetchBytes(href, fetchImpl) {
  const configured = Number(process.env.HYDROINQUIRE_MODIS_FETCH_TIMEOUT_MS);
  const timeout = Number.isFinite(configured) && configured > 0 ? configured : 60_000;
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`MODIS fetch timeout after ${timeout} ms`));
    }, timeout);
  });
  try {
    return await Promise.race([(async () => {
      const response = await fetchImpl(href, { signal: controller.signal });
      if (!response.ok) bad(`MODIS fetch returned HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    })(), expired]);
  } finally { clearTimeout(timer); }
}

/** Sixteen items keep 48 whole-file requests in flight. Measured against
    Planetary Computer, 48 in flight had one failure in 204; the job retries it. */
export const DEFAULT_CONCURRENCY = 16;

/** How far past the oldest unfolded item a read may start. Separate from the
    fetch limit because a slow request at the front used to hold every start
    behind it: live over a CONUS summer, starting 48 ahead instead of 16 took a
    date from 2.9-3.3 s to 1.5-2.2 s. What waits to be folded is an item's
    per-cell, per-day sums -- tens of kilobytes, not its files -- so a long
    lookahead costs little memory. */
export const DEFAULT_LOOKAHEAD = 256;

export function modisLookahead() {
  const setting = process.env.HYDROINQUIRE_MODIS_LOOKAHEAD;
  return setting === undefined || setting === '' ? DEFAULT_LOOKAHEAD : Number(setting);
}

export function modisConcurrency() {
  const setting = process.env.HYDROINQUIRE_MODIS_CONCURRENCY;
  return setting === undefined || setting === '' ? DEFAULT_CONCURRENCY : Number(setting);
}

/** The pixels one item's crop holds, for the in-flight buffer estimate. The
    full raster is the upper bound when the item or box cannot be cropped. */
export function estimateCropPixels(item, bbox) {
  const shape = item?.properties?.['proj:shape'];
  const full = Array.isArray(shape) ? shape[0] * shape[1] : 0;
  if (!Array.isArray(bbox)) return full;
  try {
    const meta = validateItem({ ...item, collection: 'modis-11A2-061', type: 'Feature' });
    if (!Array.isArray(bbox) || !intersects(item.bbox, bbox)) return 0;
    const crop = cropFor(meta, bbox);
    return crop.width * crop.height;
  } catch {
    return full;
  }
}

/** Read one item's three bands together. Never throws: a read failure is a
    result, so the fold can apply it in item order. */
async function loadItem(item, bbox, extractImpl, sign, fetchImpl) {
  const meta = validateItem(item);
  if (!intersects(item.bbox, bbox)) return { skipped: true };
  for (const name of BANDS) rasterInfo(item, name, meta);
  const { scale, nodata } = rawScale(item.assets.LST_Day_1km);
  const crop = cropFor(meta, bbox);
  if (!crop.width || !crop.height) return { skipped: true };

  const settled = await Promise.all(BANDS.map(async (name) => {
    try {
      const signed = await sign(item.assets[name].href);
      if (!signed?.href || !Number.isFinite(signed.expiresAt) || signed.expiresAt <= Date.now())
        bad(`MODIS ${name} asset could not be signed with a valid expiry`);
      /* Injected extractors keep their URL contract. The default path loads a
         whole file once, then hands its bytes to the decoder. */
      return extractImpl
        ? { grid: await extractImpl(signed.href, { variable: 'band_1', bbox }) }
        : { bytes: await fetchBytes(signed.href, fetchImpl) };
    } catch (error) {
      return { error };
    }
  }));
  /* The sequential reader stopped at the first band that failed, so it counted
     the bands up to and including that one. Counted the same here, so the
     totals do not depend on how many reads were in flight. */
  const firstFailed = settled.findIndex((r) => r.error);
  const attempted = firstFailed < 0 ? BANDS.length : firstFailed + 1;
  if (firstFailed >= 0) return { attempted, failure: settled[firstFailed].error };
  const bands = {};
  BANDS.forEach((name, i) => { bands[name] = settled[i]; });
  return { attempted, meta, crop, scale, nodata, bands };
}

export async function decodeModisItem(read, bbox, decodeGrid) {
  if (read.skipped || read.failure) return read;
  const settled = await Promise.all(BANDS.map(async (name) => {
    try {
      /* Each catalog asset is a separate single-band TIFF; HydroSlice calls it band_1. */
      return { grid: read.bands[name].grid ?? await decodeGrid(read.bands[name].bytes,
        { variable: 'band_1', bbox, workers: 0 }) };
    } catch (error) { return { error }; }
  }));
  const firstFailed = settled.findIndex((r) => r.error);
  if (firstFailed >= 0) return { attempted: firstFailed + 1, failure: settled[firstFailed].error };
  const layers = {};
  BANDS.forEach((name, i) => { layers[name] = settled[i].grid; });
  for (const name of BANDS) {
    const grid = layers[name];
    if (!grid || !Number.isInteger(grid.width) || !Number.isInteger(grid.height) ||
        !grid.data || grid.data.length !== grid.width * grid.height)
      bad(`MODIS ${name} extraction returned an invalid raster shape`);
    if (grid.width !== read.crop.width || grid.height !== read.crop.height)
      bad(`MODIS ${name} extraction dimensions do not match the projected LST crop`);
  }
  for (const name of BANDS.slice(1)) {
    if (layers[name].width !== layers.LST_Day_1km.width || layers[name].height !== layers.LST_Day_1km.height)
      bad(`MODIS ${name} raster dimensions do not align with LST`);
  }
  const { meta, crop, scale, nodata } = read;
  const duration = Math.round((meta.end - meta.start) / 86400000);
  const lst = layers.LST_Day_1km.data, qc = layers.QC_Day.data, clear = layers.Clear_sky_days.data;
  const folded = foldPixels({ transform: meta.transform, crop, bbox, scale, nodata, duration, lst, qc, clear });
  return { attempted: read.attempted, meta, folded, pixelCount: lst.length };
}

/** Read aligned MOD11A2 assets into 0.5 degree cell/day observations.
    At most `opts.concurrency` items are being fetched; results are folded into
    the cells in item order, so the output does not depend on which read
    finished first. An item is not started until it is within `opts.lookahead`
    of the oldest unfolded one, so the decoded sums waiting their turn are
    bounded too. `opts.progress`, if given, is an object whose `done` is raised
    by one for every item finished; its `total` belongs to the caller. */
export async function readModisItems(items, opts = {}) {
  if (!opts.plan?.reduce) bad('MODIS read needs a planned operation');
  const bbox = opts.bbox ?? opts.plan.bbox;
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite) ||
      bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) bad('MODIS bbox is invalid');
  if (!Array.isArray(items)) bad('MODIS items must be an array');
  const concurrency = opts.concurrency ?? modisConcurrency();
  if (!Number.isInteger(concurrency) || concurrency < 1) bad('MODIS read concurrency must be a positive integer');
  const lookahead = Math.max(concurrency, opts.lookahead ?? modisLookahead());
  if (!Number.isInteger(lookahead)) bad('MODIS read lookahead must be a positive integer');
  const decodeGrid = opts.extractImpl ? null : (opts.decodeImpl ?? await resolveReader());
  const configured = await decodeThreads();
  const workerUrl = opts.decodeWorkerUrl === undefined
    ? new URL('./modis-decode-worker.mjs', import.meta.url) : opts.decodeWorkerUrl;
  const width = Math.min(Math.floor(configured.threads), concurrency, items.length);
  const pool = !opts.extractImpl && workerUrl && (!opts.decodeImpl || opts.decodeWorkerUrl) && width > 0
    ? await createModisDecodePool(width, workerUrl) : null;
  const sign = opts.signImpl ?? ((href) => signAsset(href, opts.signOptions));
  const cells = new Map();
  const plannedFold = makeModisFold(opts.plan);
  const stats = { filesAttempted: 0, filesRead: 0, filesFailed: 0, filesSkipped: 0,
    pixelsDecoded: 0, pixelDaysValid: 0, failures: [] };

  /* Days are folded into each cell's requested accumulators, not kept. A day's
     figures (sum, valid and total pixels) must still be merged across every
     item that covers it BEFORE they are weighted -- a cell on a tile border is
     read from two tiles on the same date, and weighting each tile separately
     would count that day twice. So the open days are held in `pending`, and a
     day is folded and dropped once the last item covering it has been folded.
     In the catalogue's order that is a handful of dates at a time, not the
     whole span. `opts.daily` also keeps the whole per-day expansion the reader
     used to build, merged by date on its own (cell._days), as the reference the
     tests compare the sums against; it is as large as it ever was, so it is
     for tests and diagnosis, never a run. */
  const pending = new Map();
  const openItems = new Map();
  const datesOf = items.map((item) => {
    try {
      const meta = validateItem(item);
      const days = Math.round((meta.end - meta.start) / 86400000);
      return Array.from({ length: days }, (_, i) => new Date(meta.start + i * 86400000).toISOString().slice(0, 10));
    } catch { return []; /* the item's own turn reports it */ }
  });
  for (const dates of datesOf) for (const date of dates) openItems.set(date, (openItems.get(date) ?? 0) + 1);

  function closeDay(date) {
    const records = pending.get(date);
    pending.delete(date);
    for (const [key, record] of records ?? []) {
      if (!(record.validPixels > 0)) continue;
      const cell = cells.get(key);
      const valueK = record.sumK / record.validPixels;
      if (!Number.isFinite(valueK)) continue;
      const coverage = record.validPixels / record.totalPixels;
      plannedFold.fold(cell, date, valueK, coverage);
    }
  }
  function releaseItem(index) {
    for (const date of datesOf[index]) {
      const left = openItems.get(date) - 1;
      openItems.set(date, left);
      if (left === 0) closeDay(date);
    }
  }

  const results = new Array(items.length);
  let started = 0, folded = 0, aborted = false;
  let waiters = [];
  const wake = () => { const w = waiters; waiters = []; for (const resolve of w) resolve(); };
  const sleep = () => new Promise((resolve) => waiters.push(resolve));

  async function worker() {
    for (;;) {
      while (!aborted && started < items.length && started >= folded + lookahead) await sleep();
      if (aborted || started >= items.length) return;
      const index = started++;
      try {
        const loaded = await loadItem(items[index], bbox, opts.extractImpl, sign, opts.fetchImpl ?? globalThis.fetch);
        if (!pool || loaded.skipped || loaded.failure) {
          results[index] = { value: await decodeModisItem(loaded, bbox, decodeGrid) };
        } else {
          try { results[index] = { value: await pool.decode({ itemId: items[index].id, read: loaded, bbox }) }; }
          catch (error) {
            results[index] = { value: error.unavailable
              ? await decodeModisItem(loaded, bbox, decodeGrid)
              : { attempted: loaded.attempted, failure: error } };
          }
        }
      }
      catch (error) { results[index] = { fatal: error }; }
      wake();
    }
  }

  async function folder() {
    for (let index = 0; index < items.length; index += 1) {
      while (!results[index]) await sleep();
      const { value, fatal } = results[index];
      results[index] = null;
      try {
        if (fatal) throw fatal;
        foldItem(items[index], value);
        releaseItem(index);
      } catch (error) { aborted = true; wake(); throw error; }
      folded += 1;
      /* Counted here, once the item is folded, skipped or recorded as failed:
         the same point the lookahead advances, so a bar built on it can reach
         the end of a pass whatever became of each item. */
      if (opts.progress) opts.progress.done += 1;
      wake();
    }
  }

  function foldItem(item, read) {
    if (read.skipped) { stats.filesSkipped += BANDS.length; return; }
    stats.filesAttempted += read.attempted;
    if (read.failure) {
      stats.filesFailed += 1;
      /* An error with an empty message is common from a decoder failing inside
         a stream -- measured against a live MOD11A2 COG, which threw a bare
         TypeError. Recording "" sends the next person to a debugger to learn
         what this already knew, so fall back to the error's name and then to
         its string form. */
      stats.failures.push({ itemId: item.id, reason: describeError(read.failure) });
      return;
    }
    const { meta, folded } = read;
    stats.filesRead += BANDS.length;
    const duration = Math.round((meta.end - meta.start) / 86400000);
    const dayDates = Array.from({ length: duration }, (_, i) => {
      const d = new Date(meta.start + i * 86400000);
      return d.toISOString().slice(0, 10);
    });
    stats.pixelsDecoded += read.pixelCount;
    /* Keep the item start with provenance; the daily values deliberately repeat
       the composite mean because individual source-day temperatures are absent. */
    for (let i = 0; i < folded.latIndices.length; i += 1) {
      const latIndex = folded.latIndices[i], lonIndex = folded.lonIndices[i];
      const key = `${latIndex}:${lonIndex}`;
      let cell = cells.get(key);
      if (!cell) {
        cell = { lat: -90 + (latIndex + 0.5) * 0.5,
          lon: -180 + (lonIndex + 0.5) * 0.5 };
        if (opts.daily) cell._days = new Map();
        cells.set(key, cell);
      }
      for (let day = 0; day < duration; day += 1) {
        const date = dayDates[day], at = i * duration + day;
        const sumK = folded.sumK[at], validPixels = folded.validPixels[at];
        const totalPixels = folded.totalPixels[at];
        if (opts.daily) {
          let record = cell._days.get(date);
          if (!record) { record = { date, sumK: 0, validPixels: 0, totalPixels: 0 }; cell._days.set(date, record); }
          record.sumK += sumK;
          record.validPixels += validPixels;
          record.totalPixels += totalPixels;
        }
        let open = pending.get(date);
        if (!open) { open = new Map(); pending.set(date, open); }
        let record = open.get(key);
        if (!record) { record = { sumK: 0, validPixels: 0, totalPixels: 0 }; open.set(key, record); }
        record.sumK += sumK;
        record.validPixels += validPixels;
        record.totalPixels += totalPixels;
        stats.pixelDaysValid += validPixels;
      }
      cell.itemIds ??= new Set();
      cell.itemIds.add(item.id);
    }
  }

  try {
    await Promise.all([folder(), ...Array.from({ length: Math.min(concurrency, items.length) }, worker)]);

    /* Nothing is left open when every item folded; sorted so the order is not
       the Map's if one ever were. */
    for (const date of [...pending.keys()].sort()) closeDay(date);

    const out = new Map();
    for (const [key, cell] of cells) {
      if (!cell.accumulators?.size) continue;
      const row = { lat: cell.lat, lon: cell.lon,
        accumulators: cell.accumulators,
        itemIds: [...(cell.itemIds ?? [])].sort() };
      if (opts.daily) row.observations = [...cell._days.values()]
        .filter((d) => d.validPixels > 0)
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((d) => ({ date: d.date, valueK: d.sumK / d.validPixels, validPixels: d.validPixels,
          totalPixels: d.totalPixels, coverage: d.validPixels / d.totalPixels }));
      out.set(key, row);
    }
    return {
      cells: out,
      stats,
      provenance: {
        collection: 'modis-11A2-061', product: 'MOD11A2.061', platform: 'Terra',
        variable: 'LST_Day_1km', qualityVariable: 'QC_Day',
        clearSkyVariable: 'Clear_sky_days', scale: SCALE, resolutionMeters: 1000,
        projection: 'MODIS sinusoidal (sphere radius 6371007.181 m)',
        temporalValues: 'each daily value repeats the qualified 8-day composite mean',
      },
    };
  } finally { await pool?.close(); }
}
