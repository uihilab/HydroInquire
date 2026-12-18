#!/usr/bin/env node
// tools/test-meridian.mjs - offline longitude-seam selection and reader placement.

import assert from 'node:assert/strict';
import { rangeOnCoord, reduceWithStore } from '../lib/reduce.mjs';
import { rangeOn, selectCells, foldSelected } from '../lib/sources/grid-select.mjs';
import { selectChunks } from '../lib/chunkstats.mjs';
import { makeAcc, finish } from '../lib/fold.mjs';
import { estimateCost, selectionShape, measureDownload } from '../lib/explain.mjs';
import { zarrPrefix } from '../lib/sources/zarr-prefix.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ${name} ... OK`);
}

const lons = Float64Array.from({ length: 1440 }, (_, i) => i * 0.25);
const london = [-0.510, 0.334];
const selected = (range) => (range?.runs ?? [range]).flatMap((r) =>
  Array.from({ length: r.i1 - r.i0 + 1 }, (_, i) => r.i0 + i));

console.log('meridian selection tests\n');

await test('London selects four columns in west-to-east order in both range functions', () => {
  for (const range of [rangeOnCoord(lons, ...london, true), rangeOn(lons, ...london, true)]) {
    assert.ok(range);
    const indices = selected(range);
    assert.ok(indices.length > 0, 'selection must be nonempty');
    assert.deepEqual(indices, [1438, 1439, 0, 1]);
  }
});

await test('ordinary east, west and -180..180 ranges retain their index interval', () => {
  for (const rangeFn of [rangeOnCoord, rangeOn]) {
    assert.deepEqual(rangeFn(lons, 0.25, 0.5, true), { i0: 1, i1: 2 });
    assert.deepEqual(rangeFn(lons, -0.5, -0.25, true), { i0: 1438, i1: 1439 });
    const signed = [-180, -179.75, 0, 179.75, 180];
    assert.deepEqual(rangeFn(signed, -0.1, 0.1, false), { i0: 2, i1: 2 });
    assert.deepEqual(rangeFn(signed, 179.7, 180, false), { i0: 3, i1: 4 });
    assert.deepEqual(rangeFn(lons, -0.05, -0.05, true),
      { i0: 0, i1: 0, subCell: true });
  }
});

await test('the chunk cost counts four selected columns and two edge chunks', () => {
  const range = rangeOnCoord(lons, ...london, true);
  assert.ok(range);
  const { stats, keys } = selectChunks(
    { shape: [1440], chunks: [10], dtype: '<f4' }, [range], { keys: true });
  assert.equal(stats.valuesNeeded, 4);
  assert.equal(stats.chunksTouched, 2);
  assert.deepEqual(keys, ['143', '0']);
});

