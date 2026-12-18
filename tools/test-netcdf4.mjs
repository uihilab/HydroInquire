#!/usr/bin/env node
// tools/test-netcdf4.mjs - the NetCDF4/HDF5 adapter and the store under it.
//
// Offline by construction. HydroSlice does the HDF5 reading (openChunkMap maps a
// variable's chunks, decodeChunkBytes decodes one); what is tested here is the
// seam: the Zarr-shaped store built on top of them, the per-file windows, the
// merge across days, and that nothing ever asks for a whole file.
//
// The three HydroSlice entry points are injected, so the fake file below is a
// [24, 4, 6] grid whose every value is a known formula of its day, hour, row
// and column:
//
//     v = 1000 + day * 100 + t + y * 0.1 + x * 0.01
//
// That makes every expected figure arithmetic rather than a copy of the code
// under test.
//
// HYDROINQUIRE_LIVE=1 also runs the real bucket (the section at the bottom).

import '../lib/env.mjs';
import { readFile } from 'node:fs/promises';
import { openHdf5Store } from '../lib/sources/hdf5-store.mjs';
import { netcdf4File } from '../lib/sources/netcdf4-file.mjs';
import { ADAPTERS, openSource } from '../lib/sources/index.mjs';
import { decodeTime } from 'hydroslice';
import { makeAcc, fold, finish, mergeAcc } from '../lib/fold.mjs';
import { SOURCE_FAMILIES, fillTemplate, seriesFor } from '../lib/source-templates.mjs';
import { selectChunks } from '../lib/chunkstats.mjs';
import { reduceWithStore } from '../lib/reduce.mjs';

