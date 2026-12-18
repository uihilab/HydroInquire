import assert from 'node:assert/strict';
import '../lib/env.mjs';
import * as modisRun from '../lib/modis-run.mjs';
import { ModisJobs, estimateModisCost, findModisCoverageGaps } from '../lib/modis-run.mjs';
import { makeModisFold } from '../lib/modis-analysis.mjs';

const item = (id = 'one') => ({
  id, properties: { 'proj:shape': [100, 200], datetime: '2010-01-01T00:00:00Z' },
  assets: Object.fromEntries(['LST_Day_1km', 'QC_Day', 'Clear_sky_days'].map((key) =>
    [key, { 'file:size': 1000, href: `https://modiseuwest.blob.core.windows.net/data/${key}.tif?secret=hidden` }])) ,
});
const plan = {
  family: 'MODIS', product: 'MOD11A2.061', collection: 'modis-11A2-061', platform: 'Terra',
  bbox: [-124, 24, -67, 49], time: { start: '2010-01-01', end: '2010-12-31' },
  variable: 'LST_Day_1km', place: 'Contiguous United States',
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
};

const yearManifest = ['h10v04', 'h11v04'].flatMap((tile) =>
  Array.from({ length: 46 }, (_, k) => {
    const doy = k * 8 + 1;
    const date = new Date(Date.UTC(2020, 0, doy)).toISOString().slice(0, 10);
    return { ...item(`MOD11A2.A2020${String(doy).padStart(3, '0')}.${tile}`),
      properties: { ...item().properties, datetime: `${date}T00:00:00Z` } };
  }));
const yearPlan = { ...plan, time: { start: '2020-01-01', end: '2020-12-31' } };
const foldedCell = (runPlan, readings, ids = ['one']) => {
  const cell = { lat: 40.75, lon: -104.75, itemIds: ids };
  const fold = makeModisFold(runPlan);
  for (const [date, value, coverage = 1] of readings) fold.fold(cell, date, value, coverage);
  return new Map([['cell', cell]]);
};

const planGate = new ModisJobs({ memoryCapBytes: 1e9 });
assert.equal(planGate.analyzeImpl, undefined, 'the seasonal analyzer seam is retired');
await assert.rejects(planGate.cost({ ...plan, reduce: undefined }, [item()]),
  /planned operation|reduce/i);

console.log('\nComposite thinning follows one calendar on every tile');
{
  assert.equal(yearManifest.length, 92);
  assert.equal(new Set(yearManifest.map((x) => x.properties.datetime)).size, 46,
    'fixture has 46 real composite dates');
  assert.equal(yearManifest.at(-1).properties.datetime.slice(0, 10), '2020-12-26');
  assert.equal(typeof modisRun.thinComposites, 'function');
  assert.equal(typeof modisRun.compositeIndex, 'function');
  for (const [stride, perTile] of [[1, 46], [2, 23], [4, 12]]) {
    const kept = modisRun.thinComposites(yearManifest, stride);
    assert.equal(kept.length, 2 * perTile);
    const dates = ['h10v04', 'h11v04'].map((tile) => kept.filter((x) => x.id.endsWith(tile))
      .map((x) => x.properties.datetime));
    assert.equal(dates[0].length, perTile, 'the selection contains real items');
    assert.deepEqual(dates[0], dates[1], 'tile borders use the same dates');
  }
  assert.equal(modisRun.compositeIndex({ id: 'MOD11A2.A2020361.h10v04', properties: {} }), 45,
    'an id supplies the date when datetime is absent');
}

console.log('\nThinning keeps composites in each requested year');
{
  assert.equal(modisRun.scheduledDays, undefined, 'the seasonal denominator is retired');
  const years = [2020, 2021];
  const manifest = years.flatMap((year) => [1, 9, 17, 25]
    .map((day) => item(`MOD11A2.A${year}${String(day).padStart(3, '0')}.h10v04`)));
  for (const stride of [1, 2, 4]) {
    const kept = modisRun.thinComposites(manifest, stride);
    assert.deepEqual([...new Set(kept.map((x) => Number(x.id.match(/A(\d{4})/)[1])))], years,
      'each planned year retains at least one source composite');
  }
}

