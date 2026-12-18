#!/usr/bin/env node
// tools/test-sources.mjs - characterization of the reader, and of the adapter
// that will wrap it.
//
// Written before the Stage 1 refactor and pinned to values the reader actually
// produced. A refactor is a change with no new behaviour, so the only honest
// test is one that fails the moment behaviour moves. If a value here disagrees
// with the code, the code is wrong: these were measured, not chosen.

import '../lib/env.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { reduceRange } from '../lib/reduce.mjs';
import { findRegion, regionBbox, regionGeometry, REGIONS } from '../lib/gazetteer.mjs';
import { openSource, reduceSource, ADAPTERS } from '../lib/sources/index.mjs';
import { zarrPrefix } from '../lib/sources/zarr-prefix.mjs';
import { grib2File } from '../lib/sources/grib2-file.mjs';
import { summarise } from '../lib/fold.mjs';
import { SOURCE_FAMILIES, fillTemplate, seriesFor, fileCountForCost, MAX_SERIES } from '../lib/source-templates.mjs';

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

/* Exact for the order-independent ops. A tight relative tolerance for the ones
   that accumulate a sum: the fetch pool may complete chunks in any order and
   float addition is not associative. 1e-12 is far tighter than any real
   regression and far looser than scheduling noise. */
const exact = (a, b, what) =>
  assert(Object.is(a, b), `${what}: got ${a}, expected ${b}`);
const close = (a, b, what) =>
  assert(Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b)),
    `${what}: got ${a}, expected ${b}`);

const ZIP = 'data/gulf-precip.zarr.zip';
const bytes = existsSync(ZIP) ? new Uint8Array(readFileSync(ZIP)) : null;

console.log('source adapter characterization\n');

await test('windowed GRIB2 cost scales one index past the whole-span file cap', () => {
  const family = SOURCE_FAMILIES.find((f) => f.id === 'hrrr');
  const windows = [2021, 2022, 2023].map((year) => ({
    start: `${year}-07-01`, end: `${year}-09-30` }));
  const query = { family: 'hrrr', variable: 'GUST', level: 'surface',
    time: { start: windows[0].start, end: windows[2].end }, windows,
    months: [7, 8, 9], grid: { nx: 10, ny: 10, itemsize: 4 } };
  const counts = windows.map((time) => seriesFor(family, { ...query, time }).length);
  const probe = { messages: [{ variable: 'GUST', level: 'surface',
    offset: 0, length: 1000 }] };
  const capped = seriesFor(family, query);
  assert(capped.length === MAX_SERIES && counts.reduce((a, b) => a + b) > MAX_SERIES);
  const priced = grib2File.costOf(probe, { ...query, urls: capped }).stats;
  assert(priced.files === counts.reduce((a, b) => a + b),
    `priced ${priced.files} instead of ${counts.join('+')} files`);
  assert(priced.scaledFromWindow === true);
  const single = grib2File.costOf(probe, { ...query, windows: [windows[0]],
    time: windows[0], urls: seriesFor(family, { ...query, time: windows[0] }) }).stats;
  assert(single.files === counts[0] && !single.scaledFromWindow);
  const ordinary = grib2File.costOf(probe, { ...query, windows: undefined,
    time: windows[0], urls: seriesFor(family, { ...query, time: windows[0] }) }).stats;
  assert(JSON.stringify(single) === JSON.stringify(ordinary), 'single-window cost changed');
});

await test('windowed NetCDF4 file count uses each daily list', () => {
  const family = SOURCE_FAMILIES.find((f) => f.id === 'nldas3');
  const windows = [2001, 2005, 2009].map((year) => ({
    start: `${year}-01-01`, end: `${year + 3}-12-31` }));
  const query = { family: 'nldas3', variable: 'TMP', windows,
    time: { start: '2001-01-01', end: '2012-12-31' },
    urls: seriesFor(family, { variable: 'TMP',
      time: { start: '2001-01-01', end: '2012-12-31' } }) };
  const count = fileCountForCost(query, 'netcdf4');
  assert(query.urls.length === MAX_SERIES && count.files === 4383);
  assert(count.scaledFromWindow === true);
});

