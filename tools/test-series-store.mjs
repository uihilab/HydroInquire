#!/usr/bin/env node
// tools/test-series-store.mjs - the derived series kept on disk.
//
// This is the only thing this project writes, and what it writes is a derived
// series -- one number per day -- not a copy of an archive. These tests stay
// deliberately small and local, because the moment this file starts holding
// source bytes it has become a slow mirror of NOAA with a staleness problem.

import '../lib/env.mjs';
import { rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seriesKey, loadSeries, saveSeries, missingDays } from '../lib/series-store.mjs';
import { runClimatology } from '../lib/runner.mjs';
import * as runner from '../lib/runner.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

const DIR = 'tools/.tmp-series';
process.env.HYDROINQUIRE_CACHE_DIR = DIR;
rmSync(DIR, { recursive: true, force: true });

const day = (iso) => Date.parse(`${iso}T00:00:00Z`);
const Q = {
  source: 'era5', variable: 'TMP', bbox: [2.2, 48.8, 2.4, 48.9],
  resample: { every: 'day', op: 'max' },
};

console.log('series store tests\n');

console.log('[naming]');

await test('the key ignores the window, so halves extend one series', () => {
  /* The whole point of being able to run half now and half later: two halves
     of one question must find the same file. */
  const a = seriesKey({ ...Q, time: { start: '1991-01-01', end: '2005-12-31' } });
  const b = seriesKey({ ...Q, time: { start: '2006-01-01', end: '2020-12-31' } });
  assert(a === b, 'two halves of one question must share a key');
});

await test('the key changes when the question does', () => {
  const a = seriesKey(Q);
  assert(a !== seriesKey({ ...Q, variable: 'APCP' }), 'variable must count');
  assert(a !== seriesKey({ ...Q, source: 'nam' }), 'source must count');
  assert(a !== seriesKey({ ...Q, bbox: [0, 0, 1, 1] }), 'region must count');
  assert(a !== seriesKey({ ...Q, resample: { every: 'day', op: 'mean' } }),
    'the resample op must count -- a daily mean is not a daily max');
});

await test('a key is a filename, not a path', () => {
  const k = seriesKey(Q);
  assert(/^[0-9a-f]{16}$/.test(k), `key "${k}" must be plain hex`);
});

await test('a wind speed series cannot be read as a component series', () => {
  /* seriesKey already keys on query.variable, and WIND is a different
     variable from UGRD -- so this should pass unchanged. It is written down
     because the consequence of it ever stopping being true is silent: a
     cached UGRD series answered as a wind speed, with no read to notice. */
  const base = { source: 'era5', variable: 'UGRD', level: '10 m above ground',
    bbox: [-90.14, 29.87, -89.63, 30.2],
    resample: { every: 'day', op: 'mean' } };
  const u = seriesKey(base);
  const wind = seriesKey({ ...base, variable: 'WIND' });
  const v = seriesKey({ ...base, variable: 'VGRD' });
  assert(u !== wind, 'a component and the magnitude must not share a key');
  assert(v !== wind, 'the other component must not either');
  assert(u !== v, 'and the two components must differ from each other');
});

await test('a derived read has its own key and stored keys remain stable', () => {
  const base = { source: 'aorc', variable: 'TMP', bbox: [-94, 41, -93, 42],
    time: { start: '2015-07-01', end: '2015-07-02' } };
  assert(seriesKey(base) === '676b51e16d3306b4', 'stored series key changed');
  const rh = { ...base, derived: { id: 'RH', recipe: 1,
    from: ['TMP_2maboveground', 'SPFH_2maboveground', 'PRES_surface'] } };
  assert(seriesKey(rh) !== seriesKey(base), 'RH must not reuse the TMP series');
  assert(seriesKey({ ...rh, derived: { ...rh.derived, from: ['other'] } }) !== seriesKey(rh),
    'the stored inputs must identify the series');
});

console.log('\n[round trip]');

await test('nothing saved reads back as nothing', () => {
  assert(loadSeries('nope-not-here') === null, 'a missing series is null');
});

await test('what is saved is what is read', () => {
  const k = seriesKey(Q);
  saveSeries(k, Q, new Map([[day('2022-06-01'), 300.5], [day('2022-06-02'), 301.25]]));
  const got = loadSeries(k);
  assert(got !== null, 'nothing read back');
  assert(got.buckets.size === 2, `${got.buckets.size} days`);
  assert(got.buckets.get(day('2022-06-01')) === 300.5, 'value round-trip');
  assert(got.query.variable === 'TMP', 'the query that made it travels with it');
});

