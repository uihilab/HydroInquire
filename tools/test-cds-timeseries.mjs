#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reduceWithStore } from '../lib/reduce.mjs';
import { runSegments } from '../lib/stitch.mjs';
import { runClimatology } from '../lib/runner.mjs';
import { withDataKeys } from '../lib/data-keys.mjs';
import { openSource } from '../lib/sources/index.mjs';
import { seriesKey } from '../lib/series-store.mjs';
import { useVariant } from '../lib/source-templates.mjs';
import { parseCdsCsv, unzipSingle, fetchCdsSeries, memoryStore,
  cdsTimeseries, CDS_TS_PROCESS } from '../lib/sources/cds-timeseries.mjs';

const root = new URL('./fixtures/cds-timeseries/', import.meta.url);
const csv = await readFile(new URL('point-2019-07-01.csv', root), 'utf8');
const zip = await readFile(new URL('point-2019-07-01.zip', root));
const key = 'SENTINEL-KEY-123';
const parsed = parseCdsCsv(csv);
assert.equal(parsed.times.length, 48);
assert.equal(parsed.times[0], Date.parse('2019-07-01T00:00:00Z') / 1000);
assert.ok(Math.abs(parsed.columns.t2m[0] - 289.18436) < 0.00002);
assert.deepEqual([parsed.lat, parsed.lon, parsed.gaps], [50.75, 4.25, 0]);
assert.equal(unzipSingle(zip).toString(), csv);
assert.throws(() => unzipSingle(Buffer.from('bad')));
assert.throws(() => parseCdsCsv('valid_time,t2m,latitude,longitude\nwrong,abc,50,4'));

