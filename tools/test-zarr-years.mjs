#!/usr/bin/env node
// Offline per-year Zarr fixture. Both stores use the same two-cell grid.
import assert from 'node:assert/strict';
import { zarrPrefix } from '../lib/sources/zarr-prefix.mjs';
import { reduceWithStore } from '../lib/reduce.mjs';
import { runSegments } from '../lib/stitch.mjs';
import { mapFromMonthly } from '../lib/monthly-store.mjs';

const root = 'https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com';
const urls = [2015, 2016].map((year) => `${root}/${year}.zarr`);
const objects = new Map();
const put = (key, value) => objects.set(`${root}/${key}`, value);
const json = (key, value) => put(key, JSON.stringify(value));
const bytes = (array) => new Uint8Array(array.buffer.slice(0));

for (const [year, rows] of [[2015, [[10, 5], [20, 10]]],
  [2016, [[30, 15], [40, 20], [50, 25]]]]) {
  const base = `${year}.zarr`;
  const array = (name, shape, chunks, dtype, attrs) => {
    json(`${base}/${name}/.zarray`, { shape, chunks, dtype, fill_value: null,
      compressor: null, filters: null, order: 'C', zarr_format: 2 });
    json(`${base}/${name}/.zattrs`, attrs);
  };
  array('TMP', [rows.length, 1, 2], [rows.length, 1, 2], '<f4',
    { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'], units: 'K' });
  put(`${base}/TMP/0.0.0`, bytes(Float32Array.from(rows.flat())));
  for (const [name, values, attrs] of [
    ['time', rows.map((_, i) => i * 24), { units: `hours since ${year}-01-01`, calendar: 'standard' }],
    ['lat', [33.5], { units: 'degrees_north' }],
    ['lon', [-112.1, -112.0], { units: 'degrees_east' }],
  ]) {
    array(name, [values.length], [values.length], '<f8', attrs);
    put(`${base}/${name}/0`, bytes(Float64Array.from(values)));
  }
}

// A monthly chunk grid makes over-reading outside selected months observable.
for (const [year, offset] of [[2019, 0], [2020, 100]]) {
  const base = `${year}.zarr`;
  const array = (name, shape, chunks, dtype, attrs) => {
    json(`${base}/${name}/.zarray`, { shape, chunks, dtype, fill_value: null,
      compressor: null, filters: null, order: 'C', zarr_format: 2 });
    json(`${base}/${name}/.zattrs`, attrs);
  };
  array('TMP', [12, 1, 2], [1, 1, 2], '<f4',
    { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'], units: 'K' });
  for (let month = 1; month <= 12; month++) {
    const value = offset + month;
    put(`${base}/TMP/${month - 1}.0.0`, bytes(Float32Array.from([value, value * 2])));
  }
  const hours = Array.from({ length: 12 }, (_, i) =>
    (Date.parse(`${year}-${String(i + 1).padStart(2, '0')}-01T00:00:00Z`)
      - Date.parse(`${year}-01-01T00:00:00Z`)) / 3600000);
  for (const [name, values, attrs] of [
    ['time', hours, { units: `hours since ${year}-01-01`, calendar: 'standard' }],
    ['lat', [33.5], { units: 'degrees_north' }],
    ['lon', [-112.1, -112.0], { units: 'degrees_east' }],
  ]) {
    array(name, [values.length], [values.length], '<f8', attrs);
    put(`${base}/${name}/0`, bytes(Float64Array.from(values)));
  }
}

const fetchImpl = async (url) => {
  const body = objects.get(String(url));
  return body === undefined ? new Response(null, { status: 404 })
    : new Response(body, { status: 200 });
};
const probe = await zarrPrefix.probe(urls[0], { fetchImpl });
const base = { family: 'aorc', variable: 'TMP', bbox: [-112.2, 33.4, -111.9, 33.6],
  time: { start: '2015-01-01', end: '2016-01-03' }, urls, fetchImpl,
  reduce: { op: 'mean', over: ['time'] } };

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ${name} ... OK`);
}

console.log('yearly Zarr stores (offline)\n');

await test('monthly cell counters merge exactly across yearly stores', async () => {
  const r = await zarrPrefix.reduce(probe, { ...base, monthly: { window: base.time } });
  assert(r.monthly, 'merged monthly counters were lost');
  assert.deepEqual(mapFromMonthly(r.monthly, { kind: 'difference',
    first: [201501, 201501], second: [201601, 201601] }).values, [25, 12.5]);
  const first = await zarrPrefix.reduce(probe, { ...base, urls: [urls[0]],
    time: { start: '2015-01-01', end: '2015-01-02' } });
  const secondProbe = await zarrPrefix.probe(urls[1], { fetchImpl });
  const second = await zarrPrefix.reduce(secondProbe, { ...base, urls: [urls[1]],
    time: { start: '2016-01-01', end: '2016-01-03' } });
  assert.deepEqual(Array.from(first.values).map((v, i) => second.values[i] - v),
    [25, 12.5], 'stored difference differs from two fresh maps');
});

await test('mean uses all five values per cell and prices both stores', async () => {
  const result = await zarrPrefix.reduce(probe, base);
  assert.deepEqual(Array.from(result.values), [30, 15]);
  const old = process.env.HYDROINQUIRE_COST_SAMPLE;
  process.env.HYDROINQUIRE_COST_SAMPLE = '0';
  try {
    const cost = await zarrPrefix.costOf(probe, base);
    assert.deepEqual(cost.perStore.map((part) => part.store), urls);
    assert.equal(cost.stores, 2);
    assert.equal(cost.stats.valuesNeeded, 10);
    assert.equal(cost.stats.chunksTouched, 2);
    assert.equal(result.stats.valuesNeeded, cost.stats.valuesNeeded);
    assert.equal(result.stats.chunksTouched, cost.stats.chunksTouched);
  } finally {
    if (old === undefined) delete process.env.HYDROINQUIRE_COST_SAMPLE;
    else process.env.HYDROINQUIRE_COST_SAMPLE = old;
  }
});

await test('an unavailable later year cannot return the first year as a full answer', async () => {
  await assert.rejects(zarrPrefix.reduce(probe, { ...base,
    urls: [urls[0], `${root}/2017.zarr`],
    time: { start: '2015-01-01', end: '2017-01-03' } }),
  /2017.*could not be read/i);
});

await test('min and max include values in the second store', async () => {
  for (const [op, expected] of [['min', [10, 5]], ['max', [50, 25]]]) {
    const result = await zarrPrefix.reduce(probe, { ...base, reduce: { op, over: ['time'] } });
    assert.deepEqual(Array.from(result.values), expected);
  }
});

await test('sum, count, std and percentile finish after both stores', async () => {
  const cases = [
    [{ op: 'sum', over: ['time'] }, [150, 75]],
    [{ op: 'count', over: ['time'] }, [5, 5]],
    [{ op: 'percentile', q: 50, over: ['time'] }, [30, 15]],
  ];
  for (const [reduce, expected] of cases) {
    const result = await zarrPrefix.reduce(probe, { ...base, reduce });
    assert.deepEqual(Array.from(result.values), expected, reduce.op);
  }
  const std = await zarrPrefix.reduce(probe, { ...base,
    reduce: { op: 'std', over: ['time'] } });
  assert.ok(Math.abs(std.values[0] - Math.sqrt(200)) < 1e-6);
  assert.ok(Math.abs(std.values[1] - Math.sqrt(50)) < 1e-6);
});

await test('whole-area reductions include both stores', async () => {
  for (const [op, want] of [
    ['mean', 22.5], ['sum', 112.5], ['min', 5], ['max', 50],
    ['count', 10], ['percentile', 20],
  ]) {
    const result = await zarrPrefix.reduce(probe, { ...base,
      reduce: { op, q: 50, over: ['time', 'lat', 'lon'] } });
    assert.equal(result.values[0], want, op);
  }
  const std = await zarrPrefix.reduce(probe, { ...base,
    reduce: { op: 'std', over: ['time', 'lat', 'lon'] } });
  assert.ok(Math.abs(std.values[0] - Math.sqrt(181.25)) < 1e-6);
  const trend = await zarrPrefix.reduce(probe, { ...base,
    reduce: { op: 'trend', over: ['time', 'lat', 'lon'] } });
  assert.ok(Math.abs(trend.values[0] - 18.779217034972045) < 1e-5);
});

await test('collected cell values cover both stores', async () => {
  const result = await zarrPrefix.reduce(probe, { ...base, collect: true });
  assert.equal(result.collected.values.length, 10);
  assert.ok(Array.from(result.collected.values).includes(50));
  assert.ok(Array.from(result.collected.values).includes(25));
});

await test('daily resample and event cell-days span both yearly stores', async () => {
  const q = { ...base, resample: { every: 'day', op: 'max' },
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] } };
  const daily = await zarrPrefix.reduce(probe, q);
  assert.deepEqual(daily.series.values, [10, 20, 30, 40, 50]);
  assert.equal(daily.series.starts.length, 5);
  const event = await zarrPrefix.reduce(probe, { ...q, event: true,
    reduce: { op: 'max', over: ['time'] } });
  assert.deepEqual(Array.from(event.cellDays), [10, 5, 20, 10, 30, 15, 40, 20, 50, 25]);
  assert.equal(event.days.length, 5);
});

await test('event cell-day ceiling applies to the combined years', async () => {
  const old = process.env.HYDROINQUIRE_MAX_CELL_DAYS;
  process.env.HYDROINQUIRE_MAX_CELL_DAYS = '8';
  try {
    await assert.rejects(zarrPrefix.reduce(probe, { ...base, event: true,
      resample: { every: 'day', op: 'max' },
      reduce: { op: 'max', over: ['time'] } }), /cell-day cap/);
  } finally {
    if (old === undefined) delete process.env.HYDROINQUIRE_MAX_CELL_DAYS;
    else process.env.HYDROINQUIRE_MAX_CELL_DAYS = old;
  }
});

await test('large event grids concatenate without spreading millions of arguments', async () => {
  const cells = 2000, daysPerStore = 100;
  const segments = [2015, 2016].map((year) => ({
    family: 'aorc', title: 'AORC', urls: [`${root}/${year}.zarr`],
    time: { start: `${year}-01-01`, end: `${year}-04-10` },
  }));
  const result = await runSegments({ effort: 'store', segments, notes: [], gaps: [], clamped: null },
    { reduce: { op: 'max', over: ['time'] },
      resample: { every: 'day', op: 'max' }, event: true }, {
      reduceImpl: async (segment) => {
        const year = Number(segment.time.start.slice(0, 4));
        const dayStarts = Array.from({ length: daysPerStore }, (_, i) =>
          Date.parse(`${year}-01-01T00:00:00Z`) + i * 86400000);
        return { cells, days: dayStarts, cellDays: new Float32Array(cells * daysPerStore).fill(year),
          series: { starts: dayStarts, values: new Array(daysPerStore).fill(year) },
          stats: { valuesNeeded: cells * daysPerStore } };
      },
    });
  assert.equal(result.cellDays.length, 400000);
  assert.equal(result.cellDays[199999], 2015);
  assert.equal(result.cellDays[200000], 2016);
});

await test('per-cell trend fits the concatenated dates', async () => {
  const q = { ...base, reduce: { op: 'trend', over: ['time'] } };
  const coverage = await zarrPrefix.covers(probe, q);
  assert.equal(coverage.ok, true);
  const result = await zarrPrefix.reduce(probe, q);
  // The same five (absolute-time, value) pairs fitted by an independent OLS formula.
  const yearMs = 31556952000;
  const dates = ['2015-01-01', '2015-01-02', '2016-01-01', '2016-01-02', '2016-01-03'];
  const x = dates.map((date) => Date.parse(`${date}T00:00:00Z`) / yearMs);
  const y = [10, 20, 30, 40, 50];
  const mx = x.reduce((a, b) => a + b) / 5;
  const my = y.reduce((a, b) => a + b) / 5;
  const slope = x.reduce((n, t, i) => n + (t - mx) * (y[i] - my), 0)
    / x.reduce((n, t) => n + (t - mx) ** 2, 0);
  assert.ok(Math.abs(result.values[0] - slope) < 1e-6,
    `${result.values[0]} vs ${slope}`);
  assert.ok(Math.abs(result.values[1] - slope / 2) < 1e-6);
});

await test('two summer stores price and read only the sum of two single summers', async () => {
  const summerUrls = [2019, 2020].map((year) => `${root}/${year}.zarr`);
  const q = { ...base, urls: summerUrls, months: [6, 7, 8],
    time: { start: '2019-06-01', end: '2020-08-31' } };
  const old = process.env.HYDROINQUIRE_COST_SAMPLE;
  process.env.HYDROINQUIRE_COST_SAMPLE = '0';
  try {
    const multiProbe = await zarrPrefix.probe(summerUrls[0], { fetchImpl });
    const multiRead = await zarrPrefix.reduce(multiProbe, q);
    const multiCost = await zarrPrefix.costOf(multiProbe, q);
    const singles = await Promise.all(summerUrls.map(async (url, i) => {
      const year = 2019 + i;
      const one = { ...q, urls: [url],
        time: { start: `${year}-06-01`, end: `${year}-08-31` } };
      const oneProbe = await zarrPrefix.probe(url, { fetchImpl });
      return { read: await zarrPrefix.reduce(oneProbe, one),
        cost: await zarrPrefix.costOf(oneProbe, one) };
    }));
    assert.deepEqual(Array.from(multiRead.values), [57, 114]);
    for (const field of ['chunksTouched', 'bytesCompressed']) {
      const readExpected = singles.reduce((n, one) => n + one.read.stats[field], 0);
      const costExpected = singles.reduce((n, one) => n + one.cost.stats[field], 0);
      assert.equal(multiRead.stats[field], readExpected, `read ${field}`);
      assert.equal(multiCost.stats[field], costExpected, `cost ${field}`);
    }
    assert.equal(multiRead.stats.chunksTouched, 6);
    assert.equal(multiCost.stats.chunksTouched, 6);
  } finally {
    if (old === undefined) delete process.env.HYDROINQUIRE_COST_SAMPLE;
    else process.env.HYDROINQUIRE_COST_SAMPLE = old;
  }
});

await test('winter months across two stores read December then January and February', async () => {
  const winterUrls = [2019, 2020].map((year) => `${root}/${year}.zarr`);
  const q = { ...base, urls: winterUrls, months: [12, 1, 2],
    time: { start: '2019-12-01', end: '2020-02-29' } };
  const probe = await zarrPrefix.probe(winterUrls[0], { fetchImpl });
  const result = await zarrPrefix.reduce(probe, q);
  assert.ok(Math.abs(result.values[0] - 71.66666666666667) < 1e-4,
    JSON.stringify(Array.from(result.values)));
  assert.ok(Math.abs(result.values[1] - 143.33333333333334) < 1e-4,
    JSON.stringify(Array.from(result.values)));
  assert.equal(result.stats.chunksTouched, 3);
  assert.equal(result.stats.bytesCompressed, 24);
});

await test('one-store result is byte-for-byte unchanged', async () => {
  const q = { ...base, urls: [urls[0]], time: { start: '2015-01-01', end: '2015-01-02' } };
  const direct = await reduceWithStore(probe.store, q);
  const adapter = await zarrPrefix.reduce(probe, q);
  assert.deepEqual(adapter, direct);
});

console.log(`\n${passed} passed`);
