import './env.mjs';
import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { readModisItems, estimateCropPixels, modisConcurrency } from './sources/modis-stac.mjs';
import { redactUrls } from './stac.mjs';
import { makeModisFold } from './modis-analysis.mjs';
import { summarise } from './fold.mjs';
import { buildDigest } from './digest.mjs';
import { resolveViews } from './views.mjs';

const BANDS = ['LST_Day_1km', 'QC_Day', 'Clear_sky_days'];
/* Bytes per pixel of each band's COG (uint16 LST, uint8 QC and clear-sky days),
   used to estimate an asset whose size the catalogue did not publish. */
const BYTES_PER_PIXEL = { LST_Day_1km: 2, QC_Day: 1, Clear_sky_days: 1 };
const DEFAULT_MEMORY_CAP = 512 * 1024 * 1024;
/* Measured 2026-10-13 on Node 26 with 100,000 cells under --expose-gc: the
   plan-driven mean adds about 712 bytes/cell (Map, accumulator, empty Set and
   arrays). 768 leaves growth slack; trend's per-year means need a larger bound.
   Percentile pairs are two packed doubles, 16 bytes per cell-day. */
const OP_BYTES = { mean: 768, std: 768, min: 768, max: 768,
  count: 800, trend: 3072, percentile: 768 };
const OPEN_DAY_BYTES = 192;
/* Dates open at once in the reader: an 8-day composite is read from every tile
   that covers it, and the catalogue lists them together, so a few composites
   at most. Sixteen is a generous bound, not a measurement. */
const OPEN_DATES = 16;

/* Extra passes over items that failed, and the wait before each: a failure of a
   few items is usually a dropped connection, and a pause lets it clear. */
const RETRY_WAITS_MS = [2000, 5000];
const MAX_LISTED_FAILURES = 10;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(message) { throw new Error(message); }

export function compositeIndex(item) {
  const datetime = item.properties?.datetime;
  const match = datetime ? String(datetime).match(/^(\d{4})-(\d{2})-(\d{2})/) :
    String(item.id).match(/\.A(\d{4})(\d{3})\./);
  if (!match) fail(`MODIS item ${item.id} has no composite date`);
  const year = Number(match[1]);
  const doy = datetime
    ? Math.floor((Date.UTC(year, Number(match[2]) - 1, Number(match[3])) - Date.UTC(year, 0, 1)) / 86400000) + 1
    : Number(match[2]);
  return Math.floor((doy - 1) / 8);
}

export function thinComposites(items, stride) {
  return items.filter((item) => compositeIndex(item) % stride === 0);
}

export function findModisCoverageGaps(items, time) {
  const byTileYear = new Map();
  for (const item of items) {
    const match = String(item.id).match(/\.A(\d{4})(\d{3})\.(h\d{2}v\d{2})/i);
    if (!match) continue;
    const key = `${match[3].toLowerCase()}:${match[1]}`;
    const dates = byTileYear.get(key) ?? new Set();
    dates.add(Number(match[2]));
    byTileYear.set(key, dates);
  }
  const first = Number(time.start.slice(0, 4)), last = Number(time.end.slice(0, 4));
  const gaps = [];
  const tiles = new Set([...byTileYear.keys()].map((key) => key.split(':')[0]));
  for (const tile of tiles) for (let year = first; year <= last; year += 1) {
    const observed = byTileYear.get(`${tile}:${year}`) ?? new Set();
    const days = new Date(Date.UTC(year, 1, 29)).getUTCDate() === 29 ? 366 : 365;
    for (let doy = 1; doy <= days; doy += 8)
      if (!observed.has(doy)) gaps.push({ tile, year, dayOfYear: doy });
  }
  return { knownTiles: tiles.size,
    count: gaps.length, examples: gaps.slice(0, 20) };
}

function cellCount(bbox) {
  const box = bbox ?? [-124.848974, 24.396308, -66.885444, 49.384358];
  const count = (min, max, offset) =>
    Math.floor((max + offset) / 0.5) - Math.floor((min + offset) / 0.5) + 1;
  return count(box[0], box[2], 180) * count(box[1], box[3], 90);
}

