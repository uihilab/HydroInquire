// CDS's point service keeps years of hourly values together at one location.
// The CSV becomes a one-cell store so the ordinary fold and daily resample
// path, including derived wind, has one definition for both CDS and ARCO.
import { inflateRawSync } from 'node:zlib';
import { CDS_BASE, dataKeys, cdsDownloads } from '../data-keys.mjs';
import { reduceWithStore } from '../reduce.mjs';
import { cellCount, cdsCell } from '../era5-grid.mjs';
import { DERIVED, recipeFor } from '../derived.mjs';

export const CDS_TS_PROCESS = CDS_BASE +
  '/retrieve/v1/processes/reanalysis-era5-single-levels-timeseries';
export const CDS_TS_VARS = {
  TMP: { request: '2m_temperature', column: 't2m', units: 'K' },
  DPT: { request: '2m_dewpoint_temperature', column: 'd2m', units: 'K' },
  APCP: { request: 'total_precipitation', column: 'tp', units: 'm' },
  UGRD: { request: '10m_u_component_of_wind', column: 'u10', units: 'm s-1' },
  VGRD: { request: '10m_v_component_of_wind', column: 'v10', units: 'm s-1' },
  PRES: { request: 'surface_pressure', column: 'sp', units: 'Pa' },
};
const UNITS = Object.fromEntries(Object.values(CDS_TS_VARS).map((v) => [v.column, v.units]));
const STORED = new Set(Object.keys(CDS_TS_VARS));

function pointRead(id) {
  if (CDS_TS_VARS[id]) return { mapping: CDS_TS_VARS[id], derived: undefined,
    variables: [CDS_TS_VARS[id].request] };
  const recipe = recipeFor(id, STORED);
  if (!recipe) return null;
  const parts = recipe.from.map(name => CDS_TS_VARS[name]);
  return { mapping: parts[0], variables: parts.map(part => part.request),
    derived: { id, recipe: recipe.index, from: parts.map(part => part.column) } };
}

export function pointVariables() {
  return [...STORED, ...Object.keys(DERIVED).filter(id => !STORED.has(id) && recipeFor(id, STORED))];
}

export function parseCdsCsv(text) {
  const rows = text.trim().split(/\r?\n/);
  const names = rows.shift()?.split(',');
  if (!names?.includes('valid_time') || !names.includes('latitude') || !names.includes('longitude'))
    throw new Error('CDS CSV has an invalid header');
  const measures = names.filter((name) => !['valid_time', 'latitude', 'longitude'].includes(name));
  if (!measures.length) throw new Error('CDS CSV has no values');
  const lists = Object.fromEntries(measures.map((name) => [name, []]));
  const times = [];
  let lat, lon, gaps = 0;
  for (const row of rows) {
    const cells = row.split(',');
    if (cells.length !== names.length) throw new Error('CDS CSV has a malformed row');
    const at = (name) => cells[names.indexOf(name)];
    const time = Date.parse(at('valid_time').replace(' ', 'T') + 'Z') / 1000;
    const y = Number(at('latitude')), x = Number(at('longitude'));
    if (!Number.isFinite(time) || !Number.isFinite(x) || !Number.isFinite(y)
        || (times.length && time <= times.at(-1))) throw new Error('CDS CSV has a malformed row');
    if (times.length) {
      const missing = (time - times.at(-1)) / 3600 - 1;
      if (!Number.isInteger(missing) || missing < 0) throw new Error('CDS CSV has a malformed hour');
      gaps += missing;
    }
    if (lat !== undefined && (lat !== y || lon !== x))
      throw new Error('CDS CSV contains more than one cell');
    lat = y; lon = x; times.push(time);
    for (const name of measures) {
      const raw = at(name);
      const value = raw === '' ? NaN : Number(raw);
      if (raw !== '' && !Number.isFinite(value)) throw new Error('CDS CSV has a malformed row');
      if (!Number.isFinite(value)) gaps++;
      lists[name].push(value);
    }
  }
  return { times: Float64Array.from(times),
    columns: Object.fromEntries(measures.map((name) => [name, Float32Array.from(lists[name])])),
    lat, lon, gaps };
}

