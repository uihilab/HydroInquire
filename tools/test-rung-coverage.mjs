#!/usr/bin/env node
// tools/test-rung-coverage.mjs - measured ERA5 rung coverage and one-store reads.

import { makeAcc, fold } from '../lib/fold.mjs';
import { variantsFor, useVariant } from '../lib/source-templates.mjs';
import * as stitch from '../lib/stitch.mjs';
import { runClimatology } from '../lib/runner.mjs';
import { rangeOnTime } from '../lib/reduce.mjs';
import { selectChunks } from '../lib/chunkstats.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let passed = 0, failed = 0;
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
function assert(cond, message) { if (!cond) throw new Error(message); }

const bbox = [-0.51, 51.28, 0.34, 51.69];
const query = (year) => ({
  source: 'era5', variable: 'TMP', bbox,
  time: { start: `${year}-07-01`, end: `${year}-07-31` },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
});
const rungIds = ['6h', '0p7deg', '1p5deg', '12h', '24h'];
const { runSegments } = stitch;

console.log('ERA5 rung coverage and fallback tests\n');

await test('a 24h rung folds only 00 UTC from a six-hourly window', async () => {
  assert(typeof stitch.timeForWindow === 'function', 'the rung window must preserve its stride');
  const selected = useVariant('era5', {
    ...query(2019), time: { start: '2019-07-01', end: '2019-07-02' },
  }, '24h');
  assert(selected, '24h rung must be selectable');
  const axis = Array.from({ length: 8 }, (_, i) => Date.UTC(2019, 6, 1) + i * 6 * 3600000);
  const time = stitch.timeForWindow(selected, { start: '2019-07-01', end: '2019-07-02' });
  const seen = [];
  const r = await runSegments({ effort: 'normal', gaps: [], clamped: null, notes: [],
    segments: [{ family: 'era5', title: 'one reading a day',
      variable: '2m_temperature', urls: [selected.source], time,
      rung: { title: 'one reading a day', url: selected.source,
        coverage: selected.variant.coverage } }] }, selected, {
    reduceImpl: async (s) => {
      const range = rangeOnTime(axis, s.time.start, s.time.end, s.time.step);
      const acc = makeAcc('mean', 1);
      for (let i = range.i0; i <= range.i1; i += range.step) {
        seen.push(i);
        fold(acc, 0, i);
      }
      return { acc, units: 'K', shape: [1], lats: [51.5], lons: [-0.1],
        cells: 1, stats: selectChunks({ shape: [8], chunks: [1], dtype: '<f4' }, [range]).stats };
    },
  });
  assert(String(seen) === '0,4', `selected indices: ${seen}`);
  assert(r.stats.chunksTouched === 2, `read ${r.stats.chunksTouched} chunks, expected 2`);
  assert(r.values[0] === 2, `folded mean ${r.values[0]}, expected 2`);
});

await test('each series window keeps the 24h rung stride', async () => {
  assert(typeof stitch.timeForWindow === 'function', 'the series window must preserve its stride');
  const selected = useVariant('era5', {
    ...query(2019), time: { start: '2019-07-01', end: '2019-07-02' },
  }, '24h');
  const axis = Array.from({ length: 8 }, (_, i) => Date.UTC(2019, 6, 1) + i * 6 * 3600000);
  const windows = [{ start: '2019-07-01', end: '2019-07-01' },
    { start: '2019-07-02', end: '2019-07-02' }];
  const selectedIndices = [];
  for (const window of windows) {
    const time = stitch.timeForWindow(selected, window);
    const range = rangeOnTime(axis, time.start, time.end, time.step);
    const indices = [];
    for (let i = range.i0; i <= range.i1; i += range.step) indices.push(i);
    selectedIndices.push(indices);
  }
  assert(JSON.stringify(selectedIndices) === '[[0],[4]]',
    `series selected ${JSON.stringify(selectedIndices)}`);
});

