#!/usr/bin/env node
// tools/test-tiff.mjs - the GeoTIFF/COG adapter.
//
// The toolkit does the reading; this file is the seam, so what is asserted here
// is the seam's behaviour: which sources it claims, how a window folds, and
// that a read producing nothing is reported rather than answered as zero.
//
// extractGrid is injected throughout. That keeps the suite offline and, more
// importantly, tests the fold rather than the decoder -- the decoder has its
// own tests upstream, and duplicating them here would only pin the mock.

import { tiffFile } from '../lib/sources/tiff-file.mjs';
import { ADAPTERS } from '../lib/sources/index.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

/* A 2x2 window, values 1..4, over a one-degree box. */
const grid = (data, width = 2, height = 2) => async (_url, { variable }) => ({
  data: Float32Array.from(data), width, height,
  bbox: [-1, -1, 1, 1], variable, units: null, time: null,
});

const baseQuery = (over) => ({
  variable: 'band_1',
  bbox: [-1, -1, 1, 1],
  time: { start: '2020-01-01', end: '2020-01-01' },
  reduce: { op: 'mean', over },
  urls: ['https://example.com/a.tif'],
});

const probe = { format: 'tiff', kind: 'url', url: 'https://example.com/a.tif',
  variables: ['band_1'], bbox: [-1, -1, 1, 1] };

console.log('GeoTIFF adapter\n');

console.log('[which sources it claims]');
await test('claims .tif and .tiff over http', async () => {
  assert(tiffFile.match('https://example.com/a.tif'), '.tif');
  assert(tiffFile.match('https://example.com/a.TIFF'), 'uppercase .TIFF');
  assert(tiffFile.match('https://example.com/a.tif?versionId=3'), 'a query string is not the path');
});
await test('leaves other formats to their own adapters', async () => {
  for (const u of ['https://example.com/a.grib2', 'https://example.com/a.nc',
                   'https://example.com/store.zarr', 'https://example.com/prefix'])
    assert(!tiffFile.match(u), `should not claim ${u}`);
});
await test('is registered ahead of the catch-all zarr adapter', async () => {
  /* zarr-prefix claims anything that is not obviously another format, so an
     adapter registered after it would never be reached. */
  const ids = ADAPTERS.map((a) => a.id);
  assert(ids.includes('tiff-file'), `not registered: ${ids.join(', ')}`);
  assert(ids.indexOf('tiff-file') < ids.indexOf('zarr-prefix'),
    `tiff-file must precede zarr-prefix, got ${ids.join(', ')}`);
});

console.log('\n[the cells a window really holds]');
/* The real reader on the upload fixture: 5x5 cells of 0.16 degrees over
   -112.4..-111.6, 33.2..34.0, value 290 + 0.01 * cell (row-major from the
   north-west). HydroSlice returns every pixel the box touches but reports the
   requested box as the window's extent, so cell centres must come from the
   file's own grid. Measured live 2026-12-11: Phoenix's outline holds 6 cells,
   and the adapter averaged all 15 it was handed. */
const { readFileSync } = await import('node:fs');
const { scan, extractGrid } = await import('hydroslice');
const tifBytes = new Uint8Array(readFileSync(new URL('./fixtures/uploads/tmp.tif', import.meta.url)));
const tifScan = await scan(tifBytes);
const tifProbe = { format: 'tiff', kind: 'url', url: 'http://127.0.0.1/uploads/x/tmp.tif',
  variables: tifScan.variable_names, bbox: tifScan.bbox, width: tifScan.width,
  height: tifScan.height, meta: tifScan };
const realExtract = (_url, opts) => extractGrid(tifBytes, opts);
const phoenixBox = [-112.3240289, 33.2904827, -111.9255304, 33.9183794];
const tifQuery = (over, extra = {}) => ({ variable: 'band_1', bbox: phoenixBox,
  time: { start: null, end: null }, reduce: { op: 'mean', over },
  urls: [tifProbe.url], extractImpl: realExtract, ...extra });
const cellMean = (cells) => 290 + cells.reduce((a, c) => a + c, 0) / cells.length * 0.01;