const store = {
  async meta() { return {
    shape: [1, 1, 1440], chunks: [1, 1, 10], dtype: '<f4', fillValue: -9999,
    attrs: { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'], units: 'K' },
  }; },
  async coord(name) {
    if (name === 'time') return { values: Float64Array.of(0),
      attrs: { units: 'hours since 2022-07-01', calendar: 'standard' } };
    if (name === 'lat') return { values: Float64Array.of(51.5), attrs: {} };
    return { values: lons, attrs: {} };
  },
  async chunk(_info, [, , cx]) {
    return { values: Float32Array.from({ length: 10 }, (_, i) => cx * 10 + i),
      compressedLength: 40 };
  },
};
const query = { variable: 'temperature', bbox: [-0.510, 51.287, 0.334, 51.692],
  time: { start: '2022-07-01', end: '2022-07-01' },
  reduce: { op: 'mean', over: ['time'] } };

await test('the catalog estimate and Zarr adapter price only the seam columns', async () => {
  const ds = { store: { url: 'local.zarr' },
    axes: { time: { start: '2022-07-01', stepSeconds: 3600, count: 1 },
      lat: { start: 51.5, step: 0.25, count: 1 },
      lon: { start: 0, step: 0.25, count: 1440, convention: '0-360' } },
    variables: [{ name: 'temperature', shape: [1, 1, 1440],
      chunks: [1, 1, 10], dtype: '<f4' }] };
  assert.equal(selectionShape(ds, query).nx, 4);
  assert.equal(estimateCost(ds, query).stats.valuesNeeded, 4);
  const cost = await zarrPrefix.costOf({ store }, query);
  assert.equal(cost.stats.valuesNeeded, 4);
  assert.equal(cost.stats.chunksTouched, 2);
});

await test('download measurement enumerates only the two seam chunks', async () => {
  const ds = { store: { url: 'local.zarr' },
    axes: { time: { start: '2022-07-01', stepSeconds: 3600, count: 1 },
      lat: { start: 51.5, step: 0.25, count: 1 },
      lon: { start: 0, step: 0.25, count: 1440, convention: '0-360' } },
    variables: [{ name: 'temperature', shape: [1, 1, 1440],
      chunks: [1, 1, 10], dtype: '<f4' }] };
  const visited = [];
  const measured = await measureDownload(ds, query, estimateCost(ds, query), {
    openStore: () => ({ kind: 'local', meta: store.meta,
      chunkSize: async (_info, idx) => { visited.push(idx[2]); return 100; } }),
  });
  assert.ok(visited.length > 0, 'measurement must read selected chunks');
  assert.deepEqual(visited, [143, 0]);
  assert.equal(measured.chunks, 2);
});

await test('the Zarr reader returns four map values aligned to ascending longitudes', async () => {
  const r = await reduceWithStore(store, query);
  assert.ok(r.lons.length > 0, 'selection must be nonempty');
  assert.deepEqual(r.lons, [-0.5, -0.25, 0, 0.25]);
  assert.deepEqual(r.shape, [1, 4]);
  assert.deepEqual(Array.from(r.values), [1438, 1439, 0, 1]);
  assert.equal(r.stats.valuesNeeded, 4);
  assert.equal(r.stats.chunksTouched, 2);
});

await test('both seam runs in one global chunk still fold only four columns', async () => {
  const global = {
    ...store,
    async meta() { return { ...await store.meta(), chunks: [1, 1, 1440] }; },
    async chunk() { return { values: Float32Array.from(
      { length: 1440 }, (_, i) => i), compressedLength: 5760 }; },
  };
  const r = await reduceWithStore(global, query);
  assert.ok(r.lons.length > 0, 'selection must be nonempty');
  assert.deepEqual(r.lons, [-0.5, -0.25, 0, 0.25]);
  assert.deepEqual(Array.from(r.values), [1438, 1439, 0, 1]);
  assert.equal(r.stats.valuesNeeded, 4);
  assert.equal(r.stats.chunksTouched, 1);
});

await test('a transposed time-longitude-latitude store keeps the same map order', async () => {
  const transposed = {
    ...store,
    async meta() { return {
      ...await store.meta(), shape: [1, 1440, 1], chunks: [1, 10, 1],
      attrs: { _ARRAY_DIMENSIONS: ['time', 'lon', 'lat'], units: 'K' },
    }; },
    async chunk(_info, [, cx]) { return { values: Float32Array.from(
      { length: 10 }, (_, i) => cx * 10 + i), compressedLength: 40 }; },
  };
  const r = await reduceWithStore(transposed, query);
  assert.ok(r.lons.length > 0, 'selection must be nonempty');
  assert.deepEqual(r.lons, [-0.5, -0.25, 0, 0.25]);
  assert.deepEqual(Array.from(r.values), [1438, 1439, 0, 1]);
});

await test('the GRIB2 regular-grid fold keeps values aligned with reported lons', () => {
  const sel = selectCells({ ny: 1, nx: 1440, lats: [51.5], lons,
    curvilinear: false }, query.bbox);
  assert.ok(sel);
  assert.ok(sel.lons.length > 0, 'selection must be nonempty');
  assert.deepEqual(sel.lons, [-0.5, -0.25, 0, 0.25]);
  assert.equal(sel.nx, 4);
  const acc = makeAcc('sum', 4);
  foldSelected(sel, Float32Array.from({ length: 1440 }, (_, i) => i), 1440, acc, true);
  assert.deepEqual(Array.from(finish(acc)), [1438, 1439, 0, 1]);
});

console.log(`\n${passed} passed`);
