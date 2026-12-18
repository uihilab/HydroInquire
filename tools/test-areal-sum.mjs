#!/usr/bin/env node
// tools/test-areal-sum.mjs - offline area-average depth summed over time.

import assert from 'node:assert/strict';
import { reduceWithStore } from '../lib/reduce.mjs';
import { mergeAcc, finish, makeAcc } from '../lib/fold.mjs';
import { selectCells, foldSelected } from '../lib/sources/grid-select.mjs';
import { tiffFile } from '../lib/sources/tiff-file.mjs';
import { reduceSeries } from '../lib/climatology.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ${name} ... OK`);
}

function store(ny, nx, hours, firstHour = 0) {
  return {
    async meta() { return {
      shape: [hours, ny, nx], chunks: [1, ny, nx], dtype: '<f4',
      fillValue: -9999,
      attrs: { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'], units: 'mm' },
    }; },
    async coord(name) {
      if (name === 'time') return { values: Float64Array.from(
        { length: hours }, (_, i) => firstHour + i),
        attrs: { units: 'hours since 2022-07-01', calendar: 'standard' } };
      if (name === 'lat') return { values: Float64Array.from(
        { length: ny }, (_, i) => i), attrs: {} };
      return { values: Float64Array.from({ length: nx }, (_, i) => i), attrs: {} };
    },
    async chunk() { return { values: new Float32Array(ny * nx).fill(1),
      compressedLength: ny * nx * 4 }; },
  };
}

const query = (op, over = ['time', 'lat', 'lon']) => ({
  variable: 'precip', bbox: [-0.1, -0.1, 1.1, 1.1],
  time: { start: '2022-07-01T00:00:00Z', end: '2022-07-01T23:00:00Z' },
  reduce: { op, over },
});

console.log('areal sum tests\n');

await test('four cells with 1 mm in each of three hours give 3 mm over the area', async () => {
  const r = await reduceWithStore(store(2, 2, 3), query('sum'));
  assert.equal(r.values[0], 3);
});

await test('per-cell sums remain 3 mm at each cell', async () => {
  const r = await reduceWithStore(store(2, 2, 3), query('sum', ['time']));
  assert.deepEqual(Array.from(r.values), [3, 3, 3, 3]);
});

await test('segments with four then one cell merge to five hours of rain', async () => {
  const a = await reduceWithStore(store(2, 2, 3), { ...query('sum'), raw: true });
  const b = await reduceWithStore(store(1, 1, 2, 3), { ...query('sum'), raw: true });
  mergeAcc(a.acc, b.acc);
  assert.equal(finish(a.acc)[0], 5);
});

await test('whole-area mean and count retain their existing results', async () => {
  const mean = await reduceWithStore(store(2, 2, 3), query('mean'));
  const count = await reduceWithStore(store(2, 2, 3), query('count'));
  assert.equal(mean.values[0], 1);
  assert.equal(count.values[0], 12);
});

await test('a polygon mask sets the area divisor to its kept cells', async () => {
  const geometry = { type: 'Polygon', coordinates: [[
    [-0.25, -0.25], [0.25, -0.25], [0.25, 0.25],
    [-0.25, 0.25], [-0.25, -0.25],
  ]] };
  const r = await reduceWithStore(store(2, 2, 3), { ...query('sum'), geometry });
  assert.equal(r.values[0], 3);
  assert.equal(r.maskDropped, false);
});

await test('daily-sum resampling returns area-average depth per day', async () => {
  const r = await reduceWithStore(store(2, 2, 24), {
    ...query('sum'),
    time: { start: '2022-07-01', end: '2022-07-01' },
    resample: { every: 'day', op: 'sum' },
  });
  assert.deepEqual(r.series.values, [24]);
});

await test('a second stage sums two daily area-average depths', async () => {
  const r = await reduceWithStore(store(2, 2, 48), {
    ...query('sum'),
    time: { start: '2022-07-01', end: '2022-07-02' },
    resample: { every: 'day', op: 'sum' },
  });
  assert.deepEqual(r.series.values, [24, 24]);
  assert.equal(reduceSeries(r.series, { op: 'sum', over: ['time'] }).value, 48);
});

await test('GRIB2 selected-cell sums divide each message by selected cells', () => {
  const sel = selectCells({ ny: 2, nx: 2, lats: [0, 1], lons: [0, 1],
    curvilinear: false }, query('sum').bbox);
  assert.ok(sel && sel.nx * sel.ny === 4, 'selection must be nonempty');
  const area = makeAcc('sum', 1), map = makeAcc('sum', 4);
  for (let h = 0; h < 3; h++) {
    foldSelected(sel, Float32Array.of(1, 1, 1, 1), 2, area, false);
    foldSelected(sel, Float32Array.of(1, 1, 1, 1), 2, map, true);
  }
  assert.equal(finish(area)[0], 3);
  assert.deepEqual(Array.from(finish(map)), [3, 3, 3, 3]);
});

await test('GRIB2 curvilinear sums divide by kept cells in the mask', () => {
  const sel = selectCells({ ny: 2, nx: 2,
    lats: [0, 0, 1, 1], lons: [0, 1, 0, 2], curvilinear: true },
  query('sum').bbox);
  assert.ok(sel && sel.selectedCells === 3, 'selection must keep three cells');
  const acc = makeAcc('sum', 1);
  foldSelected(sel, Float32Array.of(1, 1, 1, 1), 2, acc, false);
  assert.equal(finish(acc)[0], 1);
});

await test('TIFF whole-area sums divide per file, even when grids differ', async () => {
  const r = await tiffFile.reduce({ url: 'a.tif' }, {
    ...query('sum'), urls: ['a.tif', 'b.tif'],
    extractImpl: async (url) => url === 'a.tif'
      ? { height: 2, width: 2, bbox: [0, 0, 1, 1], data: Float32Array.of(1, 1, 1, 1) }
      : { height: 1, width: 1, bbox: [0, 0, 1, 1], data: Float32Array.of(1) },
  });
  assert.equal(r.values[0], 2);
});

console.log(`\n${passed} passed`);