let passed = 0, failed = 0, skipped = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) {
    if (e && e.skip) { skipped++; console.log(`SKIP (${e.message})`); return; }
    failed++; console.log('FAIL'); console.error('    ->', e.message);
  }
}
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
await test('an owned NetCDF3 upload reads its whole file through the NetCDF store', async () => {
  const bytes = await readFile(new URL('./fixtures/uploads/tmp.nc3', import.meta.url));
  const url = 'http://127.0.0.1/uploads/fixture/tmp.nc3';
  const fetchImpl = async (input) => {
    assert(String(input) === url, String(input));
    return new Response(bytes);
  };
  assert(netcdf4File.match(url), 'NetCDF adapter must claim .nc3');
  const probe = await netcdf4File.probe(url, { fetchImpl });
  const info = await probe.store.meta('t2m');
  assert(JSON.stringify(info.shape) === '[48,5,5]', JSON.stringify(info.shape));
  const result = await netcdf4File.reduce(probe, { source: 'upload-fixture', variable: 't2m',
    bbox: [-112.4, 33.2, -111.6, 34],
    time: { start: '2022-07-01', end: '2022-07-01' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
    urls: [url] });
  assert(near(result.values[0], 292.995, 1e-4), String(result.values[0]));
});
async function rejects(p) { try { await p; } catch (e) { return e; } return null; }

const FAMILY = SOURCE_FAMILIES.find((f) => f.id === 'nldas3');
const urlFor = (date) => fillTemplate(FAMILY, { date });
const DAY1 = urlFor('2015-01-01'), DAY2 = urlFor('2015-01-02');
const BASE_MS = Date.parse('2015-01-01T00:00:00Z');

/* ── a fake HDF5 file ─────────────────────────────────────────────────────── */

const NT = 24, NY = 4, NX = 6, CT = 6, CY = 2, CX = 3;
const GRID_CHUNKS = [NT / CT, NY / CY, NX / CX];                  // [4, 2, 2]
const lats = Float64Array.from({ length: NY }, (_, i) => 41.60 + i * 0.01);
const lons = Float64Array.from({ length: NX }, (_, i) => -91.60 + i * 0.01);
const BOX = [-91.61, 41.59, -91.54, 41.64];                       // every cell
const FILL = -9999;

const dayIndexOf = (url) => Math.round(
  (Date.parse(/A(\d{4})(\d{2})(\d{2})\./.exec(url).slice(1).join('-') + 'T00:00:00Z') - BASE_MS) / 86400000);
const formula = (day, t, y, x) => 1000 + day * 100 + t + y * 0.1 + x * 0.01;

/**
 * The world: counts every call, so a test can say what was and was not fetched.
 * `badUrls` fail to map; `fill` makes every decoded value the fill value.
 */
function makeWorld({ badUrls = [], fill = false, dropRef = null } = {}) {
  const w = { fetches: [], opens: [], fetchedRefs: new Map(), badUrls: new Set(badUrls) };

  const refsFor = (url) => {
    const refs = new Map();
    let n = 0;
    for (let ct = 0; ct < GRID_CHUNKS[0]; ct++)
      for (let cy = 0; cy < GRID_CHUNKS[1]; cy++)
        for (let cx = 0; cx < GRID_CHUNKS[2]; cx++) {
          /* Keyed the way the toolkit really keys them (measured on the live
             file): by the chunk's first ELEMENT on each axis, not by its chunk
             index. dropRef is spelled as a chunk index for readability. */
          const key = `${ct * CT},${cy * CY},${cx * CX}`;
          if (dropRef !== `${ct},${cy},${cx}`) refs.set(key, { address: (n + 1) * 1000, size: 50 + n, filterMask: 0 });
          n++;
        }
    return refs;
  };

  w.openChunkMapImpl = async (url, { variable, fetchImpl } = {}) => {
    w.opens.push({ url, variable, fetchImpl });
    if (w.badUrls.has(url)) throw new Error('HTTP 404 for ' + url);
    const times = Array.from({ length: NT }, (_, h) =>
      new Date(BASE_MS + dayIndexOf(url) * 86400000 + h * 3600000).toISOString().replace('.000Z', 'Z'));
    return {
      meta: {
        varName: variable, shape: [NT, NY, NX], chunkShape: [CT, CY, CX],
        dtype: { TA: Float32Array, bytes: 4, littleEndian: true },
        fillValue: FILL, filters: { compressor: 'gzip', shuffle: true, shuffleSize: 4 },
        rank: 3, latAxis: 1, lonAxis: 2, lats, lons, times, units: 'K',
      },
      refs: refsFor(url),
    };
  };

  /* A Range-honouring fetch. The body carries the file's day and the ref's
     address so decodeImpl can say which chunk it is holding. */
  w.fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const range = new Headers(init.headers ?? {}).get('range');
    w.fetches.push({ url, range, method: init.method ?? 'GET' });
    const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    if (!m) return new Response(new Uint8Array(1), { status: 200 });
    const address = Number(m[1]), size = Number(m[2]) - Number(m[1]) + 1;
    const bytes = new Uint8Array(size);
    new DataView(bytes.buffer).setUint32(0, address, true);
    bytes[4] = dayIndexOf(url);
    const key = `${url}#${address}`;
    w.fetchedRefs.set(key, (w.fetchedRefs.get(key) ?? 0) + 1);
    return new Response(bytes, { status: 206 });
  };

  w.decodeImpl = async (bytes) => {
    const address = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
    const day = bytes[4];
    let n = address / 1000 - 1;
    const cx = n % GRID_CHUNKS[2]; n = (n - cx) / GRID_CHUNKS[2];
    const cy = n % GRID_CHUNKS[1]; const ct = (n - cy) / GRID_CHUNKS[1];
    const out = new Float32Array(CT * CY * CX);
    for (let t = 0; t < CT; t++) for (let y = 0; y < CY; y++) for (let x = 0; x < CX; x++)
      out[(t * CY + y) * CX + x] = fill ? FILL
        : formula(day, ct * CT + t, cy * CY + y, cx * CX + x);
    return out;
  };

  w.deps = { fetchImpl: w.fetchImpl, openChunkMapImpl: w.openChunkMapImpl, decodeImpl: w.decodeImpl };
  return w;
}

const query = (over = {}) => ({
  variable: 'Tair', bbox: BOX,
  time: { start: '2015-01-01T10:00:00Z', end: '2015-01-01T13:00:00Z' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  ...over,
});

/** The arithmetic mean of the formula over the box, for the given (day, hour) pairs. */
function expectedMean(pairs) {
  let s = 0, n = 0;
  for (const [day, t] of pairs)
    for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) { s += formula(day, t, y, x); n++; }
  return s / n;
}
const hours = (day, a, b) => Array.from({ length: b - a + 1 }, (_, i) => [day, a + i]);

