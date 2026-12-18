#!/usr/bin/env node
// tools/test-reduce.mjs - chunk arithmetic and the reduction that reads it.
//
// The cross-check matters more than the rest: it decodes the same cells twice,
// once through this project's reader and once through hydroslice's, which
// share no code. Agreement there is evidence the zip parsing, the blosc decode
// and the chunk indexing are all right.

import '../lib/env.mjs';
import { rangeOnCoord, polygonMask } from '../lib/reduce.mjs';
import { rangeOn } from '../lib/sources/grid-select.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { selectChunks, itemsize } from '../lib/chunkstats.mjs';
import { openStore, decodeTime } from 'hydroslice';
import { reduceRange, rangeOnTime } from '../lib/reduce.mjs';
import { estimateCost, measureDownload } from '../lib/explain.mjs';
import { CATALOG } from '../lib/catalog.mjs';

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
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

const ZIP = 'data/gulf-precip.zarr.zip';
const bytes = existsSync(ZIP) ? new Uint8Array(readFileSync(ZIP)) : null;
const ds = (id) => CATALOG.find((d) => d.id === id);

console.log('chunk arithmetic and reduction tests\n');

await test('overlap mask keeps a clear east neighbour without changing centre mask', () => {
  const geometry = { type: 'Polygon', coordinates: [[[-0.1, -0.1], [0.6, -0.1],
    [0.6, 0.1], [-0.1, 0.1], [-0.1, -0.1]]] };
  const lats = [-1, 0, 1], lons = [-1, 0, 1];
  assert(String(polygonMask(geometry, lats, lons)) === '0,0,0,0,1,0,0,0,0', 'centre mask');
  assert(String(polygonMask(geometry, lats, lons, { overlap: true })) ===
    '0,0,0,0,1,1,0,0,0', 'overlap mask');
  assert(polygonMask(null, lats, lons, { overlap: true }) === null, 'bbox-only mask');
});
await test('overlap sampling infers cell size when only one latitude row is selected', () => {
  const geometry = { type: 'Polygon', coordinates: [[[0.55, 0.05], [0.65, 0.05],
    [0.65, 0.15], [0.55, 0.15], [0.55, 0.05]]] };
  assert(String(polygonMask(geometry, [0], [0, 1], { overlap: true })) === '0,1',
    'single-row overlap');
});

/* A tiny store fixes the event fold's layout without depending on the demo
   archive or a remote reader. Two observations each day make max observable. */
