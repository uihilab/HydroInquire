#!/usr/bin/env node
// Monthly cell and area values retained beside an answer, offline.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeAcc, mergeAcc, scaleAcc } from '../lib/fold.mjs';
import { makeChunkFolder } from '../lib/fold-chunk.mjs';
import * as monthly from '../lib/monthly-store.mjs';

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`  ${name} ... OK`); }
console.log('monthly cell store (offline)\n');

await test('the shared chunk fold keeps exact monthly sums, counts, minima and maxima', () => {
  const acc = makeAcc('mean', 2);
  acc.monthly = monthly.makeMonthly([1, 2], 1);
  const foldChunk = makeChunkFolder({ tR: { i0: 0, i1: 3 },
    yR: { i0: 0, i1: 0 }, xR: { i0: 0, i1: 1 }, nx: 2,
    chunks: [4, 1, 2], itemsize: 4, monthOK: Uint8Array.from([1, 1, 1, 1]),
    monthlyKeys: [202001, 202001, 202002, 202002],
    mask: null, fill: [], scale: null, offset: null, perCell: true });
  const stats = { chunksTouched: 0, requests: 0, valuesDecoded: 0,
    bytesDecoded: 0, bytesCompressed: 0 };
  foldChunk([0, 0, 0], { values: Float32Array.from([1, 10, 3, 20, 5, 30, 7, 40]),
    compressedLength: 32 }, acc, stats);
  const jan = acc.monthly.months.get(202001), feb = acc.monthly.months.get(202002);
  assert.deepEqual(Array.from(jan.sum), [4, 30]);
  assert.deepEqual(Array.from(jan.count), [2, 2]);
  assert.deepEqual(Array.from(jan.min), [1, 10]);
  assert.deepEqual(Array.from(feb.max), [7, 40]);
  assert.deepEqual(monthly.mapFromMonthly(acc.monthly, { kind: 'difference',
    first: [202001, 202001], second: [202002, 202002] }).values, [4, 20]);
});

await test('an area fold keeps one monthly cell with masked sums in both years', () => {
  const acc = makeAcc('mean', 1);
  acc.monthly = monthly.makeMonthly([1, 1]);
  const foldChunk = makeChunkFolder({ tR: { i0: 0, i1: 1 },
    yR: { i0: 0, i1: 1 }, xR: { i0: 0, i1: 1 }, nx: 2,
    chunks: [2, 2, 2], itemsize: 4, monthOK: Uint8Array.from([1, 1]),
    monthlyKeys: [200007, 200107], mask: Uint8Array.from([1, 0, 1, 1]),
    fill: [], scale: null, offset: null, perCell: false });
  foldChunk([0, 0, 0], { values: Float32Array.from([1, 2, 3, 4, 10, 20, 30, 40]),
    compressedLength: 32 }, acc, { chunksTouched: 0, requests: 0,
    valuesDecoded: 0, bytesDecoded: 0, bytesCompressed: 0 });
  assert.deepEqual(Array.from(acc.monthly.months.get(200007).sum), [8]);
  assert.deepEqual(Array.from(acc.monthly.months.get(200107).sum), [80]);
  assert.deepEqual(Array.from(acc.monthly.months.get(200007).count), [3]);
});

await test('an area sum stores the same cell-normalized total as its answer', () => {
  const acc = makeAcc('sum', 1);
  acc.monthly = monthly.makeMonthly([1, 1]);
  const foldChunk = makeChunkFolder({ tR: { i0: 0, i1: 0 },
    yR: { i0: 0, i1: 1 }, xR: { i0: 0, i1: 1 }, nx: 2,
    chunks: [1, 2, 2], itemsize: 4, monthOK: Uint8Array.from([1]),
    monthlyKeys: [200007], mask: Uint8Array.from([1, 0, 1, 1]),
    fill: [], scale: null, offset: null, perCell: false, sumDivisor: 3 });
  foldChunk([0, 0, 0], { values: Float32Array.from([3, 900, 6, 9]),
    compressedLength: 16 }, acc, { chunksTouched: 0, requests: 0,
    valuesDecoded: 0, bytesDecoded: 0, bytesCompressed: 0 });
  assert.equal(acc.sum[0], 6);
  assert.equal(acc.monthly.months.get(200007).sum[0], 6);
  const query = { source: 'aorc', variable: 'APCP', bbox: [0, 0, 1, 1] };
  assert.notEqual(monthly.monthlyKey({ ...query, reduce: { op: 'sum', over: ['time', 'lat', 'lon'] } }),
    monthly.monthlyKey({ ...query, reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } }));
});

