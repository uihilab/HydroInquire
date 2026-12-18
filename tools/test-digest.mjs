#!/usr/bin/env node
// tools/test-digest.mjs - the few kilobytes a follow-up question needs.
//
// The grid lives in the browser and the server keeps nothing, so a follow-up
// is answered from this digest or from the daily series on disk. What the
// digest gets wrong, every answer downstream of it gets wrong, and the two
// failures that matter are silent: an extreme reported at the wrong cell, and
// a coarse value presented as though it were native resolution.

import { quantilesOf, extremesOf, coarsen, buildDigest } from '../lib/digest.mjs';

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

/* A 4x4 grid whose value is its flat index, so every expectation below can be
   read off by hand rather than trusted. */
const shape = [4, 4];
const lats = [10, 11, 12, 13];
const lons = [20, 21, 22, 23];
const ramp = Array.from({ length: 16 }, (_, i) => i);

console.log('digest tests\n');

await test('the largest cell is reported at its own coordinate', () => {
  const e = extremesOf(ramp, lats, lons, shape, 3);
  assert(e.topN[0].value === 15, `top value ${e.topN[0].value}`);
  /* Flat index 15 is row 3, column 3 -- lat 13, lon 23. A row/column
     transposition here reads as a plausible answer in the wrong place, which
     is why the coordinate is asserted and not just the value. */
  assert(e.topN[0].lat === 13, `lat ${e.topN[0].lat}`);
  assert(e.topN[0].lon === 23, `lon ${e.topN[0].lon}`);
  assert(e.bottomN[0].value === 0, `bottom value ${e.bottomN[0].value}`);
  assert(e.bottomN[0].lat === 10 && e.bottomN[0].lon === 20,
    `bottom at ${e.bottomN[0].lat},${e.bottomN[0].lon}`);
});

await test('holes are never an extreme', () => {
  const holed = [...ramp];
  holed[15] = NaN;
  holed[0] = null;
  const e = extremesOf(holed, lats, lons, shape, 3);
  assert(e.topN[0].value === 14, `top value ${e.topN[0].value}`);
  assert(e.bottomN[0].value === 1, `bottom value ${e.bottomN[0].value}`);
  assert(e.topN.every((c) => Number.isFinite(c.value)), 'a hole reached topN');
});

await test('an all-hole grid has no extremes and no quantiles', () => {
  const dead = new Array(16).fill(NaN);
  const e = extremesOf(dead, lats, lons, shape, 3);
  assert(e.topN.length === 0 && e.bottomN.length === 0, 'extremes from nothing');
  assert(quantilesOf(dead) === null, 'quantiles from nothing');
});

await test('quantiles bracket the data and are ordered', () => {
  const q = quantilesOf(ramp);
  assert(q.p50 >= 7 && q.p50 <= 8, `median ${q.p50}`);
  assert(q.p5 <= q.p25 && q.p25 <= q.p50 && q.p50 <= q.p75 && q.p75 <= q.p95,
    `unordered: ${JSON.stringify(q)}`);
  assert(q.p5 >= 0 && q.p95 <= 15, `outside the data: ${JSON.stringify(q)}`);
});

await test('a grid smaller than the cap is left alone, and says so', () => {
  const c = coarsen(ramp, lats, lons, shape, 32);
  assert(c.shape[0] === 4 && c.shape[1] === 4, `reshaped to ${c.shape}`);
  /* One degree between neighbours in the fixture. A downsample that did not
     happen must still declare the resolution it is at, because the answer
     text names this number. */
  assert(Math.abs(c.degreesPerCell - 1) < 1e-9, `degreesPerCell ${c.degreesPerCell}`);
});

await test('a coarsened grid averages its block and declares the new resolution', () => {
  const c = coarsen(ramp, lats, lons, shape, 2);
  assert(c.shape[0] === 2 && c.shape[1] === 2, `shape ${c.shape}`);
  /* Top-left 2x2 block holds flat indices 0,1,4,5 -> mean 2.5. An area mean,
     not a sample: picking one cell per block would report a real value at a
     place it is not, which is worse than an average nobody measured. */
  assert(Math.abs(c.values[0] - 2.5) < 1e-9, `block mean ${c.values[0]}`);
  assert(Math.abs(c.degreesPerCell - 2) < 1e-9, `degreesPerCell ${c.degreesPerCell}`);
});

await test('coarsening ignores holes rather than spreading them', () => {
  const holed = [...ramp];
  holed[0] = NaN;
  const c = coarsen(holed, lats, lons, shape, 2);
  /* 1,4,5 remain -> mean 10/3. A block that averaged NaN in would turn four
     cells into a hole and quietly shrink the map. */
  assert(Math.abs(c.values[0] - 10 / 3) < 1e-9, `block mean ${c.values[0]}`);
});