console.log('NetCDF4 adapter\n');

console.log('[which sources it claims]');

await test('takes .nc, .nc4, .h5 and .hdf5 URLs', () => {
  for (const u of ['https://example.com/a.nc', 'https://example.com/a.NC4',
    'https://example.com/a.h5', 'https://example.com/a.hdf5?versionId=3', 's3://b/k.nc', 'gs://b/k.nc'])
    assert(netcdf4File.match(u), `should claim ${u}`);
  assert(netcdf4File.match(DAY1), 'the NLDAS-3 URL');
});

await test('refuses other formats, local paths and bytes', () => {
  for (const u of ['https://example.com/a.grib2', 'https://example.com/a.zarr',
    'https://example.com/a.tif', 'https://example.com/prefix', '/tmp/a.nc', 'C:\\data\\a.nc',
    new Uint8Array(4), null, undefined])
    assert(!netcdf4File.match(u), `should not claim ${String(u)}`);
});

await test('is registered ahead of the catch-all zarr adapter, and openSource picks it', async () => {
  const ids = ADAPTERS.map((a) => a.id);
  assert(ids.indexOf('netcdf4-file') >= 0 && ids.indexOf('netcdf4-file') < ids.indexOf('zarr-prefix'),
    `registry: ${ids.join(', ')}`);
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  assert(p.adapter.id === 'netcdf4-file', p.adapter.id);
  assert(p.format === 'netcdf4', p.format);
});

console.log('\n[probe and store]');