/* STAC lists a tile per date; memory holds one daily value per cell, not one
   value per tile. Deduplicate dates before charging the percentile store. */
function compositeDays(items, plan) {
  const dates = new Set();
  const months = plan.months?.length ? new Set(plan.months) : null;
  for (const item of items) {
    const idDate = String(item.id).match(/\.A(\d{4})(\d{3})\./);
    const start = idDate
      ? Date.UTC(Number(idDate[1]), 0, Number(idDate[2]))
      : Date.parse(item.properties?.datetime ?? item.properties?.start_datetime ?? '');
    if (!Number.isFinite(start)) continue;
    const year = new Date(start).getUTCFullYear();
    const end = Math.min(start + 7 * 86400000, Date.UTC(year + 1, 0, 1) - 86400000);
    for (let day = start; day <= end; day += 86400000) {
      const date = new Date(day).toISOString().slice(0, 10);
      if (date >= plan.time.start && date <= plan.time.end &&
          (!months || months.has(Number(date.slice(5, 7))))) dates.add(date);
    }
  }
  return dates.size;
}

/** A conservative cost from STAC metadata; it assumes every referenced COG may be read. */
export function estimateModisCost(items, { plan = null,
  memoryCapBytes = DEFAULT_MEMORY_CAP, bbox, concurrency = modisConcurrency() } = {}) {
  if (!Array.isArray(items) || !items.length) fail('MODIS cost needs a non-empty validated item manifest');
  let bytes = 0, pixels = 0, cropPixels = 0, largestItemBytes = 0;
  let estimatedBytes = 0;
  const missing = [];
  for (const item of items) {
    const shape = item.properties?.['proj:shape'];
    if (!Array.isArray(shape) || shape.length < 2 || !shape.every(Number.isInteger))
      fail(`MODIS item ${item.id} has no raster dimensions for cost estimation`);
    pixels += shape[0] * shape[1];
    cropPixels = Math.max(cropPixels, estimateCropPixels(item, bbox));
    let itemBytes = 0;
    for (const band of BANDS) {
      const asset = item.assets?.[band];
      const size = asset?.['file:size'] ?? asset?.file?.size;
      if (!Number.isFinite(size) || size <= 0) {
        missing.push(`${item.id}:${band}`);
        const estimate = shape[0] * shape[1] * BYTES_PER_PIXEL[band];
        estimatedBytes += estimate;
        itemBytes += estimate;
      } else { bytes += size; itemBytes += size; }
    }
    largestItemBytes = Math.max(largestItemBytes, itemBytes);
  }
  const approximateCells = cellCount(bbox ?? plan?.bbox);
  /* Whole compressed files wait in flight; each decode thread holds three
     decoded crops. The largest item and crop bound either part. */
  const pinned = process.env.HYDROINQUIRE_DECODE_THREADS;
  const threads = pinned === undefined || pinned === ''
    ? Math.max(1, availableParallelism() - 1) : Number(pinned);
  const decodeWidth = Number.isFinite(threads) && threads > 0
    ? Math.min(Math.floor(threads), concurrency, items.length) : 0;
  const compressedBytes = concurrency * largestItemBytes;
  const decodedBytesInFlight = decodeWidth * BANDS.length * cropPixels * 4;
  const op = plan?.reduce?.op ?? 'mean';
  const periods = plan?.windows?.length || 1;
  const aggregationBytes = op === 'percentile'
    ? approximateCells * (OP_BYTES.percentile * periods + compositeDays(items, plan) * 16)
    : approximateCells * periods * (OP_BYTES[op] ?? OP_BYTES.mean);
  const openDays = approximateCells * OPEN_DATES * OPEN_DAY_BYTES;
  const memoryBytes = aggregationBytes + openDays + compressedBytes + decodedBytesInFlight;
  return {
    itemCount: items.length,
    fileCount: items.length * BANDS.length,
    requestedBytes: bytes + estimatedBytes,
    requestedBytesIsEstimate: missing.length > 0,
    estimatedAssetCount: missing.length,
    requestedPixels: pixels * BANDS.length,
    decodedBytes: pixels * 4,
    memoryBytes,
    aggregationBytes,
    memoryCapBytes,
    estimated: true,
    memoryIsEstimate: true,
    assetSizesAvailable: missing.length === 0,
    missingAssetSizeCount: missing.length,
    allowed: memoryBytes <= memoryCapBytes,
    limitation: missing.length
      ? `The STAC catalog omitted file sizes for ${missing.length} MODIS assets, so their bytes are an uncompressed upper bound from the raster dimensions; whole files are fetched.`
      : 'Requested bytes use full COG asset sizes; whole files are fetched.',
  };
}

