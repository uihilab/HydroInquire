#!/usr/bin/env node
// tools/test-wind-read.mjs - reading two components and folding one magnitude.
//
// V is a fixed multiple of U, so the magnitude is |U| * sqrt(1 + k^2) and the
// folded answer can be checked in closed form against the same read of U
// alone. A synthetic store, so this runs offline.
import { reduceWithStore } from '../lib/reduce.mjs';
import { openStore } from 'hydroslice';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newConversationId } from '../lib/conversation-log.mjs';
import { openReuse, reuseFetch } from '../lib/reuse.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('derived wind read tests\n');

const K = 0.75;                       // V = K * U, so |wind| = |U| * 1.25
const NT = 8, NY = 4, NX = 4;         // one chunk per timestep, like ERA5
const U = 'u_wind', V = 'v_wind';

/* A store in the shape HydroSlice's openStore returns: meta(), coord(), chunk(). */
function fakeStore({ uAt = (t, y, x) => t + y + x } = {}) {
  const meta = (name) => ({
    chunks: [1, NY, NX], shape: [NT, NY, NX], dtype: '<f8',
    fill_value: null, compressionRatio: 1,
    attrs: { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'], name },
  });
  return {
    async meta(name) { return meta(name); },
    async coord(dim) {
      if (dim === 'time') return { values: Array.from({ length: NT }, (_, i) =>
        Date.UTC(2020, 0, 1 + i) / 1000), attrs: { units: 'seconds since 1970-01-01' } };
      if (dim === 'lat') return { values: [30, 31, 32, 33], attrs: {} };
      return { values: [-92, -91, -90, -89], attrs: {} };
    },
    async chunk(info, idx) {
      const [ct] = idx;
      const values = new Float64Array(NY * NX);
      for (let y = 0; y < NY; y++)
        for (let x = 0; x < NX; x++) {
          const u = uAt(ct, y, x);
          values[y * NX + x] = info.attrs.name === V ? K * u : u;
        }
      return { values, compressedLength: values.length * 8 };
    },
  };
}

const QUERY = {
  variable: U,
  derived: { id: 'WIND', kind: 'magnitude', from: [U, V] },
  bbox: [-92, 30, -89, 33],
  time: { start: '2020-01-01', end: '2020-01-08' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
};

await test('the magnitude is folded, not a component', async () => {
  const store = fakeStore();
  const both = await reduceWithStore(store, { ...QUERY });
  const uOnly = await reduceWithStore(store, { ...QUERY, derived: undefined });
  const m = both.values[0], u = uOnly.values[0];
  /* Every u here is positive, so |u| is u and the mean scales exactly. */
  assert(Math.abs(m - u * Math.sqrt(1 + K * K)) < 1e-9,
    `magnitude mean ${m} against u mean ${u} x ${Math.sqrt(1 + K * K)}`);
});

await test('a negative component still gives a positive speed', async () => {
  /* The defect in one line: a signed component's mean can be near zero while
     the wind blows hard the whole time. */
  const store = fakeStore({ uAt: (t) => (t % 2 ? -10 : 10) });
  const both = await reduceWithStore(store, { ...QUERY });
  const uOnly = await reduceWithStore(store, { ...QUERY, derived: undefined });
  assert(Math.abs(uOnly.values[0]) < 1e-9,
    `the component averages to about zero: ${uOnly.values[0]}`);
  assert(Math.abs(both.values[0] - 10 * Math.sqrt(1 + K * K)) < 1e-9,
    `the speed must be the magnitude throughout: ${both.values[0]}`);
});

await test('the read costs both components', async () => {
  const store = fakeStore();
  const both = await reduceWithStore(store, { ...QUERY });
  const uOnly = await reduceWithStore(store, { ...QUERY, derived: undefined });
  assert(both.stats.bytesDecoded === uOnly.stats.bytesDecoded * 2,
    `two arrays is twice the bytes: ${both.stats.bytesDecoded} against ${uOnly.stats.bytesDecoded}`);
});

await test('the units come from the derived table, not from a component', async () => {
  const both = await reduceWithStore(fakeStore(), { ...QUERY });
  assert(both.units === 'm s-1', `units ${both.units}`);
});

await test('mismatched component geometry is refused before any fold', async () => {
  const store = fakeStore();
  const bad = {
    ...store,
    async meta(name) {
      const m = await store.meta(name);
      return name === V ? { ...m, chunks: [1, NY, 2] } : m;
    },
  };
  let threw = null;
  try { await reduceWithStore(bad, { ...QUERY }); } catch (e) { threw = e; }
  assert(threw, 'misaligned components must throw rather than combine');
  assert(/chunk/i.test(threw.message), `and name the mismatch: ${threw.message}`);
});

await test('both components are read with identical row windows', async () => {
  /* ERA5's row axis is 1 (HydroSlice's rowAxisFor), so a block read fetches a row
     window out of a chunk that spans the globe. Both components must be asked
     for the SAME window, and the combined chunk must keep its valueOffset:
     the buffer is a subset, and foldChunk subtracts that offset to index it.
     Asking for different windows would misalign the two buffers; zeroing the
     offset would read the magnitude from the wrong cells. Neither failure is
     visible in the number that comes out, which is why this is asserted on
     what the store was ASKED for. */
  const asked = [];
  const base = fakeStore();
  const rowStore = {
    ...base,
    async chunk(info, idx, opts) {
      asked.push({ name: info.attrs.name, rows: opts?.rows ? { ...opts.rows } : null });
      const full = await base.chunk(info, idx);
      if (!opts?.rows) return full;
      const { y0, y1 } = opts.rows;
      const values = full.values.slice(y0 * NX, (y1 + 1) * NX);
      /* A subset buffer, indexed from the chunk's origin by this offset --
         the shape a real block read returns. */
      return { ...full, values, valueOffset: y0 * NX };
    },
  };

  /* A bbox over the middle two rows only, so the window is a strict subset. */
  const narrow = { ...QUERY, bbox: [-92, 31, -89, 32] };
  const both = await reduceWithStore(rowStore, { ...narrow });
  asked.length = 0;
  const uOnly = await reduceWithStore(rowStore, { ...narrow, derived: undefined });
  const uRows = asked.filter((a) => a.name === U).map((a) => JSON.stringify(a.rows));

  asked.length = 0;
  await reduceWithStore(rowStore, { ...narrow });
  const forU = asked.filter((a) => a.name === U).map((a) => JSON.stringify(a.rows));
  const forV = asked.filter((a) => a.name === V).map((a) => JSON.stringify(a.rows));
  assert(forU.length > 0 && forU.length === forV.length,
    `each component must be read once per chunk: ${forU.length} and ${forV.length}`);
  assert(forU.join('|') === forV.join('|'),
    `the row windows must match: ${forU.join('|')} against ${forV.join('|')}`);
  assert(forU.join('|') === uRows.join('|'),
    `and must be the same windows a single-component read uses: ${forU.join('|')}`);

  /* And the answer is still right, which is what proves the offset survived. */
  assert(Math.abs(both.values[0] - uOnly.values[0] * Math.sqrt(1 + K * K)) < 1e-9,
    `magnitude ${both.values[0]} against u ${uOnly.values[0]} x ${Math.sqrt(1 + K * K)}`);
});

await test('three input humidity is formed per reading before the mean', async () => {
  const base = fakeStore();
  const names = ['temperature', 'humidity', 'pressure'];
  const values = { temperature: [280, 310], humidity: [0.004, 0.018],
    pressure: [101325, 101325] };
  const store = {
    ...base,
    async chunk(info, idx) {
      const v = values[info.attrs.name][idx[0] % 2];
      return { values: Float64Array.from({ length: NY * NX }, () => v),
        compressedLength: NY * NX * 8 };
    },
  };
  const q = { ...QUERY, variable: names[0],
    derived: { id: 'RH', recipe: 1, from: names } };
  const got = await reduceWithStore(store, q);
  const rh = (t, spfh, p) => Math.min(100, 100 *
    (spfh * p / (0.622 + 0.378 * spfh)) /
    (611.2 * Math.exp(17.67 * (t - 273.15) / (t - 29.65))));
  const wanted = (rh(280, 0.004, 101325) + rh(310, 0.018, 101325)) / 2;
  assert(Math.abs(got.values[0] - wanted) < 1e-6, `${got.values[0]} against ${wanted}`);
  assert(Math.abs(got.values[0] - rh(295, 0.011, 101325)) > 1,
    'a recipe after the mean would produce a different answer');
  assert(got.stats.bytesDecoded === NT * NY * NX * 8 * 3, 'all inputs decoded');
});

await test('a third input with different chunks is refused before fetching', async () => {
  const base = fakeStore();
  let fetched = 0;
  const store = { ...base,
    async meta(name) {
      const info = await base.meta(name);
      return name === 'pressure' ? { ...info, chunks: [1, NY, 2] } : info;
    },
    async chunk() { fetched++; throw new Error('chunk must not be fetched'); },
  };
  let error;
  try { await reduceWithStore(store, { ...QUERY, derived: { id: 'RH', recipe: 1,
    from: [U, V, 'pressure'] } }); } catch (e) { error = e; }
  assert(/pressure.*chunk|chunk.*pressure/i.test(error?.message ?? ''), error?.message);
  assert(fetched === 0, 'geometry is checked before fetching');
});

await test('wind after u-wind fetches only v', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hydroinquire-wind-reuse-'));
  process.env.HYDROINQUIRE_CACHE_DIR = root;
  try {
    const url = 'https://example.org/wind';
    const objects = new Map();
    const put = (name, value) => objects.set(`${url}/${name}`,
      typeof value === 'string' ? Buffer.from(value) : Buffer.from(value.buffer));
    const array = (shape, chunks, dtype, dims, attrs = {}) => ({
      zarray: { zarr_format: 2, shape, chunks, dtype, compressor: null,
        fill_value: null, filters: null, order: 'C' },
      zattrs: { _ARRAY_DIMENSIONS: dims, ...attrs },
    });
    put('.zgroup', JSON.stringify({ zarr_format: 2 }));
    for (const [name, shape, chunks, dtype, dims, vals, attrs] of [
      ['time', [2], [2], '<f8', ['time'], Float64Array.from([0, 1]),
        { units: 'days since 2020-01-01' }],
      ['lat', [2], [2], '<f8', ['lat'], Float64Array.from([30, 31]), {}],
      ['lon', [2], [2], '<f8', ['lon'], Float64Array.from([-92, -91]), {}],
      [U, [2, 2, 2], [1, 2, 2], '<f8', ['time', 'lat', 'lon'], null, {}],
      [V, [2, 2, 2], [1, 2, 2], '<f8', ['time', 'lat', 'lon'], null, {}],
    ]) {
      const m = array(shape, chunks, dtype, dims, attrs);
      put(`${name}/.zarray`, JSON.stringify(m.zarray));
      put(`${name}/.zattrs`, JSON.stringify(m.zattrs));
      if (vals) put(`${name}/0`, vals);
    }
    for (let t = 0; t < 2; t++) for (const name of [U, V])
      put(`${name}/${t}.0.0`, Float64Array.from({ length: 4 }, (_, i) =>
        (t * 4 + i + 1) * (name === V ? K : 1)));
    const fetched = [];
    const baseFetch = async (input) => {
      const key = String(input);
      fetched.push(key);
      const body = objects.get(key);
      return body ? new Response(body) : new Response('', { status: 404 });
    };
    const reuse = openReuse({ conversation: newConversationId(), capBytes: 100000 });
    const firstFetch = reuseFetch(reuse, baseFetch);
    const firstStore = openStore(url, { fetchImpl: firstFetch });
    await firstStore.meta(V); // metadata already read when the cost card probes WIND
    const small = { ...QUERY, time: { start: '2020-01-01', end: '2020-01-02' } };
    await reduceWithStore(firstStore, { ...small, derived: undefined,
      reuseFetch: firstFetch });
    fetched.length = 0;
    const secondFetch = reuseFetch(reuse, baseFetch);
    const wind = await reduceWithStore(openStore(url, { fetchImpl: secondFetch }),
      { ...small, reuseFetch: secondFetch });
    const chunksFetched = fetched.filter((p) => /\/[^/]+\/\d+\.\d+\.\d+$/.test(p));
    assert(chunksFetched.length === 2 && chunksFetched.every((p) => p.includes(`/${V}/`)),
      `network chunk requests: ${fetched.join(', ')}`);
    assert(wind.stats.bytesReused > 0, 'U chunks came from disk');
    const off = await reduceWithStore(openStore(url, { fetchImpl: baseFetch }), small);
    assert(Object.is(wind.values[0], off.values[0]),
      `${wind.values[0]} against ${off.values[0]}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