await test('a contiguous uploaded NetCDF variable uses whole-file extraction offline', async () => {
  const bytes = new Uint8Array(await readFile(new URL('./fixtures/uploads/tmp.nc', import.meta.url)));
  let reads = 0;
  const store = openHdf5Store('http://127.0.0.1:3000/uploads/test/tmp.nc', {
    openChunkMapImpl: async (_url, { diag }) => { diag.push({ reason: 'unsupported layout: not chunked' }); return null; },
    fetchImpl: async (_url, init) => {
      assert(!new Headers(init?.headers).has('range'), 'fallback reads the local file whole');
      reads++;
      return new Response(bytes);
    },
  });
  const info = await store.meta('t2m');
  assert(JSON.stringify(info.shape) === '[48,5,5]', JSON.stringify(info.shape));
  assert(JSON.stringify(info.chunks) === '[48,5,5]', JSON.stringify(info.chunks));
  const time = await store.coord('time');
  assert(time.values.length === 48 && time.values[0] === Date.parse('2022-07-01T00:00:00Z') / 1000);
  const chunk = await store.chunk(info, [0, 0, 0]);
  assert(chunk.values.length === 48 * 5 * 5 && near(chunk.values[0], 290, 1e-4));
  const reduced = await reduceWithStore(store, {
    variable: 't2m', bbox: [-112.4, 33.2, -111.6, 34],
    time: { start: '2022-07-01', end: '2022-07-02' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  });
  assert(near(reduced.values[0], 295.995, 1e-4), `reduced mean: ${reduced.values[0]}`);
  assert(near(chunk.values.at(-1), 301.99, 1e-4) && reads === 1, `last/read count: ${chunk.values.at(-1)}/${reads}`);
});

await test('probe makes no network call', async () => {
  const w = makeWorld();
  await netcdf4File.probe(DAY1, w.deps);
  assert(w.fetches.length === 0 && w.opens.length === 0,
    `${w.fetches.length} fetches, ${w.opens.length} opens`);
});

await test('store.meta builds the Zarr-shaped info, once per variable', async () => {
  const w = makeWorld();
  const store = openHdf5Store(DAY1, w.deps);
  assert(store.kind === 'hdf5', store.kind);
  assert(!('url' in store) || store.url == null,
    'a url would make reduceWithStore try Zarr worker threads');
  assert(typeof store.blockLayout === 'undefined', 'no block reads');
  const [a, b] = await Promise.all([store.meta('Tair'), store.meta('Tair')]);
  assert(a === b && w.opens.length === 1, `opened ${w.opens.length} times`);
  assert(JSON.stringify(a.shape) === '[24,4,6]' && JSON.stringify(a.chunks) === '[6,2,3]', 'shape/chunks');
  assert(a.dtype === '<f4', a.dtype);
  assert(a.fillValue === FILL && a.order === 'C', 'fill/order');
  assert(a.compressor.id === 'hdf5' && a.filters === null, 'compressor');
  assert(a.separator === ',' && a.dimension_separator === ',',
    'chunkstats lists keys with dimension_separator; the map keys are comma-joined');
  assert(JSON.stringify(a.attrs._ARRAY_DIMENSIONS) === '["time","lat","lon"]', 'dims');
  assert(a.attrs.units === 'K', a.attrs.units);
  await store.meta('Wind_E');
  assert(w.opens.length === 2, 'another variable is another map');
});

await test('coord(time) round-trips through decodeTime to the 24 ISO hours', async () => {
  const w = makeWorld();
  const store = openHdf5Store(DAY2, w.deps);
  await store.meta('Tair');
  const { values, attrs } = await store.coord('time');
  const ms = decodeTime(values, attrs);
  assert(ms.length === 24, `${ms.length}`);
  for (let h = 0; h < 24; h++)
    assert(new Date(ms[h]).toISOString() === new Date(BASE_MS + 86400000 + h * 3600000).toISOString(),
      `hour ${h}: ${new Date(ms[h]).toISOString()}`);
  const lat = await store.coord('lat'), lon = await store.coord('lon');
  assert(lat.values[3] === lats[3] && lon.values[5] === lons[5], 'lat/lon');
});

await test('a missing time axis is refused with a reason, not guessed', async () => {
  const w = makeWorld();
  const open = w.openChunkMapImpl;
  w.openChunkMapImpl = async (...a) => { const r = await open(...a); r.meta.times = null; return r; };
  const store = openHdf5Store(DAY1, { ...w.deps, openChunkMapImpl: w.openChunkMapImpl });
  await store.meta('Tair');
  const e = await rejects(store.coord('time'));
  assert(e && /time/i.test(e.message), `${e && e.message}`);
});

await test('a variable that maps to nothing is refused naming the variable and the file', async () => {
  const w = makeWorld({ badUrls: [DAY1] });
  const e = await rejects(openHdf5Store(DAY1, w.deps).meta('Tair'));
  assert(e && /"Tair" could not be mapped in /.test(e.message) && e.message.includes(DAY1), `${e && e.message}`);
  const store = openHdf5Store(DAY1, { ...w.deps, openChunkMapImpl: async () => null });
  const e2 = await rejects(store.meta('Tair'));
  assert(e2 && /could not be mapped/.test(e2.message), `${e2 && e2.message}`);
});

await test('an absent chunk is what reduceWithStore calls absent: null', async () => {
  const w = makeWorld({ dropRef: '0,0,0' });
  const store = openHdf5Store(DAY1, w.deps);
  const info = await store.meta('Tair');
  assert((await store.chunk(info, [0, 0, 0])) === null, 'no ref means all fill');
  assert(store.chunkSize(info, [0, 0, 0]) === 0, 'and costs nothing');
  assert(w.fetches.length === 0, 'and fetches nothing');
  const c = await store.chunk(info, [1, 0, 1]);
  assert(c.requests === 1 && c.valueOffset === 0 && c.values.length === CT * CY * CX, 'a real chunk');
  assert(c.compressedLength === store.chunkSize(info, [1, 0, 1]), 'compressed length is the ref size');
  assert(w.fetches.length === 1 && /^bytes=\d+-\d+$/.test(w.fetches[0].range), 'one ranged fetch');
});

console.log('\n[the whole-file guard]');

await test('an un-ranged GET through the store is refused, a ranged one and a HEAD pass', async () => {
  const w = makeWorld();
  const store = openHdf5Store(DAY1, w.deps);
  const e = await rejects(store.fetchImpl(DAY1));
  assert(e && /Range/i.test(e.message), `${e && e.message}`);
  assert(await rejects(store.fetchImpl(DAY1, { method: 'GET' })), 'an explicit GET');
  assert(await rejects(store.fetchImpl(DAY1, { headers: {} })), 'headers without a Range');
  assert(w.fetches.length === 0, 'nothing reached the network');
  await store.fetchImpl(DAY1, { headers: { Range: 'bytes=0-9' } });
  await store.fetchImpl(DAY1, { method: 'HEAD' });
  assert(w.fetches.length === 2, `${w.fetches.length}`);
});

await test('the map is opened through the guarded fetch, not the raw one', async () => {
  const w = makeWorld();
  const store = openHdf5Store(DAY1, w.deps);
  await store.meta('Tair');
  assert(w.opens[0].fetchImpl === store.fetchImpl, 'openChunkMap must receive the guard');
});

console.log('\n[reduce]');

await test('mean over the box for 10:00Z-13:00Z equals the formula, and only the needed chunks are fetched once', async () => {
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  const r = await p.adapter.reduce(p, query({ urls: [DAY1] }));
  const want = expectedMean(hours(0, 10, 13));
  assert(near(r.values[0], want), `got ${r.values[0]}, want ${want}`);
  assert(r.units === 'K' && r.exact === true, 'contract');
  assert(r.stats.filesRead === 1 && r.stats.filesMissing === 0, JSON.stringify(r.stats));
  /* Hours 10-13 sit in time chunks 1 (6-11) and 2 (12-17): 2 x 2 x 2 chunks. */
  assert(w.fetchedRefs.size === 8, `${w.fetchedRefs.size} distinct refs`);
  for (const [k, n] of w.fetchedRefs) assert(n === 1, `${k} fetched ${n} times`);
  for (const k of w.fetchedRefs.keys()) {
    const ct = Math.floor((Number(k.split('#')[1]) / 1000 - 1) / 4);
    assert(ct === 1 || ct === 2, `a time chunk outside the window was fetched: ${k}`);
  }
  assert(r.stats.requests === 8 && r.stats.chunksTouched === 8, JSON.stringify(r.stats));
  assert(r.stats.bytesCompressed === [...w.fetchedRefs.keys()]
    .reduce((s, k) => s + 50 + (Number(k.split('#')[1]) / 1000 - 1), 0), 'compressed bytes are the ref sizes');
});

await test('an area answer reports the cells the region keeps, not one', async () => {
  /* NLDAS-3 stood in for a failed AORC summer over Phoenix and the table said
     "1" cell beside AORC's 1,890: the adapter dropped regionCells, so the
     area accumulator's single output cell was reported. */
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  const r = await p.adapter.reduce(p, query({ urls: [DAY1], raw: true }));
  assert(r.regionCells === NY * NX, `regionCells ${r.regionCells}, box holds ${NY * NX}`);
});

await test('raw hands back an accumulator that finishes to the same number', async () => {
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  const r = await p.adapter.reduce(p, query({ urls: [DAY1], raw: true }));
  assert(r.acc && r.values === null, 'raw contract');
  assert(near(finish(r.acc)[0], expectedMean(hours(0, 10, 13))), 'finish');
});

await test('a two-day window over two URLs merges, reads both and sums the requests', async () => {
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  const q = query({ urls: [DAY1, DAY2],
    time: { start: '2015-01-01T20:00:00Z', end: '2015-01-02T03:00:00Z' } });
  const r = await p.adapter.reduce(p, q);
  const want = expectedMean([...hours(0, 20, 23), ...hours(1, 0, 3)]);
  assert(near(r.values[0], want), `got ${r.values[0]}, want ${want}`);
  assert(r.stats.filesRead === 2 && r.stats.filesMissing === 0, JSON.stringify(r.stats));
  const one = await (async () => {
    const w1 = makeWorld(); const p1 = await openSource(DAY1, w1.deps);
    return p1.adapter.reduce(p1, query({ urls: [DAY1],
      time: { start: '2015-01-01T20:00:00Z', end: '2015-01-02T03:00:00Z' } }));
  })();
  /* Day 1 contributes hours 20-23 (time chunk 3: 4 chunks); day 2 hours 0-3
     (time chunk 0: 4 chunks). */
  assert(r.stats.requests === w.fetches.length, `${r.stats.requests} vs ${w.fetches.length} fetches`);
  assert(r.stats.requests === 8 && one.stats.requests === 4, `${r.stats.requests} / ${one.stats.requests}`);
});

await test('each file is asked only for its own day', async () => {
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  /* A whole-day end ("2015-01-02") means the whole of that day. */
  const r = await p.adapter.reduce(p, query({ urls: [DAY1, DAY2],
    time: { start: '2015-01-01', end: '2015-01-02' } }));
  const want = expectedMean([...hours(0, 0, 23), ...hours(1, 0, 23)]);
  assert(near(r.values[0], want), `got ${r.values[0]}, want ${want}`);
  assert(r.stats.filesRead === 2, `${r.stats.filesRead}`);
});

await test('one of two URLs failing to map costs a day, not the answer, and says why', async () => {
  const w = makeWorld({ badUrls: [DAY2] });
  const p = await openSource(DAY1, w.deps);
  const r = await p.adapter.reduce(p, query({ urls: [DAY1, DAY2],
    time: { start: '2015-01-01', end: '2015-01-02' } }));
  assert(near(r.values[0], expectedMean(hours(0, 0, 23))), 'the answer is the surviving day');
  assert(r.stats.filesMissing === 1 && r.stats.filesRead === 1, JSON.stringify(r.stats));
  assert(Array.isArray(r.failures) && /404/.test(r.failures[0]), `reason kept: ${JSON.stringify(r.failures)}`);
});

await test('every URL failing throws "nothing could be read"', async () => {
  const w = makeWorld({ badUrls: [DAY1, DAY2] });
  const p = await openSource(DAY1, w.deps);
  const e = await rejects(p.adapter.reduce(p, query({ urls: [DAY1, DAY2],
    time: { start: '2015-01-01', end: '2015-01-02' } })));
  assert(e && /nothing could be read: 2 of 2 files/.test(e.message) && /First reason: .*404/.test(e.message),
    `${e && e.message}`);
});

await test('an all-fill window throws "no finite values", not a zero', async () => {
  const w = makeWorld({ fill: true });
  const p = await openSource(DAY1, w.deps);
  const e = await rejects(p.adapter.reduce(p, query({ urls: [DAY1] })));
  assert(e && /no finite values/.test(e.message), `${e && e.message}`);
});

await test('a trend across two days equals a trend folded over the concatenated values', async () => {
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  const q = query({ urls: [DAY1, DAY2], time: { start: '2015-01-01', end: '2015-01-02' },
    reduce: { op: 'trend', over: ['time', 'lat', 'lon'] }, raw: true });
  const r = await p.adapter.reduce(p, q);
  /* Built from the fold helpers, the independent variable in the same unit the
     reader uses (decimal years). Folding day 1 and day 2 separately and
     merging is the same as folding them in one pass. */
  const YEAR_MS = 31556952000;
  const ref = makeAcc('trend', 1);
  for (let d = 0; d < 2; d++) for (let t = 0; t < 24; t++)
    for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++)
      fold(ref, 0, formula(d, t, y, x), (BASE_MS + d * 86400000 + t * 3600000) / YEAR_MS);
  const want = finish(ref)[0], got = finish(r.acc)[0];
  assert(Number.isFinite(got) && Math.abs(got - want) <= 1e-3 * Math.abs(want), `got ${got}, want ${want}`);
  /* And merging per-day accumulators by hand agrees with the adapter. */
  const a = makeAcc('trend', 1), b = makeAcc('trend', 1);
  for (let t = 0; t < 24; t++) for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
    fold(a, 0, formula(0, t, y, x), (BASE_MS + t * 3600000) / YEAR_MS);
    fold(b, 0, formula(1, t, y, x), (BASE_MS + 86400000 + t * 3600000) / YEAR_MS);
  }
  mergeAcc(a, b);
  assert(Math.abs(finish(a)[0] - got) <= 1e-3 * Math.abs(want), 'merge');
  assert(r.units === 'K/year', r.units);
});