await test('a block with nothing in it stays a hole', () => {
  const dead = new Array(16).fill(NaN);
  dead[15] = 9;
  const c = coarsen(dead, lats, lons, shape, 2);
  assert(!Number.isFinite(c.values[0]), `empty block became ${c.values[0]}`);
  assert(c.values[3] === 9, `surviving block ${c.values[3]}`);
});

await test('the digest carries the seriesKey, so the window cannot fork it', () => {
  const base = { variable: 'APCP', bbox: [-96, 40, -90, 44], source: 'aorc',
    resample: { every: 'day', op: 'sum' } };
  const a = buildDigest({ values: ramp, lats, lons, shape, units: 'mm' },
    { ...base, time: { start: '2020-01-01', end: '2020-12-31' } });
  const b = buildDigest({ values: ramp, lats, lons, shape, units: 'mm' },
    { ...base, time: { start: '1990-01-01', end: '2025-12-31' } });
  assert(a.key === b.key, 'two windows produced two datasets');
  assert(a.kind === 'grid', `kind ${a.kind}`);
});

await test('a null unit stays null and is never filled in', () => {
  const d = buildDigest({ values: ramp, lats, lons, shape, units: null },
    { variable: 'TMP', bbox: [0, 0, 1, 1] });
  assert(d.units === null, `invented the unit ${d.units}`);
});

await test('coverage counts the holes it actually has', () => {
  const holed = [...ramp];
  holed[0] = NaN; holed[1] = NaN;
  const d = buildDigest({ values: holed, lats, lons, shape, units: 'mm', gaps: [], fileGaps: [] },
    { variable: 'APCP', bbox: [0, 0, 1, 1] });
  assert(d.coverage.total === 16, `total ${d.coverage.total}`);
  assert(d.coverage.finite === 14, `finite ${d.coverage.finite}`);
});

await test('a comparison result is a series digest, not a grid one', () => {
  const d = buildDigest({
    series: [{ label: '2019', value: 3 }, { label: '2020', value: 4 }],
    units: 'mm',
  }, { variable: 'APCP', bbox: [0, 0, 1, 1] });
  assert(d.kind === 'series', `kind ${d.kind}`);
  assert(d.series.length === 2, `series length ${d.series.length}`);
  assert(d.coarse === null, 'a series has no map to coarsen');
});

await test('the digest stays small enough to post back', () => {
  /* Mississippi at 1 km is 248,941 cells. The digest of it must not be a
     fraction of that -- the whole reason the server keeps nothing is that a
     2 MB round trip per question is not a design. */
  const big = 512, bigShape = [big, big];
  const vals = Array.from({ length: big * big }, (_, i) => Math.sin(i));
  const bigLats = Array.from({ length: big }, (_, i) => 30 + i * 0.01);
  const bigLons = Array.from({ length: big }, (_, i) => -95 + i * 0.01);
  const d = buildDigest({ values: vals, lats: bigLats, lons: bigLons, shape: bigShape,
    units: 'mm' }, { variable: 'APCP', bbox: [-95, 30, -90, 35] });
  const bytes = Buffer.byteLength(JSON.stringify(d));
  assert(bytes < 40_000, `digest is ${bytes} bytes`);
  assert(d.coarse.shape[0] <= 32 && d.coarse.shape[1] <= 32, `coarse ${d.coarse.shape}`);
});

/* ── a climatology ────────────────────────────────────────────────────────
   The digest for a climatology used to carry `values: []` and nothing else,
   which made every seasonal question unanswerable in principle. Asked for "the
   steepest positive change in the day-of-year 95th-percentile curve", the
   follow-up had no curve to look at, fell through to a record-wide trend, and
   answered a different question confidently. The curve is 366 keys; carrying it
   costs about 8 KB and is the difference between answering and guessing. */

await test('a climatology digest carries the day-of-year curve', () => {
  const d = buildDigest({
    climatology: {
      keys: ['0101', '0102', '0103'],
      values: [270.1, 270.4, 271.9],
      counts: [11, 11, 10],
    },
    units: 'K',
  }, { variable: '2m_temperature', bbox: [2.2, 48.8, 2.5, 48.9],
       time: { start: '2010-01-01', end: '2020-12-31' } });
  assert(d.kind === 'climatology', `kind ${d.kind}`);
  assert(d.curve, 'no curve in the digest');
  assert(d.curve.keys.length === 3, `keys ${d.curve.keys.length}`);
  assert(d.curve.values[2] === 271.9, `values ${d.curve.values}`);
  assert(d.curve.counts[2] === 10, `counts ${d.curve.counts}`);
  assert(d.coarse === null, 'a climatology has no map to coarsen');
});