const eventStart = Date.parse('2021-07-01T00:00:00Z');
const eventStore = {
  async meta() { return { shape: [6, 2, 2], chunks: [6, 2, 2], dtype: '<f4',
    fillValue: -9999, attrs: { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'], units: 'm/s' } }; },
  async coord(name) {
    if (name === 'time') return { values: [0, 12, 24, 36, 48, 60],
      attrs: { units: 'hours since 2021-07-01 00:00:00' } };
    return { values: name === 'lat' ? [33, 34] : [-112, -111], attrs: {} };
  },
  async chunk() { return { values: Float32Array.from([
    1, 2, 3, 4, 5, 1, 2, 3,
    2, 4, 6, 8, 1, 3, 5, 7,
    9, 8, 7, 6, 0, 10, 1, 11,
  ]), compressedLength: 96 }; },
};
const eventQuery = { variable: 'gust', bbox: [-112, 33, -111, 34],
  time: { start: '2021-07-01', end: '2021-07-03' },
  reduce: { op: 'max', over: ['time'] }, resample: { every: 'day', op: 'max' } };

await test('an event read keeps one value per cell per day', async () => {
  const { reduceWithStore } = await import('../lib/reduce.mjs');
  const r = await reduceWithStore(eventStore, { ...eventQuery, event: true });
  assert(String(r.days) === String([0, 1, 2].map(i => eventStart + i * 86400000)), 'days');
  assert(r.cells === 4 && r.cellDays instanceof Float32Array, 'cell layout');
  assert(String(r.cellDays) === String([5, 2, 3, 4, 2, 4, 6, 8, 9, 10, 7, 11]),
    `daily maxima ${r.cellDays}`);
});

await test('an event read past the cell-day cap is refused', async () => {
  const { reduceWithStore } = await import('../lib/reduce.mjs');
  const before = process.env.HYDROINQUIRE_MAX_CELL_DAYS;
  process.env.HYDROINQUIRE_MAX_CELL_DAYS = '8';
  let msg = '';
  try { await reduceWithStore(eventStore, { ...eventQuery, event: true }); }
  catch (e) { msg = e.message; }
  if (before === undefined) delete process.env.HYDROINQUIRE_MAX_CELL_DAYS;
  else process.env.HYDROINQUIRE_MAX_CELL_DAYS = before;
  assert(/8/.test(msg) && /cell.day/i.test(msg), msg);
});

await test('without event, per-cell resample is still refused', async () => {
  const { reduceWithStore } = await import('../lib/reduce.mjs');
  let msg = '';
  try { await reduceWithStore(eventStore, eventQuery); } catch (e) { msg = e.message; }
  assert(msg === 'a per-cell map cannot be resampled yet: one accumulator per day per cell ' +
    'would be gigabytes. Ask for one number over the area, or drop the resampling.', msg);
});

await test('a per-cell map keeps monthly sums alongside its answer', async () => {
  const { reduceWithStore } = await import('../lib/reduce.mjs');
  const r = await reduceWithStore(eventStore, { ...eventQuery,
    resample: undefined, monthly: { window: eventQuery.time } });
  const jan = r.monthly?.months.get(202107);
  assert(jan && r.values.length === 4, 'monthly fold or map answer missing');
  assert(jan.count[0] === 6 && jan.sum[0] === 18,
    `first cell: ${jan.count[0]} readings, sum ${jan.sum[0]}`);
  assert(jan.min[0] === 0 && jan.max[0] === 9,
    `first cell extrema ${jan.min[0]}, ${jan.max[0]}`);
});


/* These exercise the pre-discovery path, which needs the hardcoded catalog and
   the hand-drawn outlines. Both are parked while the fetching path is being
   tested, so this suite reports skipped rather than failing -- restore them in
   lib/catalog.mjs and lib/gazetteer.mjs to run it again. */
const catalogOn = CATALOG.length > 0;
const needCatalog = () => {
  if (!catalogOn) { const e = new Error('catalog disabled'); e.skip = true; throw e; }
};

console.log('[chunk arithmetic]');
await test('reproduces the ERA5 whole-globe chunk cost', () => {
  needCatalog();
  const v = ds('era5').variables[0];
  const steps = 31 * 365.25 * 24 | 0;
  const { stats } = selectChunks({ shape: v.shape, chunks: v.chunks, dtype: '<f4' },
    [{ i0: 0, i1: steps - 1 }, { i0: 300, i1: 316 }, { i0: 1050, i1: 1071 }]);
  assert(near(stats.bytesDecoded, 1.1e12, 0.03), `${stats.bytesDecoded} bytes`);
  assert(near(stats.readAmplification, ds('era5').chunking.regionalAmplification, 0.01),
    `amplification ${stats.readAmplification}`);
});

await test('charges for a whole edge chunk, since Zarr pads them', () => {
  /* 10 values, chunked by 4: index 9 alone still decodes all 4 of chunk 2. */
  const { stats } = selectChunks({ shape: [10], chunks: [4], dtype: '<f4' }, [{ i0: 9, i1: 9 }]);
  assert(stats.chunksTouched === 1, `chunks ${stats.chunksTouched}`);
  assert(stats.valuesDecoded === 4, `decoded ${stats.valuesDecoded}`);
  assert(stats.valuesNeeded === 1, `needed ${stats.valuesNeeded}`);
});

await test('reads every dtype spelling the project mixes', () => {
  for (const [d, n] of [['<f4', 4], ['f4le', 4], ['i2le', 2], ['>f8', 8], ['|u1', 1],
    ['float32', 4], ['int16', 2]])
    assert(itemsize(d) === n, `${d} -> ${itemsize(d)}`);
});

await test('an empty selection costs nothing rather than throwing', () => {
  const { stats } = selectChunks({ shape: [10], chunks: [4], dtype: '<f4' }, [null]);
  assert(stats.chunksTouched === 0 && stats.bytesDecoded === 0, 'should be zero');
});

console.log('\n[a place smaller than one cell]');

await test('a bbox inside a single cell selects that cell, not nothing', () => {
  /* This produced a real plan card reading "Chunks to read 0, Download 0 KB"
     for twenty-one years of Paris. OpenStreetMap's outline is 0.08 deg tall and
     ERA5's spacing is 0.25, so no latitude centre falls inside it -- centre
     inside alone returned null, and null reads as no data. Most cities are
     smaller than a 0.25 deg cell; this is the common case, not an edge one. */
  const lats = [49.25, 49.0, 48.75, 48.5];   /* descending, as ERA5 publishes */
  const r = rangeOnCoord(lats, 48.82, 48.90, false);
  assert(r !== null, 'a sub-cell box must not select nothing');
  assert(r.i0 === r.i1, 'it is one cell');
  assert(r.subCell === true, 'and it must say so, so the caller can warn');
  assert(lats[r.i0] === 48.75, `nearest to 48.86 is 48.75, got ${lats[r.i0]}`);
});

await test('a box nowhere near the grid selects nothing, not its nearest edge', () => {
  /* The other half of the sub-cell rule, and the dangerous half. Snapping to
     the nearest centre is right for a city smaller than a cell; applied to a
     box that is nowhere near the data it answers a question about Kazakhstan
     with a cell from the Gulf of Mexico. Measured against the demo store: a
     bbox of lat 60..70, lon 100..110 returned 64.72 mm instead of NaN. */
  const lats = [37, 36.75, 36.5, 25.25, 25];
  assert(rangeOnCoord(lats, 60, 70, false) === null,
    'a box far north of the grid must select nothing');
  const lons = [-100, -99.75, -80.25, -80];
  assert(rangeOnCoord(lons, 100, 110, false) === null,
    'a box far east of the grid must select nothing');
});

await test('a box just outside the last centre still belongs to that cell', () => {
  /* A centre is the middle of a cell, so the grid covers half a spacing beyond
     the outermost centre. A box in that half still has data; a box past it does
     not. Getting this boundary wrong in either direction is a wrong answer, so
     it is pinned rather than left to the nearest-centre search. */
  const lats = [49.25, 49.0, 48.75, 48.5];        /* 0.25 spacing */
  const inside = rangeOnCoord(lats, 48.40, 48.44, false);
  assert(inside !== null && inside.subCell === true,
    'within half a cell of 48.5 is still that cell');
  assert(lats[inside.i0] === 48.5, `expected 48.5, got ${lats[inside.i0]}`);
  assert(rangeOnCoord(lats, 48.20, 48.30, false) === null,
    'beyond half a cell past the last centre is outside the grid');
});

await test('the two readers agree about which cells a bbox names', () => {
  /* grid-select.mjs:38 states this as an invariant -- "This mirrors
     rangeOnCoord in ../reduce.mjs deliberately: the two readers must agree
     about which cells a bbox names" -- and the fallback calls itself "the same
     fallback". It stopped being the same when only one of them learned that a
     box outside the grid has no cell to snap to, which is how a Zarr question
     refused Kazakhstan while the GRIB2 path answered it with an edge cell.

     Pinned here rather than shared, because reduce.mjs already imports from
     sources/ and a shared module would close a cycle. Duplication that is
     tested is survivable; duplication that is only commented is what drifted. */
  const lats = Array.from({ length: 129 }, (_, i) => 21 + i * 0.25);  /* 21..53 */
  const descending = [49.25, 49.0, 48.75, 48.5];
  const cases = [
    [lats, 60, 70, false, 'far north of the grid'],
    [lats, -40, -30, false, 'far south of it'],
    [descending, 48.82, 48.90, false, 'a sub-cell box inside it'],
    [descending, 48.6, 49.1, false, 'a box containing centres'],
    [descending, 48.40, 48.44, false, 'within half a cell of the last centre'],
    [descending, 48.20, 48.30, false, 'beyond half a cell past it'],
  ];
  for (const [axis, lo, hi, wrap, what] of cases) {
    const mine = rangeOnCoord(axis, lo, hi, wrap);
    const theirs = rangeOn(axis, lo, hi, wrap);
    assert(JSON.stringify(mine) === JSON.stringify(theirs),
      `${what}: reduce says ${JSON.stringify(mine)}, grid-select says ${JSON.stringify(theirs)}`);
  }
});

await test('a box that does contain centres is unchanged', () => {
  const lats = [49.25, 49.0, 48.75, 48.5];
  const r = rangeOnCoord(lats, 48.6, 49.1, false);
  assert(r.i0 === 1 && r.i1 === 2, `got ${JSON.stringify(r)}`);
  assert(!r.subCell, 'a normal selection is not a sub-cell one');
});

await test('the estimate and the reader agree about a sub-cell box', () => {
  /* The cost card must price the read the reader performs. When these two
     disagreed the card said 0 KB for a read that would have happened. */
  const lons = [2.0, 2.25, 2.5];
  const a = rangeOnCoord(lons, 2.30, 2.34, false);
  assert(a && a.i0 === a.i1 && lons[a.i0] === 2.25, JSON.stringify(a));
});

if (!bytes) {
  console.log(`\n[store]  skipped: ${ZIP} is missing. Run "npm run data" to build it.`);
} else {
  

console.log('\n[store]');
  await test('decodes the demo store metadata and coordinates', async () => {
    const st = openStore(bytes);
    const info = await st.meta('precip');
    assert(info.shape.length === 3, `shape ${info.shape}`);
    const t = await st.coord('time');
    const times = decodeTime(t.values, t.attrs);
    assert(times.length === info.shape[0], 'time axis length');
    assert(new Date(times[0]).toISOString().startsWith('1990-01-01'), 'time origin');
  });

  console.log('\n[reduction]');
  const base = {
    variable: 'precip', bbox: [-92, 28, -89, 31],
    time: { start: '1990-01-01', end: '1990-12-31' },
  };
  const run = (extra) => reduceRange(bytes, { ...base, ...extra });

  await test('counts exactly the cells the selection contains', async () => {
    const r = await run({ reduce: { op: 'count', over: ['time', 'lat', 'lon'] } });
    const [ny, nx] = [13, 13];
    assert(r.values[0] === 365 * ny * nx, `counted ${r.values[0]}`);
    /* The region's cells, not the one cell an area answer folds them into:
       the answer card said "1 cell" for 3,648 cells of AORC over Phoenix. */
    assert(r.regionCells === ny * nx, `regionCells ${r.regionCells}`);
  });

  await test('whole-area sum averages cells before adding time', async () => {
    const [m, s, c] = await Promise.all(['mean', 'sum', 'count'].map(
      (op) => run({ reduce: { op, over: ['time', 'lat', 'lon'] } })));
    /* Reported 2026-10-17: sum now holds area-average depth per timestep.
       Count still holds all cell-timesteps, so restore the 169-cell factor. */
    assert(near(m.values[0], s.values[0] * 169 / c.values[0]),
      'mean != area sum * cells/count');
  });

  await test('min <= mean <= max', async () => {
    const [lo, m, hi] = await Promise.all(['min', 'mean', 'max'].map(
      (op) => run({ reduce: { op, over: ['time', 'lat', 'lon'] } })));
    assert(lo.values[0] <= m.values[0] && m.values[0] <= hi.values[0],
      `${lo.values[0]} ${m.values[0]} ${hi.values[0]}`);
  });

  await test('reducing over time alone leaves a value per cell', async () => {
    const g = await run({ reduce: { op: 'mean', over: ['time'] } });
    assert(g.shape[0] === g.lats.length && g.shape[1] === g.lons.length, `shape ${g.shape}`);
    assert(g.values.length === g.lats.length * g.lons.length, 'value count');
  });

  await test('a month filter selects a subset of the whole window', async () => {
    const [all, jul] = await Promise.all([
      run({ reduce: { op: 'count', over: ['time', 'lat', 'lon'] } }),
      run({ months: [7], reduce: { op: 'count', over: ['time', 'lat', 'lon'] } })]);
    assert(jul.values[0] === 31 * 169, `July counted ${jul.values[0]}`);
    assert(jul.values[0] < all.values[0], 'filter did not narrow');
  });

  await test('a polygon mask drops cells outside the ring', async () => {
    const ring = [[-91, 29], [-90, 29], [-90, 30], [-91, 30], [-91, 29]];
    const [open, masked] = await Promise.all([
      run({ reduce: { op: 'count', over: ['time', 'lat', 'lon'] } }),
      run({ geometry: { type: 'Polygon', coordinates: [ring] },
        reduce: { op: 'count', over: ['time', 'lat', 'lon'] } })]);
    assert(masked.values[0] > 0, 'mask dropped everything');
    assert(masked.values[0] < open.values[0], 'mask dropped nothing');
  });

  await test('a percentile lands between the min and the max', async () => {
    const [lo, p, hi] = await Promise.all([
      run({ reduce: { op: 'min', over: ['time', 'lat', 'lon'] } }),
      run({ reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] } }),
      run({ reduce: { op: 'max', over: ['time', 'lat', 'lon'] } })]);
    assert(lo.values[0] <= p.values[0] && p.values[0] <= hi.values[0], `p95 ${p.values[0]}`);
  });

  console.log('\n[measured vs predicted]');
  await test('the download figure is measured, not estimated', async () => {
    const r = await run({ reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } });
    assert(r.stats.bytesCompressedIsEstimate === false, 'should not be an estimate');
    assert(r.stats.bytesCompressed > 0, 'nothing measured');
    assert(r.stats.bytesCompressed < r.stats.bytesDecoded, 'compressed should be smaller');
  });

  await test('what EXPLAIN predicted is what the reduction decoded', async () => {
  needCatalog();
    const query = { variable: 'precip', bbox: [-92, 28, -89, 31],
      time: { start: '1990-01-01', end: '1990-12-31' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
    const predicted = estimateCost(ds('gulf-precip'), query);
    const actual = await run({ reduce: query.reduce });
    assert(predicted.stats.chunksTouched === actual.stats.chunksTouched,
      `predicted ${predicted.stats.chunksTouched} chunks, decoded ${actual.stats.chunksTouched}`);
    assert(predicted.stats.bytesDecoded === actual.stats.bytesDecoded,
      `predicted ${predicted.stats.bytesDecoded} bytes, decoded ${actual.stats.bytesDecoded}`);
  });

  await test('costs a variable at its own dtype, not a default float32', () => {
  needCatalog();
    /* MUR stores int16. Charging 4 bytes a value would double the card. */
    const mur = ds('mur-sst'), v = mur.variables[0];
    const { stats } = selectChunks({ shape: v.shape, chunks: v.chunks, dtype: v.dtype },
      v.shape.map((n) => ({ i0: 0, i1: n - 1 })));
    assert(itemsize(v.dtype) === 2, `dtype ${v.dtype}`);
    assert(stats.bytesDecoded === stats.valuesDecoded * 2, 'should charge 2 bytes a value');
  });

  await test('measures the download exactly for a zipped store', async () => {
  needCatalog();
    const query = { variable: 'precip', bbox: [-92, 28, -89, 31],
      time: { start: '1990-01-01', end: '1990-12-31' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
    const est = estimateCost(ds('gulf-precip'), query);
    const m = await measureDownload(ds('gulf-precip'), query, est, { root: '.' });
    assert(m, 'nothing measured');
    assert(m.basis === 'exact' && m.isEstimate === false, `basis ${m.basis}`);

    /* The strongest check available: what the card promises to download, before
       reading anything, against what the reduction actually pulled. */
    const actual = await run({ reduce: query.reduce });
    assert(m.bytesCompressed === actual.stats.bytesCompressed,
      `promised ${m.bytesCompressed}, downloaded ${actual.stats.bytesCompressed}`);
  });

  console.log('\n[cross-check against hydroslice]');
  await test('agrees value-for-value with the toolkit decoder', async () => {
    let extract;
    try { ({ extract } = await import('hydroslice')); }
    catch { console.log('(toolkit unavailable)'); return; }

    const st = openStore(bytes);
    const info = await st.meta('precip');
    const lat = (await st.coord('lat')).values, lon = (await st.coord('lon')).values;
    const yi = 30, xi = 55;
    const tk = (await extract(bytes, { variable: 'precip', lat: lat[yi], lon: lon[xi], t1: 0, t2: 364 }))
      .timeseries.map((p) => p.value);

    const [Ct, Cy, Cx] = info.chunks;
    for (let t = 0; t < 365; t++) {
      const ch = await st.chunk(info, [Math.floor(t / Ct), Math.floor(yi / Cy), Math.floor(xi / Cx)]);
      const mine = ch.values[((t % Ct) * Cy + (yi % Cy)) * Cx + (xi % Cx)];
      /* The toolkit prints 6 significant figures; compare at that precision. */
      assert(Number(mine.toPrecision(6)) === tk[t], `t=${t}: ${mine} vs ${tk[t]}`);
    }
  });
}

console.log('\n[chunk concurrency]');
if (!bytes) {
  console.log('  (demo store not built; skipped)');
} else {
  const opts = {
    variable: 'precip', bbox: [-98, 26, -85, 35],
    time: { start: '1995-01-01', end: '2005-12-31' },
  };

  for (const op of ['max', 'min', 'sum', 'count', 'mean', 'std']) {
    await test(`${op} is identical read one chunk at a time or eight`, async () => {
      process.env.HYDROINQUIRE_CHUNK_CONCURRENCY = '1';
      const serial = await reduceRange(bytes, { ...opts, reduce: { op, over: ['time', 'lat', 'lon'] } });
      process.env.HYDROINQUIRE_CHUNK_CONCURRENCY = '8';
      const pooled = await reduceRange(bytes, { ...opts, reduce: { op, over: ['time', 'lat', 'lon'] } });

      /* Tolerance, not equality: the pool changes summation order, and float
         addition is not associative. min, max and count are exact. */
      const tol = (op === 'sum' || op === 'mean' || op === 'std') ? 1e-6 : 0;
      const a = serial.values[0], b = pooled.values[0];
      assert(Math.abs(a - b) <= tol * Math.max(1, Math.abs(a)), `${op}: ${a} vs ${b}`);

      assert(serial.stats.chunksTouched === pooled.stats.chunksTouched,
        `chunks ${serial.stats.chunksTouched} vs ${pooled.stats.chunksTouched}`);
      assert(serial.stats.bytesDecoded === pooled.stats.bytesDecoded, 'bytes must match');
      assert(serial.stats.bytesCompressed === pooled.stats.bytesCompressed,
        'measured compressed bytes must match');
    });
  }

  await test('a per-cell grid comes back identical too', async () => {
    process.env.HYDROINQUIRE_CHUNK_CONCURRENCY = '1';
    const serial = await reduceRange(bytes, { ...opts, reduce: { op: 'max', over: ['time'] } });
    process.env.HYDROINQUIRE_CHUNK_CONCURRENCY = '8';
    const pooled = await reduceRange(bytes, { ...opts, reduce: { op: 'max', over: ['time'] } });
    assert(serial.values.length === pooled.values.length, 'same shape');
    for (let i = 0; i < serial.values.length; i++)
      assert(Object.is(serial.values[i], pooled.values[i]),
        `cell ${i}: ${serial.values[i]} vs ${pooled.values[i]}`);
  });

  delete process.env.HYDROINQUIRE_CHUNK_CONCURRENCY;
}

console.log('\n[what a date means on the time axis]');

await test('a time range can carry a stride', () => {
  const times = Array.from({ length: 24 }, (_, i) => Date.UTC(2020, 0, 1, i));
  const all = rangeOnTime(times, '2020-01-01', '2020-01-01');
  assert(all.i0 === 0 && all.i1 === 23, `whole day is ${all.i0}..${all.i1}`);
  assert(all.step === 1, `an unstrided range has step ${all.step}, not 1`);

  const every6 = rangeOnTime(times, '2020-01-01', '2020-01-01', 6);
  assert(every6.i0 === 0 && every6.i1 === 23 && every6.step === 6,
    `strided range is ${JSON.stringify(every6)}`);
});

await test('a time range normalizes invalid strides', () => {
  const times = [Date.UTC(2020, 0, 1)];
  for (const [input, expected] of [[0, 1], [-2, 1], [2.9, 2], [NaN, 1], [Infinity, 1]]) {
    const r = rangeOnTime(times, '2020-01-01', '2020-01-01', input);
    assert(r.step === expected, `stride ${input} became ${r.step}, expected ${expected}`);
  }
});

await test('a date-only window covers the whole day, not just midnight', () => {
  /* An hourly store asked for "28 August" used to return one timestep. Over
     New Orleans the day before Hurricane Ida landed, that read 0 mm and looked
     like a real answer. */
  const hourly = Array.from({ length: 72 }, (_, i) => Date.parse('2021-08-27T00:00:00Z') + i * 3600000);
  const r = rangeOnTime(hourly, '2021-08-28', '2021-08-28');
  assert(r && r.i1 - r.i0 + 1 === 24, `${r ? r.i1 - r.i0 + 1 : 0} timesteps, expected 24`);
  assert(new Date(hourly[r.i0]).toISOString().startsWith('2021-08-28T00'), 'starts at midnight');
  assert(new Date(hourly[r.i1]).toISOString().startsWith('2021-08-28T23'), 'ends at 23:00');
});

await test('a multi-day window includes the last day in full', () => {
  const hourly = Array.from({ length: 96 }, (_, i) => Date.parse('2021-08-27T00:00:00Z') + i * 3600000);
  const r = rangeOnTime(hourly, '2021-08-28', '2021-08-29');
  assert(r.i1 - r.i0 + 1 === 48, `${r.i1 - r.i0 + 1} timesteps, expected 48`);
});

await test('an explicit time is honoured as given, not widened', () => {
  const hourly = Array.from({ length: 72 }, (_, i) => Date.parse('2021-08-27T00:00:00Z') + i * 3600000);
  const r = rangeOnTime(hourly, '2021-08-28T06:00:00Z', '2021-08-28T09:00:00Z');
  assert(r.i1 - r.i0 + 1 === 4, `${r.i1 - r.i0 + 1} timesteps, expected 4`);
});

await test('a daily store is unaffected by the rule', () => {
  const daily = Array.from({ length: 10 }, (_, i) => Date.parse('2021-08-25T00:00:00Z') + i * 86400000);
  const r = rangeOnTime(daily, '2021-08-28', '2021-08-28');
  assert(r.i1 - r.i0 + 1 === 1, `${r.i1 - r.i0 + 1} timesteps, expected 1`);
});

console.log('\n[which axis is which]');

await test('the usual order is unchanged', async () => {
  const { axisOrder } = await import('../lib/reduce.mjs');
  assert(String(axisOrder(['time', 'lat', 'lon'])) === String(['time', 'lat', 'lon']),
    'short names');
  assert(String(axisOrder(['time', 'latitude', 'longitude'])) ===
    String(['time', 'latitude', 'longitude']), 'long names');
});

await test('longitude before latitude is reordered, not read as written', async () => {
  /* The coarse ARCO-ERA5 stores declare ["time","longitude","latitude"].
     Read positionally, every answer lands on cells the question never named --
     with no error, because a transposed grid is still a grid. */
  const { axisOrder } = await import('../lib/reduce.mjs');
  assert(String(axisOrder(['time', 'longitude', 'latitude'])) ===
    String(['time', 'latitude', 'longitude']), 'lon-before-lat must be swapped');
  assert(String(axisOrder(['time', 'x', 'y'])) === String(['time', 'y', 'x']),
    'x/y naming too');
});

await test('unrecognisable names keep their order, which is all we can honestly do', async () => {
  const { axisOrder } = await import('../lib/reduce.mjs');
  assert(String(axisOrder(['a', 'b', 'c'])) === String(['a', 'b', 'c']), 'nothing to go on');
});

await test('a transposed coarse store reads Paris like the standard-order store', async () => {
  /* The fold now uses the store's axis order, so the coarse [time, lon, lat]
     store must read Paris rather than refuse it or silently fold another place.
     Compare the same instant with the [time, lat, lon] store: their grids can
     differ by several kelvin, but a wrong location should not agree closely. */
  if (process.env.HYDROINQUIRE_OFFLINE === '1') {
    const e = new Error('offline'); e.skip = true; throw e;
  }
  const base = 'https://storage.googleapis.com/gcp-public-data-arco-era5/';
  const instant = '2020-07-01T12:00:00Z';
  const opts = {
    variable: '2m_temperature', bbox: [2.2, 48.8, 2.5, 49.0],
    time: { start: instant, end: instant },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const straight = await reduceRange(`${base}ar/1959-2022-6h-1440x721.zarr`, opts);
  const crossed = await reduceRange(
    `${base}ar/1959-2022-1h-240x121_equiangular_with_poles_conservative.zarr`, opts);
  assert(straight.stats.chunksTouched > 0, 'standard-order store selected no chunks');
  assert(crossed.stats.chunksTouched > 0, 'transposed store selected no chunks');
  const fineK = straight.values[0], coarseK = crossed.values[0];
  assert(Number.isFinite(fineK) && fineK > 285 && fineK < 305,
    `standard-order Paris temperature ${fineK} K is implausible`);
  assert(Number.isFinite(coarseK) && coarseK > 285 && coarseK < 305,
    `transposed Paris temperature ${coarseK} K is implausible`);
  assert(Math.abs(coarseK - fineK) < 8,
    `Paris differs by ${Math.abs(coarseK - fineK)} K across the two grids: ${coarseK} vs ${fineK}`);
});

/* A suite that quietly covers fifteen fewer tests is not green. Saying so in a
   line above the totals is not enough -- the totals are what gets read, and
   795 passed / 0 failed hid a real out-of-grid bug for weeks while the test
   named for it sat inside a guard that never opened.

   Twenty, not the fifteen `grep -c 'await test('` suggests: one of those
   statements sits inside `for (const op of ['max','min','sum','count','mean',
   'std'])` and runs six times. Recount by measuring rather than reading --
   run this file with and without the store and subtract the totals. */
const DORMANT_WITHOUT_STORE = 20;
const dormant = bytes ? 0 : DORMANT_WITHOUT_STORE;
if (dormant) {
  console.log(`\n  !! ${dormant} tests did not run: ${ZIP} is missing.`);
  console.log('     Build it with "npm run data" (8s, needs .venv).');
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`
  + (dormant ? `, ${dormant} DORMANT` : ''));
/* Dormant fails the run. A banner is advisory, and nothing reading an exit
   code or grepping for "failed" sees it -- which is exactly how twenty absent
   tests read as green while a wrong-answer bug sat among them. Set
   HYDROINQUIRE_ALLOW_DORMANT=1 to run this file alone without the fixture. */
const allowDormant = process.env.HYDROINQUIRE_ALLOW_DORMANT === '1';
process.exit(failed || (dormant && !allowDormant) ? 1 : 0);
