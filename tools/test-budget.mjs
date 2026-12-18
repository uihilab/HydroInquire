#!/usr/bin/env node
// tools/test-budget.mjs - the op-aware budget gate.
import { STREAMING, accumulatorBytes, accumulatorPeakBytes, RETAINED_MERGE_FACTOR }
  from '../lib/reduce.mjs';
import { memoryCapBytes } from '../lib/limits.mjs';
import { estimateCost, selectionShape } from '../lib/explain.mjs';
import { findDataset } from '../lib/catalog.mjs';
import { findRegion, regionBbox } from '../lib/gazetteer.mjs';
import { peakMemoryBytes, estimateSeconds, humanSeconds, checkBudget, memoryForGrid, CHUNK_CONCURRENCY }
  from '../lib/budget.mjs';
import { selectChunks } from '../lib/chunkstats.mjs';
import * as chunkstats from '../lib/chunkstats.mjs';
import { blocksForRows } from 'hydroslice';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

import { CATALOG } from '../lib/catalog.mjs';
import { REGIONS } from '../lib/gazetteer.mjs';

console.log('budget gate tests\n');
console.log('[range-native efficiency]');

await test('efficiency is what we fetch against the whole file, and the ratio is exact', () => {
  /* The figure the cost card leads with. Both byte sides of a zarr estimate
     carry the SAME compression ratio, so the ratio cancels and the fraction is
     exact even though neither byte count is. */
  const meta = { shape: [8760, 721, 1440], chunks: [1, 721, 1440],
    dtype: '<f4', compressor: { id: 'blosc' } };
  /* One day of a year-long axis, so widening TIME would be visible: the
     baseline is the whole grid over the SAME timesteps, never the whole
     archive, which no workflow downloads. */
  const city = [{ i0: 0, i1: 23 }, { i0: 248, i1: 249 }, { i0: 278, i1: 301 }];
  const whole = chunkstats.wholeGridBytes(meta, city, { timeAxis: 0 });
  const mine = chunkstats.selectChunks(meta, city).stats.bytesCompressed;
  /* ERA5's chunks span the globe, so a city touches every chunk the globe
     does: range reads alone save nothing here, which is the honest answer and
     the reason block reads exist. */
  assert(whole === mine, `global chunks must give no range saving: ${mine} of ${whole}`);

  /* A tiled store is the opposite case. */
  const tiled = { shape: [8760, 3600, 7200], chunks: [1, 128, 256],
    dtype: '<f4', compressor: { id: 'zstd' } };
  const w2 = chunkstats.wholeGridBytes(tiled, city, { timeAxis: 0 });
  const m2 = chunkstats.selectChunks(tiled, city).stats.bytesCompressed;
  assert(w2 > m2 * 100, `a tiled store must save heavily: ${m2} of ${w2}`);

  /* The baseline must keep the question's own time window. Widening it would
     compare against downloading a whole year to answer about one day. */
  const yearWide = chunkstats.selectChunks(tiled,
    [{ i0: 0, i1: 8759 }, { i0: 0, i1: 3599 }, { i0: 0, i1: 7199 }]).stats.bytesCompressed;
  assert(w2 < yearWide,
    `the baseline must span the grid, not the archive: ${w2} vs ${yearWide}`);
  assert(w2 === chunkstats.selectChunks(tiled,
    [city[0], { i0: 0, i1: 3599 }, { i0: 0, i1: 7199 }]).stats.bytesCompressed,
  'the baseline is the full grid over the asked-for timesteps exactly');

  const eff = chunkstats.rangeEfficiency({ bytesSelected: m2, bytesWhole: w2 });
  assert(eff.saved === 1 - m2 / w2, `saved ${eff.saved} does not follow its bytes`);
  assert(eff.bytesToFetch === m2 && eff.bytesWhole === w2, 'both sides must be reported');
});