await test('2022 cannot take a six-hourly ERA5 rung, including composed rungs', () => {
  const rows = variantsFor('era5', query(2022)).filter((r) => rungIds.includes(r.id));
  assert(rows.length === rungIds.length, `missing rungs: ${rows.map((r) => r.id)}`);
  for (const row of rows) {
    assert(!row.canAnswer, `${row.id} was offered for July 2022`);
    assert(/2021-12-31/.test(row.why ?? ''), `${row.id} why: ${row.why}`);
    assert(useVariant('era5', query(2022), row.id) === null, `${row.id} was selectable`);
  }
});

await test('2021 can still take the three six-hourly ERA5 stores', () => {
  for (const id of ['6h', '0p7deg', '1p5deg']) {
    const row = variantsFor('era5', query(2021)).find((r) => r.id === id);
    assert(row?.canAnswer, `${id} refused July 2021: ${row?.why}`);
    const selected = useVariant('era5', query(2021), id);
    assert(selected?.source === row.url, `${id} did not select its store`);
    assert(selected.variant.coverage.end === '2021-12-31', `${id} lost its coverage`);
  }
});

await test('precipitation is refused by every six-hourly ERA5 rung', () => {
  const rain = { ...query(2021), variable: 'APCP' };
  for (const id of rungIds) {
    const row = variantsFor('era5', rain).find((r) => r.id === id);
    assert(row && !row.canAnswer, `${id} offered precipitation`);
    assert(/total_precipitation/.test(row.why ?? ''), `${id} why: ${row.why}`);
    assert(useVariant('era5', rain, id) === null, `${id} selected precipitation`);
  }
});

await test('temperature remains available on every six-hourly ERA5 rung', () => {
  for (const id of rungIds) {
    const row = variantsFor('era5', query(2021)).find((r) => r.id === id);
    assert(row?.canAnswer, `${id} refused temperature: ${row?.why}`);
    assert(useVariant('era5', query(2021), id), `${id} did not select temperature`);
  }
});

const time = query(2021).time;
const rungUrl = 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/1959-2022-6h-1440x721.zarr';
const segment = (rung = false) => ({
  family: 'era5', title: 'every 6th hour', variable: '2m_temperature',
  urls: [rungUrl], time,
  ...(rung ? { rung: { title: 'every 6th hour', url: rungUrl,
    coverage: { start: '1959-01-01', end: '2021-12-31' } } } : {}),
});
const plan = (rung) => ({ effort: 'normal', gaps: [], clamped: null, notes: [],
  segments: [segment(rung)] });
const read = (calls) => async (s) => {
  calls.push(s.family);
  const acc = makeAcc('mean', 1);
  if (s.family !== 'era5') fold(acc, 0, 7);
  return { acc, units: 'K', shape: [1], lats: [51.5], lons: [-0.1], cells: 1 };
};

await test('an empty rung refuses with its store coverage and reads no other family', async () => {
  const calls = [];
  let error;
  try { await runSegments(plan(true), query(2021), { reduceImpl: read(calls) }); }
  catch (e) { error = e; }
  assert(error, 'empty rung was accepted');
  assert(/every 6th hour/.test(error.message), `rung absent: ${error.message}`);
  assert(error.message.includes(rungUrl), `store absent: ${error.message}`);
  assert(/1959-01-01.*2021-12-31/.test(error.message), `coverage absent: ${error.message}`);
  assert(calls.length === 1 && calls[0] === 'era5', `read families: ${calls}`);
});

await test('an ordinary empty segment still falls back to another family', async () => {
  const calls = [];
  const result = await runSegments(plan(false), query(2021), { reduceImpl: read(calls) });
  assert(result.segments[0].family !== 'era5', 'ordinary empty read did not fall back');
  assert(result.values[0] === 7, `fallback value: ${result.values[0]}`);
  assert(calls[0] === 'era5' && calls.length > 1, `read families: ${calls}`);
});