await test('monthly accumulators merge across stores by counters, not finished means', () => {
  const a = monthly.makeMonthly([1, 1], 1), b = monthly.makeMonthly([1, 1], 1);
  monthly.foldMonthly(a, 202001, 0, 1);
  monthly.foldMonthly(b, 202001, 0, 3);
  monthly.foldMonthly(b, 202002, 0, 9);
  monthly.mergeMonthly(a, b);
  assert.equal(a.months.get(202001).sum[0], 4);
  assert.equal(a.months.get(202001).count[0], 2);
  assert.deepEqual(monthly.mapFromMonthly(a, { kind: 'difference',
    first: [202001, 202001], second: [202002, 202002] }).values, [7]);
});

await test('a mixed-format merge keeps the number when one source has no monthly store', () => {
  const a = makeAcc('mean', 1), b = makeAcc('mean', 1);
  a.sum[0] = 2; a.count[0] = 1;
  b.sum[0] = 4; b.count[0] = 1;
  a.monthly = monthly.makeMonthly([1, 1]);
  monthly.foldMonthly(a.monthly, 200007, 0, 2);
  assert.doesNotThrow(() => mergeAcc(a, b));
  assert.equal(a.sum[0], 6);
  assert.equal(a.count[0], 2);
  assert.equal(a.monthly, undefined);
});

await test('unit conversion scales monthly values before a cross-archive merge', () => {
  const acc = makeAcc('mean', 1);
  acc.count[0] = 1; acc.sum[0] = 0.01;
  acc.monthly = monthly.makeMonthly([1, 1], 1);
  monthly.foldMonthly(acc.monthly, 202001, 0, 0.01);
  const scaled = scaleAcc(acc, 1000);
  const month = scaled.monthly?.months.get(202001);
  assert(month && month.sum[0] === 10 && month.count[0] === 1 &&
    month.min[0] === 10 && month.max[0] === 10,
    'monthly units were not scaled with the answer');
});

await test('a large month grid coarsens in whole blocks under 50 MB', () => {
  const block = monthly.monthlyBlockSize([1000, 1000], 24);
  const cells = Math.ceil(1000 / block) ** 2;
  assert(block > 1 && cells * 24 * 16 <= 50 * 1024 * 1024, `${block}, ${cells}`);
  const store = monthly.makeMonthly([2, 2], 2);
  [1, 2, 3, 4].forEach((v, c) => monthly.foldMonthly(store, 202001, c, v));
  assert(store.blockSize === 2 && store.months.get(202001).count[0] === 4,
    'coarsened block did not aggregate its four cells');
});

await test('saved monthly values load with their query and window', () => {
  const old = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-monthly-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const query = { source: 'era5', variable: 'TMP', bbox: [0, 0, 1, 1],
      time: { start: '2020-01-01', end: '2020-12-31' } };
    const store = monthly.makeMonthly([1, 1], 1);
    monthly.foldMonthly(store, 202001, 0, 7);
    monthly.saveMonthly(monthly.monthlyKey(query), query, store, [0], [0], 'K');
    const loaded = monthly.loadMonthly(monthly.monthlyKey(query));
    assert(loaded.months.get(202001).sum[0] === 7 && loaded.window.end === '2020-12-31');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = old;
  }
});

await test('area and cell reads over one box have distinct monthly keys', () => {
  const query = { family: 'aorc', variable: 'TMP', bbox: [0, 0, 1, 1],
    time: { start: '2000-01-01', end: '2001-12-31' } };
  const area = monthly.monthlyKey({ ...query, reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } });
  const cells = monthly.monthlyKey({ ...query, reduce: { op: 'mean', over: ['time'] } });
  assert.notEqual(area, cells);
});

await test('a variant store key survives follow-up source normalization', () => {
  const query = { source: 'https://example.test/era5-six-hourly.zarr', variable: 'TMP',
    bbox: [0, 0, 1, 1], reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
    variant: { id: 'six-hourly', of: 'era5' },
    candidates: [{ url: 'https://example.test/era5-six-hourly.zarr' }] };
  assert.equal(monthly.monthlyKey(query), monthly.monthlyKey({ ...query, source: 'era5' }));
});