await test('efficiency counts the block saving, because that is what we will fetch', () => {
  /* ERA5 is the case that matters: 0% from ranges, and the whole saving from
     blocks. The card leads with one number, so that number has to include it. */
  const whole = 66_400_000;
  const noBlocks = chunkstats.rangeEfficiency({ bytesSelected: whole, bytesWhole: whole });
  assert(noBlocks.saved === 0, `no saving must read 0, got ${noBlocks.saved}`);
  assert(noBlocks.isEstimate === false, 'exact bytes on both sides are not an estimate');

  /* rangeEfficiency applies the block saving ITSELF, from the parts. An adapter
     that multiplied it first would be doing the same arithmetic in a second
     place, which is how this figure drifts from the read it describes. */
  const blockSaving = { blocksFetched: 1, blocksWhole: 8, saved: 1 - 1 / 8,
    isEstimate: true };
  const withBlocks = chunkstats.rangeEfficiency({ bytesSelected: whole,
    bytesWhole: whole, blockSaving });
  assert(withBlocks.bytesToFetch === Math.round(whole / 8),
    `one block of eight must fetch an eighth, got ${withBlocks.bytesToFetch}`);
  assert(Math.abs(withBlocks.saved - 0.875) < 1e-9,
    `one block of eight must read 87.5%, got ${withBlocks.saved}`);
  assert(withBlocks.isEstimate === true,
    'a block-derived figure inherits the block saving estimate flag');
});

await test('efficiency declines rather than inventing a figure it cannot stand behind', () => {
  assert(chunkstats.rangeEfficiency({ bytesSelected: 10, bytesWhole: 0 }) === null,
    'nothing to compare against is not a 100% saving');
  assert(chunkstats.rangeEfficiency({ bytesSelected: 0, bytesWhole: 0 }) === null,
    'an empty selection has no efficiency to report');
  /* Reading MORE than the whole file would mean the comparison is wrong, not
     that the saving is negative. Better to say nothing than to show a minus. */
  assert(chunkstats.rangeEfficiency({ bytesSelected: 200, bytesWhole: 100 }) === null,
    'fetching more than the whole file means the figures do not describe it');
});

console.log('[block savings from layout]');

await test('block saving counts fetched blocks and labels the candidate honestly', () => {
  const meta = { shape: [2, 721, 1440], chunks: [1, 721, 1440],
    dtype: '<f4', compressor: { id: 'blosc' } };
  const axes = { t: 0, y: 1, x: 2 };
  const blocksize = 524288;
  const ranges = [{ i0: 0, i1: 1 }, { i0: 248, i1: 249 },
    { i0: 278, i1: 279 }];
  const nblocks = Math.ceil(meta.chunks.reduce((a, b) => a * b, 1) * 4 / blocksize);
  const { first, last } = blocksForRows({ y0: 248, y1: 249,
    rowBytes: 1440 * 4, blocksize, nblocks });
  const saving = chunkstats.savingVsWholeChunk({ meta, ranges, blocksize, axes });
  assert(saving.blocksFetched === last - first + 1,
    `fetched ${saving.blocksFetched} blocks`);
  assert(saving.blocksWhole === nblocks, `whole ${saving.blocksWhole} blocks`);
  assert(saving.saved === 1 - saving.blocksFetched / saving.blocksWhole,
    `saving ${saving.saved} does not follow its block counts`);
  /* The figure is read from one chunk's layout before anything is fetched, so
     it must travel marked. The card prints the word from this flag, and a
     saving shown as fact is the one claim on that card nobody can check
     before paying for the read. */
  assert(saving.isEstimate === true,
    'a saving counted before any chunk is read must say it is an estimate');
});