await test('Zarr cost samples the largest of four selected stored chunks', async () => {
  const meta = { shape: [4, 200, 200], chunks: [1, 200, 200], dtype: '<f4',
    dimension_separator: '.', compressor: null };
  const ranges = [{ i0: 0, i1: 3 }, { i0: 0, i1: 199 }, { i0: 0, i1: 199 }];
  const probe = { store: { kind: 'url', url: 'https://example.org/a.zarr' } };
  const adapter = { ...zarrPrefix, geometryOf: async () => ({ meta, ranges,
    components: 1, timeAxis: 0, axes: { t: 0, y: 1, x: 2 } }) };
  const query = { variable: 'APCP' };
  const run = async (sizes) => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      const size = sizes[seen.length - 1];
      if (size === 'error') throw new Error('sample failed');
      if (size === 0) return new Response(null, { status: 404 });
      return new Response(new Uint8Array([0]), { status: 206,
        headers: { 'Content-Range': `bytes 0-0/${size}` } });
    };
    return { stats: (await adapter.costOf(probe, { ...query, fetchImpl })).stats, seen };
  };
  const normal = await run([10240, 10240, 40960, 10240]);
  assert(normal.seen.length === 4 && normal.seen.every((x) =>
    x.init.headers.Range === 'bytes=0-0'));
  assert(normal.stats.compressionRatio === 160000 / 40960);
  assert(normal.stats.bytesCompressed === Math.round(640000 / (160000 / 40960)));
  assert(normal.stats.ratioSampled === 4 && normal.stats.bytesCompressedIsEstimate);
  const fill = await run([0, 0, 0, 0]);
  assert(fill.stats.compressionRatio === 1000 && fill.stats.ratioSampled === 4);
  const failure = await run([10240, 'error']);
  assert(failure.stats.compressionRatio === 1.5 && failure.stats.ratioSampled === 0);
  assert(failure.stats.bytesCompressed === Math.round(640000 / 1.5));
  const previous = process.env.HYDROINQUIRE_COST_SAMPLE;
  try {
    process.env.HYDROINQUIRE_COST_SAMPLE = '0';
    const disabled = await run([10240]);
    assert(disabled.seen.length === 0 && disabled.stats.ratioSampled === 0);
    assert(disabled.stats.bytesCompressed === failure.stats.bytesCompressed);
  } finally {
    if (previous === undefined) delete process.env.HYDROINQUIRE_COST_SAMPLE;
    else process.env.HYDROINQUIRE_COST_SAMPLE = previous;
  }
});

await test('Zarr v3 sample keys follow chunk encoding and HEAD can supply size', async () => {
  const meta = { zarr_format: 3, chunk_key_encoding: { name: 'default',
    configuration: { separator: '/' } }, shape: [2, 200, 200],
    chunks: [1, 200, 200], dtype: '<f4', compressor: null };
  const ranges = [{ i0: 0, i1: 1 }, { i0: 0, i1: 199 }, { i0: 0, i1: 199 }];
  const adapter = { ...zarrPrefix, geometryOf: async () => ({ meta, ranges,
    components: 1, timeAxis: 0, axes: { t: 0, y: 1, x: 2 } }) };
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init?.method ?? 'GET' });
    return init?.method === 'HEAD'
      ? new Response(null, { status: 200, headers: { 'Content-Length': '40000' } })
      : new Response(new Uint8Array([0]), { status: 206 });
  };
  const stats = (await adapter.costOf({ store: { kind: 'url',
    url: 'https://example.org/a.zarr-v3' } }, { variable: 'APCP', fetchImpl })).stats;
  assert(seen[0].url.endsWith('/APCP/c/0/0/0') &&
    seen[2].url.endsWith('/APCP/c/1/0/0'));
  assert(seen.length === 4 && stats.compressionRatio === 4 && stats.ratioSampled === 2);
});

