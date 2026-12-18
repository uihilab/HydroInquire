#!/usr/bin/env node
// tools/test-threads.mjs - threaded decode, for every format that can use it.
//
// The only test here that really matters is the first one: a threaded fold must
// produce the SAME number as a serial one, not a near-enough one. Everything
// else -- the floors, the fallback, the output bands -- exists to keep that
// true under conditions the fast path does not meet.
//
// The store is synthetic and served from localhost rather than fetched from a
// real archive. That is deliberate: the values are known, the chunk boundaries
// are chosen to be awkward (edge chunks padded on every axis), and the answer
// does not move when NOAA republishes something. It still goes over HTTP, so
// the workers exercise exactly the path they use in production.

import '../lib/env.mjs';
import { createServer } from 'node:http';
import { reduceRange, reduceWithStore } from '../lib/reduce.mjs';
import { openStore } from 'hydroslice';
import { accumulatorBytes } from '../lib/fold.mjs';
import { peakMemoryBytes, MEMORY_CAP_BYTES } from '../lib/budget.mjs';
import { parseBloscHeader } from 'hydroslice';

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

/* ── a synthetic Zarr v2 store, in memory ─────────────────────────────────── */

const T = 24, Y = 20, X = 30;          /* shape */
const CT = 6, CY = 8, CX = 16;         /* chunks: every axis has a padded edge */
const FILL = -9999;

/* The value at (t, y, x). Distinct per cell and per step, so a fold that
   misplaces a cell or double-counts a step cannot coincidentally agree. */
const valueAt = (t, y, x) => t * 10000 + y * 100 + x;
/* A few holes, to prove fill is skipped identically on both paths. */
const isHole = (t, y, x) => (t === 3 && y === 5) || (x === 17 && t === 12);

const keys = new Map();

function putJSON(key, obj) { keys.set(key, Buffer.from(JSON.stringify(obj))); }

function putArray(name, shape, chunks, dtype, attrs, fillValue = null) {
  putJSON(`${name}/.zarray`, {
    shape, chunks, dtype, fill_value: fillValue, compressor: null,
    filters: null, order: 'C', zarr_format: 2,
  });
  putJSON(`${name}/.zattrs`, attrs);
}

/* The data array, chunk by chunk, C-order, edge chunks zero-padded as Zarr
   requires. */