await test('a climatology summary describes the curve, not an empty grid', () => {
  const d = buildDigest({
    climatology: { keys: ['0101', '0102'], values: [270, 280], counts: [11, 11] },
    units: 'K',
  }, { variable: '2m_temperature', bbox: [0, 0, 1, 1] });
  assert(d.summary, 'no summary');
  assert(d.summary.min === 270 && d.summary.max === 280, JSON.stringify(d.summary));
  assert(d.summary.count === 2, `count ${d.summary.count}`);
});

await test('a hole in the curve is carried as a hole, not dropped', () => {
  /* A key with no observations must stay in place: the keys are a calendar and
     closing the gap would shift every date after it. */
  const d = buildDigest({
    climatology: { keys: ['0101', '0102', '0103'], values: [270, null, 272],
      counts: [11, 0, 11] },
    units: 'K',
  }, { variable: '2m_temperature', bbox: [0, 0, 1, 1] });
  assert(d.curve.values.length === 3, `length ${d.curve.values.length}`);
  assert(d.curve.values[1] === null, `hole became ${d.curve.values[1]}`);
  assert(d.summary.count === 2, `summary counted the hole: ${d.summary.count}`);
});

await test('the climatology window is carried, because an answer must match the card', () => {
  /* The bug this pins: a follow-up fitted 5,844 days starting 2005-01-01 while
     the card showed 2010-01-01 to 2020-12-31. The digest has to state the window
     the person is looking at, so the computation can be clipped to it. */
  const d = buildDigest({
    climatology: { keys: ['0101'], values: [270], counts: [11] }, units: 'K',
  }, { variable: '2m_temperature', bbox: [0, 0, 1, 1],
       time: { start: '2010-01-01', end: '2020-12-31' } });
  assert(d.window && d.window.start === '2010-01-01' && d.window.end === '2020-12-31',
    `window ${JSON.stringify(d.window)}`);
});

await test('a climatology digest stays small', () => {
  const keys = [], values = [], counts = [];
  for (let m = 1; m <= 12; m++)
    for (let day = 1; day <= 31; day++) {
      keys.push(String(m).padStart(2, '0') + String(day).padStart(2, '0'));
      values.push(270 + Math.sin(keys.length) * 15);
      counts.push(11);
    }
  const d = buildDigest({ climatology: { keys, values, counts }, units: 'K' },
    { variable: '2m_temperature', bbox: [0, 0, 1, 1] });
  const bytes = Buffer.byteLength(JSON.stringify(d));
  assert(bytes < 20_000, `climatology digest is ${bytes} bytes`);
});

await test('the curve says which statistic it is, so nobody has to guess', () => {
  /* Found by reading a live answer. The curve was the day-of-year 95th
     percentile, the digest said nothing about that, and qwen concluded "the
     current result only contains the mean climatology, not the 95th-percentile
     curve, so a new run is required". It was wrong, and the only reason the
     answer came out right is that sourceFor overrode the escalation. On a
     different phrasing that same belief would have proposed a paid re-run of
     data already in hand. The grouping is in the query; it just was not
     travelling. */
  const d = buildDigest({
    climatology: { keys: ['0101', '0102'], values: [270, 271], counts: [11, 11] },
    units: 'K',
  }, { variable: '2m_temperature', bbox: [0, 0, 1, 1],
       time: { start: '2010-01-01', end: '2020-12-31' },
       group: { by: 'monthday', op: 'percentile', q: 95 } });
  assert(d.curve.stat, 'the curve does not say what it is');
  assert(d.curve.stat.op === 'percentile', `op ${d.curve.stat.op}`);
  assert(d.curve.stat.q === 95, `q ${d.curve.stat.q}`);
  assert(/95th percentile/i.test(d.curve.stat.label), `label ${d.curve.stat.label}`);
});

await test('a mean curve says mean, with no percentile in it', () => {
  const d = buildDigest({
    climatology: { keys: ['0101'], values: [270], counts: [11] }, units: 'K',
  }, { variable: '2m_temperature', bbox: [0, 0, 1, 1],
       group: { by: 'monthday', op: 'mean' } });
  assert(d.curve.stat.op === 'mean', `op ${d.curve.stat.op}`);
  assert(d.curve.stat.q === null, `q ${d.curve.stat.q}`);
  assert(!/percentile/i.test(d.curve.stat.label), `label ${d.curve.stat.label}`);
});