/* One cell, a value for every month of the given years: base + slope per year
   + a seasonal swing, so a trend fitted through raw monthly means would be
   pulled by the season and one fitted to departures would not. */
const seasonal = (years, months, base, slope) => {
  const store = monthly.makeMonthly([1, 1], 1);
  for (const y of years) for (const m of months)
    monthly.foldMonthly(store, y * 100 + m, 0, base + slope * (y - years[0]) + 10 * Math.sin(m));
  return store;
};

await test('a trend is fitted to departures from each calendar month, not through the seasons', () => {
  /* July 2010 to June 2013: three whole years, but starting in summer, so a
     line through the raw means leans on the seasonal cycle. */
  const store = monthly.makeMonthly([1, 1], 1);
  for (let k = 0; k < 36; k++) {
    const y = 2010 + Math.floor((6 + k) / 12), m = ((6 + k) % 12) + 1;
    monthly.foldMonthly(store, y * 100 + m, 0, 300 + 0.5 * (y + (m - 0.5) / 12 - 2010) + 10 * Math.sin(m));
  }
  const t = monthly.mapFromMonthly(store, { kind: 'trend' }).values[0];
  assert(Math.abs(t - 0.5) < 1e-6, `trend ${t}, wanted 0.5 per year`);
});

await test('a difference needs every year of both periods, with the same months', () => {
  const full = seasonal([2000, 2001, 2010, 2011], [6, 7, 8], 300, 0);
  const ok = monthly.mapFromMonthly(full, { kind: 'difference',
    first: [200001, 200112], second: [201001, 201112] });
  assert(ok.values[0] !== null && ok.months.join() === '6,7,8', JSON.stringify(ok));
  /* 2001 missing from the first period: not answerable from the store. */
  const gap = seasonal([2000, 2010, 2011], [6, 7, 8], 300, 0);
  assert(monthly.mapFromMonthly(gap, { kind: 'difference',
    first: [200001, 200112], second: [201001, 201112] }) === null, 'a missing year was answered');
  /* Summer in one period, all year in the other: not the same comparison. */
  const mixed = monthly.makeMonthly([1, 1], 1);
  for (const m of [6, 7, 8]) monthly.foldMonthly(mixed, 200000 + m, 0, 300);
  for (let m = 1; m <= 12; m++) monthly.foldMonthly(mixed, 201000 + m, 0, 300);
  assert(monthly.mapFromMonthly(mixed, { kind: 'difference',
    first: [200001, 200012], second: [201001, 201012] }) === null, 'different months were compared');
});

await test('saving adds months to what is already saved, and replaces only months read again', () => {
  const old = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-monthly-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const query = { source: 'era5', variable: 'TMP', bbox: [0, 0, 1, 1] };
    const key = monthly.monthlyKey(query);
    const a = monthly.makeMonthly([1, 1], 1);
    monthly.foldMonthly(a, 200007, 0, 1); monthly.foldMonthly(a, 200008, 0, 2);
    monthly.saveMonthly(key, { ...query, time: { start: '2000-07-01', end: '2000-08-31' } }, a, [0], [0], 'K');
    const b = monthly.makeMonthly([1, 1], 1);
    monthly.foldMonthly(b, 200008, 0, 5); monthly.foldMonthly(b, 201007, 0, 9);
    monthly.saveMonthly(key, { ...query, time: { start: '2000-08-01', end: '2010-07-31' } }, b, [0], [0], 'K');
    const got = monthly.loadMonthly(key);
    assert.deepEqual([...got.months.keys()].sort(), [200007, 200008, 201007]);
    assert.equal(got.months.get(200007).sum[0], 1, 'an earlier month was lost');
    assert.equal(got.months.get(200008).sum[0], 5, 'a month read again was not replaced');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = old;
  }
});

await test('a coarsened map says how many native cells each value covers', () => {
  const store = monthly.makeMonthly([4, 4], 2);
  for (let c = 0; c < 16; c++) monthly.foldMonthly(store, 202001, c, c);
  const g = monthly.mapFromMonthly(store, { kind: 'month', month: 1 });
  assert(g.blockSize === 2 && g.shape.join() === '2,2' && /2 by 2/.test(g.note ?? ''), JSON.stringify(g));
});

