import assert from 'node:assert/strict';
import '../lib/env.mjs';
import { readModisItems } from '../lib/sources/modis-stac.mjs';
import { makeModisFold } from '../lib/modis-analysis.mjs';

const R = 6371007.181;
const rad = Math.PI / 180;
const conus = [-124.848974, 24.396308, -66.885444, 49.384358];
const fixturePlan = { bbox: conus, time: { start: '2000-01-01', end: '2030-12-31' },
  reduce: { op: 'mean', over: ['time'] } };

const forward = (lat, lon) => ({ x: R * lon * rad * Math.cos(lat * rad), y: R * lat * rad });
const inverse = (x, y) => {
  const lat = y / R / rad;
  return { lat, lon: x / (R * Math.cos(y / R)) / rad };
};
// Pixel centers straddle 40.5°: row 0 is north of the boundary; row 1 is south.
const center = forward(40.5, -104.75);
const transform = [1000, 0, center.x - 500, 0, -1000, center.y + 1000];
const mkAssets = () => Object.fromEntries([
  ['LST_Day_1km', { scale: 0.02, offset: 0 }],
  ['QC_Day', {}],
  ['Clear_sky_days', {}],
].map(([name, band]) => [name, {
  href: `https://modiseuwest.blob.core.windows.net/test/${name}.tif`,
  'proj:transform': [...transform],
  'proj:shape': [2, 2],
  ...(band.scale ? { 'raster:bands': [{ scale: band.scale, offset: band.offset, nodata: 0 }] } : {}),
}]));
const item = (id = 'MOD11A2.A2010001.h10v04') => ({
  type: 'Feature', id, collection: 'modis-11A2-061',
  bbox: [-106, 40, -104, 41],
  properties: {
    datetime: '2010-01-01T00:00:00Z', platform: 'terra',
    'proj:epsg': 32767, 'proj:shape': [2, 2], 'proj:transform': [...transform],
  },
  assets: mkAssets(),
});
const optionFor = (href) => href.split('/').at(-1).split('?')[0].replace('.tif', '');
const extract = (values, shape = [2, 2]) => async (href, opts) => {
  assert.equal(opts.variable, 'band_1', 'separate COG assets expose one TIFF band');
  assert.equal(opts.width, undefined, 'initial reads must stay at full resolution');
  const band = optionFor(href);
  const byBand = values[band];
  if (byBand instanceof Error || typeof byBand === 'string') throw byBand;
  return { data: byBand, width: shape[1], height: shape[0] };
};
const read = (items, values, opts = {}) => readModisItems(items, {
  bbox: conus, plan: fixturePlan,
  signImpl: async (href) => ({ href: `${href}?sig=private`, expiresAt: Date.now() + 60_000 }),
  extractImpl: extract(values, opts.shape),
  daily: true, // these tests read the per-day records; the sums are checked against them below
  ...opts,
});

await assert.rejects(readModisItems([], { bbox: conus, extractImpl: async () => {} }),
  /plan/i, 'every read must have a planned operation');

console.log('\nA read that fails says why');
{
  /* Measured against the live catalogue 2026-10-02: a MOD11A2 COG threw a bare
     TypeError with no message, and this recorded reason:"". A failure nobody
     can read is barely better than a silent one -- it sends the next person to
     the debugger to learn what the code already knew. */
  const out = await read([item()], {
    LST_Day_1km: new TypeError(),
    QC_Day: Uint8Array.from([0, 0, 0, 0]),
    Clear_sky_days: Uint8Array.from([255, 255, 255, 255]),
  });
  assert.equal(out.stats.filesFailed, 1, 'the read failed');
  const reason = out.stats.failures[0].reason;
  assert.ok(reason && reason.trim().length > 0,
    `a failure must carry a reason; got ${JSON.stringify(reason)}`);
  assert.ok(/TypeError/.test(reason),
    `and must name what went wrong when there is no message: ${JSON.stringify(reason)}`);
}