console.log('\nOne manifest prices three runnable jobs');
{
  assert.equal(yearManifest.length, 92, 'fixture contains two complete tile years');
  const jobs = new ModisJobs({ memoryCapBytes: 1e9 });
  const priced = await jobs.cost(yearPlan, yearManifest);
  assert.equal(priced.itemCount, 92, 'top-level fields still describe the full run');
  assert.equal(priced.cost.requestedBytes, 92 * 3000);
  assert.ok(Array.isArray(priced.options), 'the cost offers three choices');
  assert.deepEqual(priced.options.map((x) => [x.stride, x.itemCount, x.cost.requestedBytes]),
    [[1, 92, 92 * 3000], [2, 46, 46 * 3000], [4, 24, 24 * 3000]]);
  assert.deepEqual(priced.options.map((x) => x.cost.requestedPixels),
    [92, 46, 24].map((count) => count * 60000));
  assert.equal(new Set(priced.options.map((x) => x.jobId)).size, 3, 'each choice owns a run');
  assert.equal(priced.options[0].jobId, priced.jobId);
  assert.match(priced.options[1].tradeoff, /46 of 92 items, about half the download and time/);
  assert.match(priced.options[1].tradeoff, /each value rests on about half of the composites/i);
  assert.match(priced.options[2].tradeoff, /24 of 92 items, about a quarter the download and time/);
  assert.match(priced.options[2].tradeoff, /each value rests on about a quarter of the composites/i);
  assert.match(priced.options[2].tradeoff, /four times as much/);
  for (const option of priced.options.slice(1)) {
    assert.match(option.tradeoff, /every period is still covered/i);
    assert.doesNotMatch(option.tradeoff, /season|summer trend/i);
  }
}

console.log('\nA thinned job reads its selected items into the planned fold');
{
  const seen = [];
  const jobs = new ModisJobs({ memoryCapBytes: 1e9,
    readImpl: async (items) => {
      seen.push(items.map((x) => x.id));
      return { cells: foldedCell(yearPlan, [['2020-06-01', 300]]),
        stats: { filesRead: items.length * 3, filesFailed: 0 } };
    },
  });
  const priced = await jobs.cost(yearPlan, yearManifest);
  const result = await jobs.run(priced.options[1].jobId);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].length, 46, 'the reader got real selected items');
  assert.ok(seen[0].every((id) => (Number(id.match(/\.A2020(\d{3})\./)[1]) - 1) % 16 === 0));
  assert.equal(result.itemIds.length, 46);
  assert.equal(result.provenance.coverageGaps.count, 0,
    'intentionally skipped composites are not catalogue gaps');
  assert.deepEqual(result.values, [300], 'a thinned planned mean still returns its value');
  assert.equal(result.thinned.stride, 2);
  assert.equal(result.thinned.tradeoff, priced.options[1].tradeoff);
  assert.equal(result.provenance.limitations[0], priced.options[1].tradeoff);
}

console.log('\nRetrying a thinned job reads only its own failed items');
{
  const selected = yearManifest.slice(0, 8);
  assert.equal(selected.length, 8);
  const seen = [];
  const jobs = new ModisJobs({ memoryCapBytes: 1e9, retryWaitsMs: [],
    readImpl: async (items) => {
      seen.push(items.map((x) => x.id));
      const failed = seen.length === 1 ? items.at(-1) : null;
      return { cells: new Map(), stats: { filesFailed: failed ? 1 : 0,
        failures: failed ? [{ itemId: failed.id, reason: 'temporary' }] : [] } };
    },
  });
  const priced = await jobs.cost(yearPlan, selected);
  const thin = priced.options[1];
  assert.equal(thin.itemCount, 4, 'the selected fixture has four kept items');
  await assert.rejects(jobs.run(thin.jobId), /incomplete/);
  await jobs.run(thin.jobId);
  assert.equal(seen[0].length, 4);
  assert.deepEqual(seen[1], [seen[0].at(-1)], 'the retry sees only the failed kept item');
}

