// lib/monthly-store.mjs - derived monthly counters for later maps and series.
import './env.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CAP = 50 * 1024 * 1024;
const dir = () => join(process.env.HYDROINQUIRE_CACHE_DIR || 'cache', 'monthly');

export function monthlyBlockSize(shape, months) {
  let block = 1;
  while (Math.ceil(shape[0] / block) * Math.ceil(shape[1] / block) * months * 16 > CAP)
    block++;
  return block;
}

export function makeMonthly(shape, blockSize = 1) {
  return { shape, blockSize, months: new Map() };
}

function size(store) {
  return Math.ceil(store.shape[0] / store.blockSize) *
    Math.ceil(store.shape[1] / store.blockSize);
}

export function foldMonthly(store, key, cell, value) {
  if (!store || !Number.isFinite(value) || !key) return;
  const { shape, blockSize } = store;
  const width = Math.ceil(shape[1] / blockSize);
  const col = cell % shape[1], row = Math.floor(cell / shape[1]);
  const i = Math.floor(row / blockSize) * width + Math.floor(col / blockSize);
  let month = store.months.get(key);
  if (!month) {
    const n = size(store);
    month = { sum: new Float64Array(n), count: new Float64Array(n),
      min: new Float64Array(n).fill(Infinity), max: new Float64Array(n).fill(-Infinity) };
    store.months.set(key, month);
  }
  month.sum[i] += value;
  month.count[i]++;
  if (value < month.min[i]) month.min[i] = value;
  if (value > month.max[i]) month.max[i] = value;
}

export function mergeMonthly(a, b) {
  if (!a || !b || String(a.shape) !== String(b.shape) || a.blockSize !== b.blockSize)
    throw new Error('cannot merge monthly cells from different grids');
  for (const [key, from] of b.months) {
    let into = a.months.get(key);
    if (!into) {
      into = { sum: new Float64Array(size(a)), count: new Float64Array(size(a)),
        min: new Float64Array(size(a)).fill(Infinity),
        max: new Float64Array(size(a)).fill(-Infinity) };
      a.months.set(key, into);
    }
    for (let i = 0; i < into.count.length; i++) {
      into.sum[i] += from.sum[i]; into.count[i] += from.count[i];
      into.min[i] = Math.min(into.min[i], from.min[i]);
      into.max[i] = Math.max(into.max[i], from.max[i]);
    }
  }
  return a;
}

export function monthlyKey(query) {
  const kind = (query.reduce?.over ?? []).includes('lat') ? 'area' : 'cells';
  const source = query.variant?.of && query.variant?.id
    ? [query.variant.of, query.variant.id] : query.family ?? query.source;
  const material = JSON.stringify([kind, kind === 'area' && query.reduce?.op === 'sum' ? 'sum' : null,
    source, query.variable,
    query.level ?? null, query.derived ?? null,
    (query.bbox ?? []).map(v => Number(v).toFixed(4)),
    query.geometry ? createHash('sha256').update(JSON.stringify(query.geometry)).digest('hex') : null,
    query.time?.step ?? 1]);
  return createHash('sha256').update(material).digest('hex').slice(0, 24);
}

const pathOf = key => join(dir(), `${key}.mcs`);

/* Months already saved for this box are kept, and a month read again
   replaces its old copy: a second question over the same place must add to
   the store, not wipe what the first one paid for. Over the cap the new
   months alone are kept, and if even they do not fit nothing is written --
   the store makes later maps free, and failing an answer that already
   succeeded over it would be the wrong trade. */