await test('each July area mean divides all unmasked cell sums by all counts', () => {
  const store = monthly.makeMonthly([1, 3], 1);
  for (let y = 2000; y <= 2019; y++) {
    monthly.foldMonthly(store, y * 100 + 7, 0, 300 + y - 2000);
    monthly.foldMonthly(store, y * 100 + 7, 0, 302 + y - 2000);
    monthly.foldMonthly(store, y * 100 + 7, 1, 310 + y - 2000);
  }
  const windows = Array.from({ length: 20 }, (_, i) => ({
    label: String(2000 + i), start: `${2000 + i}-07-01`, end: `${2000 + i}-07-31` }));
  assert.equal(typeof monthly.seriesFromMonthly, 'function');
  const series = monthly.seriesFromMonthly(store, windows, [7]);
  assert.equal(series?.length, 20);
  for (let i = 0; i < 20; i++) {
    assert.equal(series[i].value, (912 + 3 * i) / 3);
    assert.equal(series[i].cells, 2);
    assert.equal(series[i].source, 'monthly-store');
  }
  store.months.delete(200707);
  assert.equal(monthly.seriesFromMonthly(store, windows, [7]), null);
});

await test('saved periods keep sum, minimum and maximum as their own operations', () => {
  const store = monthly.makeMonthly([1, 1]);
  monthly.foldMonthly(store, 200007, 0, 2);
  monthly.foldMonthly(store, 200007, 0, 8);
  const windows = [{ label: '2000', start: '2000-07-01', end: '2000-07-31' }];
  assert.equal(monthly.seriesFromMonthly(store, windows, [7], 'sum')?.[0].value, 10);
  assert.equal(monthly.seriesFromMonthly(store, windows, [7], 'min')?.[0].value, 2);
  assert.equal(monthly.seriesFromMonthly(store, windows, [7], 'max')?.[0].value, 8);
});

await test('a saved half-July cannot answer a full-July area series', () => {
  const old = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-monthly-partial-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const query = { source: 'aorc', variable: 'TMP', bbox: [0, 0, 1, 1],
      time: { start: '2020-07-01', end: '2020-07-15' }, months: [7] };
    const store = monthly.makeMonthly([1, 1]);
    monthly.foldMonthly(store, 202007, 0, 300);
    monthly.saveMonthly(monthly.monthlyKey(query), query, store, [0], [0], 'K');
    const saved = monthly.loadMonthly(monthly.monthlyKey(query));
    const windows = [{ label: '2020', start: '2020-07-01', end: '2020-07-31' }];
    assert.equal(monthly.seriesFromMonthly(saved, windows, [7]), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = old;
  }
});

await test('a read with missing coverage does not save months as complete', () => {
  const old = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-monthly-gap-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const query = { source: 'aorc', variable: 'TMP', bbox: [0, 0, 1, 1],
      time: { start: '2020-07-01', end: '2020-07-31' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
    const store = monthly.makeMonthly([1, 1]);
    monthly.foldMonthly(store, 202007, 0, 300);
    const key = monthly.monthlyKey(query);
    assert.equal(monthly.saveMonthly(key, query, store, null, null, 'K', { complete: false }), false);
    assert.equal(monthly.loadMonthly(key), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = old;
  }
});

await test('three complete years give exact mean, sum, maximum and counts', () => {
  const store = monthly.makeMonthly([1, 1]);
  store.completeMonths = new Set();
  for (let y = 2000; y <= 2002; y++) {
    monthly.foldMonthly(store, y * 100 + 7, 0, 1 + y - 2000);
    monthly.foldMonthly(store, y * 100 + 7, 0, 3 + y - 2000);
    store.completeMonths.add(y * 100 + 7);
  }
  const window = { start: '2000-07-01', end: '2002-07-31' };
  assert.equal(typeof monthly.yearlyFromMonthly, 'function');
  const mean = monthly.yearlyFromMonthly(store, window, [7], 'mean');
  assert.deepEqual(mean.map((p) => [p.label, p.value, p.count]),
    [['2000', 2, 2], ['2001', 3, 2], ['2002', 4, 2]]);
  assert.deepEqual(monthly.yearlyFromMonthly(store, window, [7], 'sum').map((p) => p.value),
    [4, 6, 8]);
  assert.deepEqual(monthly.yearlyFromMonthly(store, window, [7], 'max').map((p) => p.value),
    [3, 4, 5]);
  assert.equal(monthly.yearlyFromMonthly(store, window, [7], 'percentile'), null);
  store.completeMonths.delete(200107);
  assert.equal(monthly.yearlyFromMonthly(store, window, [7], 'mean'), null);
});

console.log(`\n${passed} passed`);