await test('a second save adds days rather than replacing them', () => {
  const k = seriesKey(Q);
  const have = loadSeries(k).buckets;
  have.set(day('2022-06-03'), 299);
  saveSeries(k, Q, have);
  assert(loadSeries(k).buckets.size === 3, 'the earlier days must survive');
});

await test('days are written in order, so the file reads as a series', () => {
  const k = seriesKey({ ...Q, variable: 'ORDER' });
  saveSeries(k, Q, new Map([
    [day('2022-06-03'), 3], [day('2022-06-01'), 1], [day('2022-06-02'), 2],
  ]));
  const got = [...loadSeries(k).buckets.keys()];
  for (let i = 1; i < got.length; i++)
    assert(got[i] > got[i - 1], 'days must come back in time order');
});

await test('one series is one file, not one file per day', () => {
  /* A directory of 10,957 files for thirty years would be a cache by another
     name and slow to open. */
  const n = readdirSync(DIR).length;
  assert(n === 2, `${n} files for two series`);
});

console.log('\n[the binary container]');

await test('a saved series is binary, not JSON', () => {
  const k = seriesKey({ ...Q, variable: 'BIN' });
  saveSeries(k, Q, new Map([[day('2022-06-01'), 1.5], [day('2022-06-02'), 2.5]]));
  const f = readdirSync(DIR).find((n) => n.startsWith(k));
  assert(f && f.endsWith('.hcs'), `wrote ${f}`);
  const buf = readFileSync(join(DIR, f));
  assert(buf.subarray(0, 4).toString() === 'HCS2', 'magic');
});

await test('a value is bit-identical after a round trip', () => {
  /* Float32 was tried here and reverted: it returns 6.010000228881836 for 6.01,
     which makes a resumed read differ from an unbroken one. */
  const k = seriesKey({ ...Q, variable: 'EXACT' });
  saveSeries(k, Q, new Map([[day('2022-06-01'), 6.01], [day('2022-06-02'), 284.256789]]));
  const got = loadSeries(k).buckets;
  assert(got.get(day('2022-06-01')) === 6.01, `got ${got.get(day('2022-06-01'))}`);
  assert(got.get(day('2022-06-02')) === 284.256789, `got ${got.get(day('2022-06-02'))}`);
});

await test('values survive the round trip', () => {
  const k = seriesKey({ ...Q, variable: 'ROUND' });
  const vals = new Map([
    [day('2022-06-01'), 284.25], [day('2022-06-02'), -3.5], [day('2022-06-03'), 0],
  ]);
  saveSeries(k, Q, vals);
  const got = loadSeries(k).buckets;
  for (const [d, v] of vals)
    assert(Math.abs(got.get(d) - v) < 1e-3, `${d}: ${got.get(d)} != ${v}`);
});

await test('a day not held stays absent, it does not become zero', () => {
  /* missingDays asks buckets.has(d). A hole read back as 0 would be reported as
     data and never re-read -- a permanently wrong climatology. */
  const k = seriesKey({ ...Q, variable: 'HOLE' });
  saveSeries(k, Q, new Map([[day('2022-06-01'), 1], [day('2022-06-03'), 3]]));
  const got = loadSeries(k).buckets;
  assert(got.has(day('2022-06-01')) && got.has(day('2022-06-03')), 'held days');
  assert(!got.has(day('2022-06-02')), 'the hole must not read back as a value');
  const gaps = missingDays(got, { start: '2022-06-01', end: '2022-06-03' });
  assert(gaps.length === 1 && gaps[0].start === '2022-06-02', JSON.stringify(gaps));
});

await test('the query is stored beside the series', () => {
  const k = seriesKey({ ...Q, variable: 'QUERY' });
  saveSeries(k, Q, new Map([[day('2022-06-01'), 1]]));
  assert(loadSeries(k).query.variable === Q.variable, 'the query must come back');
});

await test('a wide, thin series does not pay for the days it does not hold', () => {
  /* Two days thirty years apart: dense would be 10,958 slots for 2 values, so
     the sparse layout has to win. */
  const k = seriesKey({ ...Q, variable: 'THIN' });
  saveSeries(k, Q, new Map([[day('1991-01-01'), 1], [day('2020-12-31'), 2]]));
  const f = readdirSync(DIR).find((n) => n.startsWith(k));
  const size = readFileSync(join(DIR, f)).length;
  assert(size < 2000, `${size} bytes for two days`);
  const got = loadSeries(k).buckets;
  assert(got.size === 2 && got.get(day('1991-01-01')) === 1, 'and it still round-trips');
});