await test('resample (daily) over two days gives two ordered buckets matching the per-day means', async () => {
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  const r = await p.adapter.reduce(p, query({ urls: [DAY1, DAY2],
    time: { start: '2015-01-01', end: '2015-01-02' },
    resample: { every: 'day', op: 'mean' } }));
  assert(r.series.starts.length === 2 && r.series.values.length === 2, JSON.stringify(r.series));
  assert(r.series.starts[0] === BASE_MS && r.series.starts[1] === BASE_MS + 86400000, 'ordered');
  assert(near(r.series.values[0], expectedMean(hours(0, 0, 23)), 1e-3), `${r.series.values[0]}`);
  assert(near(r.series.values[1], expectedMean(hours(1, 0, 23)), 1e-3), `${r.series.values[1]}`);
  assert(r.stats.filesRead === 2, JSON.stringify(r.stats));
});

console.log('\n[cost]');

await test('costOf on one file prices the selected refs, and three files scale it as an estimate', async () => {
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  const q1 = query({ urls: [DAY1] });
  const one = await p.adapter.costOf(p, q1);
  /* Selected: time chunks 1 and 2, every spatial chunk. Ref n is 50 + n bytes,
     n = (ct * 2 + cy) * 2 + cx. */
  let want = 0;
  for (const ct of [1, 2]) for (let cy = 0; cy < 2; cy++) for (let cx = 0; cx < 2; cx++)
    want += 50 + ((ct * 2 + cy) * 2 + cx);
  assert(one.stats.bytesCompressed === want, `${one.stats.bytesCompressed} vs ${want}`);
  assert(one.stats.chunksTouched === 8 && one.stats.requests === 8, JSON.stringify(one.stats));
  assert(one.stats.bytesCompressedIsEstimate === false, 'one file is exact');
  const info = await p.store.meta('Tair');
  assert(one.stats.bytesDecoded === 8 * CT * CY * CX * 4, `${one.stats.bytesDecoded}`);
  assert(selectChunks(info, [{ i0: 10, i1: 13 }, { i0: 0, i1: 3 }, { i0: 0, i1: 5 }]).stats.chunksTouched === 8,
    'cross-check against selectChunks');

  const three = await p.adapter.costOf(p, { ...q1, urls: [DAY1, DAY2, urlFor('2015-01-03')] });
  assert(three.stats.bytesCompressed === want * 3, `${three.stats.bytesCompressed}`);
  assert(three.stats.chunksTouched === 24 && three.stats.requests === 24, JSON.stringify(three.stats));
  assert(three.stats.bytesCompressedIsEstimate === true, 'scaled across files, so an estimate');
  assert(three.stats.files === 3, `${three.stats.files}`);
});