/* Each still-failed item with its last reason, redacted, ten at most. */
function failureList(failedIds, failures) {
  const reasons = new Map(failures.map((f) => [f.itemId, f.reason]));
  const ids = [...failedIds];
  const lines = ids.slice(0, MAX_LISTED_FAILURES).map((id) =>
    `${id}: ${redactUrls(String(reasons.get(id) ?? 'no reason reported'))}`);
  const more = ids.length > MAX_LISTED_FAILURES ? ` and ${ids.length - MAX_LISTED_FAILURES} more` : '';
  return `Failed: ${lines.join('; ')}${more}.`;
}

function thinningTradeoff(stride, kept, full) {
  const share = stride === 2 ? 'half' : 'a quarter';
  const influence = stride === 2 ? 'twice' : 'four times';
  return `Reads every ${stride === 2 ? '2nd' : '4th'} 8-day composite: ` +
    `${kept.toLocaleString('en-US')} of ${full.toLocaleString('en-US')} items, about ${share} the download and time. ` +
    `Each value rests on about ${share} of the composites, so one unusually hot or cloudy week counts ` +
    `${influence} as much. Every period is still covered.`;
}

function mergeAccumulators(held, incoming) {
  for (const [index, next] of incoming) {
    if (!held.has(index)) { held.set(index, structuredClone(next)); continue; }
    const old = held.get(index);
    old.sum += next.sum;
    old.sum2 += next.sum2;
    old.weight += next.weight;
    old.min = Math.min(old.min, next.min);
    old.max = Math.max(old.max, next.max);
    old.count += next.count;
    old.samples.push(...next.samples);
    for (const [year, row] of next.years) {
      const prior = old.years.get(year) ?? { sum: 0, weight: 0 };
      prior.sum += row.sum;
      prior.weight += row.weight;
      old.years.set(year, prior);
    }
  }
}

function planQuery(plan) {
  return { source: 'MODIS', variable: plan.variable, bbox: plan.bbox,
    geometry: plan.geometry, region: plan.place, time: plan.time,
    months: plan.months, windows: plan.windows, reduce: plan.reduce, views: plan.views };
}

function modisAnswer(plan, finished, tradeoff) {
  const query = planQuery(plan);
  const units = plan.reduce.op === 'trend' ? 'K/year' : 'K';
  const approximated = tradeoff ? { label: tradeoff, error: null } : null;
  const base = { units, exact: true, source: 'MODIS', query,
    views: resolveViews(query, { zeroBaseline: false }) };
  if (plan.reduce.over.includes('lat')) {
    if (plan.windows?.length) {
      const series = finished.periods.map((period) => ({
        label: period.label, start: period.start, end: period.end,
        value: period.value, cells: period.cells, units, source: 'MODIS',
      }));
      return { ...base, series, zeroBaseline: false,
        facts: buildDigest({ series, units, gaps: [], fileGaps: [], approximated }, query) };
    }
    const value = finished.periods[0]?.value ?? null;
    const values = [value];
    return { ...base, shape: [1], values, summary: Number.isFinite(value) ? summarise(values) : null,
      facts: buildDigest({ values, shape: [1], units, gaps: [], fileGaps: [], approximated }, query) };
  }
  const minLat = Math.floor((plan.bbox[1] + 90) / 0.5);
  const maxLat = Math.ceil((plan.bbox[3] + 90) / 0.5) - 1;
  const minLon = Math.floor((plan.bbox[0] + 180) / 0.5);
  const maxLon = Math.ceil((plan.bbox[2] + 180) / 0.5) - 1;
  const lats = Array.from({ length: maxLat - minLat + 1 }, (_, i) => -90 + (minLat + i + 0.5) * 0.5);
  const lons = Array.from({ length: maxLon - minLon + 1 }, (_, i) => -180 + (minLon + i + 0.5) * 0.5);
  const shape = [lats.length, lons.length];
  const values = Array(shape[0] * shape[1]).fill(null);
  for (const cell of finished.cells.values()) {
    const row = Math.round((cell.lat - lats[0]) / 0.5);
    const col = Math.round((cell.lon - lons[0]) / 0.5);
    if (row >= 0 && row < shape[0] && col >= 0 && col < shape[1])
      values[row * shape[1] + col] = cell.values[0];
  }
  const finite = values.filter(Number.isFinite);
  return { ...base, values, lats, lons, shape,
    summary: finite.length ? summarise(finite) : null,
    facts: buildDigest({ values, lats, lons, shape, units, gaps: [], fileGaps: [], approximated }, query) };
}