export function unzipSingle(input) {
  const buf = Buffer.from(input);
  if (buf.length < 30 || buf.readUInt32LE(0) !== 0x04034b50)
    throw new Error('CDS asset is not a ZIP file');
  const flags = buf.readUInt16LE(6), method = buf.readUInt16LE(8);
  const size = buf.readUInt32LE(18);
  const offset = 30 + buf.readUInt16LE(26) + buf.readUInt16LE(28);
  if (flags & 8 || offset + size > buf.length || ![0, 8].includes(method))
    throw new Error('CDS ZIP format is unsupported');
  const compressed = buf.subarray(offset, offset + size);
  return method === 8 ? inflateRawSync(compressed) : compressed;
}

function wait(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('cancelled'));
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    const abort = () => { done(); reject(new Error('cancelled')); };
    const timer = setTimeout(() => { done(); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function fetchCdsSeries({ variables, start, end, lon, lat }, {
  fetchImpl = fetch, key, base = CDS_BASE, pollMs = 3000, timeoutMs = 1_200_000,
  onStatus, now = Date.now, signal,
} = {}) {
  const started = now();
  const headers = { 'PRIVATE-TOKEN': key };
  const fetchSafe = async (url, init) => {
    if (signal?.aborted) throw new Error('cancelled');
    try { return await fetchImpl(url, { ...init, signal }); }
    catch { throw new Error(signal?.aborted ? 'cancelled' : 'CDS is unreachable'); }
  };
  const submission = await fetchSafe(`${base}/retrieve/v1/processes/reanalysis-era5-single-levels-timeseries/execution`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ inputs: { variable: variables, date: [start, end],
      location: { longitude: lon, latitude: lat }, data_format: 'csv' } }),
  });
  if (submission.status === 401) throw new Error('CDS rejected your key');
  if (submission.status === 403) {
    let body = {};
    try { body = await submission.json(); } catch { /* No message needed to identify the status. */ }
    if (/licen[cs]e/i.test(String(body.message_id ?? '') + String(body.title ?? '')))
      throw new Error('Accept the ERA5 licence on the CDS dataset page ' +
        '(https://cds.climate.copernicus.eu/datasets/reanalysis-era5-single-levels-timeseries), then retry');
    throw new Error('CDS rejected your key');
  }
  if (!submission.ok) throw new Error(`CDS submit failed (HTTP ${submission.status})`);
  let body;
  try { body = await submission.json(); }
  catch { throw new Error('CDS returned an invalid job'); }
  const monitor = body.links?.find((link) => link.rel === 'monitor')?.href;
  if (!monitor) throw new Error('CDS returned no job monitor');
  let status = body.status;
  while (!['successful', 'failed', 'rejected', 'dismissed'].includes(status)) {
    if (now() - started >= timeoutMs)
      throw new Error('CDS did not finish in time; try again or pick another option');
    onStatus?.(status === 'running' ? 'running' : 'queued at CDS');
    await wait(pollMs, signal);
    const response = await fetchSafe(monitor, { headers });
    if (!response.ok) throw new Error(`CDS job check failed (HTTP ${response.status})`);
    try { body = await response.json(); }
    catch { throw new Error('CDS returned an invalid job'); }
    status = body.status;
  }
  if (status !== 'successful') {
    const reason = String(body.title ?? body.message ?? 'unknown reason')
      .replaceAll(key, '[redacted]').replaceAll(encodeURIComponent(key), '[redacted]');
    throw new Error(`CDS could not run the request: ${reason}`);
  }
  onStatus?.('downloading');
  const result = await fetchSafe(`${monitor}/results`, { headers });
  if (!result.ok) throw new Error(`CDS results failed (HTTP ${result.status})`);
  let asset;
  try { asset = (await result.json()).asset?.value; }
  catch { throw new Error('CDS returned invalid results'); }
  if (!asset?.href) throw new Error('CDS returned no asset');
  const download = await fetchSafe(asset.href, {});
  if (!download.ok) throw new Error(`CDS download failed (HTTP ${download.status})`);
  const bytes = Buffer.from(await download.arrayBuffer());
  const contents = asset.type === 'application/zip' ? unzipSingle(bytes) : bytes;
  const parsed = parseCdsCsv(contents.toString('utf8'));
  const firstExpected = Date.parse(String(start).includes('T') ? start : `${start}T00:00:00Z`) / 1000;
  const lastExpected = Date.parse(String(end).includes('T') ? end : `${end}T23:00:00Z`) / 1000;
  const first = parsed.times[0], last = parsed.times.at(-1);
  if (!Number.isFinite(first) || first < firstExpected || last > lastExpected)
    throw new Error('CDS CSV is outside the requested dates');
  /* A missing first or last hour has no neighbouring row for parseCdsCsv to
     compare. Count those against the requested UTC window as well. */
  const edgeGaps = (first - firstExpected + lastExpected - last) / 3600;
  return { ...parsed, gaps: parsed.gaps + edgeGaps,
    bytesDownloaded: bytes.length };
}