console.log('\nMODIS cost and run gate');
{
  const gaps = findModisCoverageGaps([
    { id: 'MOD11A2.A2010001.h10v04' }, { id: 'MOD11A2.A2010009.h10v04' },
  ], { start: '2010-01-01', end: '2010-12-31' });
  assert.equal(gaps.knownTiles, 1);
  assert.equal(gaps.count, 44);
  assert.deepEqual(gaps.examples[0], { tile: 'h10v04', year: 2010, dayOfYear: 17 });
}
{
  const gaps = findModisCoverageGaps([
    { id: 'MOD11A2.A2010001.h10v04' },
    { id: 'MOD11A2.A2011001.h10v04' },
    { id: 'MOD11A2.A2011001.h11v04' },
  ], { start: '2010-01-01', end: '2011-12-31' });
  assert.equal(gaps.count, 181,
    'include all composites for the completely missing tile-year even if that tile appears in another year');
}
console.log('\nThe cost has no retired summer-trend note');
{
  const jobs = new ModisJobs({ memoryCapBytes: 1e9 });
  const cost = await jobs.cost(plan, [item()]);
  assert.equal(cost.summerTrendNote, undefined);
}
console.log('\nThe estimate follows the planned operation');
{
  const mean = estimateModisCost(yearManifest, { plan: { ...yearPlan,
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } }, bbox: plan.bbox });
  const percentile = estimateModisCost(yearManifest, { plan: { ...yearPlan,
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] } }, bbox: plan.bbox });
  assert.ok(percentile.aggregationBytes > mean.aggregationBytes * 8,
    `percentile ${percentile.aggregationBytes} should dwarf mean ${mean.aggregationBytes}`);
  const jobs = new ModisJobs({ memoryCapBytes: 1e9 });
  const priced = await jobs.cost({ ...yearPlan,
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] } }, yearManifest);
  assert.ok(priced.options[1].cost.memoryBytes < priced.options[0].cost.memoryBytes);
  assert.ok(priced.options[2].cost.memoryBytes < priced.options[1].cost.memoryBytes);
}
{
  const long = Array.from({ length: 18 }, (_, i) =>
    yearManifest.map((entry) => {
      const year = 2003 + i;
      const date = entry.properties.datetime.replace('2020', String(year));
      return { ...entry, id: entry.id.replace('2020', String(year)),
        properties: { ...entry.properties, datetime: date } };
    })).flat();
  let reads = 0;
  const jobs = new ModisJobs({ readImpl: async () => { reads++; throw new Error('must not read'); } });
  const priced = await jobs.cost({ ...plan, time: { start: '2003-01-01', end: '2020-12-31' },
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] } }, long);
  assert.equal(priced.cost.allowed, false);
  await assert.rejects(jobs.run(priced.jobId), /refused before any pixel read/);
  assert.equal(reads, 0);
}