await test('a global span and a lone final block claim no block saving', () => {
  const meta = { shape: [1, 721, 1440], chunks: [1, 721, 1440],
    dtype: '<f4', compressor: { id: 'blosc' } };
  const axes = { t: 0, y: 1, x: 2 };
  const blocksize = 524288;
  for (const rowRange of [{ i0: 0, i1: 720 }, { i0: 700, i1: 720 }]) {
    const ranges = [{ i0: 0, i1: 0 }, rowRange, { i0: 0, i1: 1439 }];
    const saving = chunkstats.savingVsWholeChunk({ meta, ranges, blocksize, axes });
    assert(saving.blocksFetched === saving.blocksWhole && saving.saved === 0,
      `rows ${rowRange.i0}-${rowRange.i1}: ${JSON.stringify(saving)}`);
  }
});

await test('the card declines layouts the reader cannot block-read', () => {
  const axes = { t: 0, y: 1, x: 2 };
  const meta = { shape: [1, 721, 1440], chunks: [1, 721, 1440],
    dtype: '<f4', compressor: { id: 'blosc' } };
  const ranges = [{ i0: 0, i1: 0 }, { i0: 248, i1: 249 },
    { i0: 278, i1: 279 }];
  const saving = (m, r, b, a) =>
    chunkstats.savingVsWholeChunk({ meta: m, ranges: r, blocksize: b, axes: a });
  assert(saving({ ...meta, compressor: { id: 'zstd' } }, ranges, 524288, axes) === null,
    'non-blosc cannot save blocks');
  assert(saving(meta, ranges, 0, axes) === null, 'unknown blocksize cannot be priced');
  assert(saving(meta, [ranges[0], null, ranges[2]], 524288, axes) === null,
    'empty selection has no saving');
  const wide = { ...meta, shape: [144, 128, 256], chunks: [144, 128, 256] };
  assert(saving(wide, ranges, 524288, axes) === null,
    'repeating time axis makes rows noncontiguous');
  const timeRows = { ...meta, shape: [1, 8, 256], chunks: [1, 8, 256] };
  assert(saving(timeRows, [{ i0: 0, i1: 0 }, { i0: 0, i1: 0 },
    { i0: 0, i1: 255 }], 1024, { t: 1, y: 0, x: 2 }) === null,
  'time in the row position must agree with rowsFor and decline');
});

console.log('[strided chunk arithmetic]');

test('a stride touches only the chunks it lands in', () => {
  /* Three regimes have different costs: below the chunk width several
     selected indices share a chunk; at it each index has a chunk; above it
     whole chunks are skipped. ERA5's one-timestep chunks pay in full. */
  const meta = { shape: [100, 4, 4], chunks: [10, 4, 4], dtype: '<f4' };
  const full = selectChunks(meta,
    [{ i0: 0, i1: 99 }, { i0: 0, i1: 3 }, { i0: 0, i1: 3 }]);
  assert(full.stats.chunksTouched === 10, `unstrided is ${full.stats.chunksTouched}`);
  assert(full.stats.valuesNeeded === 1600, `unstrided needs ${full.stats.valuesNeeded}`);

  const half = selectChunks(meta,
    [{ i0: 0, i1: 99, step: 2 }, { i0: 0, i1: 3 }, { i0: 0, i1: 3 }]);
  assert(half.stats.chunksTouched === 10, `step 2 is ${half.stats.chunksTouched}`);
  assert(half.stats.valuesNeeded === 800, `step 2 needs ${half.stats.valuesNeeded}`);

  const each = selectChunks(meta,
    [{ i0: 0, i1: 99, step: 10 }, { i0: 0, i1: 3 }, { i0: 0, i1: 3 }]);
  assert(each.stats.chunksTouched === 10, `step 10 is ${each.stats.chunksTouched}`);
  assert(each.stats.valuesNeeded === 160, `step 10 needs ${each.stats.valuesNeeded}`);

  const skip = selectChunks(meta,
    [{ i0: 0, i1: 99, step: 20 }, { i0: 0, i1: 3 }, { i0: 0, i1: 3 }]);
  assert(skip.stats.chunksTouched === 5, `step 20 is ${skip.stats.chunksTouched}`);
  assert(skip.stats.valuesNeeded === 80, `step 20 needs ${skip.stats.valuesNeeded}`);
});