export function memoryStore(parsed) {
  return {
    async meta(name) {
      if (!parsed.columns[name]) throw new Error(`CDS CSV has no ${name} column`);
      const n = parsed.times.length;
      return { name, shape: [n, 1, 1], chunks: [n, 1, 1], dtype: '<f4',
        fillValue: NaN, attrs: { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'], units: UNITS[name] ?? null } };
    },
    async coord(name) {
      if (name === 'time') return { values: parsed.times,
        attrs: { units: 'seconds since 1970-01-01 00:00:00', calendar: 'standard' } };
      if (name === 'lat') return { values: Float64Array.of(parsed.lat), attrs: {} };
      if (name === 'lon') return { values: Float64Array.of(parsed.lon), attrs: {} };
      throw new Error('unknown CDS coordinate');
    },
    async chunk(info) { return { values: parsed.columns[info.name] ?? parsed.columns[info.variable],
      compressedLength: 0 }; },
  };
}

function gapsForWindow(parsed, time) {
  const first = Date.parse(`${time.start}T00:00:00Z`) / 1000;
  const last = Date.parse(`${time.end ?? time.start}T23:00:00Z`) / 1000;
  const columns = Object.values(parsed.columns);
  let previous = first - 3600, gaps = 0;
  for (let i = 0; i < parsed.times.length; i++) {
    const at = parsed.times[i];
    if (at < first || at > last) continue;
    gaps += (at - previous) / 3600 - 1;
    for (const column of columns)
      if (!Number.isFinite(column[i])) gaps++;
    previous = at;
  }
  return gaps + (last - previous) / 3600;
}

export const cdsTimeseries = {
  id: 'cds-timeseries',
  match(source) { return source === CDS_TS_PROCESS; },
  async probe(source) { return { source, format: 'csv', variables: pointVariables() }; },
  async covers(_probe, query) { return { ok: !!pointRead(query.variable),
    why: pointRead(query.variable) ? undefined : 'variable not carried by CDS' }; },
  async reduce(_probe, query) {
    const key = dataKeys()?.cds;
    if (!key) throw new Error('needs a CDS key');
    const read = pointRead(query.variable);
    if (!read) throw new Error('variable not carried by CDS');
    if (cellCount(query.bbox) !== 1)
      throw new Error('the CDS point service answers a single place');
    const { mapping, variables, derived } = read;
    const [cellLat, cellLon] = cdsCell(query.bbox);
    const window = query.cdsWindow ?? query.time;
    const downloads = cdsDownloads();
    const cacheKey = JSON.stringify([variables, cellLat, cellLon, window.start, window.end]);
    let work = downloads?.get(cacheKey);
    const cached = !!work;
    if (!work) {
      work = fetchCdsSeries({ variables, start: window.start,
        end: window.end, lon: cellLon, lat: cellLat }, { key,
        onStatus: (status) => { if (query.progress) query.progress.phase = status; },
        signal: query.signal });
      downloads?.set(cacheKey, work);
      work.catch(() => downloads?.delete(cacheKey));
    }
    const parsed = await work;
    const result = await reduceWithStore(memoryStore(parsed), { ...query,
      variable: mapping.column,
      bbox: [parsed.lon - 0.125, parsed.lat - 0.125,
        parsed.lon + 0.125, parsed.lat + 0.125], geometry: undefined,
      derived });
    return { ...result, stats: { ...result.stats, requests: cached ? 0 : 1,
      chunksTouched: 0, bytesDownloaded: cached ? 0 : parsed.bytesDownloaded },
      gaps: gapsForWindow(parsed, query.time),
      source: 'ERA5 point time series (CDS)', cell: [parsed.lat, parsed.lon] };
  },
};