console.log('\nThe estimate counts the reads in flight');
{
  /* The item publishes three 1000-byte compressed files. Only decode threads
     hold crops; in-flight downloads hold compressed bytes. */
  const oldThreads = process.env.HYDROINQUIRE_DECODE_THREADS;
  process.env.HYDROINQUIRE_DECODE_THREADS = '2';
  try {
    const at = (concurrency, rows = [item()]) => estimateModisCost(rows,
      { memoryCapBytes: 1e9, concurrency }).memoryBytes;
    assert.equal(at(8) - at(4), 4 * 3000,
      'each extra item in flight holds three compressed files');
    assert.equal(at(4) - at(2), 2 * 3000,
      'the two decode threads remain fixed while downloads widen');
    assert.equal(at(4, [item('first'), item('second')]) - at(4), 3 * 100 * 200 * 4,
      'a second item lets the second thread hold three more decoded crops');
    assert.equal(estimateModisCost([item()], { memoryCapBytes: 1e9 }).memoryBytes, at(16),
      'the estimate uses the 16-item reader default');
    const missing = { ...item(), assets: {} };
    assert.equal(at(4, [missing]) - at(4), 4 * (100 * 200 * 4 - 3000),
      'missing sizes use the per-band raster-byte estimates');
    const threaded = at(4);
    process.env.HYDROINQUIRE_DECODE_THREADS = '0';
    assert.equal(threaded - estimateModisCost([item()], { memoryCapBytes: 1e9, concurrency: 4 }).memoryBytes, 3 * 100 * 200 * 4,
    'threaded crops vanish when decode threads are disabled');
  } finally {
    if (oldThreads === undefined) delete process.env.HYDROINQUIRE_DECODE_THREADS;
    else process.env.HYDROINQUIRE_DECODE_THREADS = oldThreads;
  }
}
{
  const cost = estimateModisCost([item()], { memoryCapBytes: 1e9 });
  assert.equal(cost.fileCount, 3);
  assert.equal(cost.requestedBytes, 3000);
  assert.equal(cost.requestedPixels, 60_000);
  assert.equal(cost.allowed, true);
  assert.equal(JSON.stringify(cost).includes('secret'), false);
  assert.equal(estimateModisCost([item()], { memoryCapBytes: 10e6 }).allowed, false,
    'an estimate above the budget is refused');
}
{
  /* Sizes omitted by the catalogue: bytes are estimated from proj:shape and the
     band's pixel width (LST_Day_1km uint16, QC_Day and Clear_sky_days uint8),
     and missing sizes no longer block the run. */
  const cost = estimateModisCost([{ ...item(), assets: {} }], { memoryCapBytes: 1e9 });
  assert.equal(cost.allowed, true);
  assert.equal(cost.requestedBytes, 100 * 200 * 4);
  assert.equal(cost.requestedBytesIsEstimate, true);
  assert.equal(cost.estimatedAssetCount, 3);
  assert.equal(cost.assetSizesAvailable, false);
  assert.match(cost.limitation, /uncompressed upper bound/);
  assert.match(cost.limitation, /whole files/i);
}
{
  /* The live shape: 750 items, every size missing, real proj:shape [1200, 1200]. */
  const live = Array.from({ length: 750 }, (_, i) => ({ id: `live${i}`,
    properties: { 'proj:shape': [1200, 1200] }, assets: {} }));
  const cost = estimateModisCost(live, { });
  assert.equal(cost.allowed, true, 'a CONUS year with no published sizes is allowed when memory fits');
  assert.equal(cost.requestedBytes, 750 * 1200 * 1200 * 4);
  assert.equal(cost.requestedBytesIsEstimate, true);
  assert.equal(cost.estimatedAssetCount, 2250);
}
{
  /* Partly known: known sizes are kept, only the missing asset is estimated. */
  const partial = item();
  delete partial.assets.QC_Day['file:size'];
  const cost = estimateModisCost([partial], { memoryCapBytes: 1e9 });
  assert.equal(cost.requestedBytes, 2000 + 100 * 200);
  assert.equal(cost.estimatedAssetCount, 1);
  assert.equal(cost.requestedBytesIsEstimate, true);
}
{
  const cost = estimateModisCost([item()], { memoryCapBytes: 1e9 });
  assert.equal(cost.requestedBytesIsEstimate, false, 'all sizes present: not an estimate');
  assert.equal(cost.estimatedAssetCount, 0);
  assert.match(cost.limitation, /full COG asset sizes/);
  const over = estimateModisCost([{ ...item(), assets: {} }], { memoryCapBytes: 10e6 });
  assert.equal(over.allowed, false, 'memory over the cap still refuses, sizes or not');
}
{
  let reads = 0;
  const jobs = new ModisJobs({ memoryCapBytes: 1,
    readImpl: async () => { reads += 1; throw new Error('must not read'); },
  });
  const approval = await jobs.cost(plan, [item()]);
  assert.equal(approval.cost.allowed, false);
  await assert.rejects(jobs.run(approval.jobId), /refused before any pixel read/);
  assert.equal(reads, 0, 'an over-budget run makes no pixel requests');
  assert.equal(JSON.stringify(approval).includes('secret'), false, 'signed links never leave the server');
}
{
  let reads = 0;
  const jobs = new ModisJobs({ memoryCapBytes: 1e9,
    readImpl: async (items, options) => {
      reads += 1;
      assert.equal(items[0].id, 'one');
      assert.deepEqual(options.bbox, plan.bbox);
      return { cells: new Map(), stats: { filesAttempted: 3, filesRead: 3, filesFailed: 0, pixelDaysValid: 50 } };
    },
  });
  const approval = await jobs.cost(plan, [item()]);
  const result = await jobs.run(approval.jobId);
  assert.equal(reads, 1);
  assert.deepEqual(result.values, [null], 'no source cells yields no invented value');
  assert.equal(result.read.pixelDaysValid, 50);
  assert.match(result.provenance.limitations[0], /estimate/i);
  assert.equal(JSON.stringify(result).includes('secret'), false);
  await assert.rejects(jobs.run(approval.jobId), /already been run/);
}
{
  let reads = 0;
  const jobs = new ModisJobs({ memoryCapBytes: 1e9, sleepImpl: async () => {},
    readImpl: async () => { reads += 1; return { cells: new Map(), stats: { filesFailed: 1, filesAttempted: 3 } }; },
  });
  const approval = await jobs.cost(plan, [item()]);
  await assert.rejects(jobs.run(approval.jobId), /incomplete/);
  assert.equal(reads, 1);
}
{
  const items = [item('first'), item('second')];
  let reads = 0;
  const jobs = new ModisJobs({ memoryCapBytes: 1e9, sleepImpl: async () => {},
    readImpl: async (pending) => {
      reads += 1;
      if (reads > 1 && reads < 4) return { cells: new Map(), stats: { filesAttempted: 3, filesRead: 0, filesFailed: 1,
        failures: [{ itemId: 'second', reason: 'https://blob.invalid/file.tif?sig=private' }] } };
      if (reads === 1) {
        assert.deepEqual(pending.map((x) => x.id), ['first', 'second']);
        return { cells: foldedCell(plan, [['2010-01-01', 280, 0.75]], ['first']),
          stats: { filesAttempted: 6, filesRead: 3, filesFailed: 1,
            failures: [{ itemId: 'second', reason: 'https://blob.invalid/file.tif?sig=private' }] } };
      }
      assert.deepEqual(pending.map((x) => x.id), ['second'], 'completed items are not read again');
      return { cells: foldedCell(plan, [['2010-01-02', 290, 0.5]], ['second']),
        stats: { filesAttempted: 3, filesRead: 3, filesFailed: 0, failures: [] } };
    },
  });
  const approval = await jobs.cost(plan, items);
  await assert.rejects(jobs.run(approval.jobId), (error) => {
    assert.match(error.message, /incomplete/);
    assert.equal(error.message.includes('sig=private'), false, 'raw asset errors do not escape the server');
    return true;
  });
  const result = await jobs.run(approval.jobId);
  assert.equal(reads, 4);
  assert.ok(Math.abs(result.values[0] - (280 * 0.75 + 290 * 0.5) / 1.25) < 1e-10);
  assert.deepEqual(result.itemIds, ['first', 'second']);
  assert.equal(result.read.filesRead, 6);
  assert.equal(result.read.retriedItems, 1);
}
{
  /* A later successful item joins a held planned mean without re-reading the
     first one: 280, 290 and 290 K across three valid days gives 286.67 K. */
  const items = [item('first'), item('second')];
  let reads = 0;
  const jobs = new ModisJobs({ memoryCapBytes: 1e9, sleepImpl: async () => {},
    readImpl: async () => {
      reads += 1;
      if (reads > 1 && reads < 4) return { cells: new Map(),
        stats: { filesFailed: 1, failures: [{ itemId: 'second', reason: 'x' }] } };
      return reads === 1
        ? { cells: foldedCell(plan, [['2010-01-01', 280]], ['first']),
          stats: { filesFailed: 1, failures: [{ itemId: 'second', reason: 'x' }] } }
        : { cells: foldedCell(plan, [['2010-01-02', 290], ['2010-01-03', 290]], ['second']),
          stats: { filesFailed: 0, failures: [] } };
    },
  });
  const approval = await jobs.cost(plan, items);
  await assert.rejects(jobs.run(approval.jobId), /incomplete/);
  const result = await jobs.run(approval.jobId);
  assert.ok(Math.abs(result.values[0] - (280 + 290 + 290) / 3) < 1e-10);
  assert.deepEqual(result.itemIds, ['first', 'second']);
}
console.log('\nA transient item failure is retried within the run');
{
  const items = [item('first'), item('flaky')];
  const waits = [], seen = [];
  let reads = 0;
  const jobs = new ModisJobs({ memoryCapBytes: 1e9, sleepImpl: async (ms) => { waits.push(ms); },
    readImpl: async (pending) => {
      reads += 1; seen.push(pending.map((x) => x.id));
      const failFlaky = reads === 1;
      return { cells: new Map(), stats: { filesAttempted: 3, filesRead: 3, filesFailed: failFlaky ? 1 : 0,
        failures: failFlaky ? [{ itemId: 'flaky', reason: 'timeout' }] : [] } };
    },
  });
  const approval = await jobs.cost(plan, items);
  const result = await jobs.run(approval.jobId);
  assert.equal(result.read.retriedItems, 1);
  assert.deepEqual(seen, [['first', 'flaky'], ['flaky']], 'only the failed item is read again');
  assert.deepEqual(waits, [2000], 'one wait before the one extra pass');
}
console.log('\nAn item that keeps failing is refused after three passes, with its reason');
{
  const items = [item('first'), ...Array.from({ length: 12 }, (_, i) => item(`bad${i}`))];
  const waits = [];
  let reads = 0;
  const jobs = new ModisJobs({ memoryCapBytes: 1e9, sleepImpl: async (ms) => { waits.push(ms); },
    readImpl: async (pending) => {
      reads += 1;
      const bad = pending.filter((x) => x.id.startsWith('bad'));
      return { cells: new Map(), stats: { filesFailed: bad.length,
        failures: bad.map((x) => ({ itemId: x.id, reason: `read ${x.id} https://blob.invalid/f.tif?sig=private failed` })) } };
    },
  });
  const approval = await jobs.cost(plan, items);
  await assert.rejects(jobs.run(approval.jobId), (error) => {
    assert.match(error.message, /incomplete \(12 items failed\)/);
    assert.match(error.message, /bad0: read bad0 /);
    assert.equal(error.message.includes('sig=private'), false, 'reasons are redacted');
    assert.match(error.message, /and 2 more/);
    assert.equal(error.message.includes('bad11:'), false, 'listing is capped at 10');
    assert.equal(error.retryable, true, 'the page may offer a retry');
    return true;
  });
  assert.equal(reads, 3);
  assert.deepEqual(waits, [2000, 5000]);
}
{
  const jobs = new ModisJobs({ searchImpl: async () => [item()] });
  const approval = await jobs.cost(plan);
  assert.equal(approval.itemCount, 1);
}