const box = [4.249, 50.749, 4.251, 50.751];
const baseQuery = { variable: 't2m', bbox: box,
  time: { start: '2019-07-01', end: '2019-07-02' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
const folded = await reduceWithStore(memoryStore(parsed), baseQuery);
const mean = Array.from(parsed.columns.t2m).reduce((a, b) => a + b) / 48;
assert.ok(Math.abs(folded.values[0] - mean) < 0.0001);
const wind = await reduceWithStore(memoryStore(parsed), { ...baseQuery, variable: 'u10',
  derived: { id: 'WIND', kind: 'hypot', from: ['u10', 'v10'] } });
const expectedWind = parsed.columns.u10.reduce((sum, u, i) =>
  sum + Math.hypot(u, parsed.columns.v10[i]), 0) / 48;
assert.ok(Math.abs(wind.values[0] - expectedWind) < 0.0001);
const humidityCsv = parseCdsCsv('valid_time,t2m,d2m,latitude,longitude\n' +
  '2019-07-01 00:00:00,293.15,283.15,50.75,4.25\n' +
  '2019-07-01 01:00:00,303.15,298.15,50.75,4.25');
const humidity = await reduceWithStore(memoryStore(humidityCsv), { ...baseQuery,
  variable: 't2m', time: { start: '2019-07-01', end: '2019-07-01' },
  derived: { id: 'RH', recipe: 0, from: ['t2m', 'd2m'] } });
const es = t => 611.2 * Math.exp(17.67 * (t - 273.15) / (t - 29.65));
const expectedHumidity = (100 * es(283.15) / es(293.15)
  + 100 * es(298.15) / es(303.15)) / 2;
assert.ok(Math.abs(humidity.values[0] - expectedHumidity) < 1e-4,
  `${humidity.values[0]} against ${expectedHumidity}`);
for (const variable of ['RH', 'HINDEX', 'WCHILL'])
  assert.equal((await cdsTimeseries.covers({}, { variable })).ok, true, variable);
await withDataKeys({ cds: key }, async () => {
  for (const variable of ['RH', 'HINDEX', 'WCHILL', 'SPFH']) {
    const rung = useVariant('era5', { ...baseQuery, variable }, 'cds-point');
    assert.ok(rung, `${variable} must be offered as a CDS point rung`);
  }
});
const daily = await reduceWithStore(memoryStore(parsed), { ...baseQuery,
  resample: { every: 'day', op: 'max' } });
assert.equal(daily.series.values.length, 2);
for (let i = 0; i < 2; i++)
  assert.ok(Math.abs(daily.series.values[i] - Math.max(...parsed.columns.t2m.slice(i * 24, i * 24 + 24))) < 0.0001);

const hours = Array.from({ length: 24 }, (_, i) =>
  `2020-12-31 ${String(i).padStart(2, '0')}:00:00,0.001,50.75,4.25`);
const rain = parseCdsCsv('valid_time,tp,latitude,longitude\n' + hours.join('\n'));
const rainResult = await reduceWithStore(memoryStore(rain), { ...baseQuery, variable: 'tp',
  time: { start: '2020-12-31', end: '2020-12-31' },
  resample: { every: 'day', op: 'sum' } });
assert.equal(rainResult.units, 'm');
assert.ok(Math.abs(rainResult.series.values[0] * 1000 - 24) < 0.001);
const gapCsv = 'valid_time,t2m,latitude,longitude\n' +
  '2020-12-31 00:00:00,10,50.75,4.25\n' +
  '2020-12-31 01:00:00,,50.75,4.25\n' +
  '2020-12-31 03:00:00,20,50.75,4.25';
const gap = parseCdsCsv(gapCsv);
assert.equal(gap.gaps, 2);
const gapResult = await reduceWithStore(memoryStore(gap), { ...baseQuery,
  time: { start: '2020-12-31', end: '2020-12-31' } });
assert.equal(gapResult.values[0], 15);
const rawGap = await reduceWithStore(memoryStore(gap), { ...baseQuery,
  time: { start: '2020-12-31', end: '2020-12-31' }, raw: true });
const segment = { family: 'era5', title: 'ERA5 point time series (CDS)',
  variable: 'TMP', time: { start: '2020-12-31', end: '2020-12-31' },
  urls: [CDS_TS_PROCESS], rung: { title: 'ERA5 point time series (CDS)',
    url: CDS_TS_PROCESS, coverage: { start: '1940-01-01', end: '2026-09-01' } } };
const stitched = await runSegments({ effort: 'scientist', segments: [segment],
  gaps: [], clamped: null, notes: [] }, { ...baseQuery, variable: 'TMP' }, {
  reduceImpl: async () => ({ ...rawGap, gaps: gap.gaps,
    stats: { ...rawGap.stats, bytesDownloaded: zip.length } }),
});
assert.equal(stitched.missingHours, 2);
assert.equal(stitched.stats.bytesDownloaded, zip.length);

const cache = mkdtempSync(join(tmpdir(), 'hydroinquire-cds-'));
const oldCache = process.env.HYDROINQUIRE_CACHE_DIR;
process.env.HYDROINQUIRE_CACHE_DIR = cache;
try {
  const q = { ...baseQuery, source: CDS_TS_PROCESS, variable: 'TMP',
    time: { start: '2020-12-31', end: '2020-12-31' },
    resample: { every: 'day', op: 'mean' },
    variant: { id: 'cds-point', title: 'ERA5 point time series (CDS)',
      keyed: 'cds', of: 'era5' } };
  const r = await runClimatology(q, { readImpl: async () => ({
    ...await reduceWithStore(memoryStore(gap), { ...q, variable: 't2m' }), gaps: gap.gaps,
  }) });
  assert.equal(r.missingHours, 2);
  const rainQuery = { ...q, variable: 'APCP', resample: { every: 'day', op: 'sum' } };
  const total = await runClimatology(rainQuery, { readImpl: async () =>
    reduceWithStore(memoryStore(rain), { ...rainQuery, variable: 'tp' }) });
  assert.equal(total.units, 'mm');
  assert.ok(Math.abs(total.series.values[0] - 24) < 0.001);
} finally {
  if (oldCache === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
  else process.env.HYDROINQUIRE_CACHE_DIR = oldCache;
  rmSync(cache, { recursive: true, force: true });
}
const acrossYear = parseCdsCsv('valid_time,t2m,latitude,longitude\n' +
  '2020-12-31 23:00:00,10,50.75,4.25\n' +
  '2021-01-01 00:00:00,20,50.75,4.25');
assert.deepEqual(Array.from(acrossYear.times), [
  Date.parse('2020-12-31T23:00:00Z') / 1000,
  Date.parse('2021-01-01T00:00:00Z') / 1000,
]);

const keyed = { ...baseQuery, source: CDS_TS_PROCESS, variant: { keyed: 'cds' } };
assert.notEqual(seriesKey(keyed), seriesKey({ ...baseQuery, source: 'https://example.com/arco' }));
assert.equal(cdsTimeseries.match(CDS_TS_PROCESS), true);
assert.equal(cdsTimeseries.match('https://example.com/other'), false);
assert.equal((await openSource(CDS_TS_PROCESS)).adapter.id, 'cds-timeseries');
const adapterQuery = { ...baseQuery, variable: 'TMP', source: CDS_TS_PROCESS,
  variant: { id: 'cds-point', keyed: 'cds', cell: [50.75, 4.25] } };
await assert.rejects(cdsTimeseries.reduce({}, adapterQuery), /needs a CDS key/);
const nativeFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('unexpected fetch'); };
try {
  await withDataKeys({ cds: key }, async () => {
    await assert.rejects(cdsTimeseries.reduce({}, { ...adapterQuery,
      bbox: [-0.76, 51.212, 0.814, 51.812] }), /single place/);
  });
} finally { globalThis.fetch = nativeFetch; }
let adapterSubmit;
globalThis.fetch = async (url, init = {}) => {
  if (url.endsWith('/execution')) {
    adapterSubmit = JSON.parse(init.body);
    return new Response(JSON.stringify({ status: 'successful',
      links: [{ rel: 'monitor', href: 'https://fake.invalid/jobs/1' }] }), { status: 201 });
  }
  if (url.endsWith('/jobs/1/results')) return new Response(JSON.stringify({
    asset: { value: { type: 'application/zip', href: 'https://fake.invalid/asset' } },
  }));
  if (url.endsWith('/asset')) return new Response(zip);
  throw new Error('unexpected adapter URL');
};
try {
  const result = await withDataKeys({ cds: key }, () => cdsTimeseries.reduce({}, adapterQuery));
  assert.ok(Math.abs(result.values[0] - mean) < 0.0001);
  assert.equal(result.source, 'ERA5 point time series (CDS)');
  assert.deepEqual(result.cell, [50.75, 4.25]);
  assert.equal(result.stats.requests, 1);
  assert.equal(result.stats.chunksTouched, 0);
  assert.equal(result.stats.bytesDownloaded, zip.length);
  assert.deepEqual(adapterSubmit.inputs.variable, ['2m_temperature']);
  assert.deepEqual(adapterSubmit.inputs.location, { longitude: 4.25, latitude: 50.75 });
  const brussels = await withDataKeys({ cds: key }, () => cdsTimeseries.reduce({}, {
    ...adapterQuery, bbox: [4.349, 50.859, 4.351, 50.861],
    geometry: { type: 'Polygon', coordinates: [[
      [4.349, 50.859], [4.351, 50.859], [4.351, 50.861],
      [4.349, 50.861], [4.349, 50.859],
    ]] },
  }));
  assert.ok(Math.abs(brussels.values[0] - mean) < 0.0001,
    'the point service cell must fold for a box away from its centre');
} finally { globalThis.fetch = nativeFetch; }

const dailyCsv = (start, end) => {
  const rows = ['valid_time,t2m,latitude,longitude'];
  for (let at = Date.parse(`${start}T00:00:00Z`);
    at <= Date.parse(`${end}T00:00:00Z`); at += 86400000)
    rows.push(`${new Date(at).toISOString().slice(0, 10)} 00:00:00,10,50.75,4.25`);
  return rows.join('\n');
};
let submits = 0, submittedDates;
globalThis.fetch = async (url, init = {}) => {
  if (url.endsWith('/execution')) {
    submits++;
    submittedDates = JSON.parse(init.body).inputs.date;
    return new Response(JSON.stringify({ status: 'successful',
      links: [{ rel: 'monitor', href: 'https://fake.invalid/jobs/series' }] }), { status: 201 });
  }
  if (url.endsWith('/jobs/series/results')) return new Response(JSON.stringify({
    asset: { value: { type: 'text/csv', href: 'https://fake.invalid/series.csv' } },
  }));
  if (url.endsWith('/series.csv')) return new Response(dailyCsv(...submittedDates));
  throw new Error('unexpected series URL');
};
const seriesCache = mkdtempSync(join(tmpdir(), 'hydroinquire-cds-series-'));
const priorCache = process.env.HYDROINQUIRE_CACHE_DIR;
process.env.HYDROINQUIRE_CACHE_DIR = seriesCache;
try {
  const climateQuery = { ...adapterQuery, bbox: [4.349, 50.859, 4.351, 50.861],
    time: { start: '2019-01-01', end: '2021-12-31' },
    resample: { every: 'day', op: 'mean' },
    variant: { ...adapterQuery.variant, title: 'ERA5 point time series (CDS)',
      coverage: { start: '1940-01-01', end: '2026-09-01' }, of: 'era5' } };
  await withDataKeys({ cds: key }, async () => {
    const result = await runClimatology(climateQuery);
    assert.equal(result.series.values.length, 1096);
    assert.equal(submits, 1, 'three-year climatology must submit one CDS job');
    assert.deepEqual(submittedDates, ['2019-01-01', '2021-12-31']);
  });
  const months = Array.from({ length: 12 }, (_, i) => ({
    start: `2019-${String(i + 1).padStart(2, '0')}-01`,
    end: new Date(Date.UTC(2019, i + 1, 0)).toISOString().slice(0, 10),
  }));
  const breakdown = { ...climateQuery, time: months[0],
    resample: undefined, cdsWindow: { start: months[0].start, end: months.at(-1).end } };
  submits = 0;
  await withDataKeys({ cds: key }, async () => {
    for (const time of months) {
      const segment = { family: 'era5', title: 'ERA5 point time series (CDS)',
        variable: 'TMP', time, urls: [CDS_TS_PROCESS],
        rung: { title: 'ERA5 point time series (CDS)', url: CDS_TS_PROCESS,
          coverage: breakdown.variant.coverage } };
      const result = await runSegments({ effort: 'scientist', segments: [segment],
        gaps: [], clamped: null, notes: [] }, breakdown);
      assert.ok(Number.isFinite(result.values[0]));
    }
    assert.equal(submits, 1, 'twelve monthly reads must submit one CDS job');
    assert.deepEqual(submittedDates, ['2019-01-01', '2019-12-31']);
  });
  await withDataKeys({ cds: key }, () => cdsTimeseries.reduce({}, {
    ...breakdown, time: months[0],
  }));
  assert.equal(submits, 2, 'a second request must download its own series');
} finally {
  globalThis.fetch = nativeFetch;
  if (priorCache === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
  else process.env.HYDROINQUIRE_CACHE_DIR = priorCache;
  rmSync(seriesCache, { recursive: true, force: true });
}

async function fake(mode, fn) {
  let calls = 0, submit, token;
  const server = createServer(async (req, res) => {
    calls++;
    token = req.headers['private-token'] ?? token;
    const url = `http://127.0.0.1:${server.address().port}`;
    if (req.url.endsWith('/execution')) {
      submit = JSON.parse(await new Promise((resolve) => {
        let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => resolve(body));
      }));
      res.statusCode = mode === 'licence' ? 403 : mode === 'unauthorized' ? 401 : 201;
      return res.end(JSON.stringify(mode === 'licence'
        ? { title: 'Licence not accepted', message_id: 'licence' }
        : { status: 'accepted', links: [{ rel: 'monitor', href: `${url}/jobs/1` }] }));
    }
    if (req.url === '/jobs/1') {
      const status = mode === 'failed' ? 'failed' : mode === 'timeout' || mode === 'cancel'
        ? 'running' : calls < 4 ? 'accepted' : calls < 5 ? 'running' : 'successful';
      return res.end(JSON.stringify({ status, title: 'job failed' }));
    }
    if (req.url === '/jobs/1/results')
      return res.end(JSON.stringify({ asset: { value: { type: 'application/zip', href: `${url}/asset` } } }));
    if (req.url === '/asset') { res.setHeader('content-type', 'application/zip'); return res.end(zip); }
    res.statusCode = 404; res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await fn({ base: `http://127.0.0.1:${server.address().port}`, calls: () => calls,
    submit: () => submit, token: () => token }); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

const request = { variables: ['2m_temperature'], start: '2019-07-01',
  end: '2019-07-02', lon: 4.35, lat: 50.86 };
/* The sandbox may reject even a port-0 listener. This transport double runs
   the same protocol assertions without opening a socket; the HTTP fake below
   remains the runner's end-to-end check. */
const fakeBase = 'https://fake.invalid/api';
const reply = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});
let phase = 0, downloadedWithoutKey = false;
const statuses = [];
const fakeFetch = async (url, init = {}) => {
  if (url.endsWith('/execution')) {
    assert.equal(init.headers['PRIVATE-TOKEN'], key);
    assert.deepEqual(JSON.parse(init.body).inputs.date, ['2019-07-01', '2019-07-02']);
    return reply({ status: 'accepted', links: [{ rel: 'monitor', href: `${fakeBase}/jobs/1` }] }, 201);
  }
  if (url.endsWith('/jobs/1')) return reply({ status: ['accepted', 'running', 'successful'][phase++] });
  if (url.endsWith('/jobs/1/results')) return reply({ asset: { value: {
    type: 'application/zip', href: `${fakeBase}/asset` } } });
  if (url.endsWith('/asset')) {
    downloadedWithoutKey = !init.headers?.['PRIVATE-TOKEN'];
    return new Response(zip, { status: 200 });
  }
  throw new Error('unexpected fake URL');
};
const fetched = await fetchCdsSeries(request, { base: fakeBase, key,
  fetchImpl: fakeFetch, pollMs: 1, onStatus: (status) => statuses.push(status) });
assert.equal(fetched.times.length, 48);
assert.equal(fetched.bytesDownloaded, zip.length);
assert.ok(downloadedWithoutKey);
assert.ok(statuses.includes('queued at CDS') && statuses.includes('running') && statuses.includes('downloading'));
const edgeCsv = 'valid_time,t2m,latitude,longitude\n' +
  Array.from({ length: 22 }, (_, i) =>
    `2020-12-31 ${String(i + 1).padStart(2, '0')}:00:00,10,50.75,4.25`).join('\n');
const edgeFetch = async (url) => {
  if (url.endsWith('/execution')) return reply({ status: 'successful',
    links: [{ rel: 'monitor', href: `${fakeBase}/jobs/edge` }] }, 201);
  if (url.endsWith('/jobs/edge/results')) return reply({ asset: { value: {
    type: 'text/csv', href: `${fakeBase}/edge.csv` } } });
  if (url.endsWith('/edge.csv')) return new Response(edgeCsv);
  throw new Error('unexpected edge URL');
};
const edgeSeries = await fetchCdsSeries({ ...request, start: '2020-12-31', end: '2020-12-31' },
  { base: fakeBase, key, fetchImpl: edgeFetch });
assert.equal(edgeSeries.gaps, 2);
const crossCsv = 'valid_time,t2m,latitude,longitude\n' +
  Array.from({ length: 48 }, (_, i) =>
    `${new Date(Date.UTC(2020, 11, 31) + i * 3600000).toISOString().slice(0, 19).replace('T', ' ')},10,50.75,4.25`).join('\n');
let crossDates;
const crossFetch = async (url, init = {}) => {
  if (url.endsWith('/execution')) {
    crossDates = JSON.parse(init.body).inputs.date;
    return reply({ status: 'successful',
      links: [{ rel: 'monitor', href: `${fakeBase}/jobs/cross` }] }, 201);
  }
  if (url.endsWith('/jobs/cross/results')) return reply({ asset: { value: {
    type: 'text/csv', href: `${fakeBase}/cross.csv` } } });
  if (url.endsWith('/cross.csv')) return new Response(crossCsv);
  throw new Error('unexpected cross-year URL');
};
const crossSeries = await fetchCdsSeries({ ...request,
  start: '2020-12-31', end: '2021-01-01' }, { base: fakeBase, key, fetchImpl: crossFetch });
assert.deepEqual(crossDates, ['2020-12-31', '2021-01-01']);
assert.equal(crossSeries.times.length, 48);
assert.equal(crossSeries.gaps, 0);
assert.equal(crossSeries.times.at(-1), Date.parse('2021-01-01T23:00:00Z') / 1000);
for (const [status, body, message] of [
  [401, {}, 'CDS rejected your key'],
  [403, { title: 'Licence not accepted', message_id: 'licence' }, 'Accept the ERA5 licence'],
]) {
  await assert.rejects(fetchCdsSeries(request, { base: fakeBase, key,
    fetchImpl: async () => reply(body, status) }),
  (error) => error.message.includes(message) && !error.message.includes(key));
}
await assert.rejects(fetchCdsSeries(request, { base: fakeBase, key, pollMs: 1,
  fetchImpl: async (url) => url.endsWith('/execution')
    ? reply({ status: 'accepted', links: [{ rel: 'monitor', href: `${fakeBase}/jobs/1` }] }, 201)
    : reply({ status: 'failed', title: `job failed ${key}` }) }),
(error) => error.message.includes('CDS could not run the request') && !error.message.includes(key));
const encodedKey = `${key}+/=`;
await assert.rejects(fetchCdsSeries(request, { base: fakeBase, key: encodedKey, pollMs: 1,
  fetchImpl: async (url) => url.endsWith('/execution')
    ? reply({ status: 'accepted', links: [{ rel: 'monitor', href: `${fakeBase}/jobs/1` }] }, 201)
    : reply({ status: 'failed', title: `job failed ${encodeURIComponent(encodedKey)}` }) }),
(error) => !error.message.includes(encodedKey) &&
  !error.message.includes(encodeURIComponent(encodedKey)));
await assert.rejects(fetchCdsSeries(request, { base: fakeBase, key, timeoutMs: 0,
  fetchImpl: async () => reply({ status: 'accepted', links: [{ rel: 'monitor', href: `${fakeBase}/jobs/1` }] }, 201) }),
/CDS did not finish in time/);
const abort = new AbortController();
let arrivedAfterAbort = 0;
const cancelled = fetchCdsSeries(request, { base: fakeBase, key, pollMs: 10,
  signal: abort.signal, fetchImpl: async (url, init) => {
    if (url.endsWith('/execution')) return reply({ status: 'accepted',
      links: [{ rel: 'monitor', href: `${fakeBase}/jobs/1` }] }, 201);
    setTimeout(() => { arrivedAfterAbort++; }, 20);
    return new Promise((_, reject) => init.signal.addEventListener('abort',
      () => reject(new Error('aborted')), { once: true }));
  } });
setTimeout(() => abort.abort(), 15);
await assert.rejects(cancelled, /cancelled/);
await new Promise((resolve) => setTimeout(resolve, 30));
const settledCalls = arrivedAfterAbort;
assert.equal(settledCalls, 1, 'the in-flight poll must land after cancellation');
await new Promise((resolve) => setTimeout(resolve, 50));
assert.equal(arrivedAfterAbort, settledCalls);

if (process.env.HYDROINQUIRE_NO_LOCALHOST === '1') {
  console.log('CDS fake-server checks SKIP (localhost is unavailable)');
} else {
const lines = [];
const oldLog = console.log, oldError = console.error, oldWrite = process.stderr.write;
console.log = (...args) => { lines.push(args.join(' ')); };
console.error = (...args) => { lines.push(args.join(' ')); };
process.stderr.write = function (value) { lines.push(String(value)); return true; };
try {
await fake('ok', async ({ base, calls, submit, token }) => {
  const seen = [];
  const result = await fetchCdsSeries(request, { base, key, pollMs: 1,
    onStatus: (status) => seen.push(status) });
  assert.equal(result.times.length, 48);
  assert.ok(calls() >= 6);
  assert.equal(token(), key);
  assert.deepEqual(submit().inputs.date, ['2019-07-01', '2019-07-02']);
  assert.equal(submit().inputs.data_format, 'csv');
  assert.ok(result.bytesDownloaded > 0);
  assert.ok(seen.includes('queued at CDS') && seen.includes('running') && seen.includes('downloading'));
});
for (const [mode, message] of [['unauthorized', 'CDS rejected your key'],
  ['licence', 'Accept the ERA5 licence'], ['failed', 'CDS could not run the request'],
  ['timeout', 'CDS did not finish in time']]) {
  await fake(mode, async ({ base }) => {
    await assert.rejects(fetchCdsSeries(request, { base, key, pollMs: 1, timeoutMs: 10 }),
      (error) => error.message.includes(message) && !error.message.includes(key));
  });
}
await fake('cancel', async ({ base, calls }) => {
  const controller = new AbortController();
  const work = fetchCdsSeries(request, { base, key, pollMs: 5, signal: controller.signal });
  setTimeout(() => controller.abort(), 15);
  await assert.rejects(work, /cancelled/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const before = calls();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls(), before);
});
} finally {
  console.log = oldLog; console.error = oldError; process.stderr.write = oldWrite;
}
assert.ok(!lines.join('\n').includes(key), 'key appeared in a log line');

process.env.PORT = '0';
process.env.HYDROINQUIRE_NO_WARMUP = '1';
/* The server clears every kept reading under its cache at start-up, so it
   must never boot on the real cache/ -- a live server on the same checkout
   would lose its conversations' readings mid-question. */
process.env.HYDROINQUIRE_CACHE_DIR = mkdtempSync(join(tmpdir(), 'hydroinquire-cds-server-'));
const { server: app } = await import('../server.mjs');
if (!app.listening) await new Promise((resolve) => app.once('listening', resolve));
const routeFetch = globalThis.fetch;
let routeSubmits = 0, routeDates;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith('http://127.0.0.1:')) return routeFetch(url, init);
  if (url.endsWith('/execution')) {
    routeSubmits++;
    routeDates = JSON.parse(init.body).inputs.date;
    return reply({ status: 'successful',
      links: [{ rel: 'monitor', href: 'https://fake.invalid/jobs/route' }] }, 201);
  }
  if (url.endsWith('/jobs/route/results')) return reply({ asset: { value: {
    type: 'text/csv', href: 'https://fake.invalid/route.csv' } } });
  if (url.endsWith('/route.csv')) return new Response(dailyCsv(...routeDates));
  throw new Error('unexpected route URL');
};
try {
  const windows = Array.from({ length: 12 }, (_, i) => ({
    label: String(i + 1), start: `2019-${String(i + 1).padStart(2, '0')}-01`,
    end: new Date(Date.UTC(2019, i + 1, 0)).toISOString().slice(0, 10),
  }));
  const query = await withDataKeys({ cds: key }, () => useVariant('era5', {
    ...baseQuery, variable: 'TMP', bbox: [4.349, 50.859, 4.351, 50.861],
    time: { start: windows[0].start, end: windows[0].end }, windows,
  }, 'cds-point'));
  const response = await routeFetch(`http://127.0.0.1:${app.address().port}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json',
      'x-hydroinquire-data-keys': encodeURIComponent(JSON.stringify({ cds: key })) },
    body: JSON.stringify({ query, confirmed: true, effort: 'scientist' }),
  });
  const result = await response.json();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.series.length, 12);
  assert.ok(result.series.every((entry) => Number.isFinite(entry.value)));
  assert.equal(routeSubmits, 1, 'a twelve-month /api/run breakdown must submit one CDS job');
  assert.deepEqual(routeDates, ['2019-01-01', '2019-12-31']);
} finally {
  globalThis.fetch = routeFetch;
  await new Promise((resolve) => app.close(resolve));
}
}
console.log('CDS time series OK');