test('the counted chunks are the chunks that get enumerated', () => {
  /* If enumeration ignores stride, the cost card describes a different read. */
  const meta = { shape: [100, 4, 4], chunks: [10, 4, 4], dtype: '<f4' };
  for (const [step, expected] of [[1, 10], [2, 10], [3, 10], [10, 10], [20, 5], [33, 4]]) {
    const r = selectChunks(meta,
      [{ i0: 0, i1: 99, step }, { i0: 0, i1: 3 }, { i0: 0, i1: 3 }], { keys: true });
    assert(r.stats.chunksTouched === expected,
      `step ${step}: counted ${r.stats.chunksTouched}, wanted ${expected}`);
    assert(r.keys.length === r.stats.chunksTouched,
      `step ${step}: counted ${r.stats.chunksTouched}, enumerated ${r.keys.length}`);
  }
});

test('a chunk in ERA5 holds one timestep, so a stride pays in full', () => {
  const era5 = { shape: [92044, 721, 1440], chunks: [1, 721, 1440], dtype: '<f4' };
  const base = selectChunks(era5,
    [{ i0: 0, i1: 43831 }, { i0: 300, i1: 301 }, { i0: 8, i1: 9 }]);
  const strided = selectChunks(era5,
    [{ i0: 0, i1: 43831, step: 2 }, { i0: 300, i1: 301 }, { i0: 8, i1: 9 }]);
  assert(base.stats.chunksTouched === 43832, `base ${base.stats.chunksTouched}`);
  assert(strided.stats.chunksTouched === 21916,
    `strided ${strided.stats.chunksTouched}, wanted exactly half`);
  assert(strided.stats.valuesNeeded === 87664, `strided needs ${strided.stats.valuesNeeded}`);
});

/* These exercise the pre-discovery path, which needs the hardcoded catalog and
   the hand-drawn outlines. Both are parked while the fetching path is being
   tested, so this suite reports skipped rather than failing -- restore them in
   lib/catalog.mjs and lib/gazetteer.mjs to run it again. */
/* Above the guard below, which EXITS rather than skips: anything after it has
   never run while the hardcoded catalog is disabled. These need no catalog. */
test('one ceiling, in bytes, and a percentile is measured against it', () => {
  /* There were two: a byte cap the gate refused on, and a count of 10,000,000
     retained values. A count is a proxy for memory, and a proxy that can
     disagree with what it stands for is worse than no second guard -- 88
     million values is 0.7 GB, which a 3 GB cap allows and the count refused.

     accumulatorBytes takes the retained count now, because a percentile keeps
     every value in order to sort it, and that is the memory being capped.
     Without it the function returned 8 bytes a CELL and missed the whole cost. */
  const cells = 100;
  /* Not compared against another op: a percentile holds only `count` plus what
     it keeps, where a mean also holds `sum`. The invariant is that keeping
     nothing adds nothing, so every streaming caller is unaffected. */
  const base = accumulatorBytes('percentile', cells);
  assert(accumulatorBytes('percentile', cells, 0) === base,
    'retaining nothing costs what the bare arrays cost');
  assert(accumulatorBytes('mean', cells, 0) === accumulatorBytes('mean', cells),
    'a streaming op is unchanged by the new parameter');
  assert(accumulatorBytes('percentile', cells, 1_000_000) === base + 8 * 1_000_000,
    'a retained value is eight bytes, and the function must say so');
  assert(accumulatorBytes('percentile', 1, 88_476_000) < memoryCapBytes(),
    `88.5M retained values is ${(accumulatorBytes('percentile', 1, 88_476_000) / 1e9).toFixed(2)} GB, `
    + `which must fit under the ${(memoryCapBytes() / 1e9).toFixed(0)} GB cap`);
});