await test('cell centres come from the file grid, not the requested box', async () => {
  const r = await tiffFile.reduce(tifProbe, tifQuery(['time']));
  const lats = r.lats.map(v => +v.toFixed(4)), lons = r.lons.map(v => +v.toFixed(4));
  assert(JSON.stringify(lats) === JSON.stringify([33.92, 33.76, 33.6, 33.44, 33.28]), `lats ${lats}`);
  assert(JSON.stringify(lons) === JSON.stringify([-112.32, -112.16, -112]), `lons ${lons}`);
});
await test('an area mean keeps only cells whose centre is inside the box', async () => {
  /* Rows 33.92 and 33.28 lie outside 33.29..33.918, as the other readers'
     centre rule drops them: cells 5,6,7,10,11,12,15,16,17. */
  const r = await tiffFile.reduce(tifProbe, tifQuery(['time', 'lat', 'lon']));
  assert(near(r.values[0], cellMean([5, 6, 7, 10, 11, 12, 15, 16, 17]), 1e-6), `got ${r.values[0]}`);
});
await test('an area mean keeps only cells whose centre is inside the outline', async () => {
  const square = { type: 'Polygon', coordinates: [[[-112.25, 33.35], [-111.9, 33.35],
    [-111.9, 33.85], [-112.25, 33.85], [-112.25, 33.35]]] };
  const r = await tiffFile.reduce(tifProbe, tifQuery(['time', 'lat', 'lon'], { geometry: square }));
  assert(near(r.values[0], cellMean([6, 7, 11, 12, 16, 17]), 1e-6), `got ${r.values[0]}`);
  assert(!r.maskDropped, 'a mask that keeps cells is applied');
});
await test('a per-cell map leaves cells outside the outline empty', async () => {
  const square = { type: 'Polygon', coordinates: [[[-112.25, 33.35], [-111.9, 33.35],
    [-111.9, 33.85], [-112.25, 33.85], [-112.25, 33.35]]] };
  const r = await tiffFile.reduce(tifProbe, tifQuery(['time'], { geometry: square }));
  const kept = Array.from(r.values).map(v => Number.isFinite(v) ? Math.round((v - 290) * 100) : null);
  assert(JSON.stringify(kept) === JSON.stringify([null, null, null, null, 6, 7, null, 11, 12, null, 16, 17,
    null, null, null]), `cells ${JSON.stringify(kept)}`);
});
await test('an outline that holds no cell centre is dropped and says so', async () => {
  const sliver = { type: 'Polygon', coordinates: [[[-112.23, 33.5], [-112.22, 33.5],
    [-112.22, 33.51], [-112.23, 33.51], [-112.23, 33.5]]] };
  const r = await tiffFile.reduce(tifProbe, tifQuery(['time', 'lat', 'lon'], { geometry: sliver }));
  assert(r.maskDropped === true && Number.isFinite(r.values[0]), JSON.stringify(r.values));
});
await test('a projected raster is not masked, since its axes are approximate', async () => {
  const projected = { ...tifProbe, meta: { ...tifScan, crs: { epsg: 3857, name: 'Web Mercator' } } };
  const square = { type: 'Polygon', coordinates: [[[-112.25, 33.35], [-111.9, 33.35],
    [-111.9, 33.85], [-112.25, 33.85], [-112.25, 33.35]]] };
  const r = await tiffFile.reduce(projected, tifQuery(['time', 'lat', 'lon'], { geometry: square }));
  assert(near(r.values[0], cellMean([0, 1, 2, 5, 6, 7, 10, 11, 12, 15, 16, 17, 20, 21, 22]), 1e-6),
    `got ${r.values[0]}`);
});

console.log('\n[folding a window]');
await test('an area reduction folds every cell into one number', async () => {
  const q = { ...baseQuery(['time', 'lat', 'lon']), extractImpl: grid([1, 2, 3, 4]) };
  const r = await tiffFile.reduce(probe, q);
  assert(near(r.values[0], 2.5), `mean of 1..4 should be 2.5, got ${r.values[0]}`);
  assert(JSON.stringify(r.shape) === '[1]', `area answer is one value, got ${JSON.stringify(r.shape)}`);
});
await test('a per-cell reduction keeps the window shape', async () => {
  const q = { ...baseQuery(['time']), extractImpl: grid([1, 2, 3, 4]) };
  const r = await tiffFile.reduce(probe, q);
  assert(JSON.stringify(r.shape) === '[2,2]', `expected [2,2], got ${JSON.stringify(r.shape)}`);
  assert(r.values.length === 4, `expected 4 cells, got ${r.values.length}`);
  assert(near(r.values[0], 1) && near(r.values[3], 4), 'cells should keep their values');
});
await test('several files fold through one accumulator', async () => {
  /* A COG carries no time axis, so a window spanning days is many files --
     the GRIB2 shape. Two files of 1..4 and 5..8 average to 4.5. */
  let n = 0;
  const q = {
    ...baseQuery(['time', 'lat', 'lon']),
    urls: ['https://example.com/a.tif', 'https://example.com/b.tif'],
    extractImpl: async (u, o) => (n++ === 0 ? grid([1, 2, 3, 4])(u, o) : grid([5, 6, 7, 8])(u, o)),
  };
  const r = await tiffFile.reduce(probe, q);
  assert(near(r.values[0], 4.5), `mean of 1..8 should be 4.5, got ${r.values[0]}`);
  assert(r.stats.filesRead === 2, `expected 2 files read, got ${r.stats.filesRead}`);
});

console.log('\n[a read that produces nothing is not an answer]');
await test('all-NaN cells are refused, not reported as zero', async () => {
  const q = { ...baseQuery(['time', 'lat', 'lon']),
    extractImpl: grid([NaN, NaN, NaN, NaN]) };
  let threw = null;
  try { await tiffFile.reduce(probe, q); } catch (e) { threw = e; }
  assert(threw, 'a window of fill values must not come back as a number');
  assert(/no (finite )?values|nothing could be read/i.test(threw.message),
    `unhelpful message: ${threw.message}`);
});
await test('a file that cannot be read is counted, not fatal', async () => {
  let n = 0;
  const q = {
    ...baseQuery(['time', 'lat', 'lon']),
    urls: ['https://example.com/gone.tif', 'https://example.com/b.tif'],
    extractImpl: async (u, o) => {
      if (n++ === 0) throw new Error('404');
      return grid([2, 2, 2, 2])(u, o);
    },
  };
  const r = await tiffFile.reduce(probe, q);
  assert(near(r.values[0], 2), `the readable file should still answer, got ${r.values[0]}`);
  assert(r.stats.filesMissing === 1, `expected 1 missing, got ${r.stats.filesMissing}`);
});

console.log('\n[raw accumulators, so a window can span formats]');
await test('raw hands back an unfinished accumulator', async () => {
  const q = { ...baseQuery(['time', 'lat', 'lon']), raw: true, extractImpl: grid([1, 2, 3, 4]) };
  const r = await tiffFile.reduce(probe, q);
  assert(r.acc && r.values === null, 'raw returns acc and no values');
  assert(r.acc.count[0] === 4, `the accumulator should hold 4 folded values, got ${r.acc.count[0]}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