await test('no grouping declared means the statistic is unknown, not assumed', () => {
  const d = buildDigest({
    climatology: { keys: ['0101'], values: [270], counts: [11] }, units: 'K',
  }, { variable: '2m_temperature', bbox: [0, 0, 1, 1] });
  assert(d.curve.stat === null, `invented ${JSON.stringify(d.curve.stat)}`);
});

test('a digest records that its number was approximated', () => {
  /* followup.mjs answers from the digest. A number read with a stride that
     was measured to vary by phase must not be handed to a follow-up question
     as though the whole window had been read. */
  const d = buildDigest({ climatology: { keys: [], values: [], counts: [] },
    units: 'mm', gaps: [], fileGaps: [],
    approximated: { label: 'every 14th day', error: { low: 18, high: 54 } } },
    { variable: 'APCP', reduce: { op: 'percentile', q: 96, over: ['time'] } });
  assert(d.approximated, 'the digest must carry the approximation');
  assert(/14th day/.test(JSON.stringify(d.approximated)),
    `and name the trade: ${JSON.stringify(d.approximated)}`);
});

await test('a whole-area answer is not a grid, and does not crash building one', async () => {
  /* Reported 2026-10-04: "give me the 96th percentile of temperature and
     precipitation of New Orleans from 2018 to 2022" ran for 11 seconds, read
     the data, and then returned {"error":"Invalid array length"} -- the answer
     paid for and thrown away.

     A reduction over time, lat and lon returns ONE value and `shape: [1]`,
     but the adapter still hands back the selection's coordinate arrays. The
     grid branch was chosen on `lats && lons && shape` being truthy, and `[1]`
     is truthy, so coarsen destructured [rows, cols] = [1], got cols
     undefined, computed a NaN block size and called new Array(NaN).

     Measured against the live stores: era5 over New Orleans returned
     values.length 1, shape [1], lats 40, lons 62; aorc over Miami-Dade
     returned 1, [1], 101, 100. Both crashed. */
  const whole = buildDigest({
    values: [31.4],
    shape: [1],
    lats: Array.from({ length: 40 }, (_, i) => 29.8 + i * 0.01),
    lons: Array.from({ length: 62 }, (_, i) => -90.1 + i * 0.01),
    units: 'K', gaps: [], fileGaps: [],
  }, { variable: 'TMP', time: { start: '2018-01-01', end: '2022-12-31' },
    reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } });

  assert(whole, 'a digest must be built at all');
  assert(whole.kind !== 'grid',
    `one value over a whole area is not a grid: kind ${whole.kind}`);
  assert(whole.coarse === null,
    `there is no grid to downsample: ${JSON.stringify(whole.coarse)}`);
});

await test('a real grid still gets its coarse downsample', async () => {
  /* The guard must narrow to a 1-D shape, not disable coarsening. */
  const rows = 12, cols = 10;
  const vals = Array.from({ length: rows * cols }, (_, i) => i);
  const g = buildDigest({
    values: vals, shape: [rows, cols],
    lats: Array.from({ length: rows }, (_, i) => 30 + i * 0.25),
    lons: Array.from({ length: cols }, (_, i) => -92 + i * 0.25),
    units: 'mm', gaps: [], fileGaps: [],
  }, { variable: 'APCP', time: { start: '2020-01-01', end: '2020-12-31' },
    reduce: { op: 'mean', over: ['time'] } });
  assert(g.kind === 'grid', `a real grid must stay a grid: ${g.kind}`);
  assert(g.coarse && Array.isArray(g.coarse.values),
    `and must still be downsampled: ${JSON.stringify(g.coarse)}`);
});

await test('coarsen refuses a shape that is not two dimensions', async () => {
  /* Defence at the function's own boundary: it is exported, and a caller that
     hands it a 1-D shape gets null rather than a RangeError from new Array. */
  const lats = [30, 30.25], lons = [-90, -89.75];
  for (const bad of [[1], [], [4], null, undefined, [2, 0], [0, 2], [2.5, 3]]) {
    const out = coarsen([1, 2, 3, 4], lats, lons, bad);
    assert(out === null, `shape ${JSON.stringify(bad)} must give null, got ${
      JSON.stringify(out)}`);
  }
  /* And a shape whose cell count does not match the values it was given: the
     product is what indexes `values`, so a mismatch reads past the end and
     averages undefined into a number. */
  assert(coarsen([1, 2, 3], lats, lons, [2, 2]) === null,
    'a shape that disagrees with the value count must give null');
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed > 0 ? 1 : 0);