test('the pool charges a partition once, not once per worker', () => {
  /* The streaming arrays ARE per-worker -- the pool holds one accumulator each,
     which is the half of bug #4 memoryForGrid owns. The retained values are
     not: the workers hold PARTITIONS of one set, and foldBand merges them into
     one `whole`. Charging them per worker multiplied a percentile by the thread
     count, so 0.7 GB of values was weighed as 5.7 GB against the cap.

     Merging concatenates, which allocates the result before releasing either
     source, so the union is charged twice -- RETAINED_MERGE_FACTOR. */
  const cells = 1000, retained = 50_000;
  const one = accumulatorPeakBytes('percentile', cells, retained, 1);
  const eight = accumulatorPeakBytes('percentile', cells, retained, 8);
  const streaming = accumulatorBytes('percentile', cells);
  assert(eight - one === streaming * 7,
    `eight workers cost ${eight - one} more than one; only the streaming `
    + `arrays (${streaming} each) are per-worker`);
  assert(one === streaming + 8 * retained * RETAINED_MERGE_FACTOR,
    `one worker holds ${one}`);
  assert(accumulatorPeakBytes('mean', cells, 0, 8) === accumulatorBytes('mean', cells) * 8,
    'a streaming op is unaffected by any of this');
});

test('a percentile is bounded even when nothing else can be sized', () => {
  /* The hole removing the count ceiling opened, closed. peakMemoryBytes needs a
     catalog entry to size a chunk from; a discovered source has none and gets
     null, and the note at that line says memory is then not the binding
     constraint -- true of a streaming fold, which holds one message whatever
     the window. Not true of a percentile: it retains the SELECTION, which is
     format-independent, so it is the one op that can be charged when nothing
     else can. Without this the query that started all of this came back
     confirmable, and the person could insist their way into an OOM. */
  const ds = {
    id: 'discovered', variables: [], axes: null,
    store: { url: 'https://example.invalid/x.grib2' }, chunking: { tiled: true },
  };
  const q = {
    variable: 'APCP', time: { start: '2022-01-01', end: '2025-12-31' },
    bbox: [-80.9, 25.1, -80.1, 25.9],
    reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] },
  };
  const huge = { stats: { valuesNeeded: 2_000_000_000, chunksTouched: 48, bytesDecoded: 3.5e8 } };
  const v = checkBudget(ds, q, huge);
  assert(v.memory, 'a percentile must be sized even with no catalog entry');
  assert(v.ok === false && v.confirmable === false,
    `32 GB of retained values must be refused outright, not offered: `
    + `ok=${v.ok} confirmable=${v.confirmable}`);
  assert(/memory/i.test(v.reason), `reason: ${v.reason}`);

  /* And the same path still lets a streaming op through unsized, which is the
     behaviour that note was describing and which must not change. */
  const mean = checkBudget(ds, { ...q, reduce: { op: 'mean', over: ['time'] } }, huge);
  assert(mean.memory === null, 'a streaming fold is still not sized here');
});

test('the cap is three gigabytes, not half of one', () => {
  /* 512 MB refused a 0.7 GB percentile on a 19 GB machine. Three gigabytes
     leaves real headroom inside Node's own 4.4 GB heap limit, which the
     accumulator is not the only thing living in. */
  assert(memoryCapBytes() === 3e9, `${memoryCapBytes()} is not 3 GB`);
});

