#!/usr/bin/env node
// tools/test-sum-units.mjs - accumulation sums are depths through stitching.

import { makeAcc, fold } from '../lib/fold.mjs';
import { runSegments } from '../lib/stitch.mjs';
import { runClimatology } from '../lib/runner.mjs';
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
function close(actual, expected, label) {
  assert(Math.abs(actual - expected) < 1e-8, `${label}: ${actual}, expected ${expected}`);
}

const bbox = [-0.51, 51.28, 0.34, 51.69];
const time = { start: '2020-03-01', end: '2020-03-02' };
const query = (op, over = ['time', 'lat', 'lon']) => ({
  variable: 'APCP', bbox, time, reduce: { op, over },
});
const segment = (family, start, end) => ({
  family, title: family, variable: family === 'era5' ? 'total_precipitation' : 'APCP',
  urls: [`offline:${family}`], time: { start, end },
});
const plan = (...segments) => ({ effort: 'normal', segments,
  gaps: [], clamped: null, notes: [] });
const read = (spec) => async (seg, q) => {
  const { values, units, cells = 1 } = spec[seg.family];
  const acc = makeAcc(q.reduce.op, cells);
  values.forEach((v, i) => fold(acc, i % cells, v));
  return { acc, units, shape: [cells], lats: [51.5], lons: [-0.1],
    cells, stats: { chunksTouched: 1 } };
};
const hourlyMetres = Array(48).fill(0.001);

console.log('accumulation sum unit tests\n');

await test('48 hourly ERA5 millimetres sum to 48 mm of depth', async () => {
  const r = await runSegments(plan(segment('era5', time.start, time.end)), query('sum'), {
    reduceImpl: read({ era5: { values: hourlyMetres, units: 'm' } }),
  });
  close(r.values[0], 48, 'sum');
  assert(r.units === 'mm', `sum unit: ${r.units}`);
  assert(!r.rateUnavailable, `sum was described as an unavailable rate: ${r.rateUnavailable}`);
});

await test('the same hourly ERA5 readings still average 24 mm/day', async () => {
  const r = await runSegments(plan(segment('era5', time.start, time.end)), query('mean'), {
    reduceImpl: read({ era5: { values: hourlyMetres, units: 'm' } }),
  });
  close(r.values[0], 24, 'mean');
  assert(r.units === 'mm/day', `mean unit: ${r.units}`);
});

await test('max and min of hourly accumulations keep daily-rate labels', async () => {
  for (const op of ['max', 'min']) {
    const r = await runSegments(plan(segment('era5', time.start, time.end)), query(op), {
      reduceImpl: read({ era5: { values: hourlyMetres, units: 'm' } }),
    });
    close(r.values[0], 24, op);
    assert(r.units === 'mm/day', `${op} unit: ${r.units}`);
  }
});

await test('a stitched sum converts metres and kg m-2 before merging', async () => {
  const r = await runSegments(plan(
    segment('era5', '2020-03-01', '2020-03-01'),
    segment('hrrr', '2020-03-02', '2020-03-02')),
  query('sum'), { reduceImpl: read({
    era5: { values: Array(24).fill(0.001), units: 'm' },
    hrrr: { values: Array(24).fill(1), units: 'kg m-2' },
  }) });
  close(r.values[0], 48, 'stitched sum');
  assert(r.units === 'mm', `stitched unit: ${r.units}`);
  assert(r.segments.length === 2, `segments: ${r.segments.length}`);
});

await test('per-cell accumulation sums also carry mm depth', async () => {
  const r = await runSegments(plan(segment('era5', time.start, time.end)),
    query('sum', ['time']), { reduceImpl: read({
      era5: { values: Array(48).fill([0.001, 0.002]).flat(), units: 'm', cells: 2 },
    }) });
  close(r.values[0], 48, 'first cell');
  close(r.values[1], 96, 'second cell');
  assert(r.units === 'mm', `per-cell unit: ${r.units}`);
});

await test('a daily sum stage reports each daily depth in mm once', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'hydroinquire-sum-units-'));
  const oldCacheDir = process.env.HYDROINQUIRE_CACHE_DIR;
  process.env.HYDROINQUIRE_CACHE_DIR = cacheDir;
  try {
    const q = { ...query('sum'), source: 'era5',
      resample: { every: 'day', op: 'sum' } };
    const r = await runClimatology(q, { readImpl: async () => ({
      series: { starts: [Date.parse('2020-03-01T00:00:00Z'),
        Date.parse('2020-03-02T00:00:00Z')], values: [0.024, 0.024] },
      units: 'm', stats: {},
    }) });
    assert(r.units === 'mm', `daily sum unit: ${r.units}`);
    close(r.series.values[0], 24, 'day 1');
    close(r.series.values[1], 24, 'day 2');
    close(r.overall.value, 48, 'two-day total');
    const cached = await runClimatology(q, { readImpl: async () => {
      throw new Error('a complete cached series must not be read again');
    } });
    assert(cached.units === 'mm', `cached daily sum unit: ${cached.units}`);
    close(cached.overall.value, 48, 'cached two-day total');
    const kg = await runClimatology({ ...q, source: 'hrrr' }, {
      readImpl: async () => ({
        series: { starts: [Date.parse('2020-03-01T00:00:00Z'),
          Date.parse('2020-03-02T00:00:00Z')], values: [24, 24] },
        units: 'kg m-2', stats: {},
      }),
    });
    assert(kg.units === 'mm', `kg m-2 daily sum unit: ${kg.units}`);
    close(kg.overall.value, 48, 'kg m-2 two-day total');
  } finally {
    if (oldCacheDir === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = oldCacheDir;
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
