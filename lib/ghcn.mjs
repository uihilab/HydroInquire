import './env.mjs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { insideGeometry } from './geometry.mjs';
import { safeFetch } from './sources/safety.mjs';

const BASE = 'https://noaa-ghcn-pds.s3.amazonaws.com';
const MONTH = 30 * 24 * 60 * 60 * 1000;

export function parseStations(text) {
  const stations = new Map();
  for (const line of text.split(/\r?\n/)) {
    const id = line.slice(0, 11).trim();
    const lat = Number(line.slice(12, 20));
    const lon = Number(line.slice(21, 30));
    const elevation = Number(line.slice(31, 37));
    if (id && Number.isFinite(lat) && Number.isFinite(lon))
      stations.set(id, { id, name: line.slice(41, 71).trim(), lat, lon, elevation });
  }
  return stations;
}

export function parseInventory(text) {
  const inventory = new Map();
  for (const line of text.split(/\r?\n/)) {
    const id = line.slice(0, 11).trim();
    const element = line.slice(31, 35).trim();
    const first = Number(line.slice(36, 40));
    const last = Number(line.slice(41, 45));
    if (!id || !['TMAX', 'TMIN'].includes(element) || !Number.isInteger(first) || !Number.isInteger(last)) continue;
    const item = inventory.get(id) ?? {};
    const old = item[element];
    item[element] = old ? [Math.min(old[0], first), Math.max(old[1], last)] : [first, last];
    inventory.set(id, item);
  }
  return inventory;
}

async function indexText(file, { fetchImpl, cacheDir, now }) {
  const path = join(cacheDir, 'ghcn', file);
  try {
    const info = await stat(path);
    if (now - info.mtimeMs < MONTH) return { text: await readFile(path, 'utf8'), bytes: 0 };
  } catch { /* An absent index is fetched below. */ }
  const response = await safeFetch(`${BASE}/${file}`, { fetchImpl, timeoutMs: 120_000 });
  if (!response.ok) throw new Error(`GHCN ${file}: HTTP ${response.status}`);
  const text = await response.text();
  await mkdir(join(cacheDir, 'ghcn'), { recursive: true });
  await writeFile(path, text);
  return { text, bytes: Buffer.byteLength(text) };
}

export async function stationIndex({ fetchImpl = globalThis.fetch,
  cacheDir = process.env.HYDROINQUIRE_CACHE_DIR || 'cache', now = Date.now() } = {}) {
  const [stationFile, inventoryFile] = await Promise.all([
    indexText('ghcnd-stations.txt', { fetchImpl, cacheDir, now }),
    indexText('ghcnd-inventory.txt', { fetchImpl, cacheDir, now }),
  ]);
  return { stations: parseStations(stationFile.text), inventory: parseInventory(inventoryFile.text),
    bytesFetched: stationFile.bytes + inventoryFile.bytes,
    filesFetched: Number(stationFile.bytes > 0) + Number(inventoryFile.bytes > 0) };
}

export function stationsIn(index, geometry, bbox, { years, elements = ['TMAX', 'TMIN'] }) {
  const [west, south, east, north] = bbox;
  return [...index.stations.values()].filter((station) => {
    if (station.lon < west || station.lon > east || station.lat < south || station.lat > north) return false;
    if (geometry && !insideGeometry(geometry, station.lon, station.lat)) return false;
    const inventory = index.inventory.get(station.id);
    return elements.every((element) => inventory?.[element]?.[0] <= years[0] &&
      inventory[element][1] >= years[1]);
  });
}

async function batches(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]);
    }
  }));
  return results;
}

export async function stationCost(ids, { fetchImpl = globalThis.fetch } = {}) {
  const lengths = await batches(ids, 16, async (id) => {
    try {
      const response = await safeFetch(`${BASE}/csv/by_station/${encodeURIComponent(id)}.csv`,
        { fetchImpl, method: 'HEAD', timeoutMs: 30_000 });
      const length = Number(response.headers.get('content-length'));
      return response.ok && Number.isFinite(length) && length > 0 ? length : null;
    } catch { return null; }
  });
  return { files: lengths.filter((n) => n !== null).length,
    bytes: lengths.reduce((sum, n) => sum + (n ?? 0), 0),
    missing: ids.filter((_, i) => lengths[i] === null) };
}