/** Process-local, unsigned item manifests; signed asset URLs are created only during a run. */
export class ModisJobs {
  #jobs = new Map();
  constructor({ searchImpl, readImpl = readModisItems,
    memoryCapBytes = Number(process.env.HYDROINQUIRE_MEMORY_CAP_BYTES) || DEFAULT_MEMORY_CAP,
    sleepImpl = wait, retryWaitsMs = RETRY_WAITS_MS } = {}) {
    this.searchImpl = searchImpl;
    this.readImpl = readImpl;
    this.memoryCapBytes = memoryCapBytes;
    this.sleepImpl = sleepImpl;
    this.retryWaitsMs = retryWaitsMs;
  }

  async cost(plan, suppliedItems) {
    if (!plan?.reduce) fail('MODIS cost needs a planned operation');
    let items = suppliedItems;
    if (!items) {
      if (!this.searchImpl) fail('MODIS STAC search is unavailable');
      items = await this.searchImpl({ family: plan.family, bbox: plan.bbox,
        start: plan.time.start, end: plan.time.end, platform: 'terra' });
    }
    const cost = estimateModisCost(items, { plan, memoryCapBytes: this.memoryCapBytes, bbox: plan.bbox });
    const coverageGaps = findModisCoverageGaps(items, plan.time);
    const id = randomUUID();
    const options = [1, 2, 4].map((stride) => {
      const selected = stride === 1 ? items : thinComposites(items, stride);
      const selectedCost = stride === 1 ? cost : estimateModisCost(selected,
        { plan, memoryCapBytes: this.memoryCapBytes, bbox: plan.bbox });
      const jobId = stride === 1 ? id : randomUUID();
      const tradeoff = stride === 1 ? null : thinningTradeoff(stride, selected.length, items.length);
      this.#jobs.set(jobId, { plan, items: selected, cost: selectedCost, coverageGaps, stride, tradeoff,
        state: 'costed', processedIds: new Set(), cells: new Map(), readStats: {}, itemAttempts: new Map() });
      return { stride, jobId, itemCount: selected.length, cost: selectedCost, tradeoff };
    });
    return { jobId: id, cost, product: plan.product, platform: plan.platform,
      collection: plan.collection, dateSpan: plan.time, itemCount: items.length,
      coverageGaps, limitation: cost.limitation, options };
  }

  /* One read over the items not yet processed, merged into the job's sums. */
  async #pass(job, readOptions, progress) {
    const pending = job.items.filter((item) => !job.processedIds.has(item.id));
    /* One counter for the whole job. Each pass starts it at the items already
       processed, so a retry carries on from there instead of restarting at 0,
       and the reader adds one per item it finishes. A pass is a retry when any
       item in it has been attempted before, which also covers a run the page
       re-submitted after a failure. */
    progress.total = job.items.length;
    progress.done = job.processedIds.size;
    progress.retrying = pending.some((item) => job.itemAttempts.has(item.id)) ? pending.length : 0;
    for (const item of pending) job.itemAttempts.set(item.id, (job.itemAttempts.get(item.id) ?? 0) + 1);
    const read = await this.readImpl(pending, { bbox: job.plan.bbox,
      plan: job.plan, ...readOptions, progress });
    for (const [name, value] of Object.entries(read.stats ?? {}))
      if (typeof value === 'number') job.readStats[name] = (job.readStats[name] ?? 0) + value;
    const failures = read.stats?.failures ?? [];
    const failedIds = new Set(failures.map((failure) => failure.itemId));
    if ((read.stats?.filesFailed ?? 0) > 0 && failedIds.size === 0)
      fail('MODIS read was incomplete, but the reader did not identify which items failed; progress was not advanced.');
    const successful = pending.filter((item) => !failedIds.has(item.id));
    for (const item of successful) job.processedIds.add(item.id);
    for (const [key, incoming] of read.cells ?? []) {
      const existing = job.cells.get(key);
      if (!existing) {
        const copy = { ...incoming, itemIds: [...(incoming.itemIds ?? [])] };
        if (incoming.accumulators) copy.accumulators = structuredClone(incoming.accumulators);
        job.cells.set(key, copy);
        continue;
      }
      existing.accumulators ??= new Map();
      mergeAccumulators(existing.accumulators, incoming.accumulators);
      existing.itemIds = [...new Set([...(existing.itemIds ?? []), ...(incoming.itemIds ?? [])])].sort();
    }
    return { failedIds, failures };
  }

  /** `progress`, if given, is filled in as the run goes: { total, done, retrying }. */
  async run(jobId, { readOptions = {}, progress = {} } = {}) {
    const job = this.#jobs.get(jobId);
    if (!job) fail('MODIS cost approval expired or was not found; prepare the cost again');
    if (job.state !== 'costed') fail('this MODIS job has already been run');
    if (!job.cost.allowed) fail(`MODIS run refused before any pixel read: estimated aggregation memory ${(job.cost.memoryBytes / 1e6).toFixed(0)} MB exceeds the ${(job.cost.memoryCapBytes / 1e6).toFixed(0)} MB limit.`);
    job.state = 'running';
    /* Where this request picked the job up. A run the page re-submits after a
       failure starts near the end, and a time-left figure has to come from
       what THIS request has read, or the last few items look instant. */
    progress.startedFrom = job.processedIds.size;
    try {
      let { failedIds, failures } = await this.#pass(job, readOptions, progress);
      for (const ms of this.retryWaitsMs) {
        if (failedIds.size === 0) break;
        await this.sleepImpl(ms);
        ({ failedIds, failures } = await this.#pass(job, readOptions, progress));
      }
      if (failedIds.size > 0) {
        job.state = 'costed';
        throw Object.assign(new Error(`MODIS read incomplete (${failedIds.size} items failed); ${job.processedIds.size} completed items are held in memory and will be reused on retry. ${failureList(failedIds, failures)}`), { retryable: true });
      }
      if (job.processedIds.size !== job.items.length)
        fail('MODIS read returned without processing every costed item.');
      const finished = makeModisFold(job.plan).finish(job.cells);
      const answer = modisAnswer(job.plan, finished, job.tradeoff);
      job.state = 'complete';
      return {
        ok: true, ...answer,
        product: job.plan.product, platform: job.plan.platform, collection: job.plan.collection,
        itemIds: job.items.map((item) => item.id), cost: job.cost,
        ...(job.stride > 1 ? { thinned: { stride: job.stride, tradeoff: job.tradeoff } } : {}),
        read: { ...job.readStats, filesFailed: 0,
          retriedItems: [...job.itemAttempts.values()].filter((count) => count > 1).length,
          failures: undefined },
        stats: { ...job.readStats, readAmplification: 1 },
        provenance: {
          source: 'NASA MODIS Terra MOD11A2 V061 via Microsoft Planetary Computer',
          itemCount: job.items.length, dateSpan: job.plan.time,
          coverageGaps: job.coverageGaps, spatialResolutionDeg: 0.5,
          limitations: [...(job.tradeoff ? [job.tradeoff] : []),
            'Daily values are estimated from quality-screened 8-day composite means.'],
        },
      };
    } catch (error) {
      if (job.state === 'running') job.state = 'costed';
      throw error;
    }
  }
}