console.log('\nThe job keeps one counter across its passes');
{
  /* The reader bumps progress.done per item it was given; the job sets the
     total and where each pass starts, so a retry carries on rather than
     restarting at zero. */
  const items = [item('a'), item('b'), item('c'), item('d')];
  const emptyRead = (failed = []) => ({ cells: new Map(), stats: { filesAttempted: 3, filesRead: 3,
    filesFailed: failed.length, failures: failed.map((itemId) => ({ itemId, reason: 'dropped' })) } });
  {
    const progress = {};
    const jobs = new ModisJobs({ memoryCapBytes: 1e9, sleepImpl: async () => {},
      readImpl: async (pending, options) => {
        assert.equal(options.progress, progress, 'the read is handed the job caller\'s counter');
        assert.equal(options.progress.total, 4);
        assert.equal(options.progress.retrying, 0, 'the first pass is not a retry');
        for (const _ of pending) options.progress.done += 1;
        return emptyRead();
      },
    });
    const approval = await jobs.cost(plan, items);
    await jobs.run(approval.jobId, { progress });
    assert.equal(progress.total, 4);
    assert.equal(progress.done, progress.total, 'a clean run ends with done === total');
  }
  {
    const progress = {};
    const passes = [];
    let reads = 0;
    const jobs = new ModisJobs({ memoryCapBytes: 1e9, sleepImpl: async () => {},
      readImpl: async (pending, options) => {
        reads += 1;
        passes.push({ startDone: options.progress.done, retrying: options.progress.retrying,
          total: options.progress.total, given: pending.length });
        for (const _ of pending) options.progress.done += 1;
        return emptyRead(reads === 1 ? ['c'] : []);
      },
    });
    const approval = await jobs.cost(plan, items);
    await jobs.run(approval.jobId, { progress });
    assert.equal(passes.length, 2, 'one item failed once, so there is one retry pass');
    assert.deepEqual(passes[0], { startDone: 0, retrying: 0, total: 4, given: 4 });
    assert.deepEqual(passes[1], { startDone: 3, retrying: 1, total: 4, given: 1 },
      'the retry starts at total - 1 and says how many it is retrying');
    assert.equal(progress.done, 4, 'and ends at the total');
    assert.equal(progress.startedFrom, 0, 'one request, so it started from nothing');
  }
  {
    /* The page re-submits a job whose retries ran out. That request starts
       with three of four done; a time-left figure divided by all four would
       call the last item instant, so the request says where it picked up. */
    let reads = 0;
    const jobs = new ModisJobs({ memoryCapBytes: 1e9, sleepImpl: async () => {}, retryWaitsMs: [],
      readImpl: async (pending, options) => {
        reads += 1;
        for (const _ of pending) options.progress.done += 1;
        return emptyRead(reads === 1 ? ['c'] : []);
      },
    });
    const approval = await jobs.cost(plan, items);
    await assert.rejects(jobs.run(approval.jobId, { progress: {} }), /items failed/);
    const again = {};
    await jobs.run(approval.jobId, { progress: again });
    assert.equal(again.startedFrom, 3, 'the re-submitted request picked up at three done');
    assert.equal(again.done, 4);
  }
  {
    /* The job is usable without a caller's counter, as every existing caller is. */
    const jobs = new ModisJobs({ memoryCapBytes: 1e9,
      readImpl: async (pending, options) => { assert.ok(options.progress, 'the read always gets one'); return emptyRead(); },
    });
    const approval = await jobs.cost(plan, [item('a')]);
    await jobs.run(approval.jobId);
  }
}