await test('windowed NetCDF4 cost scales the first file by each window list', async () => {
  const w = makeWorld();
  const p = await openSource(DAY1, w.deps);
  const q = query({ family: 'nldas3', urls: [DAY1],
    windows: [{ start: '2015-01-01', end: '2015-01-01' },
      { start: '2015-01-02', end: '2015-01-02' }],
    time: { start: '2015-01-01T10:00:00Z', end: '2015-01-02T13:00:00Z' } });
  const cost = await p.adapter.costOf(p, q);
  assert(cost.stats.files === 2 && cost.stats.scaledFromWindow === true,
    JSON.stringify(cost.stats));
});

await test('covers asks the store for the variable, and refuses one that cannot be mapped', async () => {
  const w = makeWorld({ badUrls: [DAY2] });
  const good = await openSource(DAY1, w.deps), bad = await openSource(DAY2, w.deps);
  assert((await good.adapter.covers(good, query())).ok === true, 'maps');
  const c = await bad.adapter.covers(bad, query());
  assert(c.ok === false && /could not be mapped/.test(c.why), JSON.stringify(c));
  /* A trend across several files is fine here: every file is read. */
  assert((await good.adapter.covers(good, query({ urls: [DAY1, DAY2],
    reduce: { op: 'trend', over: ['time', 'lat', 'lon'] } }))).ok === true, 'trend over two files');
});

