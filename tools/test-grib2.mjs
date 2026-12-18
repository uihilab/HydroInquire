#!/usr/bin/env node
// tools/test-grib2.mjs - the GRIB2 single-file source.
//
// Index parsing is tested against a committed fixture, so it runs offline and
// deterministically. The reading tests need the network and skip cleanly
// without it -- a suite that cannot run on a plane is a suite people stop
// running.

import '../lib/env.mjs';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseIdx, indexVariables, costFromIndex, selectInputs,
  sameDecodedGrid } from '../lib/sources/grib2-index.mjs';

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

import { grib2File } from '../lib/sources/grib2-file.mjs';
import { selectCells, foldSelected } from '../lib/sources/grid-select.mjs';
import { makeAcc, finish } from '../lib/fold.mjs';
import { makeBucketAcc, finishCellDays } from '../lib/fold.mjs';
import { assertEventCellDays } from '../lib/buckets.mjs';
import { SOURCE_FAMILIES, seriesFor } from '../lib/source-templates.mjs';
import { scan } from 'hydroslice';

const IDX = readFileSync('tools/fixtures/hrrr-sample.idx', 'utf8');
const HRRR = 'https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.20240101/conus/hrrr.t00z.wrfsfcf00.grib2';
const online = process.env.HYDROINQUIRE_OFFLINE !== '1';
const needNet = () => { if (!online) { const e = new Error('offline'); e.skip = true; throw e; } };
const Q = {
  variable: 'TMP', level: 'surface',
  bbox: [-91.5, 30.2, -91.0, 30.6],
  time: { start: '2024-01-01', end: '2024-01-01' },
  reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
};

console.log('grib2 source tests\n');

console.log('[index parsing]');

await test('every line becomes a message', () => {
  const m = parseIdx(IDX);
  const lines = IDX.trim().split('\n').length;
  assert(m.length === lines, `${m.length} messages from ${lines} lines`);
});

await test('the first message is at offset zero', () => {
  const [first] = parseIdx(IDX);
  assert(first.n === 1, `n ${first.n}`);
  assert(first.offset === 0, `offset ${first.offset}`);
  assert(first.variable === 'REFC', `variable ${first.variable}`);
  assert(first.level === 'entire atmosphere', `level ${first.level}`);
  assert(first.date === '2024010100', `date ${first.date}`);
});

await test('length comes from the next offset', () => {
  const m = parseIdx(IDX);
  assert(m[0].length === m[1].offset - m[0].offset,
    `${m[0].length} should be ${m[1].offset - m[0].offset}`);
  assert(m[0].length === 202810, `first length ${m[0].length}`);
});

await test('the last message has no length, because nothing follows it', () => {
  const m = parseIdx(IDX);
  assert(m[m.length - 1].length === null, 'the file end is not in the index');
});

await test('a temperature message is found with its exact byte range', () => {
  const m = parseIdx(IDX).filter((x) => x.variable === 'TMP');
  assert(m.length === 7, `expected 7 TMP messages, got ${m.length}`);
  const first = m[0];
  assert(first.offset === 7003498, `offset ${first.offset}`);
  assert(first.length === 547171, `length ${first.length}`);
});

await test('the index lists 97 distinct variables', () => {
  const v = indexVariables(parseIdx(IDX));
  assert(v.length === 97, `${v.length} variables`);
  assert(v.includes('TMP') && v.includes('APCP'), 'TMP and APCP must be there');
  assert(v[0] < v[1], 'must be sorted');
});

await test('a blank or malformed line is ignored, not crashed on', () => {
  const m = parseIdx('1:0:d=2024010100:REFC:entire atmosphere:anl:\n\n   \nnonsense\n');
  assert(m.length === 1, `${m.length} messages; junk must be dropped`);
});

console.log('\n[costing from the index alone]');

const G = { nx: 1799, ny: 1059, itemsize: 4 };

await test('selecting one variable and level picks exactly its messages', () => {
  const { selected } = costFromIndex(parseIdx(IDX), { variable: 'TMP', level: 'surface', grid: G });
  assert(selected.length === 1, `${selected.length} messages`);
  assert(selected[0].level === 'surface', selected[0].level);
});

await test('the download figure is exact, not an estimate', () => {
  const msgs = parseIdx(IDX);
  const { stats, selected } = costFromIndex(msgs, { variable: 'TMP', grid: G });
  const sum = selected.reduce((a, m) => a + m.length, 0);
  assert(stats.bytesCompressed === sum, `${stats.bytesCompressed} vs ${sum}`);
  assert(stats.bytesCompressedIsEstimate === false,
    'the index declares lengths; nothing here is a guess');
});

await test('decoded bytes are messages times the native grid', () => {
  const { stats, selected } = costFromIndex(parseIdx(IDX), { variable: 'TMP', level: 'surface', grid: G });
  assert(stats.chunksTouched === selected.length, 'a message is the unit of read');
  assert(stats.requests === selected.length, 'one range request per message');
  assert(stats.bytesDecoded === selected.length * 1799 * 1059 * 4, `bytesDecoded ${stats.bytesDecoded}`);
});

await test('a variable that is not in the file selects nothing', () => {
  const { stats, selected } = costFromIndex(parseIdx(IDX), { variable: 'NOTAVAR', grid: G });
  assert(selected.length === 0, 'nothing selected');
  assert(stats.bytesCompressed === 0 && stats.chunksTouched === 0, 'and nothing costed');
});

await test('a message with no recorded length is costed, not skipped', () => {
  const msgs = parseIdx(IDX);
  const last = msgs[msgs.length - 1];
  const { stats, selected } = costFromIndex(msgs, { variable: last.variable, level: last.level, grid: G });
  assert(selected.length >= 1, 'the final message must still be selectable');
  assert(Number.isFinite(stats.bytesCompressed), `got ${stats.bytesCompressed}`);
});

await test('a date-only end covers the whole day, not just midnight', () => {
  const msgs = parseIdx(IDX);
  const all = costFromIndex(msgs, { variable: 'TMP', grid: G }).selected.length;
  const dayScoped = costFromIndex(msgs, { variable: 'TMP',
    time: { start: '2024-01-01', end: '2024-01-01' }, grid: G }).selected.length;
  assert(dayScoped === all,
    `${dayScoped} of ${all} TMP messages survived a same-day window; ` +
    'a date-only end must cover the whole day');
});