if (CATALOG.length === 0 || REGIONS.length === 0) {
  console.log('  (skipped: the hardcoded catalog and outlines are disabled)');
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

/* The query at the heart of this fix: "wettest day in Louisiana in 2010". */
const AORC = findDataset('aorc');
const LOUISIANA = regionBbox(findRegion('louisiana'));
const wettestDay = {
  dataset: 'aorc', variable: 'APCP_surface', bbox: LOUISIANA,
  time: { start: '2010-01-01', end: '2010-12-31' },
  reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
};

const GULF = findDataset('gulf-precip');
const gulfWhole = {
  dataset: 'gulf-precip', variable: 'precip', bbox: [-100, 25, -80, 37],
  time: { start: '1990-01-01', end: '2020-12-31' },
  reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
};
const near = (a, b, tol = 0.05) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

console.log('[accumulator size]');
test('the six streaming ops are the ones reduce.mjs can fold', () => {
  assert([...STREAMING].sort().join(',') === 'count,max,mean,min,std,sum',
    [...STREAMING].join(','));
});
test('count keeps only the counter', () => {
  assert(accumulatorBytes('count', 100) === 800, accumulatorBytes('count', 100));
});
test('max keeps the counter and the running extreme', () => {
  assert(accumulatorBytes('max', 100) === 1600, accumulatorBytes('max', 100));
  assert(accumulatorBytes('min', 100) === 1600, accumulatorBytes('min', 100));
});
test('mean and sum keep the counter and a sum', () => {
  assert(accumulatorBytes('mean', 100) === 1600, accumulatorBytes('mean', 100));
  assert(accumulatorBytes('sum', 100) === 1600, accumulatorBytes('sum', 100));
});
test('std also keeps a sum of squares', () => {
  assert(accumulatorBytes('std', 100) === 2400, accumulatorBytes('std', 100));
});
test('a scalar reduction is a handful of bytes whatever the window', () => {
  assert(accumulatorBytes('max', 1) === 16, 'this is the whole point of the fix');
});

console.log('\n[selection shape]');
test('a Louisiana year on AORC is 8737 hourly steps', () => {
  /* Jan 1 00:00 to Dec 31 00:00 inclusive: 364 days of hours, plus one. */
  const s = selectionShape(AORC, wettestDay);
  assert(s.steps === 8737, `steps ${s.steps}`);
});
test('and 272014 cells of 1 km grid', () => {
  const s = selectionShape(AORC, wettestDay);
  assert(s.ny * s.nx === 272014, `cells ${s.ny * s.nx}`);
});
test('the spatial extent does not depend on the window length', () => {
  const short = selectionShape(AORC,
    { ...wettestDay, time: { start: '2010-01-01', end: '2010-02-28' } });
  const long = selectionShape(AORC, wettestDay);
  assert(short.ny === long.ny && short.nx === long.nx, 'lat/lon must be stable');
});
test('a query outside the grid selects nothing', () => {
  assert(selectionShape(AORC, { ...wettestDay, bbox: [100, 60, 110, 70] }) === null,
    'must be null, not an empty shape');
});

console.log('\n[peak memory]');
test('a scalar max over a Louisiana year holds one chunk and two floats', () => {
  const est = estimateCost(AORC, wettestDay);
  const m = peakMemoryBytes(AORC, wettestDay, est, 1);
  assert(near(m.chunkBuffer, 9.44e6), `chunk buffer ${m.chunkBuffer}`);
  assert(m.accumulator === 16, `accumulator ${m.accumulator}`);
  assert(m.total < 10e6, `total ${m.total} must be under 10 MB`);
});
test('peak memory does not grow with the window - the bug, as an assertion', () => {
  const twoMonths = { ...wettestDay, time: { start: '2010-01-01', end: '2010-02-28' } };
  const a = peakMemoryBytes(AORC, twoMonths, estimateCost(AORC, twoMonths), 1);
  const b = peakMemoryBytes(AORC, wettestDay, estimateCost(AORC, wettestDay), 1);
  assert(a.total === b.total,
    `two months held ${a.total} and a year held ${b.total}; a streaming fold holds the same either way`);
});
test('a per-cell mean scales with the grid, not the window', () => {
  const q = { ...wettestDay, reduce: { op: 'mean', over: ['time'] } };
  const m = peakMemoryBytes(AORC, q, estimateCost(AORC, q), 1);
  assert(m.accumulator === 272014 * 16, `accumulator ${m.accumulator}`);
});
test('percentile is the one op that holds everything it reads', () => {
  const q = { ...wettestDay, reduce: { op: 'percentile', q: 95, over: ['time'] } };
  const m = peakMemoryBytes(AORC, q, estimateCost(AORC, q), 1);
  assert(m.accumulator > 10e9, `${m.accumulator} - a year of hourly 1 km is ~19 GB retained`);
});
test('concurrency multiplies only the chunk buffer', () => {
  const est = estimateCost(AORC, wettestDay);
  const one = peakMemoryBytes(AORC, wettestDay, est, 1);
  const twelve = peakMemoryBytes(AORC, wettestDay, est, 12);
  assert(twelve.chunkBuffer === one.chunkBuffer * 12, 'buffers scale');
  /* So does a STREAMING accumulator: one per worker, which is the half of
     bug #4 this file owns. This assertion used to read `=== one.accumulator`
     and was wrong from the day that charge was added -- the exit guard above
     meant it never ran to say so. A percentile's retained values are the part
     that is not per-worker; see the pool test above the guard. */
  assert(twelve.accumulator === one.accumulator * 12, 'so does the accumulator');
});

console.log('\n[estimated time]');
test('a local store pays no per-chunk latency', () => {
  assert(estimateSeconds(GULF, estimateCost(GULF, gulfWhole), 1) < 10,
    'the whole demo store is a few seconds');
});
test('a Louisiana year on AORC is minutes, not hours', () => {
  const s = estimateSeconds(AORC, estimateCost(AORC, wettestDay), 1);
  assert(s > 120 && s < 900, `${s}s - expected roughly 5 minutes`);
});
test('concurrency cuts the latency term and leaves transfer alone', () => {
  const est = estimateCost(AORC, wettestDay);
  const one = estimateSeconds(AORC, est, 1);
  const twelve = estimateSeconds(AORC, est, 12);
  assert(twelve < one, 'must be faster');
  assert(twelve > one / 12, 'transfer does not parallelise away');
});
test('durations read as durations', () => {
  assert(humanSeconds(45) === '45 seconds', humanSeconds(45));
  assert(humanSeconds(329) === 'about 5 minutes', humanSeconds(329));
  assert(humanSeconds(10190) === 'about 3 hours', humanSeconds(10190));
});

console.log('\n[the gate]');
test('the demo store answers its whole 31 years without being asked', () => {
  const g = checkBudget(GULF, gulfWhole, estimateCost(GULF, gulfWhole));
  assert(g.ok === true, `refused: ${g.reason}`);
});

test('the wettest day in Louisiana in 2010 is offered, not refused', () => {
  const g = checkBudget(AORC, wettestDay, estimateCost(AORC, wettestDay));
  assert(g.ok === false, 'it is slow enough to be worth confirming');
  assert(g.confirmable === true,
    `this is the bug: a 9 MB streaming fold must never be flatly refused (${g.reason})`);
  assert(/minutes/.test(g.reason), `reason should quote a duration: ${g.reason}`);
});

test('splitting that query into six reads MORE, so the gate must not force it', () => {
  const t0 = Date.parse('2010-01-01');
  let split = 0;
  for (let i = 0; i < 6; i++) {
    const start = new Date(t0 + i * (365 / 6) * 86400000).toISOString().slice(0, 10);
    const end = new Date(t0 + (i + 1) * (365 / 6) * 86400000).toISOString().slice(0, 10);
    split += estimateCost(AORC, { ...wettestDay, time: { start, end } }).stats.bytesDecoded;
  }
  const whole = estimateCost(AORC, wettestDay).stats.bytesDecoded;
  assert(split > whole,
    `six passes read ${split} and one reads ${whole}; boundary chunks are fetched twice`);
  assert(checkBudget(AORC, wettestDay, estimateCost(AORC, wettestDay)).confirmable,
    'so the single pass must remain available');
});

test('a percentile that cannot fit in memory is refused, not offered', () => {
  const q = { ...wettestDay, reduce: { op: 'percentile', q: 95, over: ['time'] } };
  const g = checkBudget(AORC, q, estimateCost(AORC, q));
  assert(g.ok === false && g.confirmable === false, 'patience does not buy memory');
  assert(/memory|retain/i.test(g.reason), g.reason);
});

test('31 years of AORC is past the ceiling and stays refused', () => {
  const q = { ...wettestDay, time: { start: '1990-01-01', end: '2020-12-31' } };
  const g = checkBudget(AORC, q, estimateCost(AORC, q));
  assert(g.ok === false && g.confirmable === false, 'hours is not a confirmable wait');
});

test('a refusal still offers a window that fits', () => {
  const q = { ...wettestDay, time: { start: '1990-01-01', end: '2020-12-31' } };
  const g = checkBudget(AORC, q, estimateCost(AORC, q));
  assert(g.narrower && g.narrower.time.start === '1990-01-01', JSON.stringify(g.narrower));
  assert(g.narrower.days < 11322, 'it must actually be narrower');
});

test('a query selecting nothing is refused without pretending to cost anything', () => {
  const g = checkBudget(AORC, wettestDay, null);
  assert(g.ok === false && g.confirmable === false, 'no estimate, no run');
});

test('the default pool makes that query cheaper without changing the verdict', () => {
  const est = estimateCost(AORC, wettestDay);
  assert(CHUNK_CONCURRENCY > 1, `pool is ${CHUNK_CONCURRENCY}; this test assumes one`);
  assert(estimateSeconds(AORC, est) < estimateSeconds(AORC, est, 1), 'pool must help');
  const g = checkBudget(AORC, wettestDay, est);
  assert(g.ok === false && g.confirmable === true, 'still worth confirming');
  assert(g.memory.total < 100e6, `${g.memory.total} - eight buffers is still small`);
});

test('an unsupported reduction is refused before any arithmetic', () => {
  const q = { ...wettestDay, reduce: { op: 'median', over: ['time'] } };
  const g = checkBudget(AORC, q, estimateCost(AORC, q));
  assert(g.ok === false && g.confirmable === false, 'reduceRange would throw on this');
});

console.log('\n[single-file sources obey the same ceilings]');

test('one GRIB2 message is the peak, not the whole selection', () => {
  /* HRRR: 1799 x 1059 float32 = 7.62 MB decoded per message. */
  const grid = { nx: 1799, ny: 1059, itemsize: 4 };
  const chunkBytes = grid.nx * grid.ny * grid.itemsize;
  assert(Math.abs(chunkBytes - 7.62e6) < 0.05e6, `${chunkBytes} should be ~7.62 MB`);
  const m = memoryForGrid(grid, 'max', 1, 1);
  assert(m.total < 10e6, `${m.total}; one message plus a scalar accumulator`);
});

test('a hundred messages do not raise the peak', () => {
  const grid = { nx: 1799, ny: 1059, itemsize: 4 };
  const one = memoryForGrid(grid, 'max', 1, 1);
  const many = memoryForGrid(grid, 'max', 1, 100);
  assert(one.total === many.total,
    'a streaming fold holds one message however many it reads');
  assert(many.messages === 100, 'the count is recorded, just not charged');
});

test('a derived read holds both component chunks at once', () => {
  /* Two decoded chunks are live before the magnitude replaces them, so the
     chunk buffer is twice what a single-variable read holds. ERA5's chunk is
     one timestep over the whole globe -- 4.15 MB -- so this is 8.3 MB per
     in-flight chunk, times CHUNK_CONCURRENCY. Understating it understates the
     read. */
  const q = { ...wettestDay, reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const one = checkBudget(AORC, q, estimateCost(AORC, q));
  const two = checkBudget(AORC,
    { ...q, derived: { id: 'WIND', kind: 'magnitude', from: ['U', 'V'] } },
    estimateCost(AORC, q));
  assert(two.memory.chunkBuffer === one.memory.chunkBuffer * 2,
    `${two.memory.chunkBuffer} against ${one.memory.chunkBuffer}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