export function saveMonthly(key, query, store, lats, lons, units, { complete = true } = {}) {
  if (!complete) return false;
  let window = query.time;
  const newComplete = new Set([...store.months.keys()].filter((key) => {
    const y = Math.floor(key / 100), m = key % 100;
    const first = `${y}-${String(m).padStart(2, '0')}-01`;
    const last = `${y}-${String(m).padStart(2, '0')}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
    return query.time?.start <= first && query.time?.end >= last;
  }));
  let completeMonths = newComplete;
  const held = loadMonthly(key);
  if (held && String(held.shape) === String(store.shape) && held.blockSize === store.blockSize) {
    const merged = makeMonthly(store.shape, store.blockSize);
    for (const [k, m] of held.months) merged.months.set(k, m);
    for (const [k, m] of store.months) merged.months.set(k, m);
    if (merged.months.size * size(merged) * 16 <= CAP) {
      completeMonths = new Set(held.completeMonths);
      for (const k of store.months.keys()) {
        if (newComplete.has(k)) completeMonths.add(k);
        else completeMonths.delete(k);
      }
      store = merged;
      window = held.window && window ? {
        start: [held.window.start, window.start].sort()[0],
        end: [held.window.end, window.end].sort().at(-1) } : window ?? held.window;
    }
  }
  const keys = [...store.months.keys()].sort((a, b) => a - b);
  if (keys.length * size(store) * 16 > CAP) return false;
  const head = Buffer.from(JSON.stringify({ version: 1, query: {
    source: query.source, variable: query.variable, bbox: query.bbox,
    geometry: query.geometry ?? null }, window,
    shape: store.shape, blockSize: store.blockSize, lats, lons, units, keys,
    completeKeys: [...completeMonths] }));
  const n = size(store), out = Buffer.allocUnsafe(4 + head.length + keys.length * n * 16);
  out.writeUInt32LE(head.length, 0); head.copy(out, 4);
  let at = 4 + head.length;
  for (const key of keys) {
    const month = store.months.get(key);
    for (const field of ['sum', 'count', 'min', 'max'])
      for (let i = 0; i < n; i++, at += 4)
        out.writeFloatLE(Number.isFinite(month[field][i]) ? month[field][i] : NaN, at);
  }
  mkdirSync(dir(), { recursive: true });
  writeFileSync(pathOf(key), out);
  return true;
}

export function loadMonthly(key) {
  try {
    const bytes = readFileSync(pathOf(key));
    const length = bytes.readUInt32LE(0);
    const head = JSON.parse(bytes.subarray(4, 4 + length).toString('utf8'));
    if (head.version !== 1) return null;
    const store = makeMonthly(head.shape, head.blockSize);
    const n = size(store);
    if (bytes.length !== 4 + length + head.keys.length * n * 16) return null;
    let at = 4 + length;
    for (const key of head.keys) {
      const month = {};
      for (const field of ['sum', 'count', 'min', 'max']) {
        month[field] = new Float64Array(n);
        for (let i = 0; i < n; i++, at += 4) month[field][i] = bytes.readFloatLE(at);
      }
      store.months.set(key, month);
    }
    return { ...store, window: head.window, query: head.query,
      completeMonths: new Set(head.completeKeys ?? []),
      lats: head.lats, lons: head.lons, units: head.units };
  } catch { return null; }
}

function periodMean(store, i, first, second, monthNumber = null) {
  let sum = 0, count = 0;
  for (const [key, month] of store.months) {
    if (key < first || key > second ||
        (monthNumber && key % 100 !== monthNumber) || !month.count[i]) continue;
    sum += month.sum[i] / month.count[i]; count++;
  }
  return count ? sum / count : null;
}

/* What a period of the store holds: its calendar months, and whether the
   period is whole years. A period named in months ("January 2020") needs
   every one of those months saved. A period of whole years ("the 2000s")
   needs every year present holding the same months, so "2000s against
   2010s" from a store that has 2005-2012 is not answered as 2005-09 against
   2010-12 under the wrong label. Null when the store cannot say. */
function periodHeld(store, [first, second]) {
  const whole = first % 100 === 1 && second % 100 === 12;
  const keys = new Set([...store.months.keys()].filter((k) => k >= first && k <= second));
  if (!whole) {
    const months = [];
    for (let k = first; k <= second; k = k % 100 === 12 ? k + 89 : k + 1) {
      if (!keys.has(k)) return null;
      months.push(k % 100);
    }
    return { whole, months };
  }
  const byYear = new Map();
  for (const key of keys) {
    const y = Math.floor(key / 100);
    if (!byYear.has(y)) byYear.set(y, new Set());
    byYear.get(y).add(key % 100);
  }
  const sets = [];
  for (let y = Math.floor(first / 100); y <= Math.floor(second / 100); y++) {
    if (!byYear.has(y)) return null;
    sets.push([...byYear.get(y)].sort((a, b) => a - b).join());
  }
  return sets.every((m) => m === sets[0]) ? { whole, months: sets[0].split(',').map(Number) } : null;
}

/** One area value per complete period, or null if any requested month is absent. */
export function seriesFromMonthly(store, windows, months = null, op = 'mean') {
  if (!['mean', 'sum', 'min', 'max'].includes(op)) return null;
  const series = [];
  for (const window of windows) {
    const start = new Date(`${window.start}T00:00:00Z`);
    const end = new Date(`${window.end}T00:00:00Z`);
    let sum = 0, count = 0, min = Infinity, max = -Infinity;
    const seen = new Set();
    for (let y = start.getUTCFullYear(); y <= end.getUTCFullYear(); y++) {
      for (let m = 1; m <= 12; m++) {
        const first = Date.UTC(y, m - 1, 1), last = Date.UTC(y, m, 0);
        if (first < start.getTime() || last > end.getTime() ||
            (months && !months.includes(m))) continue;
        const month = store.months.get(y * 100 + m);
        if (!month || (store.completeMonths && !store.completeMonths.has(y * 100 + m))) return null;
        for (let i = 0; i < month.count.length; i++) {
          sum += month.sum[i]; count += month.count[i];
          if (month.count[i]) {
            min = Math.min(min, month.min[i]); max = Math.max(max, month.max[i]);
            seen.add(i);
          }
        }
      }
    }
    if (!count) return null;
    series.push({ label: window.label, start: window.start, end: window.end,
      value: op === 'mean' ? sum / count : op === 'sum' ? sum : op === 'min' ? min : max,
      cells: seen.size, source: 'monthly-store' });
  }
  return series;
}

/** One value per complete calendar year of an area answer. */
export function yearlyFromMonthly(store, window, months, op) {
  if (!['mean', 'sum', 'min', 'max'].includes(op) || !window || !store?.completeMonths)
    return null;
  const firstYear = Number(window.start.slice(0, 4));
  const lastYear = Number(window.end.slice(0, 4));
  if (lastYear <= firstYear) return null;
  const series = [];
  for (let year = firstYear; year <= lastYear; year++) {
    let sum = 0, count = 0, min = Infinity, max = -Infinity;
    for (let m = 1; m <= 12; m++) {
      if (months?.length && !months.includes(m)) continue;
      const start = `${year}-${String(m).padStart(2, '0')}-01`;
      const end = `${year}-${String(m).padStart(2, '0')}-${String(new Date(Date.UTC(year, m, 0)).getUTCDate()).padStart(2, '0')}`;
      if (start < window.start || end > window.end) return null;
      const key = year * 100 + m, month = store.months.get(key);
      if (!month || !store.completeMonths.has(key)) return null;
      for (let i = 0; i < month.count.length; i++) {
        if (!month.count[i]) continue;
        sum += month.sum[i]; count += month.count[i];
        min = Math.min(min, month.min[i]); max = Math.max(max, month.max[i]);
      }
    }
    if (!count) return null;
    series.push({ label: String(year), start: `${year}-01-01`, end: `${year}-12-31`,
      value: op === 'mean' ? sum / count : op === 'sum' ? sum : op === 'min' ? min : max,
      count });
  }
  return series;
}

/**
 * A per-cell map from the saved monthly counters, or null when the store
 * cannot answer the request honestly (the caller then costs a fresh read).
 */
export function mapFromMonthly(store, request) {
  const { shape, blockSize } = store;
  const ny = Math.ceil(shape[0] / blockSize), nx = Math.ceil(shape[1] / blockSize);
  const values = Array(ny * nx).fill(null);
  const keys = [...store.months.keys()].sort((a, b) => a - b);
  let months = null;
  if (request.kind === 'difference') {
    const a = periodHeld(store, request.first), b = periodHeld(store, request.second);
    if (!a || !b || (a.whole && b.whole && a.months.join() !== b.months.join())) return null;
    months = a.whole && b.whole ? a.months : null;
  }
  for (let i = 0; i < values.length; i++) {
    if (request.kind === 'difference') {
      const a = periodMean(store, i, ...request.first);
      const b = periodMean(store, i, ...request.second);
      values[i] = a == null || b == null ? null : b - a;
    } else if (request.kind === 'month') {
      values[i] = periodMean(store, i, keys[0], keys.at(-1), request.month);
    } else if (request.kind === 'hottest' || request.kind === 'coldest') {
      const means = Array.from({ length: 12 }, (_, j) =>
        periodMean(store, i, keys[0], keys.at(-1), j + 1));
      const candidates = means.map((v, j) => [v, j + 1]).filter(([v]) => v !== null);
      candidates.sort((a, b) => request.kind === 'hottest' ? b[0] - a[0] : a[0] - b[0]);
      values[i] = candidates[0]?.[1] ?? null;
    } else if (request.kind === 'trend') {
      /* Fitted to each month's departure from that calendar month's own
         average. A line through the raw monthly means leans on the season
         whenever the window does not start and end at the same point of the
         year: July 2010 to June 2013 at a true +0.5 K/year fitted -0.68. */
      const points = keys.map((key) => {
        const month = store.months.get(key);
        return month.count[i] ? { m: key % 100, x: Math.floor(key / 100) + ((key % 100) - 0.5) / 12,
          y: month.sum[i] / month.count[i] } : null;
      }).filter(Boolean);
      if (new Set(points.map((p) => Math.floor(p.x))).size < 2) continue;
      const clim = new Map();
      for (const p of points) {
        const c = clim.get(p.m) ?? { x: 0, y: 0, n: 0 };
        c.x += p.x; c.y += p.y; c.n++; clim.set(p.m, c);
      }
      let sxy = 0, sxx = 0;
      for (const p of points) {
        const c = clim.get(p.m);
        const dx = p.x - c.x / c.n, dy = p.y - c.y / c.n;
        sxy += dx * dy; sxx += dx * dx;
      }
      values[i] = sxx ? sxy / sxx : null;
    }
  }
  const middle = (coords, j) => coords?.[Math.min(coords.length - 1,
    j * blockSize + Math.floor((Math.min(blockSize, coords.length - j * blockSize) - 1) / 2))];
  return { shape: [ny, nx], values,
    lats: Array.from({ length: ny }, (_, j) => middle(store.lats, j)),
    lons: Array.from({ length: nx }, (_, j) => middle(store.lons, j)),
    units: request.kind === 'trend' ? `${store.units ?? ''}/year`
      : request.kind === 'hottest' || request.kind === 'coldest' ? 'month' : store.units,
    blockSize, months,
    ...(blockSize > 1 ? { note: `Each value covers ${blockSize} by ${blockSize} native cells, ` +
      'coarsened so the saved monthly values stay under 50 MB.' } : {}) };
}