await test('a two-day upload reads all 48 hourly GRIB2 messages', async () => {
  const { writeUploadGribIndex } = await import('../lib/sources/grib2-index.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-grib-upload-'));
  try {
    const path = join(dir, 'tmp.grb2');
    copyFileSync('tools/fixtures/uploads/tmp.grb2', path);
    await writeUploadGribIndex(path, await scan(readFileSync(path)));
    const bytes = readFileSync(path);
    const index = readFileSync(`${path}.idx`, 'utf8');
    const url = 'https://upload.test/tmp.grb2';
    const fetchImpl = async (requested, options = {}) => {
      if (requested === `${url}.idx`) return new Response(index);
      assert(requested === url, `unexpected URL ${requested}`);
      const match = /^bytes=(\d+)-(\d*)$/.exec(options.headers?.Range ?? '');
      assert(match, `unexpected range ${options.headers?.Range}`);
      return new Response(bytes.subarray(Number(match[1]), match[2] ? Number(match[2]) + 1 : undefined),
        { status: 206 });
    };
    const probe = await grib2File.probe(url, { fetchImpl });
    const query = { variable: 'Temperature', level: '2 m above ground',
      bbox: [-112.39, 33.21, -111.61, 33.79],
      time: { start: '2022-07-01', end: '2022-07-02' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] }, fetchImpl };
    assert(grib2File.covers(probe, query).ok, 'two-day upload coverage');
    const result = await grib2File.reduce(probe, query);
    assert(result.stats.chunksTouched === 48,
      `read ${result.stats.chunksTouched} of 48 messages`);
    assert(Number.isFinite(result.values[0]), `mean ${result.values[0]}`);
    const day = { ...query, source: 'upload-fixture',
      extraFamilies: [{ id: 'upload-fixture', singleFile: true }],
      time: { start: '2022-07-01', end: '2022-07-01' } };
    const selected = grib2File.costOf(probe, day).selected;
    assert(selected.length === 24 && selected[0].date === '2022070100'
      && selected.at(-1).date === '2022070123',
      `one-day index selection: ${selected.map(m => m.date).join(', ')}`);
    const oneDay = await grib2File.reduce(probe, day);
    assert(oneDay.stats.chunksTouched === 24,
      `one-day read touched ${oneDay.stats.chunksTouched} messages, expected 24`);
    assert(Math.abs(oneDay.values[0] - 293.02) < 1e-4,
      `one-day box mean ${oneDay.values[0]}, expected 293.02 K`);
    const timed = { ...day, time: { start: '2022-07-01T06:00:00Z',
      end: '2022-07-01T12:00:00Z' } };
    const timedResult = await grib2File.reduce(probe, timed);
    assert(timedResult.stats.chunksTouched === 7,
      `timestamp window touched ${timedResult.stats.chunksTouched} messages`);
    const daily = await grib2File.reduce(probe, { ...day,
      resample: { every: 'day', op: 'mean' } });
    assert(daily.stats.chunksTouched === 24 && daily.series.values.length === 1,
      `one-day series: ${JSON.stringify(daily.series)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log('\n[adapter]');

await test('it claims GRIB2 links and nothing else', () => {
  assert(grib2File.match(HRRR), 'a .grib2 URL');
  assert(grib2File.match('https://example.com/x.grb2'), 'a .grb2 URL');
  assert(grib2File.match('https://example.com/x.grib'), 'a .grib URL');
  assert(!grib2File.match('https://example.com/store.zarr'), 'not a zarr prefix');
  assert(!grib2File.match(new Uint8Array([1, 2])), 'not raw bytes');
});

await test('it claims NOAA products that have no .grib2 extension', () => {
  /* GFS ends its path with the forecast hour. Matching on extension alone sent
     these to the Zarr adapter, which failed with a Zarr error about a store
     that never existed. */
  assert(grib2File.match('https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.20240101/00/atmos/gfs.t00z.pgrb2.0p25.f000'),
    'GFS pgrb2');
  assert(grib2File.match('https://noaa-rap-pds.s3.amazonaws.com/rap.20240101/rap.t00z.awp130pgrbf00.grib2'),
    'RAP awp130');
  assert(grib2File.match('https://noaa-nam-pds.s3.amazonaws.com/nam.20240101/nam.t00z.awphys00.tm00.grib2'),
    'NAM awphys');
});

await test('probing reads the index and nothing else', async () => {
  needNet();
  const p = await grib2File.probe(HRRR);
  assert(p.format === 'grib2', p.format);
  assert(p.messages.length > 100, `${p.messages.length} messages`);
  assert(p.variables.includes('TMP'), 'TMP must be listed');
});

await test('a surface temperature max is a real native-grid value', async () => {
  needNet();
  const p = await grib2File.probe(HRRR);
  const r = await grib2File.reduce(p, Q);
  assert(Number.isFinite(r.values[0]), `got ${r.values[0]}`);
  /* Baton Rouge, 1 Jan 2024 00Z. Surface, not upper air: the 500 mb message in
     the same file reads about 253 K, so a value near that would mean the level
     filter is being ignored. */
  assert(r.values[0] > 270 && r.values[0] < 300,
    `${r.values[0]} K is not a plausible Louisiana surface temperature`);
  assert(r.units === 'K', `units ${r.units}`);
  assert(r.stats.chunksTouched === 1, `read ${r.stats.chunksTouched} messages`);
  assert(r.stats.bytesCompressedIsEstimate === false, 'the index gives exact bytes');
});

await test('it folds native cells, not a resampled raster', async () => {
  needNet();
  const p = await grib2File.probe(HRRR);
  const r = await grib2File.reduce(p, Q);
  /* 272 native cells in this bbox. extractGrid over the same box returns 8
     distinct values however large a raster you ask it for, which is why this
     reader goes to the native arrays instead. */
  assert(r.stats.valuesNeeded === 272,
    `${r.stats.valuesNeeded} cells; the native grid holds 272 here`);
});

await test('the level filter actually selects a different message', async () => {
  needNet();
  const p = await grib2File.probe(HRRR);
  const surface = await grib2File.reduce(p, Q);
  const upper = await grib2File.reduce(p, { ...Q, level: '500 mb' });
  assert(Math.abs(surface.values[0] - upper.values[0]) > 20,
    `surface ${surface.values[0]} and 500 mb ${upper.values[0]} are too close; ` +
    'the level filter is not selecting');
  assert(upper.values[0] < 270, `500 mb should be cold, got ${upper.values[0]}`);
});

await test('it reads a fraction of the file, not the file', async () => {
  needNet();
  const p = await grib2File.probe(HRRR);
  const r = await grib2File.reduce(p, Q);
  assert(r.stats.bytesCompressed < 2e6,
    `${r.stats.bytesCompressed} bytes; one message is ~547 KB of a 134 MB file`);
});

await test('an unsupported reduction is refused before anything is fetched', async () => {
  needNet();
  const p = await grib2File.probe(HRRR);
  let msg = '';
  try { await grib2File.reduce(p, { ...Q, reduce: { op: 'median', over: ['time'] } }); }
  catch (e) { msg = e.message; }
  assert(/unsupported reduction/i.test(msg), `unhelpful: "${msg}"`);
});

await test('the registry routes a GRIB2 link to this adapter', async () => {
  const { ADAPTERS } = await import('../lib/sources/index.mjs');
  const chosen = ADAPTERS.find((a) => a.match(HRRR));
  assert(chosen && chosen.id === 'grib2-file', `routed to ${chosen && chosen.id}`);
});

console.log('\n[coverage]');

await test('a present variable at the wrong level names the missing level', async () => {
  const messages = parseIdx(IDX);
  const probe = { url: HRRR, variables: indexVariables(messages), messages };
  const c = grib2File.covers(probe, { ...Q, variable: 'REFC', level: 'surface' });
  assert(c.ok === false, 'surface reflectivity is absent');
  assert(/no REFC at surface in this file/i.test(c.why), c.why);
  assert(!/window/i.test(c.why), c.why);
});

await test('a variable the file does not hold is reported, not read', async () => {
  needNet();
  const p = await grib2File.probe(HRRR);
  const c = grib2File.covers(p, { ...Q, variable: 'NOTAVAR' });
  assert(c.ok === false, 'must not claim to cover it');
  assert(/variable/i.test(c.why), c.why);
});

await test('a variable it does hold is covered', async () => {
  needNet();
  const p = await grib2File.probe(HRRR);
  assert(grib2File.covers(p, Q).ok === true, 'TMP at surface is in this file');
});

await test('a window the file does not span is reported', async () => {
  needNet();
  const p = await grib2File.probe(HRRR);
  const c = grib2File.covers(p, { ...Q, time: { start: '1999-01-01', end: '1999-01-02' } });
  assert(c.ok === false, 'a 2024 file does not cover 1999');
  assert(/time|window|span|message/i.test(c.why), c.why);
});

console.log('\n[folding a series]');

const GFS = (d, h, f) =>
  `https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.${d}/${h}/atmos/gfs.t${h}z.pgrb2.0p25.f${f}`;
const VN = [102.14, 7.69, 114.86, 23.39];
const dayQ = {
  variable: 'APCP', level: 'surface', bbox: VN,
  time: { start: '2025-06-01', end: '2025-06-01' },
  reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
};

await test('a file that lists the same field twice is read once', () => {
  /* GFS publishes APCP twice per file, byte-identical. A max survives that; a
     sum and a count do not. */
  const dup = [
    { n: 1, offset: 0, length: 10, date: '2025060100', variable: 'APCP', level: 'surface', kind: '0-6 hour acc fcst' },
    { n: 2, offset: 10, length: 10, date: '2025060100', variable: 'APCP', level: 'surface', kind: '0-6 hour acc fcst' },
  ];
  const { selected } = costFromIndex(dup, { variable: 'APCP', grid: { nx: 1, ny: 1, itemsize: 4 } });
  assert(selected.length === 1, `${selected.length} messages kept from two identical ones`);
});

await test('a day of cycles folds to a larger max than any single cycle', async () => {
  needNet();
  const day = ['00', '06', '12', '18'].map((h) => GFS('20250601', h, '006'));
  const p = await grib2File.probe(day[0]);
  const one = await grib2File.reduce(p, { ...dayQ, urls: [day[0]] });
  const all = await grib2File.reduce(p, { ...dayQ, urls: day });
  assert(all.stats.filesRead === 4, `read ${all.stats.filesRead} files`);
  assert(all.stats.chunksTouched === 4, `${all.stats.chunksTouched} messages from 4 files`);
  assert(all.values[0] >= one.values[0],
    `four cycles (${all.values[0]}) cannot be drier than one of them (${one.values[0]})`);
  assert(all.stats.bytesCompressed > one.stats.bytesCompressed, 'more files, more bytes');
});

await test('a missing cycle is counted, not fatal', async () => {
  needNet();
  const urls = [GFS('20250601', '00', '006'), GFS('19000101', '00', '006')];
  const p = await grib2File.probe(urls[0]);
  const r = await grib2File.reduce(p, { ...dayQ, urls });
  assert(r.stats.filesRead === 1, `read ${r.stats.filesRead}`);
  assert(r.stats.filesMissing === 1, `missing ${r.stats.filesMissing}`);
  assert(Number.isFinite(r.values[0]), 'the answer stands on the file that was there');
});

await test('a window spanning days is no longer declined once a series exists', async () => {
  needNet();
  const p = await grib2File.probe(GFS('20250601', '00', '006'));
  const wide = { variable: 'APCP', level: 'surface',
    time: { start: '2025-06-01', end: '2025-06-03' } };
  assert(grib2File.covers(p, { ...wide, urls: ['a', 'b', 'c'] }).ok === true,
    'with a series it must be answerable');
  assert(grib2File.covers(p, { ...wide, urls: ['a'] }).ok === false,
    'with one file it must still decline rather than answer about one hour');
});

console.log('\n[a file that publishes the same field over two intervals]');

/* Real NAM: every f06 file carries APCP twice, over different spans. Folding
   both averages a six-hour total with a three-hour subset of itself, which
   reads about a quarter low -- measured against AORC over the same month,
   1.442 mm/day where the analysis says 2.681. */
const NAM_IDX = [
  '330:48000000:d=2023061500:TMP:surface:6 hour fcst:',
  '332:49170810:d=2023061500:APCP:surface:0-6 hour acc fcst:',
  '403:60818895:d=2023061500:APCP:surface:3-6 hour acc fcst:',
  '404:61000000:d=2023061500:APCP:surface:anl:',
].join('\n');

await test('the full cycle accumulation is kept and the partial one dropped', () => {
  const msgs = parseIdx(NAM_IDX);
  const { selected } = costFromIndex(msgs, {
    variable: 'APCP', level: 'surface', grid: { nx: 10, ny: 10, itemsize: 4 },
  });
  const kinds = selected.map((m) => m.kind);
  assert(kinds.includes('0-6 hour acc fcst'), `must keep the whole cycle: ${kinds}`);
  assert(!kinds.includes('3-6 hour acc fcst'),
    `must drop the partial interval: ${kinds}`);
});

await test('a partial interval is dropped, not merely deduplicated', () => {
  const msgs = parseIdx(NAM_IDX);
  const { selected } = costFromIndex(msgs, {
    variable: 'APCP', level: 'surface', grid: { nx: 10, ny: 10, itemsize: 4 },
  });
  const acc = selected.filter((m) => /acc fcst/.test(m.kind));
  assert(acc.length === 1, `one accumulation per cycle, got ${acc.length}: ${acc.map((m) => m.kind)}`);
});

await test('identical duplicates are still collapsed, as GFS needs', () => {
  /* GFS lists APCP twice with the SAME interval, byte-identical. That was
     always handled and must stay handled. */
  const idx = [
    '1:0:d=2024010100:APCP:surface:0-6 hour acc fcst:',
    '2:100:d=2024010100:APCP:surface:0-6 hour acc fcst:',
  ].join('\n');
  const { selected } = costFromIndex(parseIdx(idx), {
    variable: 'APCP', level: 'surface', grid: { nx: 10, ny: 10, itemsize: 4 },
  });
  assert(selected.length === 1, `expected 1, got ${selected.length}`);
});

await test('a field with no accumulation interval is untouched', () => {
  const idx = [
    '1:0:d=2024010100:TMP:2 m above ground:anl:',
    '2:100:d=2024010100:TMP:2 m above ground:6 hour fcst:',
  ].join('\n');
  const { selected } = costFromIndex(parseIdx(idx), {
    variable: 'TMP', level: '2 m above ground', grid: { nx: 10, ny: 10, itemsize: 4 },
  });
  assert(selected.length === 2,
    `instantaneous fields are not accumulations and must not be filtered: ${selected.length}`);
});

await test('cycles on different dates each keep their own accumulation', () => {
  const idx = [
    '1:0:d=2024010100:APCP:surface:0-6 hour acc fcst:',
    '2:100:d=2024010100:APCP:surface:3-6 hour acc fcst:',
    '3:200:d=2024010106:APCP:surface:0-6 hour acc fcst:',
    '4:300:d=2024010106:APCP:surface:3-6 hour acc fcst:',
  ].join('\n');
  const { selected } = costFromIndex(parseIdx(idx), {
    variable: 'APCP', level: 'surface', grid: { nx: 10, ny: 10, itemsize: 4 },
  });
  assert(selected.length === 2, `one per cycle, got ${selected.length}`);
  assert(selected.every((m) => m.kind === '0-6 hour acc fcst'), selected.map((m) => m.kind));
});

console.log('\n[which cells a bbox names]');

/* A regular grid: latitude varies down the rows, longitude across the columns,
   and neither varies with the other. This is what the two-axis reader always
   assumed every grid was. */
function regularGrid(ny, nx) {
  const lats = new Float64Array(ny), lons = new Float64Array(nx);
  for (let y = 0; y < ny; y++) lats[y] = 50 - y * 0.5;
  for (let x = 0; x < nx; x++) lons[x] = -100 + x * 0.5;
  return { ny, nx, lats, lons };
}

/* A curvilinear grid, the shape hrrr, nam and rap actually publish (grid
   template 30, Lambert Conformal): every cell carries its own latitude and
   longitude, and both vary with both indices. The shear term is what breaks a
   two-axis reader -- row 0's longitudes are not row 10's.
   Deliberately not a real Lambert projection: a known, simple, invertible grid
   makes the expected cell set something the test can state outright rather than
   something it has to trust a projection library for. */
function curvilinearGrid(ny, nx, shear = 0.08) {
  const lats = new Float64Array(ny * nx), lons = new Float64Array(ny * nx);
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      lats[i] = 50 - y * 0.5 + x * shear;
      lons[i] = -100 + x * 0.5 + y * shear;
    }
  return { ny, nx, lats, lons };
}

await test('a regular grid selects exactly the rectangle it always did', () => {
  const g = regularGrid(20, 20);
  const s = selectCells(g, [-98, 45, -96, 47]);
  assert(!s.curvilinear, 'a 1-D axis pair is not curvilinear');
  assert(s.mask === null, 'a regular selection needs no mask');
  /* lat 45..47 is rows 6..10, lon -98..-96 is columns 4..8. */
  assert(s.yR.i0 === 6 && s.yR.i1 === 10, `rows ${s.yR.i0}..${s.yR.i1}`);
  assert(s.xR.i0 === 4 && s.xR.i1 === 8, `cols ${s.xR.i0}..${s.xR.i1}`);
  assert(s.ny === 5 && s.nx === 5, `${s.ny}x${s.nx}`);
  assert(s.lats.length === 5 && s.lons.length === 5, 'axis coordinates stay 1-D');
});

await test('a curvilinear grid is recognised from its coordinate length', () => {
  const g = curvilinearGrid(20, 20);
  const s = selectCells(g, [-98, 45, -96, 47]);
  assert(s.curvilinear, 'ny*nx coordinates are per-cell, not axes');
  assert(s.mask !== null, 'a curvilinear selection needs a mask');
});

await test('every selected cell is really inside the box, and every one outside is not', () => {
  /* The bug in one assertion. The old reader took a rectangle off two axes; on
     a sheared grid that rectangle contains cells whose own coordinates are
     outside the box, and misses cells inside it. Here each cell is checked
     against its own coordinates. */
  const g = curvilinearGrid(30, 30);
  const box = [-98, 44, -95, 47];
  const s = selectCells(g, box);

  let inside = 0;
  for (let y = s.yR.i0; y <= s.yR.i1; y++)
    for (let x = s.xR.i0; x <= s.xR.i1; x++) {
      const i = y * g.nx + x;
      const lat = g.lats[i], lon = g.lons[i];
      const want = lat >= box[1] && lat <= box[3] && lon >= box[0] && lon <= box[2];
      const got = !!s.mask[(y - s.yR.i0) * s.nx + (x - s.xR.i0)];
      assert(want === got,
        `cell ${y},${x} at ${lat.toFixed(2)},${lon.toFixed(2)}: masked ${got}, should be ${want}`);
      if (want) inside++;
    }
  assert(inside > 20, `only ${inside} cells selected; the fixture is too small to prove anything`);

  /* And nothing inside the box may fall outside the index rectangle. */
  for (let y = 0; y < g.ny; y++)
    for (let x = 0; x < g.nx; x++) {
      const i = y * g.nx + x;
      if (g.lats[i] >= box[1] && g.lats[i] <= box[3] &&
          g.lons[i] >= box[0] && g.lons[i] <= box[2])
        assert(y >= s.yR.i0 && y <= s.yR.i1 && x >= s.xR.i0 && x <= s.xR.i1,
          `cell ${y},${x} is in the box but outside the rectangle`);
    }
});

await test('the two-axis reading would have been wrong, which is why this exists', () => {
  /* Guards the premise rather than the code: if a sheared grid ever stopped
     disagreeing with the axis reading, this fix would be unnecessary and the
     test above would be proving nothing. */
  const g = curvilinearGrid(30, 30);
  const box = [-98, 44, -95, 47];
  const s = selectCells(g, box);
  let masked = 0, total = 0;
  for (let i = 0; i < s.ny * s.nx; i++) { total++; if (!s.mask[i]) masked++; }
  assert(masked > 0,
    'no cell in the rectangle was excluded, so the axis reading would have agreed');
  console.log(`\n      -> ${masked} of ${total} cells in the index rectangle are outside the box`);
});

await test('a curvilinear grid reports per-cell coordinates for the rectangle', () => {
  const g = curvilinearGrid(20, 20);
  const s = selectCells(g, [-98, 45, -96, 47]);
  assert(s.lats.length === s.ny * s.nx, `lats ${s.lats.length}, expected ${s.ny * s.nx}`);
  assert(s.lons.length === s.ny * s.nx, `lons ${s.lons.length}`);
  /* The map overlay takes min/max of these, so they must describe the cells
     actually drawn rather than a whole-grid axis. */
  const lo = Math.min(...s.lats), hi = Math.max(...s.lats);
  assert(lo < hi, 'coordinates collapsed');
});

await test('the toolkit’s own flag wins over the length check', () => {
  /* The built toolkit reports `curvilinear` directly. Until that dist lands the
     length check carries it, and afterwards the flag decides -- including the
     case a length check cannot see, a square grid where ny === nx and the
     coordinate arrays are genuinely axes. */
  const g = regularGrid(16, 16);
  assert(!selectCells(g, [-98, 45, -96, 47]).curvilinear, 'axes misread as per-cell');
  const c = curvilinearGrid(16, 16);
  assert(selectCells({ ...c, curvilinear: true }, [-98, 45, -96, 47]).curvilinear,
    'the flag was ignored');
});

await test('a box outside the grid selects nothing rather than a stray rectangle', () => {
  const g = curvilinearGrid(20, 20);
  assert(selectCells(g, [10, 10, 12, 12]) === null, 'should select nothing');
});

await test('longitudes published as 0..360 are matched against a -180..180 box', () => {
  /* HRRR runs 237.28 to 287.71. Without the conversion every western query
     selects nothing and the answer is a silent NaN. */
  const g = curvilinearGrid(20, 20);
  const wrapped = { ...g, lons: g.lons.map((v) => v + 360) };
  const a = selectCells(g, [-98, 45, -96, 47]);
  const b = selectCells(wrapped, [-98, 45, -96, 47]);
  assert(b !== null, 'a 0..360 grid selected nothing');
  assert(a.yR.i0 === b.yR.i0 && a.xR.i0 === b.xR.i0,
    'the same cells should be chosen either way');
});

console.log('\n[outline selection]');

const polygon = (outer, ...holes) => ({ type: 'Polygon', coordinates: [outer, ...holes] });

await test('regular overlap keeps an off-centre outline cell', () => {
  const g = { ny: 3, nx: 3, lats: [0, 1, 2], lons: [0, 1, 2] };
  const outline = polygon([[1.8, 0.95], [1.9, 0.95], [1.9, 1.05], [1.8, 1.05], [1.8, 0.95]]);
  const box = [-0.5, -0.5, 2.5, 2.5];
  const centre = selectCells(g, box, outline);
  const overlap = selectCells(g, box, outline, { overlap: true });
  assert(centre.maskDropped && overlap.mask[5] === 1 && overlap.selectedCells === 1,
    JSON.stringify({ centre, overlap }));
  assert(isDeepStrictEqual(selectCells(g, box), selectCells(g, box, null, { overlap: true })),
    'no geometry changed');
});

await test('skewed overlap uses native longitude neighbour spacing', () => {
  const g = { ny: 3, nx: 3, curvilinear: true,
    lats: [0, 0, 0, 0.2, 0.2, 0.2, 0.4, 0.4, 0.4],
    lons: [0, 2, 4, 0.1, 2.1, 4.1, 0.2, 2.2, 4.2] };
  const outline = polygon([[2.6, 0.19], [2.8, 0.19], [2.8, 0.21], [2.6, 0.21], [2.6, 0.19]]);
  const box = [-0.5, -0.5, 4.5, 0.5];
  const centre = selectCells(g, box, outline);
  const overlap = selectCells(g, box, outline, { overlap: true });
  assert(centre.maskDropped && overlap.mask[4] === 1 && overlap.selectedCells === 1,
    JSON.stringify({ centre, overlap }));
  assert(isDeepStrictEqual(selectCells(g, box), selectCells(g, box, null, { overlap: true })),
    'no geometry changed');
});

await test('a regular grid keeps only cells inside the outline', () => {
  const g = { ny: 5, nx: 5, lats: [0, 1, 2, 3, 4], lons: [0, 1, 2, 3, 4] };
  const outline = polygon([[-0.5, -0.5], [4.5, -0.5], [-0.5, 3.5], [-0.5, -0.5]]);
  const sel = selectCells(g, [-0.5, -0.5, 4.5, 4.5], outline);
  assert(sel.selectedCells === 10, `kept ${sel.selectedCells} cells`);
  assert(sel.mask[0] === 1 && sel.mask[4] === 0, 'inside and outside centres');
  const acc = makeAcc('mean', 1);
  foldSelected(sel, Float64Array.from({ length: 25 }, (_, i) => i), g.nx, acc, false);
  assert(acc.count[0] === 10 && finish(acc, null)[0] === 6,
    `mean ${finish(acc, null)[0]} over ${acc.count[0]} cells`);
});

await test('a curvilinear grid ANDs the outline into its bbox mask', () => {
  const g = { ny: 2, nx: 3, curvilinear: true,
    lats: [0, 0, 0, 1, 1, 1], lons: [0, 1, 3, 0, 1, 0] };
  const outline = polygon([[-0.5, -0.5], [0.5, -0.5], [0.5, 1.5], [-0.5, 1.5], [-0.5, -0.5]]);
  const sel = selectCells(g, [-0.5, -0.5, 1.5, 1.5], outline);
  assert(sel.selectedCells === 3, `kept ${sel.selectedCells} cells`);
  assert(isDeepStrictEqual(Array.from(sel.mask), [1, 0, 0, 1, 0, 1]),
    `mask ${Array.from(sel.mask)}`);
});

await test('a hole is out', () => {
  const g = { ny: 3, nx: 3, lats: [0, 1, 2], lons: [0, 1, 2] };
  const outline = polygon(
    [[-0.5, -0.5], [2.5, -0.5], [2.5, 2.5], [-0.5, 2.5], [-0.5, -0.5]],
    [[0.5, 0.5], [1.5, 0.5], [1.5, 1.5], [0.5, 1.5], [0.5, 0.5]]);
  const sel = selectCells(g, [-0.5, -0.5, 2.5, 2.5], outline);
  assert(sel.selectedCells === 8 && sel.mask[4] === 0,
    `hole mask ${Array.from(sel.mask)}`);
});

await test('an outline smaller than a cell falls back to the box', () => {
  const g = { ny: 2, nx: 2, lats: [0, 1], lons: [0, 1] };
  const box = [-0.5, -0.5, 1.5, 1.5];
  const outline = polygon([[0.35, 0.35], [0.45, 0.35], [0.4, 0.45], [0.35, 0.35]]);
  const plain = selectCells(g, box);
  const sel = selectCells(g, box, outline);
  assert(sel.maskDropped === true, 'outline drop was not reported');
  assert(isDeepStrictEqual({ ...sel, maskDropped: undefined },
    { ...plain, maskDropped: undefined }), 'bbox selection changed on fallback');
});

await test('no geometry, no change', () => {
  const regular = { ny: 2, nx: 2, lats: [0, 1], lons: [0, 1] };
  const box = [-0.5, -0.5, 1.5, 1.5];
  assert(isDeepStrictEqual(selectCells(regular, box), {
    yR: { i0: 0, i1: 1 }, xR: { i0: 0, i1: 1 },
    ny: 2, nx: 2, lats: [0, 1], lons: [0, 1], mask: null,
    selectedCells: 4, curvilinear: false,
  }), 'regular shape changed');
  const curved = { ny: 2, nx: 2, curvilinear: true,
    lats: [0, 0, 1, 1], lons: [0, 2, 0, 1] };
  assert(isDeepStrictEqual(selectCells(curved, box), {
    yR: { i0: 0, i1: 1 }, xR: { i0: 0, i1: 1 },
    ny: 2, nx: 2, lats: [0, 0, 1, 1], lons: [0, 2, 0, 1],
    mask: Uint8Array.from([1, 0, 1, 1]), selectedCells: 3, curvilinear: true,
  }), 'curvilinear shape changed');
});

await test('0..360 longitudes are converted before the outline test', () => {
  const g = { ny: 1, nx: 2, lats: [0], lons: [248, 249] };
  const outline = polygon([[-112.5, -0.5], [-111.5, -0.5],
    [-111.5, 0.5], [-112.5, 0.5], [-112.5, -0.5]]);
  const sel = selectCells(g, [-112.5, -0.5, -110.5, 0.5], outline);
  assert(sel.selectedCells === 1 && sel.mask[0] === 1 && sel.mask[1] === 0,
    `mask ${Array.from(sel.mask)}`);
});

console.log('\n[folding what was selected]');

/* A message whose value is the cell's own latitude. Then the mean of a
   selection is the mean latitude of the cells it selected, which is a number
   the test can predict without reimplementing the fold. */
const latValued = (g) => {
  const v = new Float64Array(g.ny * g.nx);
  for (let y = 0; y < g.ny; y++)
    for (let x = 0; x < g.nx; x++)
      v[y * g.nx + x] = g.lats.length === g.ny ? g.lats[y] : g.lats[y * g.nx + x];
  return v;
};

await test('a regular grid folds exactly the cells inside the box', () => {
  const g = regularGrid(20, 20);
  const box = [-98, 45, -96, 47];
  const sel = selectCells(g, box);
  const acc = makeAcc('mean', 1);
  foldSelected(sel, latValued(g), g.nx, acc, false);

  const got = finish(acc, null)[0];
  /* Rows 6..10 are 47, 46.5, 46, 45.5, 45, each appearing across 5 columns. */
  assert(Math.abs(got - 46) < 1e-9, `mean latitude ${got}, expected 46`);
  assert(acc.count[0] === 25, `folded ${acc.count[0]} cells, expected 25`);
});

await test('a curvilinear fold counts only the masked cells', () => {
  const g = curvilinearGrid(30, 30);
  const box = [-98, 44, -95, 47];
  const sel = selectCells(g, box);
  const acc = makeAcc('mean', 1);
  foldSelected(sel, latValued(g), g.nx, acc, false);

  let expected = 0;
  for (let i = 0; i < sel.ny * sel.nx; i++) if (sel.mask[i]) expected++;
  assert(acc.count[0] === expected,
    `folded ${acc.count[0]} cells, mask says ${expected}`);

  /* And every value folded was a latitude inside the box, which is the whole
     point: the old reader folded cells whose latitude was outside it. */
  const mean = finish(acc, null)[0];
  assert(mean >= box[1] && mean <= box[3],
    `mean latitude ${mean} is outside the box ${box[1]}..${box[3]}`);
});

await test('the old two-axis fold really would have given a different number', () => {
  /* The regression this fix exists for, stated as a comparison. Folding the
     index rectangle without the mask is exactly what the reader did before,
     and on a sheared grid it pulls in cells from outside the box. */
  const g = curvilinearGrid(30, 30);
  const box = [-98, 44, -95, 47];
  const sel = selectCells(g, box);
  const values = latValued(g);

  const masked = makeAcc('mean', 1);
  foldSelected(sel, values, g.nx, masked, false);

  const unmasked = makeAcc('mean', 1);
  foldSelected({ ...sel, mask: null }, values, g.nx, unmasked, false);

  const a = finish(masked, null)[0], b = finish(unmasked, null)[0];
  assert(unmasked.count[0] > masked.count[0],
    'the unmasked fold should take in more cells');
  assert(Math.abs(a - b) > 1e-9,
    `masked ${a} and unmasked ${b} agree, so this fixture proves nothing`);
  console.log(`\n      -> masked ${a.toFixed(4)} against unmasked ${b.toFixed(4)} ` +
    `over ${masked.count[0]} and ${unmasked.count[0]} cells`);
});

await test('a per-cell fold lands each value at its own cell', () => {
  const g = curvilinearGrid(20, 20);
  const sel = selectCells(g, [-98, 45, -96, 47]);
  const acc = makeAcc('mean', sel.ny * sel.nx);
  foldSelected(sel, latValued(g), g.nx, acc, true);

  for (let y = 0; y < sel.ny; y++)
    for (let x = 0; x < sel.nx; x++) {
      const i = y * sel.nx + x;
      if (!sel.mask[i]) { assert(acc.count[i] === 0, `masked cell ${i} was folded`); continue; }
      assert(acc.count[i] === 1, `cell ${i} folded ${acc.count[i]} times`);
      assert(Math.abs(acc.sum[i] - sel.lats[i]) < 1e-9,
        `cell ${i} holds ${acc.sum[i]}, its latitude is ${sel.lats[i]}`);
    }
});

console.log('\n[resampling a series of files]');

await test('a synthetic GRIB2 event fold keeps daily cell maxima', () => {
  const sel = selectCells({ nx: 2, ny: 2, lats: [33, 34], lons: [-112, -111] },
    [-112, 33, -111, 34]);
  const acc = makeBucketAcc('max', 4, 3);
  const cycles = [
    [[1, 2, 3, 4], [5, 1, 2, 3]],
    [[2, 4, 6, 8], [1, 3, 5, 7]],
    [[9, 8, 7, 6], [0, 10, 1, 11]],
  ];
  for (let day = 0; day < 3; day++) for (const values of cycles[day])
    foldSelected(sel, Float32Array.from(values), 2, acc.accs[day], true);
  assert(String(finishCellDays(acc)) === String([5, 2, 3, 4, 2, 4, 6, 8, 9, 10, 7, 11]),
    'day-major values');
  const before = process.env.HYDROINQUIRE_MAX_CELL_DAYS;
  process.env.HYDROINQUIRE_MAX_CELL_DAYS = '8';
  let error = '';
  try { assertEventCellDays(4, 3); } catch (e) { error = e.message; }
  if (before === undefined) delete process.env.HYDROINQUIRE_MAX_CELL_DAYS;
  else process.env.HYDROINQUIRE_MAX_CELL_DAYS = before;
  assert(/8/.test(error), error);
});

await test('inline and threaded GRIB2 agree for an event read', async () => {
  needNet();
  const probe = await grib2File.probe(HRRR);
  const q = { ...Q, urls: [HRRR, HRRR], event: true,
    reduce: { op: 'max', over: ['time'] }, resample: { every: 'day', op: 'max' } };
  const before = { threads: process.env.HYDROINQUIRE_DECODE_THREADS,
    min: process.env.HYDROINQUIRE_THREAD_MIN_FILES };
  try {
    process.env.HYDROINQUIRE_DECODE_THREADS = '0';
    const inline = await grib2File.reduce(probe, q);
    process.env.HYDROINQUIRE_DECODE_THREADS = '2';
    process.env.HYDROINQUIRE_THREAD_MIN_FILES = '1';
    const threaded = await grib2File.reduce(probe, q);
    assert(threaded.stats.decodeThreads > 0, 'thread path');
    assert(String(inline.cellDays) === String(threaded.cellDays), 'daily cells differ');
    assert(String(inline.days) === String(threaded.days), 'days differ');
  } finally {
    if (before.threads === undefined) delete process.env.HYDROINQUIRE_DECODE_THREADS;
    else process.env.HYDROINQUIRE_DECODE_THREADS = before.threads;
    if (before.min === undefined) delete process.env.HYDROINQUIRE_THREAD_MIN_FILES;
    else process.env.HYDROINQUIRE_THREAD_MIN_FILES = before.min;
  }
});

await test('inline and threaded GRIB2 reads count every file in the progress', async () => {
  /* The Phoenix gust read showed a climbing clock and nothing else for five
     minutes: this reader never touched the counter /api/run streams. */
  needNet();
  const probe = await grib2File.probe(HRRR);
  const urls = [HRRR, HRRR, HRRR];
  const before = { threads: process.env.HYDROINQUIRE_DECODE_THREADS,
    min: process.env.HYDROINQUIRE_THREAD_MIN_FILES };
  try {
    for (const threads of ['0', '2']) {
      process.env.HYDROINQUIRE_DECODE_THREADS = threads;
      process.env.HYDROINQUIRE_THREAD_MIN_FILES = '1';
      /* A counter already holding an earlier store's work, as in a series. */
      const progress = { done: 5, total: 5 };
      const r = await grib2File.reduce(probe, { ...Q, urls, progress });
      assert(progress.total === 8, `threads ${threads}: total ${progress.total}`);
      assert(progress.done === 8, `threads ${threads}: done ${progress.done}`);
      assert(threads === '0' || r.stats.decodeThreads > 0, 'thread path');
    }
  } finally {
    if (before.threads === undefined) delete process.env.HYDROINQUIRE_DECODE_THREADS;
    else process.env.HYDROINQUIRE_DECODE_THREADS = before.threads;
    if (before.min === undefined) delete process.env.HYDROINQUIRE_THREAD_MIN_FILES;
    else process.env.HYDROINQUIRE_THREAD_MIN_FILES = before.min;
  }
});

await test('a two-day window folds two daily maxima', async () => {
  needNet();
  /* NAM at six-hourly cycles is eight files for two days -- enough to prove the
     bucketing without making the suite read a day of hourly HRRR. */
  const nam = SOURCE_FAMILIES.find((f) => f.id === 'nam');
  const q = {
    variable: 'TMP', level: 'surface',
    bbox: [-96.6, 40.4, -90.1, 43.5],
    time: { start: '2024-06-01', end: '2024-06-02' },
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' },
  };
  const urls = seriesFor(nam, q);
  const r = await grib2File.reduce({ url: urls[0], grid: null }, { ...q, urls });

  assert(r.series, 'a resampled read must answer with a series');
  assert(r.series.values.length === 2, `${r.series.values.length} days, expected 2`);
  assert(r.series.values.every((v) => Number.isFinite(v)), `holes: ${r.series.values}`);
  /* Surface temperature over Iowa in June, in kelvin. Outside this range the
     units or the cells are wrong, not the weather. */
  assert(r.series.values.every((v) => v > 270 && v < 330),
    `implausible daily maxima: ${r.series.values}`);
  assert(new Date(r.series.starts[0]).toISOString().slice(0, 10) === '2024-06-01',
    `first bucket ${new Date(r.series.starts[0]).toISOString()}`);
});

await test('each daily max is at or below the max over the whole window', async () => {
  needNet();
  const nam = SOURCE_FAMILIES.find((f) => f.id === 'nam');
  const q = {
    variable: 'TMP', level: 'surface',
    bbox: [-96.6, 40.4, -90.1, 43.5],
    time: { start: '2024-06-01', end: '2024-06-02' },
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
  };
  const urls = seriesFor(nam, q);
  const whole = await grib2File.reduce({ url: urls[0], grid: null }, { ...q, urls });
  const daily = await grib2File.reduce({ url: urls[0], grid: null },
    { ...q, urls, resample: { every: 'day', op: 'max' } });

  const top = Math.max(...daily.series.values);
  assert(Math.abs(top - whole.values[0]) < 1e-3,
    `the highest day ${top} should equal the window max ${whole.values[0]}`);
});

await test('shared NAM winds are kept in the index and refused by the reader', () => {
  const messages = parseIdx(readFileSync('tools/fixtures/nam-sample.idx', 'utf8'));
  const u = messages.find(m => m.variable === 'UGRD');
  const v = messages.find(m => m.variable === 'VGRD');
  assert(u && v && u.shared && v.shared, 'both sub-messages are present and shared');
  assert(u.offset === v.offset && u.length === v.length && u.length === 46200000 - 45803958,
    'both use the one physical message');
  const probe = { url: 'https://example.invalid/nam.grib2', messages,
    variables: indexVariables(messages), grid: null };
  const wind = grib2File.covers(probe, { variable: 'UGRD', derived: { id: 'WIND', recipe: 0,
    from: ['UGRD', 'VGRD'], levels: ['10 m above ground', '10 m above ground'] } });
  assert(!wind.ok && /one GRIB message/i.test(wind.why), wind.why);
  assert(grib2File.covers(probe, { variable: 'RH', level: '2 m above ground' }).ok,
    'stored RH is readable');
  assert(!grib2File.covers(probe, { variable: 'UGRD', level: '10 m above ground' }).ok,
    'stored shared UGRD is refused');
});

await test('a direct NAM wind reduction names the shared-message limit', async () => {
  const body = readFileSync('tools/fixtures/nam-sample.idx', 'utf8');
  const probe = { url: 'https://example.invalid/nam.grib2', grid: null };
  const query = { ...Q, variable: 'UGRD', derived: { id: 'WIND', recipe: 0,
    from: ['UGRD', 'VGRD'], levels: ['10 m above ground', '10 m above ground'] },
    fetchImpl: async (url) => {
      assert(url.endsWith('.idx'), 'no shared range should be fetched');
      return new Response(body);
    } };
  let error;
  try { await grib2File.reduce(probe, query); } catch (e) { error = e; }
  assert(/UGRD.*VGRD.*one GRIB message/i.test(error?.message ?? ''), error?.message);
});

await test('derived inputs pair by cycle and each input level', () => {
  const messages = parseIdx(IDX);
  const read = { from: ['TMP', 'UGRD', 'VGRD'],
    levels: ['2 m above ground', '10 m above ground', '10 m above ground'] };
  const selected = selectInputs(messages, read);
  assert(selected.byFile.length === 1, 'one cycle is paired');
  assert(selected.byFile[0].messages.map(m => m.level).join() === read.levels.join(),
    'temperature at 2 m and winds at 10 m');
  const hrrr = { messages, variables: indexVariables(messages), grid: null };
  assert(grib2File.covers(hrrr, { variable: 'UGRD', derived: { id: 'WIND', recipe: 0,
    from: ['UGRD', 'VGRD'], levels: ['10 m above ground', '10 m above ground'] } }).ok,
    'HRRR wind is readable');
  const partial = parseIdx('1:0:d=2024010100:TMP:2 m above ground:anl:\n' +
    '2:100:d=2024010100:RH:2 m above ground:anl:\n' +
    '3:200:d=2024010101:TMP:2 m above ground:anl:\n');
  assert(selectInputs(partial, { from: ['TMP', 'RH'], levels: ['2 m above ground',
    '2 m above ground'] }).byFile.length === 1, 'incomplete hour must not pair');
  const wrongKind = parseIdx('1:0:d=2024010100:TMP:2 m above ground:anl:\n' +
    '2:100:d=2024010100:RH:2 m above ground:1 hour fcst:\n');
  assert(selectInputs(wrongKind, { from: ['TMP', 'RH'], levels: ['2 m above ground',
    '2 m above ground'] }).byFile.length === 0, 'different forecast messages must not pair');
  const cost = costFromIndex(messages, { derived: read, grid: G });
  assert(cost.stats.chunksTouched === 3 && cost.stats.requests === 3,
    'a wind-chill reading costs three messages');
  const grid = { nx: 2, ny: 2, lats: [40, 39], lons: [-91, -90] };
  assert(sameDecodedGrid(grid, { ...grid }), 'identical coordinates pair');
  assert(!sameDecodedGrid(grid, { ...grid, lons: [-92, -90] }),
    'same shape but different cells must not pair');
});

await test('HRRR wind chill matches inline and threaded over the same cycles', async () => {
  needNet();
  const probe = await grib2File.probe(HRRR);
  const query = { ...Q, variable: 'TMP', level: 'surface', urls: [HRRR, HRRR],
    geometry: polygon([[-91.5, 30.2], [-91.25, 30.2],
      [-91.25, 30.6], [-91.5, 30.6], [-91.5, 30.2]]),
    derived: { id: 'WCHILL', recipe: 0, from: ['TMP', 'UGRD', 'VGRD'],
      levels: ['2 m above ground', '10 m above ground', '10 m above ground'] },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const before = { threads: process.env.HYDROINQUIRE_DECODE_THREADS,
    min: process.env.HYDROINQUIRE_THREAD_MIN_FILES };
  try {
    process.env.HYDROINQUIRE_DECODE_THREADS = '0';
    const inline = await grib2File.reduce(probe, query);
    process.env.HYDROINQUIRE_DECODE_THREADS = '2';
    process.env.HYDROINQUIRE_THREAD_MIN_FILES = '1';
    const threaded = await grib2File.reduce(probe, query);
    assert(threaded.stats.decodeThreads > 0, 'the worker path did not run');
    assert(Math.abs(inline.values[0] - threaded.values[0]) < 1e-6,
      `${inline.values[0]} against ${threaded.values[0]}`);
    assert(!inline.maskDropped && !threaded.maskDropped, 'outline was dropped');
    assert(inline.units === 'K' && threaded.units === 'K', 'derived units');
  } finally {
    if (before.threads === undefined) delete process.env.HYDROINQUIRE_DECODE_THREADS;
    else process.env.HYDROINQUIRE_DECODE_THREADS = before.threads;
    if (before.min === undefined) delete process.env.HYDROINQUIRE_THREAD_MIN_FILES;
    else process.env.HYDROINQUIRE_THREAD_MIN_FILES = before.min;
  }
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