await test('the family reads a day as one URL, across a month folder', () => {
  const urls = seriesFor(FAMILY, { variable: 'TMP', time: { start: '2015-01-30', end: '2015-02-02' } });
  assert(urls.length === 4 && urls[1].includes('/201501/') && urls[2].includes('/201502/'), urls.join('\n'));
});

/* ── live: the real bucket ────────────────────────────────────────────────── */

if (process.env.HYDROINQUIRE_LIVE === '1') {
  console.log('\n[live: NLDAS-3 on the public bucket]');
  /* Every request goes through one wrapper that counts what moved. The store
     adds its own guard on top, so an un-ranged GET throws before it leaves. */
  const net = { requests: 0, bytes: 0 };
  const counted = async (input, init) => {
    const r = await globalThis.fetch(input, init);
    net.requests++;
    /* A HEAD reports the file's size and moves no body: counting its
       content-length would claim 12.7 GB for every size probe. */
    if (String(init?.method ?? 'GET').toUpperCase() !== 'HEAD')
      net.bytes += Number(r.headers.get('content-length') ?? 0);
    return r;
  };
  const LIVE_BOX = [-91.6, 41.6, -91.5, 41.7];
  const D1 = urlFor('2015-01-01'), D2 = urlFor('2015-01-02');
  const MB = (n) => (n / 1e6).toFixed(2);
  const run = async (variable, q) => {
    net.requests = 0; net.bytes = 0;
    const p = await openSource(D1, { fetchImpl: counted });
    const r = await p.adapter.reduce(p, { variable, bbox: LIVE_BOX, ...q });
    console.log(`      stats: ${r.stats.chunksTouched} chunks, bytesCompressed ${MB(r.stats.bytesCompressed)} MB, ` +
      `chunk requests ${r.stats.requests}; whole run ${net.requests} requests, ${MB(net.bytes)} MB; ` +
      `filesRead ${r.stats.filesRead}, filesMissing ${r.stats.filesMissing}`);
    return r;
  };

  /* h5py, same bbox (lat idx 3460-3469, lon idx 7740-7749), measured 2026-10-06:
     Tair 2015-01-01 t=12 mean 261.7391 K; Tair over 2015-01-01 and -02 (48 h) mean 267.2441 K. */
  await test('(a) TMP 2015-01-01 12:00Z over the Iowa City box = 261.7391 K, under 30 MB', async () => {
    const r = await run('Tair', { time: { start: '2015-01-01T12:00:00Z', end: '2015-01-01T12:00:00Z' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] }, urls: [D1] });
    console.log(`      mean ${r.values[0]} ${r.units}`);
    assert(near(r.values[0], 261.7391, 0.01), `got ${r.values[0]}`);
    assert(r.stats.bytesCompressed < 30e6, `${MB(r.stats.bytesCompressed)} MB`);
  });

  await test('(b) APCP (Rainf) for the whole day sums to 0.0, under 60 MB, no day missing', async () => {
    const r = await run('Rainf', { time: { start: '2015-01-01', end: '2015-01-01' },
      reduce: { op: 'sum', over: ['time'] }, urls: [D1] });
    const v = Array.from(r.values);
    const meanOfSums = v.reduce((a, b) => a + b, 0) / v.length;
    console.log(`      ${v.length} cells, mean of per-cell daily sums ${meanOfSums}`);
    assert(v.length === 100 && v.every(Number.isFinite), `${v.length} cells`);
    assert(meanOfSums === 0, `got ${meanOfSums}`);
    assert(r.stats.filesMissing === 0, `filesMissing ${r.stats.filesMissing}`);
    assert(r.stats.bytesCompressed < 60e6, `${MB(r.stats.bytesCompressed)} MB`);
  });

  await test('(c) TMP over 2015-01-01 to 2015-01-02 (2 files) = h5py 267.2441 K', async () => {
    const r = await run('Tair', { time: { start: '2015-01-01T00:00:00Z', end: '2015-01-02T23:00:00Z' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] }, urls: [D1, D2] });
    console.log(`      mean ${r.values[0]} ${r.units}`);
    assert(r.stats.filesRead === 2 && r.stats.filesMissing === 0, JSON.stringify(r.stats));
    assert(near(r.values[0], 267.2441, 0.01), `got ${r.values[0]}`);
  });
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