console.log('\nA scaled band is a temperature, not a stored integer');
{
  /* The failure this guards is the one that looks exactly like data. MODIS LST
     is a 16-bit integer times 0.02 K, so a 295 K summer day is stored as 14750.
     Read unscaled it returns 14750 -- correctly formatted, plotted without
     complaint, and meaningless. Nothing downstream can catch it, because
     nothing downstream knows what the units should be.

     Asserted as arithmetic rather than against a recorded figure: 14750 x 0.02
     is 295 whatever the reader does, so this fails if the scale is dropped,
     doubled, or quietly changed. */
  const out = await read([item()], {
    LST_Day_1km: Uint16Array.from([14750, 14750, 14750, 14750]),
    QC_Day: Uint8Array.from([0, 0, 0, 0]),
    Clear_sky_days: Uint8Array.from([255, 255, 255, 255]),
  });
  const every = [...out.cells.values()].flatMap((c) => c.observations.map((o) => o.valueK));
  assert.ok(every.length > 0, 'the fixture must produce observations to check');
  for (const v of every) {
    assert.ok(Math.abs(v - 295) < 1e-8,
      `14750 at scale 0.02 is 295 K, got ${v}`);
    assert.ok(v < 400,
      `${v} is not a temperature; the scale factor was dropped`);
  }
}

console.log('\nMODIS source alignment, scaling, and QA');
{
  const out = await read([item()], {
    LST_Day_1km: Uint16Array.from([15000, 20000, 25000, 30000]),
    QC_Day: Uint8Array.from([0, 0, 0, 0]),
    Clear_sky_days: Uint8Array.from([255, 255, 128, 0]),
  });
  assert.equal(out.cells.size, 2, 'the two raster rows land in distinct 0.5° bins');
  const expectedNorth = inverse(transform[2] + 500, transform[5] - 500);
  const expectedSouth = inverse(transform[2] + 500, transform[5] - 1500);
  const north = [...out.cells.values()].find((cell) => cell.lat > 40.5);
  const south = [...out.cells.values()].find((cell) => cell.lat < 40.5);
  assert.ok(north && south, 'north-up row order is retained');
  assert.equal(north.lat, 40.75, 'north pixel centers map to the 40.5–41° bin');
  assert.equal(north.lon, -104.75, 'projected columns map to the expected longitude bin');
  assert.equal(south.lat, 40.25, 'south pixel centers map to the 40–40.5° bin');
  assert.equal(Math.floor((expectedNorth.lat + 90) / 0.5), Math.floor((north.lat + 90) / 0.5));
  assert.equal(Math.floor((expectedSouth.lat + 90) / 0.5), Math.floor((south.lat + 90) / 0.5));
  assert.equal(Math.floor((expectedNorth.lon + 180) / 0.5), Math.floor((north.lon + 180) / 0.5));
  assert.deepEqual(north.observations.map((d) => d.date), Array.from({ length: 8 }, (_, i) => `2010-01-0${i + 1}`));
  assert.ok(Math.abs(north.observations[0].valueK - 350) < 1e-8, 'raw values use the 0.02 K scale');
  assert.equal(north.observations[0].validPixels, 2);
  assert.deepEqual(south.observations.map((d) => d.date), ['2010-01-08'], 'Clear_sky_days is an 8-bit daily flag mask');
  assert.equal(south.observations[0].valueK, 500);
  assert.equal(out.stats.pixelsDecoded, 4);
  assert.equal(out.stats.pixelDaysValid, 17);
}

console.log('\nOnly mandatory-QA good pixels and valid stored LST reach cells');
{
  const out = await read([item()], {
    LST_Day_1km: Uint16Array.from([15000, 20000, 25000, 30000]),
    QC_Day: Uint8Array.from([0, 1, 2, 3]),
    Clear_sky_days: Uint8Array.from([255, 255, 255, 255]),
  });
  assert.equal(out.cells.size, 1);
  const only = [...out.cells.values()][0].observations;
  assert.equal(only.length, 8);
  assert.equal(only[0].valueK, 300);
  assert.equal(only[0].validPixels, 1);
  const fill = await read([item()], {
    LST_Day_1km: Uint16Array.from([0, 0, 0, 0]),
    QC_Day: Uint8Array.from([0, 0, 0, 0]),
    Clear_sky_days: Uint8Array.from([255, 255, 255, 255]),
  });
  assert.equal(fill.cells.size, 0, 'fill values never become zero-temperature observations');
}