export async function readStation(id, { fetchImpl = globalThis.fetch, years } = {}) {
  const response = await safeFetch(`${BASE}/csv/by_station/${encodeURIComponent(id)}.csv`,
    { fetchImpl, timeoutMs: 120_000 });
  if (!response.ok) throw new Error(`GHCN ${id}: HTTP ${response.status}`);
  const daily = new Map();
  for (const line of (await response.text()).split(/\r?\n/).slice(1)) {
    const row = line.split(',');
    if (row.length < 6 || row[5]?.trim() || !['TMAX', 'TMIN'].includes(row[2])) continue;
    const year = Number(row[1]?.slice(0, 4));
    const value = Number(row[3]);
    if (!Number.isInteger(year) || years && (year < years[0] || year > years[1]) || !Number.isFinite(value)) continue;
    const item = daily.get(row[1]) ?? {};
    item[row[2].toLowerCase()] = value / 10;
    daily.set(row[1], item);
  }
  return { id, daily };
}

export function stationClimatology(daily, [start, end], { minYears = 0.8, minDayFraction = 0.8 } = {}) {
  const byYear = new Map();
  for (const [date, { tmax, tmin }] of daily) {
    const year = Number(date.slice(0, 4));
    if (year < start || year > end || !Number.isFinite(tmax) || !Number.isFinite(tmin)) continue;
    const item = byYear.get(year) ?? { days: 0, total: 0 };
    item.days++;
    item.total += (tmax + tmin) / 2;
    byYear.set(year, item);
  }
  let completeYears = 0, total = 0, days = 0;
  for (let year = start; year <= end; year++) {
    const expected = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86_400_000;
    const item = byYear.get(year);
    if (!item || item.days < minDayFraction * expected) continue;
    completeYears++;
    total += item.total;
    days += item.days;
  }
  return { value: days ? total / days : null, completeYears,
    ok: days > 0 && completeYears >= minYears * (end - start + 1) };
}

export function stationSeasonSeries(daily, [start, end], { months, minDayFraction = 0.8 } = {}) {
  const selected = new Set(months);
  const byYear = new Map();
  for (const [date, { tmax, tmin }] of daily) {
    const year = Number(date.slice(0, 4)), month = Number(date.slice(4, 6));
    if (year < start || year > end || !selected.has(month) ||
        !Number.isFinite(tmax) || !Number.isFinite(tmin)) continue;
    const item = byYear.get(year) ?? { days: 0, total: 0 };
    item.days++;
    item.total += (tmax + tmin) / 2;
    byYear.set(year, item);
  }
  let completeYears = 0;
  const series = [];
  for (let year = start; year <= end; year++) {
    const expected = months.reduce((sum, month) => sum +
      (Date.UTC(year, month, 1) - Date.UTC(year, month - 1, 1)) / 86_400_000, 0);
    const item = byYear.get(year);
    const value = item && item.days >= minDayFraction * expected ? item.total / item.days : null;
    if (value !== null) completeYears++;
    const first = Math.min(...months), last = Math.max(...months);
    series.push({ label: String(year), start: `${year}-${String(first).padStart(2, '0')}-01`,
      end: new Date(Date.UTC(year, last, 0)).toISOString().slice(0, 10), value });
  }
  return { series, completeYears };
}

export function stationsCanAnswer(consumerKind, stations, { years, minYears = 0.8 } = {}) {
  const usable = consumerKind === 'relate'
    ? stations.filter((s) => Number.isFinite(s.elevation) && s.elevation !== -999.9) : stations;
  const count = usable.length;
  const elevations = consumerKind === 'relate' ? usable.map((s) => s.elevation) : [];
  const low = elevations.length ? Math.min(...elevations) : null;
  const high = elevations.length ? Math.max(...elevations) : null;
  const enough = consumerKind === 'relate' ? count >= 10 && high - low >= 1000 : count >= 1;
  if (enough) return { ok: true };
  const window = years ? `${years[0]}–${years[1]}` : 'the requested';
  const span = elevations.length ? `, and they span${high - low < 1000 ? ' only' : ''} ` +
    `${Math.round(low)}–${Math.round(high)} m` : '';
  return { ok: false, reason: `only ${count} stations have usable ${window} records ` +
    `(at least ${Math.round(minYears * 100)}% of years)${span}` };
}

/** What this archive is, for the archive tiles. Facts probed 2026-11-02. */
export const GHCN_INFO = Object.freeze({
  id: 'ghcn', title: 'GHCN-Daily stations', provider: 'NOAA, on AWS Open Data',
  holds: 'Daily maximum and minimum temperature measured at weather stations worldwide',
  coverage: { start: '1763-01-01', end: null },
  usedBy: 'the step that finds and reads weather stations',
});