console.log('MODIS run tests passed');

console.log('\nMODIS answers use the ordinary run shapes');
const shapedPlan = (reduce, extra = {}) => ({
  ...yearPlan, bbox: [0, 0, 1, 1], time: { start: '2020-01-01', end: '2020-12-31' },
  reduce, views: reduce.over.includes('lat') ? [{ kind: 'number' }] :
    [{ kind: 'map' }, { kind: 'ranking', order: 'high' }], ...extra,
});
const shapeJob = async (configured, samples, stride = 1) => {
  const jobs = new ModisJobs({ memoryCapBytes: 1e9, readImpl: async (_items, options) => {
    assert.deepEqual(options.plan.reduce, configured.reduce);
    const fold = makeModisFold(configured);
    const cells = new Map();
    for (const [key, lat, lon, date, value] of samples) {
      if (!cells.has(key)) cells.set(key, { lat, lon, itemIds: ['one'] });
      fold.fold(cells.get(key), date, value, 1);
    }
    return { cells, stats: { filesRead: 3, filesFailed: 0 } };
  } });
  const priced = await jobs.cost(configured, yearManifest);
  return jobs.run(priced.options.find((x) => x.stride === stride).jobId);
};
{
  const out = await shapeJob(shapedPlan({ op: 'mean', over: ['time', 'lat', 'lon'] }),
    [['a', 0.25, 0.25, '2020-06-01', 300]]);
  assert.deepEqual(out.values, [300]);
  assert.equal(out.summary.mean, 300);
  assert.equal(out.units, 'K');
  assert.equal(out.facts.kind, 'value');
  assert.deepEqual(out.views, [{ kind: 'number' }]);
}
{
  const windows = [
    { label: '2020', start: '2020-01-01', end: '2020-12-31' },
    { label: '2021', start: '2021-01-01', end: '2021-12-31' },
  ];
  const configured = shapedPlan({ op: 'mean', over: ['time', 'lat', 'lon'] }, {
    time: { start: '2020-01-01', end: '2021-12-31' }, windows,
    views: [{ kind: 'line', fit: true }],
  });
  const out = await shapeJob(configured, [
    ['a', 0.25, 0.25, '2020-06-01', 300], ['a', 0.25, 0.25, '2021-06-01', 302],
    ['b', 0.75, 0.75, '2020-06-01', 300],
  ]);
  assert.deepEqual(out.series.map((x) => [x.label, x.value, x.units, x.source]),
    [['2020', 300, 'K', 'MODIS'], ['2021', 302, 'K', 'MODIS']]);
  assert.deepEqual(out.series.map((x) => x.cells), [2, 1],
    'each period reports how many cells contributed data');
  assert.equal(out.zeroBaseline, false);
  assert.equal(out.facts.kind, 'series');
  assert.deepEqual(out.views, [{ kind: 'line', fit: true }]);
}
{
  const geometry = { type: 'Polygon', coordinates: [[[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5], [0, 0]]] };
  const out = await shapeJob(shapedPlan({ op: 'trend', over: ['time'] }, {
    time: { start: '2010-01-01', end: '2020-12-31' }, geometry,
  }), [
    ['a', 0.25, 0.25, '2010-06-01', 300], ['a', 0.25, 0.25, '2020-06-01', 310],
    ['b', 0.25, 0.75, '2010-06-01', 300], ['b', 0.25, 0.75, '2020-06-01', 320],
  ], 2);
  assert.deepEqual(out.shape, [2, 2]);
  assert.deepEqual(out.values, [1, null, null, null]);
  assert.deepEqual(out.lats, [0.25, 0.75]);
  assert.deepEqual(out.lons, [0.25, 0.75]);
  assert.equal(out.units, 'K/year');
  assert.equal(out.facts.kind, 'grid');
  assert.deepEqual(out.views.map((v) => v.kind), ['map', 'ranking']);
  assert.equal(out.thinned.stride, 2);
}