console.log('\nGrid, CRS, asset, and extraction errors fail closed');
{
  const badTransform = item();
  badTransform.assets.QC_Day['proj:transform'][2] += 1000;
  await assert.rejects(read([badTransform], {
    LST_Day_1km: new Uint16Array(4), QC_Day: new Uint8Array(4), Clear_sky_days: new Uint8Array(4),
  }), /transform|grid/i);
  await assert.rejects(read([item()], {
    LST_Day_1km: new Uint16Array(4), QC_Day: new Uint8Array(2), Clear_sky_days: new Uint8Array(4),
  }, { shape: [1, 2] }), /dimension|shape|grid/i);
}
{
  const noQa = item();
  delete noQa.assets.QC_Day;
  await assert.rejects(read([noQa], {
    LST_Day_1km: new Uint16Array(4), QC_Day: new Uint8Array(4), Clear_sky_days: new Uint8Array(4),
  }), /QC_Day|quality|asset/i);
  const noCrs = item();
  delete noCrs.properties['proj:epsg'];
  await assert.rejects(read([noCrs], {
    LST_Day_1km: new Uint16Array(4), QC_Day: new Uint8Array(4), Clear_sky_days: new Uint8Array(4),
  }), /CRS|sinusoidal|projection/i);
  const failed = await read([item()], {
    LST_Day_1km: new Error('fixture extraction failed'), QC_Day: new Uint8Array(4), Clear_sky_days: new Uint8Array(4),
  });
  assert.equal(failed.stats.filesFailed, 1);
  assert.equal(failed.cells.size, 0);
  const bareFailure = await read([item()], {
    LST_Day_1km: 'fixture adapter throws a bare string', QC_Day: new Uint8Array(4),
    Clear_sky_days: new Uint8Array(4),
  });
  assert.match(bareFailure.stats.failures[0].reason, /fixture adapter throws a bare string/);
}
{
  let extracts = 0;
  const outside = item('MOD11A2.A2010001.h01v01');
  outside.bbox = [140, -10, 150, 0];
  const out = await readModisItems([outside], {
    bbox: conus, plan: fixturePlan,
    signImpl: async (href) => ({ href, expiresAt: Date.now() + 60_000 }),
    extractImpl: async () => { extracts += 1; throw new Error('must not read an empty tile'); },
  });
  assert.equal(out.cells.size, 0);
  assert.equal(extracts, 0);
}

console.log('\nA failure reason never carries a signed URL');
{
  const leaky = new Error('Failed to fetch https://modiseuwest.blob.core.windows.net/modis-061-cogs/x.tif?st=1&sig=SECRET: boom');
  const out = await read([item()], {
    LST_Day_1km: leaky, QC_Day: Uint8Array.from([0, 0, 0, 0]),
    Clear_sky_days: Uint8Array.from([255, 255, 255, 255]),
  });
  const reason = out.stats.failures[0].reason;
  assert.ok(!/sig=|SECRET|st=1/.test(reason), `the query string must go: ${reason}`);
  assert.ok(reason.includes('modis-061-cogs/x.tif'), `the path stays as evidence: ${reason}`);
  assert.ok(reason.includes('boom'), `the rest of the message stays: ${reason}`);
  const plain = await read([item()], {
    LST_Day_1km: new Error('plain failure, no url'), QC_Day: new Uint8Array(4), Clear_sky_days: new Uint8Array(4),
  });
  assert.equal(plain.stats.failures[0].reason, 'plain failure, no url');
}