await test('a dense series is about eight bytes a day', () => {
  const k = seriesKey({ ...Q, variable: 'DENSE' });
  const m = new Map();
  for (let i = 0; i < 3650; i++) m.set(day('2000-01-01') + i * 86400000, 280 + i % 20);
  saveSeries(k, Q, m);
  const f = readdirSync(DIR).find((n) => n.startsWith(k));
  const size = readFileSync(join(DIR, f)).length;
  assert(size < 3650 * 8 + 1024, `${size} bytes for 3,650 days`);
  assert(loadSeries(k).buckets.size === 3650, 'all days come back');
});

await test('a version 1 JSON cache still loads', () => {
  /* Nobody should lose a cache to a format change. */
  const k = 'legacyfeedface01';
  writeFileSync(join(DIR, `${k}.json`), JSON.stringify({
    version: 1, written: new Date().toISOString(), query: Q,
    days: [[day('2022-06-01'), 7.5]],
  }));
  const got = loadSeries(k);
  assert(got && got.buckets.get(day('2022-06-01')) === 7.5, 'legacy must load');
});

console.log('\n[what is left to read]');

await test('missing days are the spans still to read', () => {
  const have = new Map([[day('2022-06-01'), 1], [day('2022-06-02'), 2]]);
  const gaps = missingDays(have, { start: '2022-06-01', end: '2022-06-05' });
  assert(gaps.length === 1, `${gaps.length} gaps`);
  assert(gaps[0].start === '2022-06-03' && gaps[0].end === '2022-06-05',
    `gap ${gaps[0].start}..${gaps[0].end}`);
});

await test('a fully covered window has nothing left to read', () => {
  const have = new Map([[day('2022-06-01'), 1], [day('2022-06-02'), 2]]);
  assert(missingDays(have, { start: '2022-06-01', end: '2022-06-02' }).length === 0,
    'a complete series must ask for nothing');
});

await test('a hole in the middle is its own span', () => {
  const have = new Map([[day('2022-06-01'), 1], [day('2022-06-04'), 4]]);
  const gaps = missingDays(have, { start: '2022-06-01', end: '2022-06-04' });
  assert(gaps.length === 1 && gaps[0].start === '2022-06-02' && gaps[0].end === '2022-06-03',
    `gaps ${JSON.stringify(gaps)}`);
});

await test('several holes are several spans', () => {
  const have = new Map([[day('2022-06-02'), 2], [day('2022-06-05'), 5]]);
  const gaps = missingDays(have, { start: '2022-06-01', end: '2022-06-06' });
  assert(gaps.length === 3, `${JSON.stringify(gaps)}`);
  assert(gaps[0].start === '2022-06-01' && gaps[0].end === '2022-06-01', 'leading');
  assert(gaps[1].start === '2022-06-03' && gaps[1].end === '2022-06-04', 'middle');
  assert(gaps[2].start === '2022-06-06' && gaps[2].end === '2022-06-06', 'trailing');
});

await test('an empty series asks for the whole window', () => {
  const gaps = missingDays(new Map(), { start: '2022-06-01', end: '2022-06-03' });
  assert(gaps.length === 1 && gaps[0].start === '2022-06-01' && gaps[0].end === '2022-06-03',
    `gaps ${JSON.stringify(gaps)}`);
});

console.log('\n[reading only what is missing]');

/* A stub reader in place of an archive: it records every window it was asked
   for, and answers with one value per day. That is what makes "the second half
   reads only its own days" an assertion rather than a hope -- against a real
   store the only evidence would be wall-clock time. */
function stubReader() {
  const asked = [];
  const impl = async (source, opts) => {
    asked.push(`${opts.time.start}..${opts.time.end}`);
    const starts = [], values = [];
    const from = Date.parse(`${opts.time.start}T00:00:00Z`);
    const to = Date.parse(`${opts.time.end}T00:00:00Z`);
    for (let d = from; d <= to; d += 86400000) {
      starts.push(d);
      /* A value that encodes its own date, so a misplaced day is visible. */
      values.push(new Date(d).getUTCMonth() + 1 + new Date(d).getUTCDate() / 100);
    }
    return { series: { starts, values }, stats: {} };
  };
  return { asked, impl };
}