await test('a derived variable costs both of its arrays', async () => {
  /* Two arrays over the same selection is exactly twice the bytes and twice
     the requests. A doubled figure with no explanation reads as a bug, so the
     card is told the component count as well. */
  if (process.env.HYDROINQUIRE_OFFLINE === '1') {
    const e = new Error('offline'); e.skip = true; throw e;
  }
  const q = { variable: '10m_u_component_of_wind',
    derived: { id: 'WIND', kind: 'magnitude',
      from: ['10m_u_component_of_wind', '10m_v_component_of_wind'] },
    bbox: [-90.14, 29.87, -89.63, 30.2],
    time: { start: '2018-01-01', end: '2018-01-02' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const probe = await zarrPrefix.probe(
    'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3');
  const both = await zarrPrefix.costOf(probe, q);
  const one = await zarrPrefix.costOf(probe, { ...q, derived: undefined });
  assert(both.stats.bytesCompressed === one.stats.bytesCompressed * 2,
    `${both.stats.bytesCompressed} against ${one.stats.bytesCompressed}`);
  assert(both.stats.requests === one.stats.requests * 2,
    `requests ${both.stats.requests} against ${one.stats.requests}`);
  const geom = await zarrPrefix.geometryOf(probe, q);
  assert(geom.components === 2, `the card must know it reads two: ${geom.components}`);
});

await test('a transposed store costs the values its reduction needs', async () => {
  if (process.env.HYDROINQUIRE_OFFLINE === '1') {
    const e = new Error('offline'); e.skip = true; throw e;
  }
  const probe = await zarrPrefix.probe(
    'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/1959-2022-6h-240x121_equiangular_with_poles_conservative.zarr');
  const instant = '2020-07-01T12:00:00Z';
  /* The Paris box selects one cell on either axis even when they are swapped,
     hiding the wrong count. Extending its latitude to the south pole makes the
     two axis ranges differ while still reading the same single chunk. */
  for (const bbox of [[2.2, 48.8, 2.5, 49.0], [2.2, -90, 2.5, 49.0]]) {
    const query = {
      variable: '2m_temperature', bbox,
      time: { start: instant, end: instant },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
    };
    const cost = await zarrPrefix.costOf(probe, query);
    const reduced = await zarrPrefix.reduce(probe, query);
    /* An invalid instant silently selects nothing, so equality alone would
       pass without testing a read, as it did with the short Task 1 timestamp. */
    assert(cost.stats.chunksTouched > 0 && cost.stats.valuesNeeded > 0,
      `cost selected nothing for ${bbox}`);
    assert(reduced.stats.chunksTouched > 0 && reduced.stats.valuesNeeded > 0,
      `reduction selected nothing for ${bbox}`);
    assert(cost.stats.valuesNeeded === reduced.stats.valuesNeeded,
      `cost needs ${cost.stats.valuesNeeded} values, reduction needs ` +
      `${reduced.stats.valuesNeeded} for ${bbox}`);
  }
});

await test('a strided six-hourly cost matches the chunks the reader touches', async () => {
  if (process.env.HYDROINQUIRE_OFFLINE === '1') {
    const e = new Error('offline'); e.skip = true; throw e;
  }
  const probe = await zarrPrefix.probe(
    'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/1959-2022-6h-1440x721.zarr');
  const base = {
    variable: '2m_temperature', bbox: [2.2, 48.8, 2.5, 49.0],
    time: { start: '2020-07-01T00:00:00Z', end: '2020-07-02T18:00:00Z' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const unstrided = await zarrPrefix.costOf(probe, base);
  assert(unstrided.stats.chunksTouched === 8,
    `the two-day window cost ${unstrided.stats.chunksTouched} chunks, not 8`);

  for (const step of [2, 4]) {
    const query = { ...base, time: { ...base.time, step } };
    const cost = await zarrPrefix.costOf(probe, query);
    const reduced = await zarrPrefix.reduce(probe, query);
    /* A card that drops the step prices every chunk even while the reader
       fetches fewer, making a cheaper time rung look unchanged. */
    assert(cost.stats.chunksTouched > 0 && cost.stats.valuesNeeded > 0,
      `step ${step} cost selected nothing`);
    assert(reduced.stats.chunksTouched > 0 && reduced.stats.valuesNeeded > 0,
      `step ${step} reduction selected nothing`);
    assert(cost.stats.chunksTouched === reduced.stats.chunksTouched,
      `step ${step}: cost priced ${cost.stats.chunksTouched} chunks, reader touched ${reduced.stats.chunksTouched}`);
    assert(cost.stats.valuesNeeded === reduced.stats.valuesNeeded,
      `step ${step}: cost needs ${cost.stats.valuesNeeded} values, reader needs ${reduced.stats.valuesNeeded}`);
    assert(cost.stats.chunksTouched < unstrided.stats.chunksTouched,
      `step ${step} did not lower the ${unstrided.stats.chunksTouched}-chunk cost`);
    assert(cost.stats.valuesNeeded < unstrided.stats.valuesNeeded,
      `step ${step} did not lower the ${unstrided.stats.valuesNeeded}-value cost`);
  }
});

if (!bytes) {
  /* This file EXITS here rather than guarding a block, so every test below is
     skipped silently. Nineteen of them, including the one that caught a box
     outside the grid answering with its nearest cell. A missing fixture must
     cost a loud line in the totals, not a parenthetical nobody reads.

     Recount with:
       awk 'NR>112' tools/test-sources.mjs | grep -c '^await test('
     Anchored, because this comment contains the unanchored pattern and the
     recipe was counting itself -- 20 for a true 19. */
  const DORMANT_WITHOUT_STORE = 19;
  console.log(`\n  !! ${DORMANT_WITHOUT_STORE} tests did not run: ${ZIP} is missing.`);
  console.log('     Build it with "npm run data" (8s, needs .venv).');
  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`
    + `, ${DORMANT_WITHOUT_STORE} DORMANT`);
  /* Dormant fails the run; see the note in tools/test-reduce.mjs. */
  process.exit(process.env.HYDROINQUIRE_ALLOW_DORMANT === '1' && !failed ? 0 : 1);
}

const base = {
  variable: 'precip', bbox: [-95, 28, -88, 32],
  time: { start: '1995-01-01', end: '1999-12-31' },
};
const scalar = (op, extra = {}) =>
  ({ ...base, ...extra, reduce: { op, over: ['time', 'lat', 'lon'], ...(extra.reduce || {}) } });

console.log('[scalar reductions]');

await test('max is unchanged', async () => {
  const r = await reduceRange(bytes, scalar('max'));
  exact(r.values[0], 82.02388763427734, 'max');
});

await test('mean is unchanged', async () => {
  const r = await reduceRange(bytes, scalar('mean'));
  close(r.values[0], 0.7245271801948547, 'mean');
});

await test('std is unchanged', async () => {
  const r = await reduceRange(bytes, scalar('std'));
  close(r.values[0], 2.6589579582214355, 'std');
});

await test('count is unchanged', async () => {
  const r = await reduceRange(bytes, scalar('count'));
  exact(r.values[0], 900218, 'count');
});

await test('the 95th percentile is unchanged', async () => {
  const r = await reduceRange(bytes, { ...base, reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] } });
  close(r.values[0], 4.690648555755615, 'p95');
});

console.log('\n[filters that are easy to break in a refactor]');

await test('the month filter still excludes the other nine months', async () => {
  const r = await reduceRange(bytes, { ...base, months: [6, 7, 8], reduce: { op: 'sum', over: ['time', 'lat', 'lon'] } });
  /* Reported 2026-10-17: whole-area sum now divides by selected cells during
     the fold; this is the measured summer area-average depth. */
  close(r.values[0], 676.2233276367188, 'summer area sum');
});

await test('the polygon mask still changes the answer', async () => {
  if (REGIONS.length === 0) { console.log('(outlines disabled)'); return; }
  const reg = findRegion('louisiana');
  const opts = {
    variable: 'precip', bbox: regionBbox(reg), geometry: regionGeometry(reg),
    time: { start: '1995-01-01', end: '1999-12-31' },
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
  };
  const masked = await reduceRange(bytes, opts);
  const plain = await reduceRange(bytes, { ...opts, geometry: null });
  exact(masked.values[0], 70.18710327148438, 'masked max');
  exact(plain.values[0], 75.58602905273438, 'unmasked max');
  assert(masked.values[0] !== plain.values[0],
    'if these are equal the mask is being ignored');
});

console.log('\n[shape, stats and edges]');

await test('a per-cell grid is unchanged, cell for cell', async () => {
  const r = await reduceRange(bytes, { ...base, reduce: { op: 'max', over: ['time'] } });
  assert(JSON.stringify(r.shape) === '[17,29]', `shape ${JSON.stringify(r.shape)}`);
  assert(r.values.length === 493, `length ${r.values.length}`);
  exact(r.values[0], 25.59453010559082, 'first cell');
  exact(r.values[492], 57.181671142578125, 'last cell');
  let sum = 0;
  for (const v of r.values) if (Number.isFinite(v)) sum += v;
  close(sum, 17549.74453163147, 'grid checksum');
});

await test('the reported cost is unchanged', async () => {
  const r = await reduceRange(bytes, scalar('max'));
  /* Structural, so they hold whatever compressed the fixture: the chunk grid
     and the dtype decide these, not the codec. */
  exact(r.stats.chunksTouched, 16, 'chunksTouched');
  exact(r.stats.bytesDecoded, 44851200, 'bytesDecoded');

  /* bytesCompressed used to be asserted as the literal 18701183. That is the
     output of one blosc build: the demo store is generated rather than
     committed -- .gitignore excludes data/*.zarr.zip and "npm run data"
     rebuilds it -- so a machine with a different numcodecs produces a
     different, equally correct number. Measured 2026-10-01: a rebuild here
     gave 19004604, 1.6% apart, and failed a test that was pinning the
     compressor rather than the accounting.

     What must hold is the accounting. The figure is measured from the bytes
     that actually arrived, so it is smaller than the decoded size, it is not
     an estimate, and asking twice gives the same answer. */
  assert(r.stats.bytesCompressed > 0, 'a read that happened cost something');
  assert(r.stats.bytesCompressed < r.stats.bytesDecoded,
    `compressed ${r.stats.bytesCompressed} must be under decoded ${r.stats.bytesDecoded}`);
  assert(r.stats.bytesCompressedIsEstimate === false,
    'a zip reports measured compressed bytes, never an estimate');
  const again = await reduceRange(bytes, scalar('max'));
  exact(again.stats.bytesCompressed, r.stats.bytesCompressed,
    'the measured figure must be reproducible within a machine');
});

await test('metadata is carried through unchanged', async () => {
  const r = await reduceRange(bytes, scalar('max'));
  assert(r.units === 'mm/day', `units ${r.units}`);
  assert(r.timeStepSeconds === 86400, `timeStepSeconds ${r.timeStepSeconds}`);
  assert(r.method === 'exact' && r.exact === true, 'must still report exact');
});

await test('a selection outside the grid still returns NaN and reads nothing', async () => {
  const r = await reduceRange(bytes, { ...scalar('max'), bbox: [100, 60, 110, 70] });
  assert(Number.isNaN(r.values[0]), `expected NaN, got ${r.values[0]}`);
  exact(r.stats.chunksTouched, 0, 'must not read a chunk');
  assert(JSON.stringify(r.shape) === '[1]', `shape ${JSON.stringify(r.shape)}`);
});

console.log('\n[the adapter returns exactly what the reader returns]');

await test('the registry recognises a zip store', async () => {
  const p = await openSource(bytes);
  assert(p.adapter.id === 'zarr-prefix', `adapter ${p.adapter.id}`);
  assert(p.format === 'zarr-v2', `format ${p.format}`);
  assert(p.kind === 'local', `kind ${p.kind}`);
});

await test('the registry recognises a URL store without opening it eagerly', () => {
  const a = ADAPTERS.find((x) => x.id === 'zarr-prefix');
  assert(a.match('https://example.com/thing.zarr'), 'https must match');
  assert(a.match('s3://bucket/thing.zarr'), 's3 must match');
  assert(a.match('gs://bucket/thing.zarr'), 'gs must match');
  assert(a.match(new Uint8Array([1, 2, 3])), 'raw bytes must match');
  assert(!a.match('file:///etc/passwd'), 'file: must not match');
  assert(!a.match(42), 'a number is not a source');
  assert(!a.match('https://noaa-hrrr-bdp-pds.s3.amazonaws.com/x/hrrr.t00z.wrfsfcf00.grib2'),
    'a .grib2 link is not a zarr store');
  assert(!a.match('https://example.com/data.nc'), 'a .nc link is not a zarr store');
  assert(!a.match('https://example.com/data.grb2'), 'a .grb2 link is not a zarr store');
  assert(a.match('https://example.com/store.zarr'), '.zarr must still match');
  assert(a.match('https://example.com/store.zarr/'), 'trailing slash must still match');
  assert(a.match('https://example.com/store.zarr.zip'), '.zarr.zip must still match');
  assert(a.match('https://example.com/some/prefix'), 'an extensionless prefix is still plausible');
});

await test('reducing through the adapter gives the same scalar', async () => {
  const direct = await reduceRange(bytes, scalar('max'));
  const viaAdapter = await reduceSource(bytes, scalar('max'));
  exact(viaAdapter.values[0], direct.values[0], 'max through the adapter');
  exact(viaAdapter.stats.chunksTouched, direct.stats.chunksTouched, 'chunksTouched');
  exact(viaAdapter.stats.bytesDecoded, direct.stats.bytesDecoded, 'bytesDecoded');
  exact(viaAdapter.stats.bytesCompressed, direct.stats.bytesCompressed, 'bytesCompressed');
});

await test('reducing through the adapter gives the same grid, cell for cell', async () => {
  const q = { ...base, reduce: { op: 'max', over: ['time'] } };
  const direct = await reduceRange(bytes, q);
  const viaAdapter = await reduceSource(bytes, q);
  assert(viaAdapter.values.length === direct.values.length, 'same length');
  for (let i = 0; i < direct.values.length; i++)
    exact(viaAdapter.values[i], direct.values[i], `cell ${i}`);
  assert(JSON.stringify(viaAdapter.shape) === JSON.stringify(direct.shape), 'same shape');
  assert(viaAdapter.units === direct.units, 'same units');
});

await test('an unsupported source is refused by name', async () => {
  let msg = '';
  try { await openSource('file:///etc/passwd'); } catch (e) { msg = e.message; }
  assert(/no source adapter/i.test(msg), `unhelpful message: "${msg}"`);
});

console.log('\n[summarising a per-cell grid]');

await test('a grid too large to spread is summarised without throwing', () => {
  /* 248,941 cells is a per-cell answer over Mississippi at 1 km. Math.min(...)
     makes every cell a function argument, and engines cap that around 65,000
     to 125,000 -- so the old code worked at 3 km and threw "Maximum call stack
     size exceeded" at 1 km. */
  const big = new Float32Array(248941);
  for (let i = 0; i < big.length; i++) big[i] = i % 1000;
  const s = summarise(big);
  assert(s.count === 248941, `count ${s.count}`);
  assert(s.min === 0 && s.max === 999, `${s.min}..${s.max}`);
});

await test('NaN cells are excluded from every figure, not counted as zero', () => {
  const v = new Float32Array([1, NaN, 3, NaN, 5]);
  const s = summarise(v);
  assert(s.count === 3, `count ${s.count}`);
  assert(s.min === 1 && s.max === 5, `${s.min}..${s.max}`);
  assert(s.mean === 3, `mean ${s.mean}`);
});

await test('an all-NaN grid has no summary rather than an infinite one', () => {
  assert(summarise(new Float32Array([NaN, NaN])) === null,
    'reporting Infinity would be worse than reporting nothing');
});

await test('an NLDAS-3 URL is read by the NetCDF4 adapter, not by the Zarr catch-all', async () => {
  const f = SOURCE_FAMILIES.find((x) => x.id === 'nldas3');
  const url = fillTemplate(f, { date: '2015-01-01' });
  const probe = await openSource(url);       /* opens no connection: meta is lazy */
  assert(probe.adapter.id === 'netcdf4-file', probe.adapter.id);
  assert(ADAPTERS.findIndex((a) => a.id === 'netcdf4-file') < ADAPTERS.findIndex((a) => a.id === 'zarr-prefix'),
    'registered ahead of zarr-prefix');
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