console.log('\nBounded concurrent reads fold exactly as the sequential reader does');
{
  const idOf = (href) => href.split('/').at(-2);
  const bandOf = (href) => href.split('/').at(-1).replace('.tif', '');
  const many = Array.from({ length: 20 }, (_, k) => {
    const id = `MOD11A2.A2010${String(1 + k * 8).padStart(3, '0')}.h10v04`;
    const it = item(id);
    const day = new Date(Date.UTC(2010, 0, 1 + k * 8)).toISOString();
    it.properties.datetime = day;
    for (const [name, asset] of Object.entries(it.assets))
      asset.href = `https://modiseuwest.blob.core.windows.net/test/${id}/${name}.tif`;
    return it;
  });
  const grids = (href) => {
    const k = many.findIndex((it) => it.id === idOf(href));
    const band = bandOf(href);
    const data = band === 'LST_Day_1km' ? Uint16Array.from([14000 + k * 37, 14500 + k * 11, 15000 - k * 5, 15500 + k])
      : band === 'QC_Day' ? Uint8Array.from([0, 0, 0, 0]) : Uint8Array.from([255, 255, 255, 255]);
    return { data, width: 2, height: 2 };
  };
  const instrumented = (state, { failId = null, shuffle = true } = {}) => async (href) => {
    state.now += 1; state.peak = Math.max(state.peak, state.now);
    const items = new Set(state.live.set(idOf(href), (state.live.get(idOf(href)) ?? 0) + 1).keys());
    state.peakItems = Math.max(state.peakItems, items.size);
    await new Promise((resolve) => setTimeout(resolve, shuffle ? Math.floor(Math.random() * 12) : 0));
    state.now -= 1;
    const left = state.live.get(idOf(href)) - 1;
    if (left === 0) state.live.delete(idOf(href)); else state.live.set(idOf(href), left);
    if (failId && idOf(href) === failId && bandOf(href) === 'QC_Day') throw new Error('boom');
    return grids(href);
  };
  const run = (opts, extra) => {
    const state = { now: 0, peak: 0, peakItems: 0, live: new Map() };
    return readModisItems(many, {
      bbox: conus, plan: fixturePlan, signImpl: async (href) => ({ href, expiresAt: Date.now() + 60_000 }),
      extractImpl: instrumented(state, extra), ...opts,
    }).then((out) => ({ out, state }));
  };
  const plain = (r) => ({ cells: [...r.cells.entries()], stats: r.stats });

  const sequential = await run({ concurrency: 1 }, { shuffle: false });
  assert.equal(sequential.state.peak, 3, 'concurrency 1 still reads one item at a time (three bands together)');
  assert.ok(sequential.out.cells.size > 0, 'the fixture produces cells');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const concurrent = await run({ concurrency: 4 });
    assert.deepEqual(plain(concurrent.out), plain(sequential.out),
      'out-of-order completions fold to the same cells and totals');
    assert.ok(concurrent.state.peakItems <= 4,
      `at most 4 items in flight; saw ${concurrent.state.peakItems}`);
    assert.ok(concurrent.state.peak <= 12, `at most 4 x 3 reads; saw ${concurrent.state.peak}`);
  }
  /* One slow read must not stall the rest. Item 0 answers only once three later
     items have started; with two fetch slots, that needs the reader to start
     past the oldest unfolded item. The previous reader tied starts to folds and
     waited on item 0 forever -- live, a single slow request held 47 others. */
  {
    const started = new Set();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slowFirst = async (href) => {
      started.add(idOf(href));
      if (started.size >= 4) release();
      if (idOf(href) === many[0].id) await gate;
      return grids(href);
    };
    const reading = readModisItems(many, {
      bbox: conus, plan: fixturePlan, signImpl: async (href) => ({ href, expiresAt: Date.now() + 60_000 }),
      extractImpl: slowFirst, concurrency: 2, lookahead: 8,
    });
    const stalled = new Promise((resolve) => setTimeout(() => resolve('stalled'), 2000));
    const out = await Promise.race([reading, stalled]);
    assert.notEqual(out, 'stalled', 'a slow first item held every later start');
    assert.deepEqual(plain(out), plain(sequential.out),
      'starting ahead still folds in item order, to the same cells and totals');
  }

  const wide = await run({});
  assert.ok(wide.state.peakItems <= 16, 'the default caps reads at 16 items');
  assert.ok(wide.state.peakItems > 4, 'the default reaches beyond the old four-item limit');
  const oldConcurrency = process.env.HYDROINQUIRE_MODIS_CONCURRENCY;
  process.env.HYDROINQUIRE_MODIS_CONCURRENCY = '3';
  try {
    const configured = await run({});
    assert.ok(configured.state.peakItems <= 3, 'the environment caps in-flight items');
    assert.ok(configured.state.peakItems > 1, 'the configured reader still overlaps items');
  } finally {
    if (oldConcurrency === undefined) delete process.env.HYDROINQUIRE_MODIS_CONCURRENCY;
    else process.env.HYDROINQUIRE_MODIS_CONCURRENCY = oldConcurrency;
  }

  const failId = many[3].id;
  const seqFail = await run({ concurrency: 1 }, { failId, shuffle: false });
  const conFail = await run({ concurrency: 4 }, { failId });
  assert.deepEqual(conFail.out.stats.failures.map((f) => f.itemId), [failId], 'the failed item is reported');
  assert.equal(conFail.out.stats.filesFailed, 1);
  assert.deepEqual(plain(conFail.out), plain(seqFail.out),
    'the others are still folded, with the same totals as the sequential read');
  const clean = await run({ concurrency: 1 }, { shuffle: false });
  assert.notDeepEqual(plain(conFail.out).cells, plain(clean.out).cells, 'the failed item is missing from the cells');
}