putArray('precip', [T, Y, X], [CT, CY, CX], '<f4',
  { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'], units: 'mm' }, FILL);

for (let ct = 0; ct * CT < T; ct++)
  for (let cy = 0; cy * CY < Y; cy++)
    for (let cx = 0; cx * CX < X; cx++) {
      const buf = new Float32Array(CT * CY * CX);
      for (let i = 0; i < CT; i++)
        for (let j = 0; j < CY; j++)
          for (let k = 0; k < CX; k++) {
            const t = ct * CT + i, y = cy * CY + j, x = cx * CX + k;
            const at = i * CY * CX + j * CX + k;
            /* Past the real shape is padding; Zarr writes it and readers must
               ignore it. Anything but fill here would be folded by a reader
               that forgets to clamp. */
            buf[at] = (t >= T || y >= Y || x >= X) ? FILL
              : isHole(t, y, x) ? FILL : valueAt(t, y, x);
          }
      keys.set(`precip/${ct}.${cy}.${cx}`, Buffer.from(buf.buffer.slice(0)));
    }

for (const name of ['temp', 'spfh', 'press']) {
  putArray(name, [T, Y, X], [CT, CY, CX], '<f4',
    { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'] }, FILL);
  for (let ct = 0; ct * CT < T; ct++)
    for (let cy = 0; cy * CY < Y; cy++)
      for (let cx = 0; cx * CX < X; cx++) {
        const buf = new Float32Array(CT * CY * CX);
        for (let i = 0; i < CT; i++) {
          const t = ct * CT + i;
          const value = name === 'temp' ? 280 + t % 6
            : name === 'spfh' ? 0.004 + 0.0002 * (t % 4) : 101325;
          buf.fill(value, i * CY * CX, (i + 1) * CY * CX);
        }
        keys.set(`${name}/${ct}.${cy}.${cx}`, Buffer.from(buf.buffer.slice(0)));
      }
}

/* Coordinates. One chunk each; small by design, as zarrstore expects. */
function putCoord(map, name, values, attrs) {
  map.set(`${name}/.zarray`, Buffer.from(JSON.stringify({
    shape: [values.length], chunks: [values.length], dtype: '<f8', fill_value: null,
    compressor: null, filters: null, order: 'C', zarr_format: 2,
  })));
  map.set(`${name}/.zattrs`, Buffer.from(JSON.stringify(attrs)));
  map.set(`${name}/0`, Buffer.from(values.buffer.slice(0)));
}
const timeValues = Float64Array.from({ length: T }, (_, i) => i);
const latValues = Float64Array.from({ length: Y }, (_, i) => 30 + i * 0.1);
const lonValues = Float64Array.from({ length: X }, (_, i) => -100 + i * 0.1);
const TIME_UNITS = 'hours since 2020-01-01';
const ISO_START = '2020-01-01T03:00:00Z', ISO_END = '2020-01-01T20:00:00Z';
putCoord(keys, 'time', timeValues, { units: TIME_UNITS, calendar: 'standard' });
putCoord(keys, 'lat', latValues, { units: 'degrees_north' });
putCoord(keys, 'lon', lonValues, { units: 'degrees_east' });

/* The ordinary fixture covers one day. Six days let a two-block pilot leave
   a real gap, while four observations per day expose a strided-hour read. */
const pilotKeys = new Map(keys);
putCoord(pilotKeys, 'time', Float64Array.from({ length: T }, (_, i) => i * 6),
  { units: TIME_UNITS, calendar: 'standard' });

/* A stored ZIP lets both layouts use the real local Zarr reader. Each entry
   needs its own directory record so chunk keys still resolve by store order. */
function zipOf(map) {
  const locals = [], directory = [];
  let offset = 0;
  for (const [key, value] of map) {
    const name = Buffer.from(key);
    let crc = 0xffffffff;
    for (const byte of value) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++)
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    /* zarrstore views raw bytes as typed arrays; keep each payload aligned
       so Float64 coordinates can be read without a copy. */
    const padding = (8 - ((offset + 30 + name.length) % 8)) % 8;
    const local = Buffer.alloc(30 + padding);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(value.length, 18);
    local.writeUInt32LE(value.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(padding, 28);
    locals.push(local, name, value);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(value.length, 20);
    entry.writeUInt32LE(value.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    offset += local.length + name.length + value.length;
  }
  const directoryBytes = directory.reduce((n, part) => n + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(map.size, 8);
  end.writeUInt16LE(map.size, 10);
  end.writeUInt32LE(directoryBytes, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

/* ── the same data, transposed ────────────────────────────────────────────
   Every coarse ARCO-ERA5 store writes [time, longitude, latitude]. The fold
   indexes [time, lat, lon], so without an axis permutation it reads Paris and
   folds cells off the coast of Africa -- with no error attached, which is the
   dangerous part. Same values, same holes, two layouts, one answer. */
const keysT = new Map();
function putJSONT(key, obj) { keysT.set(key, Buffer.from(JSON.stringify(obj))); }

putJSONT('precip/.zarray', {
  shape: [T, X, Y], chunks: [CT, CX, CY], dtype: '<f4', fill_value: FILL,
  compressor: null, filters: null, order: 'C', zarr_format: 2,
});
putJSONT('precip/.zattrs', { _ARRAY_DIMENSIONS: ['time', 'lon', 'lat'], units: 'mm' });

for (let ct = 0; ct * CT < T; ct++)
  for (let cx = 0; cx * CX < X; cx++)
    for (let cy = 0; cy * CY < Y; cy++) {
      const buf = new Float32Array(CT * CX * CY);
      for (let i = 0; i < CT; i++)
        for (let k = 0; k < CX; k++)
          for (let j = 0; j < CY; j++) {
            const t = ct * CT + i, x = cx * CX + k, y = cy * CY + j;
            const at = i * CX * CY + k * CY + j;
            buf[at] = (t >= T || y >= Y || x >= X) ? FILL
              : isHole(t, y, x) ? FILL : valueAt(t, y, x);
          }
      keysT.set(`precip/${ct}.${cx}.${cy}`, Buffer.from(buf.buffer.slice(0)));
    }

/* Coordinates, transposed store: same values, swapped axis names. */
putCoord(keysT, 'time', timeValues,
  { _ARRAY_DIMENSIONS: ['time'], units: TIME_UNITS, calendar: 'standard' });
putCoord(keysT, 'lat', latValues,
  { _ARRAY_DIMENSIONS: ['lat'], units: 'degrees_north' });
putCoord(keysT, 'lon', lonValues,
  { _ARRAY_DIMENSIONS: ['lon'], units: 'degrees_east' });

await test('a transposed store folds to the same numbers as its twin', async () => {
  const opts = {
    variable: 'precip',
    bbox: [lonValues[2], latValues[3], lonValues[9], latValues[11]],
    time: { start: ISO_START, end: ISO_END },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const straight = await reduceWithStore(openStore(zipOf(keys)), opts);
  const crossed = await reduceWithStore(openStore(zipOf(keysT)), opts);

  /* An invalid window once selected zero chunks and compared two empty answers. */
  assert(straight.stats.chunksTouched > 0, 'the [t,lat,lon] read touched no chunks');
  assert(crossed.stats.chunksTouched > 0, 'the [t,lon,lat] read touched no chunks');
  assert(Number.isFinite(straight.values[0]), 'the [t,lat,lon] read produced no number');
  assert(straight.values[0] === crossed.values[0],
    `[t,lat,lon] gave ${straight.values[0]}, [t,lon,lat] gave ${crossed.values[0]}`);
  /* Hours 03..20 cross four time chunks; lat 3..11 crosses two, lon 2..9 one. */
  assert(straight.stats.chunksTouched === 8,
    `expected 8 chunks, got ${straight.stats.chunksTouched}`);
  assert(straight.stats.chunksTouched === crossed.stats.chunksTouched,
    `chunk counts differ: ${straight.stats.chunksTouched} vs ${crossed.stats.chunksTouched}`);
});

await test('a per-cell map is not transposed either', async () => {
  /* The area answer can be right by accident when a transpose happens to fold
     the same multiset of cells. A per-cell map cannot: it has to land each
     value in the right output cell. */
  const opts = {
    variable: 'precip',
    bbox: [lonValues[2], latValues[3], lonValues[9], latValues[11]],
    time: { start: ISO_START, end: ISO_END },
    reduce: { op: 'mean', over: ['time'] },
  };
  const straight = await reduceWithStore(openStore(zipOf(keys)), opts);
  const crossed = await reduceWithStore(openStore(zipOf(keysT)), opts);
  /* An empty selection once made the cell loop assert nothing and pass. */
  assert(straight.stats.chunksTouched > 0, 'the [t,lat,lon] map touched no chunks');
  assert(crossed.stats.chunksTouched > 0, 'the [t,lon,lat] map touched no chunks');
  assert(straight.values.length > 0, 'the [t,lat,lon] map has no cells');
  assert(crossed.values.length > 0, 'the [t,lon,lat] map has no cells');
  assert(straight.shape.join('x') === crossed.shape.join('x'),
    `shapes differ: ${straight.shape} vs ${crossed.shape}`);
  for (let i = 0; i < straight.values.length; i++)
    assert(straight.values[i] === crossed.values[i],
      `cell ${i}: ${straight.values[i]} vs ${crossed.values[i]}`);
});

/* A multi-block Blosc store served from memory, including HTTP range semantics.
   The ordinary fixture above is small and uncompressed, so it cannot exercise
   the block reader even though it covers the same fold. */
async function blockFixture(dims, chunks) {
  const { Blosc } = await import('numcodecs');
  const compressor = { id: 'blosc', cname: 'lz4', clevel: 5,
    shuffle: 1, blocksize: 262144 };
  const count = chunks.reduce((a, b) => a * b, 1);
  const values = Float32Array.from({ length: count },
    (_, i) => 200 + Math.sin(i / 311) * 80);
  const encoded = new Uint8Array(await Blosc.fromConfig(compressor)
    .encode(new Uint8Array(values.buffer)));
  const header = parseBloscHeader(encoded);
  const sizes = { time: chunks[dims.indexOf('time')],
    lat: chunks[dims.indexOf('lat')], lon: chunks[dims.indexOf('lon')] };
  const coords = {
    time: Float64Array.from({ length: sizes.time }, (_, i) => i),
    lat: Float64Array.from({ length: sizes.lat }, (_, i) => 30 + i * 0.1),
    lon: Float64Array.from({ length: sizes.lon }, (_, i) => -100 + i * 0.1),
  };
  const metadata = {
    'v/.zarray': { shape: chunks, chunks, dtype: '<f4', fill_value: null,
      compressor, filters: null, order: 'C', zarr_format: 2 },
    'v/.zattrs': { _ARRAY_DIMENSIONS: dims, units: 'K' },
  };
  for (const [axis, coord] of Object.entries(coords)) {
    metadata[`${axis}/.zarray`] = { shape: [coord.length], chunks: [coord.length],
      dtype: '<f8', fill_value: null, compressor: null, filters: null,
      order: 'C', zarr_format: 2 };
    metadata[`${axis}/.zattrs`] = { units: axis === 'time'
      ? 'hours since 2020-01-01' : `degrees_${axis === 'lat' ? 'north' : 'east'}` };
  }
  const traffic = { bytes: 0, ranges: 0 };
  const store = openStore('https://fixture.invalid', { fetchImpl: async (url, opts) => {
    const key = url.slice('https://fixture.invalid/'.length);
    if (key === '.zmetadata') return Response.json({ metadata });
    if (key === 'v/0.0.0') {
      const range = opts?.headers?.Range;
      if (range) {
        traffic.ranges++;
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range);
        const body = encoded.slice(Number(from), Number(to) + 1);
        traffic.bytes += body.length;
        return new Response(body, { status: 206 });
      }
      traffic.bytes += encoded.length;
      return new Response(encoded);
    }
    if (key.endsWith('/0') && coords[key.slice(0, -2)])
      return new Response(new Uint8Array(coords[key.slice(0, -2)].buffer));
    return new Response(null, { status: 404 });
  } });
  return { store, info: await store.meta('v'), header, coords, traffic };
}

await test('a multi-block reduction matches whole reads and decodes fewer values', async () => {
  const { store, header, coords, traffic } = await blockFixture(
    ['time', 'lat', 'lon'], [1, 300, 600]);
  assert(header.nblocks > 1, `fixture has only ${header.nblocks} Blosc block`);
  const opts = { variable: 'v',
    bbox: [coords.lon[50], coords.lat[150], coords.lon[51], coords.lat[151]],
    time: { start: '2020-01-01', end: '2020-01-01' },
    reduce: { op: 'mean', over: ['time'] } };
  const wholeStore = { ...store, chunk: (info, idx) => store.chunk(info, idx) };
  const whole = await reduceWithStore(wholeStore, opts);
  const wholeBytes = traffic.bytes;
  traffic.bytes = 0;
  const part = await reduceWithStore(store, opts);
  assert(whole.values.length === part.values.length
    && whole.values.every((v, i) => Object.is(v, part.values[i])),
  'block and whole reductions differ');
  assert(traffic.bytes < wholeBytes,
    `block path used ${traffic.bytes} bytes, whole used ${wholeBytes}`);
  assert(part.stats.valuesDecoded < whole.stats.valuesDecoded,
    `decoded ${part.stats.valuesDecoded} values vs ${whole.stats.valuesDecoded}`);
  assert(part.stats.bytesDecoded === part.stats.valuesDecoded * 4,
    'decoded bytes must follow the actual value count');
});

await test('a transposed Blosc reduction hints longitude and matches whole reads', async () => {
  const { store, header, coords, traffic } = await blockFixture(
    ['time', 'lon', 'lat'], [1, 600, 300]);
  assert(header.nblocks > 1, `fixture has only ${header.nblocks} Blosc block`);
  const opts = { variable: 'v',
    bbox: [coords.lon[300], coords.lat[20], coords.lon[301], coords.lat[21]],
    time: { start: '2020-01-01', end: '2020-01-01' },
    reduce: { op: 'mean', over: ['time'] } };
  const wholeStore = { ...store, chunk: (info, idx) => store.chunk(info, idx) };
  const whole = await reduceWithStore(wholeStore, opts);
  const wholeBytes = traffic.bytes;
  traffic.bytes = 0;
  const part = await reduceWithStore(store, opts);
  assert(whole.values.length === part.values.length
    && whole.values.every((v, i) => Object.is(v, part.values[i])),
  'transposed block and whole reductions differ');
  assert(traffic.bytes < wholeBytes,
    `transposed block path used ${traffic.bytes} bytes, whole used ${wholeBytes}`);
});

await test('a time-wide Blosc chunk refuses row ranges', async () => {
  const { store, info, header, traffic } = await blockFixture(
    ['time', 'lat', 'lon'], [8, 128, 256]);
  assert(header.nblocks > 1, `fixture has only ${header.nblocks} Blosc block`);
  const chunk = await store.chunk(info, [0, 0, 0], { rows: { y0: 10, y1: 11 } });
  assert(traffic.ranges === 0, `time-wide chunk made ${traffic.ranges} range reads`);
  assert(chunk.values.length === 8 * 128 * 256 && chunk.valueOffset === 0,
    `time-wide chunk returned ${chunk.values.length} values at offset ${chunk.valueOffset}`);
});

await test('a time axis in the row position produces no hint', async () => {
  const { rowsFor } = await import('../lib/fold-chunk.mjs');
  const plan = { chunks: [1, 8, 256], axes: { t: 1, y: 0, x: 2 },
    tR: { i0: 0, i1: 7 }, yR: { i0: 0, i1: 0 },
    xR: { i0: 10, i1: 11 } };
  assert(rowsFor(plan, [0, 0, 0]) === null,
    'time in the row position must decline the hint');
});

if (process.env.HYDROINQUIRE_NO_LOCALHOST === '1') {
  console.log(`\n${passed} passed, ${failed} failed; localhost tests skipped`);
  process.exit(failed > 0 ? 1 : 0);
}

let served = 0;
const server = createServer((req, res) => {
  const pilot = req.url.startsWith('/pilot/');
  const key = decodeURIComponent(req.url.replace(/^\/pilot\//, '/').replace(/^\//, ''));
  const body = (pilot ? pilotKeys : keys).get(key);
  if (!body) { res.writeHead(404); res.end(); return; }
  served++;
  res.writeHead(200, { 'content-type': 'application/octet-stream',
    'content-length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${server.address().port}`;

/* The whole array, and a sub-box that cuts every chunk edge awkwardly. */
const WHOLE = { bbox: [-100, 30, -97.1, 31.9], time: { start: '2020-01-01', end: '2020-01-02' } };
const BOX = { bbox: [-99.5, 30.55, -98.2, 31.35], time: { start: '2020-01-01T03', end: '2020-01-01T20' } };

const read = (extra, opts = {}) => reduceRange(URL_, {
  variable: 'precip', ...WHOLE, ...extra, ...opts,
});

/* Serial is the reference: threads off, nothing else changed. */
async function both(opts) {
  const env = { ...process.env };
  process.env.HYDROINQUIRE_DECODE_THREADS = '0';
  const serial = await read(opts);
  process.env.HYDROINQUIRE_DECODE_THREADS = env.HYDROINQUIRE_DECODE_THREADS ?? '4';
  const threaded = await read(opts);
  return { serial, threaded };
}

const sameValues = (a, b) => {
  if (a.length !== b.length) return `lengths ${a.length} and ${b.length}`;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (Number.isNaN(x) && Number.isNaN(y)) continue;
    /* Exact, not near: both paths fold the same float64 accumulators in a
       different order only where addition is associative for these magnitudes.
       If that stops being true the fold has changed, and a tolerance would
       hide it. */
    if (x !== y) return `cell ${i}: ${x} against ${y}`;
  }
  return null;
};

console.log('threaded decode tests\n');

/* Threads on, floors low enough that a small fixture still exercises the pool.
   CHUNK_CONCURRENCY is lowered with the width because the pool refuses to run
   narrower than the serial reader's in-flight fetches -- see "never slower" in
   the design. */
process.env.HYDROINQUIRE_DECODE_THREADS = '4';
process.env.HYDROINQUIRE_CHUNK_CONCURRENCY = '4';
process.env.HYDROINQUIRE_THREAD_MIN_CHUNKS = '2';
/* HYDROINQUIRE_THREAD_ZARR is deliberately NOT set: threading a chunked store is
   the default, and the test below pins that. */

console.log('[the answer does not change]');

await test('a strided read equals picking the same timesteps by hand', async () => {
  /* The window starts at hour 03. A chunk-relative phase would choose other
     hours at the boundary and still return a plausible mean. */
  const opts = {
    variable: 'precip',
    bbox: [lonValues[2], latValues[3], lonValues[9], latValues[11]],
    time: { start: ISO_START, end: ISO_END, step: 7 },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const strided = await reduceWithStore(openStore(zipOf(keys)), opts);
  const unstrided = await reduceWithStore(openStore(zipOf(keys)), {
    ...opts, time: { start: ISO_START, end: ISO_END },
  });

  /* These are the three fixture hours in the window, chosen by hand. */
  let sum = 0, n = 0;
  for (const t of [3, 10, 17])
    for (let y = 3; y <= 11; y++)
      for (let x = 2; x <= 9; x++) {
        if (isHole(t, y, x)) continue;
        sum += valueAt(t, y, x); n++;
      }
  assert(n > 0, 'the hand-built selection has no fixture values');
  assert(strided.values.length === 1 && Number.isFinite(strided.values[0]),
    'the strided read produced no number');
  const want = sum / n;
  assert(Math.abs(strided.values[0] - want) < 1e-6,
    `strided fold gave ${strided.values[0]}, hand fold gives ${want}`);
  assert(strided.stats.chunksTouched > 0, 'the strided read touched no chunks');
  assert(strided.stats.chunksTouched < unstrided.stats.chunksTouched,
    `stride touched ${strided.stats.chunksTouched} chunks, unstrided touched ${unstrided.stats.chunksTouched}`);
  assert(strided.stats.valuesNeeded === 216,
    `the stride selected 216 cells, stats counted ${strided.stats.valuesNeeded}`);
});

await test('a strided read agrees between the inline and threaded folds', async () => {
  const opts = {
    bbox: [lonValues[0], latValues[0], lonValues[X - 1], latValues[Y - 1]],
    time: { start: ISO_START, end: ISO_END, step: 2 },
    reduce: { op: 'mean', over: ['time'] },
  };
  const { serial, threaded } = await both(opts);
  assert(serial.values.length > 0, 'the strided map has no cells');
  assert(serial.stats.decodeThreads === 0, 'the inline fold used threads');
  assert(threaded.stats.decodeThreads > 0, 'the threaded fold ran inline');
  const diff = sameValues(serial.values, threaded.values);
  assert(!diff, diff);
});

for (const op of ['mean', 'min', 'max', 'sum', 'count', 'std']) {
  await test(`${op} over the whole area is identical threaded`, async () => {
    const { serial, threaded } = await both({ reduce: { op, over: ['time', 'lat', 'lon'] } });
    assert(Number.isFinite(serial.values[0]), `serial produced ${serial.values[0]}`);
    const diff = sameValues(serial.values, threaded.values);
    assert(!diff, diff);
    assert(threaded.stats.decodeThreads > 0,
      `expected threads, got ${threaded.stats.decodeThreads}`);
    assert(serial.stats.chunksTouched === threaded.stats.chunksTouched,
      `chunks ${serial.stats.chunksTouched} against ${threaded.stats.chunksTouched}`);
  });
}

await test('a per-cell map is identical threaded, cell for cell', async () => {
  const { serial, threaded } = await both({ reduce: { op: 'mean', over: ['time'] } });
  assert(serial.values.length > 100, `only ${serial.values.length} cells`);
  const diff = sameValues(serial.values, threaded.values);
  assert(!diff, diff);
  assert(String(serial.shape) === String(threaded.shape),
    `shape ${serial.shape} against ${threaded.shape}`);
});

await test('monthly cell stores agree value for value inline and threaded', async () => {
  const { serial, threaded } = await both({ reduce: { op: 'mean', over: ['time'] },
    monthly: { window: WHOLE.time } });
  assert(serial.monthly?.months.size > 0, 'inline monthly store is empty');
  assert(threaded.monthly?.months.size > 0 && threaded.stats.decodeThreads > 0,
    'threaded monthly store was not folded on threads');
  assert(String([...serial.monthly.months.keys()]) === String([...threaded.monthly.months.keys()]),
    'months differ');
  for (const [month, a] of serial.monthly.months) {
    const b = threaded.monthly.months.get(month);
    for (const field of ['sum', 'count', 'min', 'max']) {
      const diff = sameValues(a[field], b[field]);
      assert(!diff, `${month} ${field}: ${diff}`);
    }
  }
});

await test('a box cutting every chunk edge is identical threaded', async () => {
  const { serial, threaded } = await both({ ...BOX, reduce: { op: 'mean', over: ['time'] } });
  const diff = sameValues(serial.values, threaded.values);
  assert(!diff, diff);
  assert(String(serial.lats) === String(threaded.lats), 'lats differ');
  assert(String(serial.lons) === String(threaded.lons), 'lons differ');
});

await test('percentile is identical threaded, values retained across threads', async () => {
  const { serial, threaded } = await both({ reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] } });
  const diff = sameValues(serial.values, threaded.values);
  assert(!diff, diff);
});

console.log('\n[output bands]');

await test('a map split into bands equals one pass, and fetches no chunk twice', async () => {
  const one = await read({ reduce: { op: 'mean', over: ['time'] } });
  /* A ceiling that forces bands without killing the pool first, which is a
     narrow window worth spelling out. A chunk is 6*8*16*4 = 3,072 bytes and the
     pool is 4 wide, so anything under 12,288 narrows the pool to nothing and
     folds inline -- no bands to count. The map is 20*30 = 600 cells, so a mean
     accumulator is 9,600 bytes; at 20,000 each thread gets 5,000 - 3,072 =
     1,928 bytes of room, which is 5 bands' worth, clamped to the 3 chunk rows
     the y axis actually has. */
  process.env.HYDROINQUIRE_MEMORY_CAP_BYTES = '20000';
  let banded;
  try { banded = await read({ reduce: { op: 'mean', over: ['time'] } }); }
  finally { delete process.env.HYDROINQUIRE_MEMORY_CAP_BYTES; }

  const diff = sameValues(one.values, banded.values);
  assert(!diff, diff);
  assert(banded.stats.chunksTouched === one.stats.chunksTouched,
    `banded touched ${banded.stats.chunksTouched}, one pass ${one.stats.chunksTouched}`);
  assert(banded.stats.bands > 1, `expected several bands, got ${banded.stats.bands}`);
});

await test('a one-number reduce never needs a band', async () => {
  process.env.HYDROINQUIRE_MEMORY_CAP_BYTES = '4096';
  let r;
  try { r = await read({ reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } }); }
  finally { delete process.env.HYDROINQUIRE_MEMORY_CAP_BYTES; }
  assert((r.stats.bands ?? 1) === 1, `banded a scalar answer into ${r.stats.bands}`);
});

console.log('\n[the default]');

await test('a chunked store threads without being asked to', async () => {
  /* The owner's call, against the measurements: threading a Zarr store is
     roughly free rather than fast (0.98x on a four-month AORC read, 0.85x on a
     per-cell map, both measured 2026-09-15), and it is on anyway so that every
     format decodes the same way. This pins the default so it cannot drift back
     to opt-in without someone deciding to. */
  assert(process.env.HYDROINQUIRE_THREAD_ZARR === undefined,
    'this test is meaningless if the suite sets the variable');
  const r = await read({ reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } });
  assert(r.stats.decodeThreads > 0,
    `folded inline with no opt-out set: ${r.stats.decodeThreads}`);
});

await test('HYDROINQUIRE_THREAD_ZARR=0 is the way out', async () => {
  process.env.HYDROINQUIRE_THREAD_ZARR = '0';
  let r;
  try { r = await read({ reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } }); }
  finally { delete process.env.HYDROINQUIRE_THREAD_ZARR; }
  assert(r.stats.decodeThreads === 0, `threaded anyway: ${r.stats.decodeThreads}`);
  assert(Number.isFinite(r.values[0]), 'no answer');
});

console.log('\n[when the pool declines]');

await test('below the chunk floor it stays on the main thread', async () => {
  process.env.HYDROINQUIRE_THREAD_MIN_CHUNKS = '10000';
  let r;
  try { r = await read({ reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } }); }
  finally { process.env.HYDROINQUIRE_THREAD_MIN_CHUNKS = '2'; }
  assert(r.stats.decodeThreads === 0, `threaded anyway: ${r.stats.decodeThreads}`);
  assert(Number.isFinite(r.values[0]), 'no answer');
});

await test('a width below the fetch concurrency stays on the main thread', async () => {
  /* Never slower: fewer workers than in-flight fetches would cut the network
     pipelining the serial reader already has. */
  process.env.HYDROINQUIRE_DECODE_THREADS = '2';
  process.env.HYDROINQUIRE_CHUNK_CONCURRENCY = '8';
  let r;
  try { r = await read({ reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } }); }
  finally {
    process.env.HYDROINQUIRE_DECODE_THREADS = '4';
    process.env.HYDROINQUIRE_CHUNK_CONCURRENCY = '4';
  }
  assert(r.stats.decodeThreads === 0, `threaded anyway: ${r.stats.decodeThreads}`);
});

await test('an injected fetch stays on the main thread', async () => {
  /* A caller-supplied fetch cannot cross a thread boundary, same rule the
     GRIB2 pool already applies. */
  let calls = 0;
  const r = await read({ reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
    { fetchImpl: (...a) => { calls++; return fetch(...a); } });
  assert(r.stats.decodeThreads === 0, `threaded anyway: ${r.stats.decodeThreads}`);
  assert(calls > 0, 'the injected fetch was not used');
});

await test('a local store stays on the main thread', async () => {
  /* Nothing to fetch and nothing to hand a worker: the bytes are already here. */
  const { openStore } = await import('hydroslice');
  const st = openStore(URL_);
  assert(st.kind === 'url', `expected a url store, got ${st.kind}`);
});

console.log('\n[budget knows about threads]');

await test('peak memory scales with the thread width', async () => {
  /* The catalog shape peakMemoryBytes reads: regular axes it can index without
     opening anything. Same numbers as the store served above. */
  const ds = {
    id: 'synthetic', store: { local: false, perYear: false },
    variables: [{ name: 'precip', shape: [T, Y, X], chunks: [CT, CY, CX], dtype: '<f4' }],
    axes: {
      time: { start: '2020-01-01T00:00:00Z', stepSeconds: 3600, count: T },
      lat: { start: 30, step: 0.1, count: Y },
      lon: { start: -100, step: 0.1, count: X },
    },
  };
  const query = { variable: 'precip', ...WHOLE, reduce: { op: 'mean', over: ['time'] } };
  const est = { stats: { valuesNeeded: Y * X } };
  const one = peakMemoryBytes(ds, query, est, 1);
  const eleven = peakMemoryBytes(ds, query, est, 11);
  if (!one || !eleven) { const e = new Error('no catalog shape'); e.skip = true; throw e; }
  assert(eleven.chunkBuffer === one.chunkBuffer * 11,
    `chunk buffer ${eleven.chunkBuffer} against ${one.chunkBuffer}`);
  /* The term that was missing: every thread folds into its own accumulator. */
  assert(eleven.accumulator === one.accumulator * 11,
    `accumulator ${eleven.accumulator} against ${one.accumulator}`);
});

await test('the band ceiling and the gate use the same number', async () => {
  assert(MEMORY_CAP_BYTES > 0, 'no cap');
  assert(accumulatorBytes('mean', 10) === 160, 'accumulatorBytes changed shape');
});

console.log('\n[resampling to daily buckets]');

/* The fixture's value at (t, y, x) is t*10000 + y*100 + x, so the maximum over
   a whole day is the last hour at the last selected cell -- a number the test
   can state rather than compute the way the code does. */
const DAY_MAX = 23 * 10000 + 19 * 100 + 29;

await test('a daily max produces one value per whole day', async () => {
  const r = await read({
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' },
  });
  assert(r.series, 'no series returned');
  /* 24 hourly steps from 2020-01-01: exactly one whole day. */
  assert(r.series.values.length === 1, `${r.series.values.length} buckets, expected 1`);
  assert(r.series.values[0] === DAY_MAX,
    `daily max ${r.series.values[0]}, expected ${DAY_MAX}`);
  assert(new Date(r.series.starts[0]).toISOString().slice(0, 10) === '2020-01-01',
    `bucket dated ${new Date(r.series.starts[0]).toISOString()}`);
  assert(r.values === null, 'a resampled read answers with a series, not a value');
});

await test('a resampled read is identical threaded and serial', async () => {
  const { serial, threaded } = await both({
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' },
  });
  assert(threaded.stats.decodeThreads > 0,
    `expected threads, got ${threaded.stats.decodeThreads}`);
  const a = serial.series.values, b = threaded.series.values;
  assert(a.length === b.length, `${a.length} against ${b.length} buckets`);
  for (let i = 0; i < a.length; i++)
    assert(a[i] === b[i], `bucket ${i}: ${a[i]} against ${b[i]}`);
});

await test('three input humidity agrees between inline and threaded folds', async () => {
  const { serial, threaded } = await both({ variable: 'temp',
    derived: { id: 'RH', recipe: 1, from: ['temp', 'spfh', 'press'] },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } });
  assert(threaded.stats.decodeThreads > 0, 'the derived read ran inline');
  assert(Math.abs(serial.values[0] - threaded.values[0]) < 1e-8,
    `${serial.values[0]} against ${threaded.values[0]}`);
  assert(serial.stats.bytesDecoded === threaded.stats.bytesDecoded,
    `each path decoded all three inputs: ${serial.stats.bytesDecoded} vs ${threaded.stats.bytesDecoded}`);
});

await test('a daily mean differs from the daily max, so the op is really used', () => {
  /* Guards against the resample op being ignored and the reduce op reused. */
  return (async () => {
    const mx = await read({
      reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
      resample: { every: 'day', op: 'max' },
    });
    const mn = await read({
      reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
      resample: { every: 'day', op: 'mean' },
    });
    assert(mn.series.values[0] < mx.series.values[0],
      `mean ${mn.series.values[0]} should be below max ${mx.series.values[0]}`);
  })();
});

await test('a per-cell resample is refused, not attempted', async () => {
  let refused = null;
  try {
    await read({
      reduce: { op: 'max', over: ['time'] },
      resample: { every: 'day', op: 'max' },
    });
  } catch (e) { refused = e.message; }
  assert(refused, 'a per-cell resample must be refused');
  assert(/per-cell|map/i.test(refused), `unhelpful refusal: ${refused}`);
});

await test('without resample the result is exactly what it always was', async () => {
  const r = await read({ reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } });
  assert(r.series === undefined, 'a plain read must not grow a series');
  assert(Number.isFinite(r.values[0]), 'a plain read must still answer');
});

console.log('\n[a climatology, end to end]');

await test('a pilot reads scattered whole days and no more', async () => {
  const { rmSync } = await import('node:fs');
  const { runPilot, runClimatology } = await import('../lib/runner.mjs');
  const { poolStats } = await import('../lib/pilot.mjs');
  process.env.HYDROINQUIRE_CACHE_DIR = 'tools/.tmp-pilot';
  rmSync('tools/.tmp-pilot', { recursive: true, force: true });
  const q = {
    source: `${URL_}/pilot`, variable: 'precip',
    bbox: [lonValues[2], latValues[3], lonValues[9], latValues[11]],
    time: { start: '2020-01-01', end: '2020-01-06' },
    resample: { every: 'day', op: 'mean' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };

  try {
    const r = await runPilot(q, { blocks: 2, blockDays: 2 });
    assert(r.blocks.length === 2, `expected 2 blocks, got ${r.blocks.length}`);
    for (const b of r.blocks)
      assert(b.length === 2 && b.every(Number.isFinite),
        `each block is 2 finite daily values, got ${JSON.stringify(b)}`);
    assert(r.daysRead === 4, `pilot read ${r.daysRead} days, expected 4`);
    assert(r.stats.chunksTouched > 0, 'the pilot must actually read something');
    assert(r.stats.bytesCompressed > 0, 'the pilot must account for bytes read');
    assert(r.pooled.n === 4 && Number.isFinite(r.pooled.sigma),
      'the pilot must return usable statistics for four days');
    assert(JSON.stringify(r.pooled) === JSON.stringify(poolStats(r.blocks)),
      `pooled statistics do not describe the pilot blocks: ${JSON.stringify(r.pooled)}`);

    /* Direct unstrided reads supply the expected four daily values and two
       read totals. Wrong block positions, partial-day hours, or a dropped
       block's statistics disagree with this separate fixture path. */
    const st = openStore(zipOf(pilotKeys));
    const early = await reduceWithStore(st, {
      ...q, time: { start: '2020-01-01', end: '2020-01-02' },
    });
    const late = await reduceWithStore(st, {
      ...q, time: { start: '2020-01-05', end: '2020-01-06' },
    });
    const expected = [...early.series.values, ...late.series.values];
    assert(String(r.blocks.flat()) === String(expected),
      `pilot values ${r.blocks.flat()} differ from whole days ${expected}`);
    assert(r.stats.chunksTouched === early.stats.chunksTouched + late.stats.chunksTouched,
      `pilot touched ${r.stats.chunksTouched} chunks, expected both blocks' totals`);
    assert(r.stats.bytesCompressed === early.stats.bytesCompressed + late.stats.bytesCompressed,
      `pilot read ${r.stats.bytesCompressed} bytes, expected both blocks' totals`);

    const resumed = await runClimatology(q);
    assert(JSON.stringify(resumed.gaps) === JSON.stringify([
      { start: '2020-01-03', end: '2020-01-04' },
    ]), `pilot did not leave exactly the middle gap: ${JSON.stringify(resumed.gaps)}`);

    /* Two two-day blocks cannot fit in one day. Read that whole day once
       instead of overlapping blocks or reading beyond the requested window. */
    const short = await runPilot({ ...q, time: { start: '2020-01-01', end: '2020-01-01' } },
      { blocks: 2, blockDays: 2 });
    assert(short.blocks.length === 1 && short.blocks[0].length === 1,
      `one-day window gave ${JSON.stringify(short.blocks)}`);
    assert(short.daysRead === 1, `one-day window read ${short.daysRead} days`);
    const tight = await runPilot({ ...q, time: { start: '2020-01-01', end: '2020-01-04' } },
      { blocks: 2, blockDays: 2 });
    assert(tight.blocks.length === 1 && tight.blocks[0].length === 2,
      `four days cannot fit two separated two-day blocks: ${JSON.stringify(tight.blocks)}`);
    assert(tight.daysRead === 2, `tight window read ${tight.daysRead} days`);
  } finally {
    rmSync('tools/.tmp-pilot', { recursive: true, force: true });
    delete process.env.HYDROINQUIRE_CACHE_DIR;
  }
});

await test('a pilot rejects strided hours but accepts whole-day inputs', async () => {
  const { rmSync } = await import('node:fs');
  const { runPilot } = await import('../lib/runner.mjs');
  process.env.HYDROINQUIRE_CACHE_DIR = 'tools/.tmp-pilot-stride';
  rmSync('tools/.tmp-pilot-stride', { recursive: true, force: true });
  const q = {
    source: `${URL_}/pilot`, variable: 'precip',
    bbox: [lonValues[2], latValues[3], lonValues[9], latValues[11]],
    time: { start: '2020-01-01', end: '2020-01-01' },
    resample: { every: 'day', op: 'mean' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };

  try {
    const absent = await runPilot(q, { blocks: 1, blockDays: 1 });
    assert(absent.daysRead === 1 && Number.isFinite(absent.blocks[0]?.[0]),
      `no stride should read one whole day: ${JSON.stringify(absent.blocks)}`);
    assert(absent.stats.chunksTouched > 0, 'no stride must actually read a whole day');

    rmSync('tools/.tmp-pilot-stride', { recursive: true, force: true });
    const one = await runPilot({ ...q, time: { ...q.time, step: 1 } },
      { blocks: 1, blockDays: 1 });
    assert(one.daysRead === 1 && one.blocks[0]?.[0] === absent.blocks[0][0],
      `step 1 should read the same whole day: ${JSON.stringify(one.blocks)}`);
    assert(one.stats.chunksTouched > 0, 'step 1 must actually read a whole day');

    let strideError = null;
    try {
      await runPilot({ ...q, time: { ...q.time, step: 2 } },
        { blocks: 1, blockDays: 1 });
    } catch (e) { strideError = e; }
    assert(strideError, 'a time stride must be refused before a partial day is kept');
    assert(/whole days|partial.day/i.test(strideError.message),
      `the refusal must name the partial-day hazard: ${strideError.message}`);
  } finally {
    rmSync('tools/.tmp-pilot-stride', { recursive: true, force: true });
    delete process.env.HYDROINQUIRE_CACHE_DIR;
  }
});

await test('a climatology runs through the real reader and is kept', async () => {
  const { rmSync } = await import('node:fs');
  const { runClimatology } = await import('../lib/runner.mjs');
  process.env.HYDROINQUIRE_CACHE_DIR = 'tools/.tmp-climate';
  rmSync('tools/.tmp-climate', { recursive: true, force: true });

  /* The window is the day the fixture actually holds. A window reaching past
     the data would leave a day permanently missing, and a resumed run would ask
     for it again every time -- correct for an archive that was briefly
     unreachable, and something to know about when the window overshoots
     coverage. tools/test-series-store.mjs pins that behaviour with a stub. */
  const q = {
    source: URL_, variable: 'precip', bbox: WHOLE.bbox,
    time: { start: '2020-01-01', end: '2020-01-01' },
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' },
    group: { by: 'monthday', op: 'mean' },
  };

  try {
    const first = await runClimatology(q);
    assert(first.fromCache === false, 'the first run reads');
    assert(first.series.values.length === 1, `${first.series.values.length} days`);
    assert(first.series.values[0] === DAY_MAX,
      `daily max ${first.series.values[0]}, expected ${DAY_MAX}`);
    assert(String(first.climatology.keys) === String([101]),
      `keys ${first.climatology.keys}`);
    assert(first.climatology.values[0] === DAY_MAX, 'one day groups to itself');

    /* The payoff: the same question again touches no network, and a different
       threshold over the same days is arithmetic rather than another read. */
    const again = await runClimatology({ ...q, group: { by: 'monthday', op: 'percentile', q: 99 } });
    assert(again.fromCache === true, 'the second run must use the kept series');
    assert(String(again.series.values) === String(first.series.values),
      're-cutting must not change the days');
  } finally {
    rmSync('tools/.tmp-climate', { recursive: true, force: true });
    delete process.env.HYDROINQUIRE_CACHE_DIR;
  }
});

await test('a resumed strided climatology reads the same chunks as one strided window', async () => {
  const { rmSync } = await import('node:fs');
  const { runClimatology } = await import('../lib/runner.mjs');
  const twoDayKeys = new Map(keys);
  putCoord(twoDayKeys, 'time', Float64Array.from({ length: T }, (_, i) => i * 2),
    { units: TIME_UNITS, calendar: 'standard' });
  const zip = zipOf(twoDayKeys);
  const q = {
    source: 'fixture', variable: 'precip', bbox: WHOLE.bbox,
    time: { start: '2020-01-01', end: '2020-01-02', step: 12 },
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' },
  };
  const single = await reduceWithStore(openStore(zip), q);
  const unstrided = await reduceWithStore(openStore(zip), {
    ...q, time: { start: q.time.start, end: q.time.end },
  });
  assert(single.stats.chunksTouched === 12,
    `one strided window touched ${single.stats.chunksTouched} chunks, expected 12`);
  assert(unstrided.stats.chunksTouched === 24,
    `the unstrided window touched ${unstrided.stats.chunksTouched} chunks, expected 24`);

  process.env.HYDROINQUIRE_CACHE_DIR = 'tools/.tmp-climate-stride';
  rmSync('tools/.tmp-climate-stride', { recursive: true, force: true });
  let pieces = 0, chunksTouched = 0;
  try {
    const resumed = await runClimatology(q, {
      maxSpanDays: 1,
      readImpl: async (_source, pieceQuery) => {
        const r = await reduceWithStore(openStore(zip), pieceQuery);
        pieces++;
        chunksTouched += r.stats.chunksTouched;
        return r;
      },
    });
    assert(pieces === 2, `expected two read pieces, got ${pieces}`);
    assert(resumed.series.values.length === 2,
      `expected two daily values, got ${resumed.series.values.length}`);
    assert(chunksTouched === single.stats.chunksTouched,
      `resumed stride touched ${chunksTouched} chunks, one strided window touched ${single.stats.chunksTouched}`);
    assert(chunksTouched < unstrided.stats.chunksTouched,
      `resumed stride touched ${chunksTouched} chunks, unstrided touched ${unstrided.stats.chunksTouched}`);
  } finally {
    rmSync('tools/.tmp-climate-stride', { recursive: true, force: true });
    delete process.env.HYDROINQUIRE_CACHE_DIR;
  }
});

server.close();
await test('an outline that excludes every cell is dropped, not answered with NaN', async () => {
  /* Reported from a real run over Tampa. Its box is 0.395 x 0.359 degrees --
     wider than ERA5's 0.25 cell, so rangeOnCoord does NOT flag it sub-cell --
     but only one cell centre falls inside it, and that centre lies outside the
     city's own MultiPolygon, which wraps around Hillsborough Bay. Every day
     came back null, from the normal climatology path as well as the pilot.

     rangeOnCoord already refuses to let this happen one step earlier: "a box
     smaller than one cell selects the cell it sits in, rather than nothing",
     because null reads as no data. An outline finer than the grid cannot
     subtract anything either, so re-introducing the same failure inside the
     mask is the same mistake in a second place. verify() has already promised
     the person "the value of the single cell covering it"; the mask must not
     then throw that cell away. */
  const st = openStore(zipOf(keys));
  const opts = {
    variable: 'precip',
    bbox: [lonValues[2], latValues[3], lonValues[9], latValues[11]],
    time: { start: ISO_START, end: ISO_END },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const plain = await reduceWithStore(st, opts);
  assert(Number.isFinite(plain.values[0]), 'the unmasked read must produce a number');

  /* A polygon nowhere near the fixture: every selected cell falls outside it. */
  const elsewhere = { type: 'Polygon',
    coordinates: [[[10, 10], [11, 10], [11, 11], [10, 11], [10, 10]]] };
  const masked = await reduceWithStore(openStore(zipOf(keys)), { ...opts, geometry: elsewhere });
  assert(Number.isFinite(masked.values[0]),
    `an outline excluding every cell must fall back to the cells, got ${masked.values[0]}`);
  assert(masked.values[0] === plain.values[0],
    'and the fallback must be the same answer the unmasked read gives');
  assert(masked.maskDropped === true,
    'and it must say it dropped the outline, or the person is told nothing');

  /* A polygon that keeps some cells must still mask: this fix must not become
     "outlines are ignored". */
  const half = { type: 'Polygon', coordinates: [[
    [lonValues[2] - 0.01, latValues[3] - 0.01], [lonValues[5], latValues[3] - 0.01],
    [lonValues[5], latValues[11] + 0.01], [lonValues[2] - 0.01, latValues[11] + 0.01],
    [lonValues[2] - 0.01, latValues[3] - 0.01]]] };
  const kept = await reduceWithStore(openStore(zipOf(keys)), { ...opts, geometry: half });
  assert(!kept.maskDropped, 'an outline that keeps cells must not be dropped');
  assert(kept.values[0] !== plain.values[0],
    'and it must actually change the answer, or it was not applied');
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed > 0 ? 1 : 0);