const CQ = {
  source: 'stub://era5', variable: 'TMP', bbox: [2.2, 48.8, 2.4, 48.9],
  reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
  resample: { every: 'day', op: 'max' },
  group: { by: 'monthday', op: 'mean' },
};

await (async () => {
  await test('a first run reads the whole window', async () => {
    rmSync(DIR, { recursive: true, force: true });
    const s = stubReader();
    const r = await runClimatology(
      { ...CQ, time: { start: '2020-06-01', end: '2020-06-05' } }, { readImpl: s.impl });
    assert(s.asked.length === 1, `asked ${JSON.stringify(s.asked)}`);
    assert(s.asked[0] === '2020-06-01..2020-06-05', s.asked[0]);
    assert(r.series.values.length === 5, `${r.series.values.length} days`);
    assert(r.fromCache === false, 'the first run cannot be from cache');
  });

  await test('a second run reads nothing and answers the same', async () => {
    const s = stubReader();
    const r = await runClimatology(
      { ...CQ, time: { start: '2020-06-01', end: '2020-06-05' } }, { readImpl: s.impl });
    assert(s.asked.length === 0, `re-read ${JSON.stringify(s.asked)}`);
    assert(r.fromCache === true, 'the kept series must be used');
    assert(r.series.values.length === 5, `${r.series.values.length} days`);
  });

  await test('a second half reads only its own days', async () => {
    const s = stubReader();
    await runClimatology(
      { ...CQ, time: { start: '2020-06-01', end: '2020-06-10' } }, { readImpl: s.impl });
    assert(s.asked.length === 1, `asked ${JSON.stringify(s.asked)}`);
    assert(s.asked[0] === '2020-06-06..2020-06-10',
      `the first five days were already held; asked ${s.asked[0]}`);
  });

  await test('two halves equal one unbroken pass', async () => {
    rmSync(DIR, { recursive: true, force: true });
    const one = await runClimatology(
      { ...CQ, time: { start: '2020-06-01', end: '2020-06-10' } },
      { readImpl: stubReader().impl });

    rmSync(DIR, { recursive: true, force: true });
    await runClimatology({ ...CQ, time: { start: '2020-06-01', end: '2020-06-05' } },
      { readImpl: stubReader().impl });
    const halves = await runClimatology(
      { ...CQ, time: { start: '2020-06-01', end: '2020-06-10' } },
      { readImpl: stubReader().impl });

    assert(String(one.series.values) === String(halves.series.values),
      `halves ${halves.series.values} against one pass ${one.series.values}`);
    assert(String(one.climatology.values) === String(halves.climatology.values),
      'the climatology must not depend on how the reading was split');
  });

  await test('a cached answer uses only the three asked days and keeps all ten', async () => {
    /* Measured 2026-10-12: a cached 1991-2020 run answered 1991 with
       10,958 days and thirty years behind each date. */
    rmSync(DIR, { recursive: true, force: true });
    await runClimatology({ ...CQ, time: { start: '2020-06-01', end: '2020-06-10' } },
      { readImpl: stubReader().impl });
    const s = stubReader();
    const r = await runClimatology(
      { ...CQ, time: { start: '2020-06-04', end: '2020-06-06' } },
      { readImpl: s.impl });
    assert(s.asked.length === 0 && r.fromCache, `re-read ${JSON.stringify(s.asked)}`);
    assert(String(r.series.starts) === String([day('2020-06-04'), day('2020-06-05'), day('2020-06-06')]),
      `answered ${r.series.starts}`);
    assert(String(r.climatology.keys) === String([604, 605, 606]),
      `curve keys ${r.climatology.keys}`);
    assert(String(r.climatology.counts) === String([1, 1, 1]),
      `curve counts ${r.climatology.counts}`);
    assert(loadSeries(seriesKey(CQ)).buckets.size === 10, 'the cache must keep all ten days');
  });

  await test('an overall reduction uses only the asked cached days', async () => {
    rmSync(DIR, { recursive: true, force: true });
    const q = { ...CQ, group: undefined, reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
    await runClimatology({ ...q, time: { start: '2020-06-01', end: '2020-06-10' } },
      { readImpl: stubReader().impl });
    const s = stubReader();
    const r = await runClimatology(
      { ...q, time: { start: '2020-06-04', end: '2020-06-06' } },
      { readImpl: s.impl });
    assert(s.asked.length === 0 && r.fromCache, `re-read ${JSON.stringify(s.asked)}`);
    assert(r.overall.days === 3, `reduced ${r.overall.days} days`);
    assert(Math.fround(r.overall.value) === Math.fround((6.04 + 6.05 + 6.06) / 3),
      `mean ${r.overall.value}`);
  });

  await test('a months-restricted answer excludes held days in May', async () => {
    rmSync(DIR, { recursive: true, force: true });
    await runClimatology({ ...CQ, time: { start: '2020-05-29', end: '2020-06-03' } },
      { readImpl: stubReader().impl });
    const s = stubReader();
    const r = await runClimatology(
      { ...CQ, months: [6], time: { start: '2020-05-29', end: '2020-06-03' } },
      { readImpl: s.impl });
    assert(s.asked.length === 0 && r.fromCache, `re-read ${JSON.stringify(s.asked)}`);
    assert(String(r.series.starts) === String([day('2020-06-01'), day('2020-06-02'), day('2020-06-03')]),
      `answered ${r.series.starts}`);
    assert(String(r.climatology.keys) === String([601, 602, 603]),
      `curve keys ${r.climatology.keys}`);
  });

  await test('a URL rung reads with its matching candidate variable', () => {
    /* Measured 2026-10-12: the 1.5 degree ERA5 rung was refused because
       the runner asked its store for TMP, which that store calls 2m_temperature. */
    assert(typeof runner.climatologySourceQuery === 'function',
      'the URL reader needs a testable candidate choice');
    const source = 'https://example.invalid/coarse.zarr';
    const q = { ...CQ, source, candidates: [
      { url: 'https://example.invalid/other.zarr', variable: 'wrong' },
      { urls: [source], variable: '2m_temperature', derived: { op: 'wind-speed' } },
    ] };
    const read = runner.climatologySourceQuery(source, q);
    assert(read.variable === '2m_temperature', `read ${read.variable}`);
    assert(read.derived === q.candidates[1].derived, 'the candidate derivation must travel');
    assert(runner.climatologySourceQuery('https://example.invalid/unlisted.zarr', q).variable === 'TMP',
      'a URL without a matching candidate uses the query variable');
  });

  await test('a strided read cannot be loaded back as a complete one', () => {
    /* seriesKey hashed neither time.step nor geometry, so a daily maximum taken
       from every 2nd timestep was saved under the key an unstrided read uses.
       missingDays then reported those days as held, the reader skipped them, and
       the biased values came back as exact -- on disk, unmarked, permanent.
       Measured on 2026-09-30: the 6h and 12h rungs both hashed to
       36c078e3f56f4bbc. This is the same invariant as 'two halves equal one
       unbroken pass': a day read one way must never stand in for the same day
       read another. */
    const base = {
      source: 'https://example.invalid/era5-6h.zarr', variable: '2m_temperature',
      level: 'surface', bbox: [2.2, 48.8, 2.5, 49.0],
      resample: { every: 'day', op: 'max' },
      time: { start: '1991-01-01', end: '2020-12-31' },
    };
    const strided = { ...base, time: { ...base.time, step: 2 } };
    const other   = { ...base, time: { ...base.time, step: 4 } };
    assert(seriesKey(base) !== seriesKey(strided),
      'an unstrided and a strided read must not share a key');
    assert(seriesKey(strided) !== seriesKey(other),
      'two different strides must not share a key either');
    assert(seriesKey(base) === seriesKey({ ...base }),
      'and an identical query must still hit the same key');
  });

  await test('a masked read cannot be loaded back as a whole-box one', () => {
    /* polygonMask (lib/reduce.mjs:276) skips cells inside the bbox, so an
       outline-masked daily mean is a different number from the bbox mean over
       the same box. Pre-existing, and the same defect as the stride. */
    const base = {
      source: 'https://example.invalid/era5.zarr', variable: '2m_temperature',
      level: 'surface', bbox: [2.2, 48.8, 2.5, 49.0],
      resample: { every: 'day', op: 'mean' },
    };
    const masked = { ...base, geometry: { type: 'Polygon', coordinates: [[[2.2, 48.8], [2.5, 48.8], [2.5, 49.0], [2.2, 49.0], [2.2, 48.8]]] } };
    const other  = { ...base, geometry: { type: 'Polygon', coordinates: [[[2.3, 48.85], [2.5, 48.85], [2.5, 49.0], [2.3, 49.0], [2.3, 48.85]]] } };
    assert(seriesKey(base) !== seriesKey(masked),
      'a masked read must not share a key with the whole box');
    assert(seriesKey(masked) !== seriesKey(other),
      'two different outlines must not share a key');
    assert(seriesKey(masked) === seriesKey({ ...masked,
      geometry: { coordinates: structuredClone(masked.geometry.coordinates), type: 'Polygon' },
    }), 'and an equal outline with reordered fields must still hit the same key');
  });

  await test('a month filter still shares a key, because it omits rather than alters', () => {
    /* Deliberately NOT hashed. A month filter leaves whole days absent rather
       than changing any day it does hold, so missingDays reports them and the
       next run reads them -- it self-heals. Hashing it would split the cache and
       throw away the resumability this file exists to provide. */
    const base = {
      source: 'https://example.invalid/era5.zarr', variable: '2m_temperature',
      level: 'surface', bbox: [2.2, 48.8, 2.5, 49.0],
      resample: { every: 'day', op: 'mean' },
    };
    assert(seriesKey(base) === seriesKey({ ...base, months: [6, 7, 8] }),
      'a month filter must not split the cache');
  });

  await test('a long window is read in bounded pieces, not one giant read', async () => {
    /* A thirty-year ERA5 question is ~457 GB and about ten hours. Asked as one
       read it is also all-or-nothing: saveSeries ran once at the very end, so a
       failure at hour nine kept nothing. Splitting is free -- the bytes are the
       same -- and it turns one ten-hour gamble into a sequence that survives. */
    rmSync(DIR, { recursive: true, force: true });
    const s = stubReader();
    await runClimatology(
      { ...CQ, time: { start: '2018-01-01', end: '2020-12-31' } },
      { readImpl: s.impl, maxSpanDays: 365 });
    assert(s.asked.length >= 3, `three years should be at least 3 reads, got ${s.asked.length}`);
    for (const a of s.asked) {
      const [from, to] = a.split('..').map((d) => Date.parse(`${d}T00:00:00Z`));
      const days = Math.round((to - from) / 86400000) + 1;
      assert(days <= 365, `a piece covered ${days} days`);
    }
    /* The pieces must tile the window exactly: no gap, no overlap. */
    assert(s.asked[0].startsWith('2018-01-01'), `first piece ${s.asked[0]}`);
    assert(s.asked[s.asked.length - 1].endsWith('2020-12-31'), `last piece ${s.asked.at(-1)}`);
  });

  await test('what was read survives a failure part way through', async () => {
    /* The point of splitting. The second piece throws; the first must already
       be on disk, so resuming asks only for what is genuinely missing. */
    rmSync(DIR, { recursive: true, force: true });
    const good = stubReader();
    let n = 0;
    const flaky = async (source, opts) => {
      if (++n === 2) throw new Error('the archive dropped the connection');
      return good.impl(source, opts);
    };
    let threw = false;
    try {
      await runClimatology({ ...CQ, time: { start: '2018-01-01', end: '2020-12-31' } },
        { readImpl: flaky, maxSpanDays: 365 });
    } catch { threw = true; }
    assert(threw, 'the failure must surface, not be swallowed');

    /* Resume: the first year is held, so it is not asked for again. */
    const s2 = stubReader();
    await runClimatology({ ...CQ, time: { start: '2018-01-01', end: '2020-12-31' } },
      { readImpl: s2.impl, maxSpanDays: 365 });
    assert(s2.asked.length >= 1, 'the rest must still be read');
    assert(!s2.asked.some((a) => a.startsWith('2018-01-01')),
      `the first year was already held, yet it was re-read: ${JSON.stringify(s2.asked)}`);
  });

  await test('splitting changes the pieces, never the answer', async () => {
    rmSync(DIR, { recursive: true, force: true });
    const whole = await runClimatology(
      { ...CQ, time: { start: '2020-01-01', end: '2020-12-31' } },
      { readImpl: stubReader().impl, maxSpanDays: 10000 });
    rmSync(DIR, { recursive: true, force: true });
    const split = await runClimatology(
      { ...CQ, time: { start: '2020-01-01', end: '2020-12-31' } },
      { readImpl: stubReader().impl, maxSpanDays: 30 });
    assert(whole.series.values.length === split.series.values.length, 'same day count');
    for (let i = 0; i < whole.series.values.length; i++)
      assert(whole.series.values[i] === split.series.values[i],
        `day ${i}: ${whole.series.values[i]} vs ${split.series.values[i]}`);
  });

  await test('a short window is still a single read', async () => {
    /* No ceremony for questions that do not need it. */
    rmSync(DIR, { recursive: true, force: true });
    const s = stubReader();
    await runClimatology({ ...CQ, time: { start: '2020-06-01', end: '2020-06-05' } },
      { readImpl: s.impl, maxSpanDays: 365 });
    assert(s.asked.length === 1, `asked ${JSON.stringify(s.asked)}`);
  });

  await test('a hole in the middle is re-read, not left empty', async () => {
    rmSync(DIR, { recursive: true, force: true });
    await runClimatology({ ...CQ, time: { start: '2020-06-01', end: '2020-06-02' } },
      { readImpl: stubReader().impl });
    await runClimatology({ ...CQ, time: { start: '2020-06-05', end: '2020-06-06' } },
      { readImpl: stubReader().impl });

    const s = stubReader();
    const r = await runClimatology(
      { ...CQ, time: { start: '2020-06-01', end: '2020-06-06' } }, { readImpl: s.impl });
    assert(s.asked.length === 1 && s.asked[0] === '2020-06-03..2020-06-04',
      `asked ${JSON.stringify(s.asked)}`);
    assert(r.series.values.length === 6, `${r.series.values.length} days, expected 6`);
  });

  await test('a day that read as nothing is retried rather than kept as a hole', async () => {
    rmSync(DIR, { recursive: true, force: true });
    const holed = async (source, opts) => ({
      series: {
        starts: [Date.parse('2020-06-01T00:00:00Z'), Date.parse('2020-06-02T00:00:00Z')],
        values: [5, NaN],
      },
      stats: {},
    });
    await runClimatology({ ...CQ, time: { start: '2020-06-01', end: '2020-06-02' } },
      { readImpl: holed });

    const s = stubReader();
    await runClimatology({ ...CQ, time: { start: '2020-06-01', end: '2020-06-02' } },
      { readImpl: s.impl });
    assert(s.asked.length === 1 && s.asked[0] === '2020-06-02..2020-06-02',
      `an unread day must be asked for again; asked ${JSON.stringify(s.asked)}`);
  });

  await test('a per-cell climatology is refused', async () => {
    let refused = null;
    try {
      await runClimatology({
        ...CQ, reduce: { op: 'max', over: ['time'] },
        time: { start: '2020-06-01', end: '2020-06-02' },
      }, { readImpl: stubReader().impl });
    } catch (e) { refused = e.message; }
    assert(refused, 'a per-cell climatology must be refused');
    assert(/per-cell|map/i.test(refused), `unhelpful refusal: ${refused}`);
  });

  await test('the climatology groups the days it holds', async () => {
    rmSync(DIR, { recursive: true, force: true });
    const r = await runClimatology(
      { ...CQ, time: { start: '2020-06-01', end: '2020-06-03' } },
      { readImpl: stubReader().impl });
    assert(r.climatology.keys.length === 3, `keys ${r.climatology.keys}`);
    assert(String(r.climatology.keys) === String([601, 602, 603]), `keys ${r.climatology.keys}`);
  });

  rmSync(DIR, { recursive: true, force: true });
  await (async () => {
  console.log('\n[a window reduction with nothing grouped]');

  await test('a resampled query with no grouping still answers', async () => {
    /* The bug this exists for: a question that resamples to days and reduces
       over the window produced a card with the day count on it and no number.
       The days were read, kept and correct; the second reduction was never
       made. */
    rmSync(DIR, { recursive: true, force: true });
    const plain = { ...CQ, group: undefined,
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
      time: { start: '2020-06-01', end: '2020-06-05' } };
    const r = await runClimatology(plain, { readImpl: stubReader().impl });
    assert(r.climatology === null, 'nothing was grouped, so there is no curve');
    assert(r.overall !== null && r.overall !== undefined,
      'but the window reduction the query asked for must be answered');
    assert(r.overall.days === 5, `over ${r.overall.days} days`);
    /* The stub encodes each day as month + day/100, so June 1-5 is 6.01..6.05
       and their mean is 6.03. Computed here rather than asserted as a literal. */
    /* fround because every reduction in this codebase lands in float32 --
       fold.mjs:86 -- and the daily values feeding it are float32 already.
       Asserting float64 here would demand a precision nothing claims. */
    const want = Math.fround([1, 2, 3, 4, 5].reduce((a, d) => a + 6 + d / 100, 0) / 5);
    assert(Math.fround(r.overall.value) === want,
      `mean ${r.overall.value}, expected ${want}`);
  });

  await test('a grouped query keeps its curve and makes no window claim', async () => {
    rmSync(DIR, { recursive: true, force: true });
    const r = await runClimatology(
      { ...CQ, time: { start: '2020-06-01', end: '2020-06-05' } },
      { readImpl: stubReader().impl });
    assert(r.climatology !== null, 'a grouped query still builds its curve');
    assert(r.overall === null,
      'and must not also collapse the window into a single number');
  });

  await test('the window answer comes from the kept series, reading nothing', async () => {
    const plain = { ...CQ, group: undefined,
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
      time: { start: '2020-06-01', end: '2020-06-05' } };
    rmSync(DIR, { recursive: true, force: true });
    const first = await runClimatology(plain, { readImpl: stubReader().impl });
    const s = stubReader();
    const again = await runClimatology(plain, { readImpl: s.impl });
    assert(s.asked.length === 0, `re-read ${JSON.stringify(s.asked)}`);
    assert(again.fromCache === true, 'the second run must use the kept series');
    assert(again.overall.value === first.overall.value,
      'and must answer identically without reading anything');
  });

  await test('pieces read side by side keep the same days as one at a time', async () => {
    /* Four 30-day pieces with a reader that waits, so overlap is visible. */
    const window = { start: '2020-01-01', end: '2020-04-29' };
    const slow = () => { const s = stubReader(); let live = 0, peak = 0;
      const impl = async (src, q) => { live++; peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 30)); live--; return s.impl(src, q); };
      return { s, impl, peak: () => peak }; };
    const before = process.env.HYDROINQUIRE_PERIOD_CONCURRENCY;
    const runWith = async (lanes) => {
      rmSync(DIR, { recursive: true, force: true });
      process.env.HYDROINQUIRE_PERIOD_CONCURRENCY = lanes;
      const r = slow(), pieces = [];
      const out = await runClimatology({ ...CQ, time: window },
        { readImpl: r.impl, maxSpanDays: 30, onPiece: (p) => pieces.push(p.done) });
      return { out, peak: r.peak(), pieces };
    };
    try {
      const one = await runWith('1'), many = await runWith('4');
      assert(one.peak === 1 && many.peak > 1, `peaks ${one.peak} and ${many.peak}`);
      assert(String(many.pieces) === '1,2,3,4', `progress ${many.pieces}`);
      assert(JSON.stringify(many.out.series) === JSON.stringify(one.out.series),
        'the kept days differ');
    } finally {
      if (before === undefined) delete process.env.HYDROINQUIRE_PERIOD_CONCURRENCY;
      else process.env.HYDROINQUIRE_PERIOD_CONCURRENCY = before;
    }
  });
})();

await (async () => {
  console.log('\n[units survive the cache]');

  await test('a kept series remembers its units', async () => {
    /* A cached answer that forgot its unit renders "296.22" with nothing after
       it. For a temperature that is not a presentation detail: 296 C and 296 K
       are different claims, and this project's rule is that a unit is carried,
       never inferred. */
    rmSync(DIR, { recursive: true, force: true });
    const plain = { ...CQ, group: undefined,
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
      time: { start: '2020-06-01', end: '2020-06-05' } };
    const withUnits = async (source, opts) => {
      const r = await stubReader().impl(source, opts);
      return { ...r, units: 'K' };
    };
    const first = await runClimatology(plain, { readImpl: withUnits });
    assert(first.units === 'K', `the read reports units: ${first.units}`);

    const s = stubReader();
    const again = await runClimatology(plain, { readImpl: s.impl });
    assert(s.asked.length === 0, 'the second run must read nothing');
    assert(again.fromCache === true, 'and come from the kept series');
    assert(again.units === 'K',
      `a cached answer must keep its units, got ${JSON.stringify(again.units)}`);
  });

  await test('a series written before units were kept still loads', async () => {
    /* Older caches have no units in their header. They must read back as
       before rather than throw -- a format change must not cost somebody a
       cache that took hours to fill, which is the rule loadSeries already
       states for version 1. */
    const { loadSeries, saveSeries } = await import('../lib/series-store.mjs');
    const { seriesKey } = await import('../lib/series-store.mjs');
    const q = { ...CQ, group: undefined, time: { start: '2021-01-01', end: '2021-01-02' } };
    const k = seriesKey(q);
    saveSeries(k, q, new Map([[day('2021-01-01'), 1], [day('2021-01-02'), 2]]));
    const back = loadSeries(k);
    assert(back !== null, 'a series saved without units must load');
    assert(back.buckets.size === 2, `${back.buckets.size} days`);
    assert(back.units === undefined || back.units === null,
      'and report no units rather than inventing one');
  });
})();

console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