console.log('\nPlanned trend accumulators equal the daily expansion');
{
  /* The reference expands every 8-day composite to daily records. The reader
     folds those days into the planned trend while reading. Four years of
     8-day composites cross each year end, including the short final one.
     Every fifth date is also read from a second "tile" over the same
     cells, because two items on one date must merge before they are weighted. */
  let seed = 12345;
  /* mulberry32: exact in 32-bit integer arithmetic. */
  const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const family = [];
  for (let year = 2010; year <= 2013; year += 1) {
    const leap = year % 4 === 0;
    for (let doy = 1, n = 0; doy <= (leap ? 366 : 365); doy += 8, n += 1) {
      const datetime = new Date(Date.UTC(year, 0, doy)).toISOString();
      const tiles = n % 5 === 0 ? ['h10v04', 'h11v04'] : ['h10v04'];
      for (const tile of tiles) {
        const id = `MOD11A2.A${year}${String(doy).padStart(3, '0')}.${tile}`;
        const it = item(id);
        it.properties.datetime = datetime;
        for (const [name, asset] of Object.entries(it.assets))
          asset.href = `https://modiseuwest.blob.core.windows.net/test/${id}/${name}.tif`;
        family.push(it);
      }
    }
  }
  const byHref = new Map();
  const pixels = (id, band) => {
    const key = `${id}/${band}`;
    if (!byHref.has(key)) {
      byHref.set(key, band === 'LST_Day_1km'
        ? Uint16Array.from({ length: 4 }, () => 14000 + Math.floor(rand() * 4000))
        : band === 'QC_Day'
          ? Uint8Array.from({ length: 4 }, () => (rand() < 0.15 ? 1 : 0))
          : Uint8Array.from({ length: 4 }, () => (rand() < 0.1 ? 0 : 255 & ~(rand() < 0.5 ? 1 << Math.floor(rand() * 8) : 0))));
    }
    return byHref.get(key);
  };
  const extractAll = async (href) => {
    const parts = href.split('/');
    return { data: pixels(parts.at(-2), parts.at(-1).replace('.tif', '')), width: 2, height: 2 };
  };
  const readWith = (opts) => readModisItems(family, {
    bbox: conus, plan: fixturePlan, signImpl: async (href) => ({ href, expiresAt: Date.now() + 60_000 }),
    extractImpl: extractAll, ...opts,
  });
  const plan = { ...fixturePlan, time: { start: '2010-01-01', end: '2013-12-31' },
    months: [6, 7, 8], reduce: { op: 'trend', over: ['time'] } };
  const daily = await readWith({ daily: true, plan });
  const folded = await readWith({ plan });
  assert.ok(daily.cells.size === 2 && folded.cells.size === 2, 'both fixture cells are read');
  assert.deepEqual(folded.stats, daily.stats, 'the same totals');
  for (const cell of folded.cells.values())
    assert.equal(cell.observations, undefined, 'the folded form holds no per-day records');

  const replayFold = makeModisFold(plan);
  const replay = new Map();
  for (const [key, cell] of daily.cells) {
    const copy = { lat: cell.lat, lon: cell.lon };
    for (const obs of cell.observations)
      replayFold.fold(copy, obs.date, obs.valueK, obs.coverage);
    replay.set(key, copy);
  }
  const expected = replayFold.finish(replay).cells;
  const actual = makeModisFold(plan).finish(folded.cells).cells;
  assert.equal(actual.size, expected.size);
  for (const [key, row] of expected) {
    const got = actual.get(key);
    assert.ok(got, `missing cell ${key}`);
    assert.ok(Math.abs(got.values[0] - row.values[0]) < 1e-10,
      `planned slope differs from daily replay for ${key}`);
  }
}

console.log('\nWhole-file fetch reports status and timeout without leaking a signature');
{
  const signed = async (href) => ({ href: `${href}?sig=private`, expiresAt: Date.now() + 60_000 });
  const failed = await readModisItems([item()], { bbox: conus, plan: fixturePlan, signImpl: signed,
    fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.equal(failed.stats.filesFailed, 1);
  assert.match(failed.stats.failures[0].reason, /503/);
  assert.ok(!failed.stats.failures[0].reason.includes('sig='));

  const oldTimeout = process.env.HYDROINQUIRE_MODIS_FETCH_TIMEOUT_MS;
  process.env.HYDROINQUIRE_MODIS_FETCH_TIMEOUT_MS = '5';
  try {
    const timed = await readModisItems([item()], { bbox: conus, plan: fixturePlan, signImpl: signed,
      fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }) });
    assert.equal(timed.stats.filesFailed, 1);
    assert.match(timed.stats.failures[0].reason, /timeout|aborted/i);
    assert.ok(!timed.stats.failures[0].reason.includes('sig='));
  } finally {
    if (oldTimeout === undefined) delete process.env.HYDROINQUIRE_MODIS_FETCH_TIMEOUT_MS;
    else process.env.HYDROINQUIRE_MODIS_FETCH_TIMEOUT_MS = oldTimeout;
  }
}