await test('a rung sum with a missing day never fills from another family', async () => {
  const url = 'https://offline.invalid/20210701/a.grib2';
  const rung = { ...segment(true), urls: [url],
    time: { start: '2021-07-01', end: '2021-07-01' },
    rung: { title: 'a selected rung', url,
      coverage: { start: '2021-01-01', end: '2021-12-31' } } };
  const q = { ...query(2021), variable: 'APCP',
    reduce: { op: 'sum', over: ['time', 'lat', 'lon'] } };
  let fillCalls = 0;
  const r = await runSegments({ ...plan(true), segments: [rung] }, q, {
    reduceImpl: async () => {
      const acc = makeAcc('sum', 1);
      fold(acc, 0, 1);
      return { acc, units: 'mm', shape: [1], lats: [51.5], lons: [-0.1],
        cells: 1, stats: { filesMissing: 1, missing: [url] } };
    },
    fillImpl: async () => {
      fillCalls++;
      const acc = makeAcc('sum', 1);
      fold(acc, 0, 99);
      return { acc, family: 'gfs', source: 'offline:gfs', stats: {} };
    },
  });
  assert(fillCalls === 0, `gap fill read another family ${fillCalls} times`);
  assert(r.values[0] === 1, `another archive changed the rung sum: ${r.values[0]}`);
  assert(r.fileGaps.filled.length === 0 && r.fileGaps.unfilled.length === 1,
    `missing day was not reported: ${JSON.stringify(r.fileGaps)}`);
});

await test('an ordinary sum can still fill a wholly missing day', async () => {
  const url = 'https://offline.invalid/20210701/a.grib2';
  const ordinary = { ...segment(false), urls: [url],
    time: { start: '2021-07-01', end: '2021-07-01' } };
  const q = { ...query(2021), variable: 'APCP',
    reduce: { op: 'sum', over: ['time', 'lat', 'lon'] } };
  let fillCalls = 0;
  const r = await runSegments({ ...plan(false), segments: [ordinary] }, q, {
    reduceImpl: async () => {
      const acc = makeAcc('sum', 1);
      fold(acc, 0, 1);
      return { acc, units: 'mm', shape: [1], lats: [51.5], lons: [-0.1],
        cells: 1, stats: { filesMissing: 1, missing: [url] } };
    },
    fillImpl: async () => {
      fillCalls++;
      const acc = makeAcc('sum', 1);
      fold(acc, 0, 99);
      return { acc, family: 'gfs', source: 'offline:gfs', stats: {} };
    },
  });
  assert(fillCalls === 1, `ordinary gap was filled ${fillCalls} times`);
  assert(r.values[0] === 100, `ordinary gap fill was lost: ${r.values[0]}`);
  assert(r.fileGaps.filled[0]?.family === 'gfs',
    `fill source was not reported: ${JSON.stringify(r.fileGaps)}`);
});

await test('climatology refuses an empty selected rung instead of returning an empty series', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'hydroinquire-rung-'));
  const oldCacheDir = process.env.HYDROINQUIRE_CACHE_DIR;
  process.env.HYDROINQUIRE_CACHE_DIR = cacheDir;
  try {
    const selected = useVariant('era5', {
      ...query(2021), time: { start: '2021-07-01', end: '2021-07-01' },
      resample: { every: 'day', op: 'mean' },
    }, '6h');
    assert(selected, 'the 2021 rung must be selectable');
    let calls = 0, error;
    try {
      await runClimatology(selected, { readImpl: async () => {
        calls++;
        return { series: { starts: [], values: [] }, units: 'K', stats: {} };
      } });
    } catch (e) { error = e; }
    assert(error, 'empty rung series was accepted');
    assert(/every 6th hour/.test(error.message), `rung absent: ${error.message}`);
    assert(error.message.includes(selected.source), `store absent: ${error.message}`);
    assert(/2021-12-31/.test(error.message), `coverage absent: ${error.message}`);
    assert(calls === 1, `read ${calls} times`);
  } finally {
    if (oldCacheDir === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = oldCacheDir;
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