console.log('\nThe decoder receives one whole byte body for each band');
{
  const seen = [];
  const out = await readModisItems([item()], { bbox: conus, plan: fixturePlan,
    signImpl: async (href) => ({ href: `${href}?sig=private`, expiresAt: Date.now() + 60_000 }),
    fetchImpl: async (href) => ({ ok: true, arrayBuffer: async () =>
      Uint8Array.of(href.includes('LST_Day_1km') ? 1 : href.includes('QC_Day') ? 2 : 3).buffer }),
    decodeImpl: async (bytes, options) => {
      assert.ok(bytes instanceof Uint8Array, 'the decoder receives bytes, not a URL');
      assert.equal(options.variable, 'band_1');
      assert.deepEqual(options.bbox, conus);
      assert.equal(options.workers, 0);
      seen.push(bytes[0]);
      return { width: 2, height: 2, data: bytes[0] === 1
        ? Uint16Array.of(15000, 15000, 15000, 15000)
        : bytes[0] === 2 ? Uint8Array.of(0, 0, 0, 0) : Uint8Array.of(255, 255, 255, 255) };
    },
  });
  assert.deepEqual(seen.sort(), [1, 2, 3]);
  assert.ok(out.cells.size > 0, 'decoded pixels must reach cells');
  assert.ok(out.stats.pixelDaysValid > 0, 'decoded pixels must contain valid days');
}

console.log('\nA read counts each item it finishes, whatever became of it');
{
  /* The page's bar is only honest if skipped and failed items advance it as
     well as folded ones, or a run with a bad tile would stop short of 100%. The
     reader never sets the total: the job owns it, across its retry passes. */
  const good = item('MOD11A2.A2010001.h10v04');
  const skipped = item('MOD11A2.A2010009.h10v04');
  skipped.bbox = [10, 10, 11, 11]; // nowhere near the request
  const failed = item('MOD11A2.A2010017.h10v04');
  for (const asset of Object.values(failed.assets)) asset.href = asset.href.replace('/test/', '/test/bad/');
  const progress = { done: 0 };
  const out = await readModisItems([good, skipped, failed], {
    bbox: conus, plan: fixturePlan, progress,
    signImpl: async (href) => ({ href, expiresAt: Date.now() + 60_000 }),
    extractImpl: async (href) => {
      if (href.includes('/bad/')) throw new Error('boom');
      return { width: 2, height: 2, data: href.includes('LST_Day_1km') ? Uint16Array.from([15000, 15000, 15000, 15000])
        : href.includes('QC_Day') ? new Uint8Array(4) : Uint8Array.from([255, 255, 255, 255]) };
    },
  });
  assert.ok(out.stats.filesSkipped > 0, 'the fixture skips an item');
  assert.equal(out.stats.filesFailed, 1, 'the fixture fails an item');
  assert.ok(out.stats.filesRead > 0, 'the fixture folds an item');
  assert.equal(progress.done, 3, 'folded, skipped and failed items all count');
  assert.equal(progress.total, undefined, 'the reader never sets the total');
  const none = await readModisItems([good], { bbox: conus, plan: fixturePlan,
    signImpl: async (href) => ({ href, expiresAt: Date.now() + 60_000 }),
    extractImpl: async () => ({ width: 2, height: 2, data: new Uint8Array(4) }) });
  assert.ok(none.stats, 'a read without a progress object still works');
}

console.log('\nThe reader folds days into the requested operation');
{
  const plan = { time: { start: '2010-01-01', end: '2010-01-08' }, months: [1],
    reduce: { op: 'mean', over: ['time'] } };
  const out = await read([item()], {
    LST_Day_1km: Uint16Array.from([15000, 15000, 15000, 15000]),
    QC_Day: Uint8Array.from([0, 0, 0, 0]),
    Clear_sky_days: Uint8Array.from([255, 255, 255, 255]),
  }, { plan, daily: false });
  const finished = makeModisFold(plan).finish(out.cells);
  assert.ok(out.cells.size > 0);
  for (const cell of finished.cells.values()) assert.equal(cell.values[0], 300);
}

console.log('MODIS source tests passed');
