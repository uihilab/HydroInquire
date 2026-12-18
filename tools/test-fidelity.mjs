#!/usr/bin/env node
// tools/test-fidelity.mjs - what the geometry allows, and what a trade costs.
import { viableAxes, probePlan, measureTrade, proposeTrades, tradesPrompt, offerTrades, dailyBlocks, sampleRows } from '../lib/fidelity.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
/* async, and every call site awaits it. Nine of these tests are async; with a
   synchronous helper, `fn()` returned a promise the try/catch could not see,
   so a failing async test printed OK and its rejection surfaced after the
   summary had already been printed. */
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('fidelity trade tests\n');

/* AORC 1 km, measured from the live store on 2026-10-03:
   https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/2022.zarr/APCP_surface/.zarray
   chunks [144, 128, 256], <i2, zstd. The real array is one year, 8,760 hourly
   steps; `shape` here carries both years of the reported question so the live
   chunk counts are reproducible in one fixture. */
const AORC = { chunks: [144, 128, 256], shape: [8760, 4201, 8401], dtype: '<i2' };
/* The same store with both years in one array, for the one test that pins the
   live chunk counts. Everything else uses the single year, because that is
   what the route actually sees. */
const AORC_2Y = { chunks: [144, 128, 256], shape: [17520, 4201, 8401], dtype: '<i2' };
/* A selection that stays inside ONE spatial chunk, which is what Miami-Dade
   actually is: 71 x 71 cells at 1 km, well inside a 128 x 256 chunk.

   Both halves of that matter, and both were wrong first time round. A y range
   of 1000..1070 straddles the 128-cell chunk boundary at 1024 and doubles
   every count; and a time range of 0..17519 against a shape of 8760 is
   silently CLAMPED by chunkSpans to 8759, which collapsed the half-window
   trade to one index and made it look like a 98% saving.

   `shape` carries two years of hourly steps in one array. The live query is
   two yearly stores, one candidate each, and 61 + 61 is the same 122 chunks;
   folding them into one array makes the live count reproducible here. The one
   place they differ is a strided count, by one chunk: a stride restarts its
   phase at each real store's first index, where one array carries the phase
   straight through. Live gave 106 and 54 at strides 168 and 336; this fixture
   gives 105 and 53, and the saving a person is shown is within a percent
   either way. */
const MIAMI = [
  { i0: 0, i1: 8759, step: 1 },
  { i0: 900, i1: 970, step: 1 },
  { i0: 1800, i1: 1870, step: 1 },
];
const MIAMI_2Y = [{ i0: 0, i1: 17519, step: 1 }, MIAMI[1], MIAMI[2]];

await test('a stride shorter than the chunk is not offered', () => {
  /* One chunk holds 144 consecutive hours, so every 6th hour still touches
     every chunk. Measured: 122 chunks at stride 1, 6, 24 and 144 alike. */
  const v = viableAxes({ meta: AORC, ranges: MIAMI, timeAxis: 0 });
  const strides = v.trades.filter((t) => t.axis === 'time-stride').map((t) => t.step);
  assert(strides.every((s) => s > 144), `offered a stride inside a chunk: ${strides}`);
  assert(strides.length > 0, 'some stride must clear the chunk width');
});

await test('the measured savings are reproduced exactly', () => {
  /* discover() + costOf() against the live store on 2026-10-03 gave 122
     chunks at stride 1, 106 at 168 and 54 at 336. This fixture is one array
     of the same two years, which differs by a single chunk on a strided count
     (the phase restarts per store live, and runs straight through here), so
     the savings land at 13.9% and 56.6% against the live 13% and 56%. Those
     are the design's worked numbers; this is the test that keeps the card
     honest about them. */
  const want = { 1: [122, 0], 168: [105, 13.9], 336: [53, 56.6], 672: [27, 77.9] };
  const exact = viableAxes({ meta: AORC_2Y, ranges: MIAMI_2Y, timeAxis: 0 }).exact;
  for (const [step, [chunks, saved]] of Object.entries(want)) {
    const v = viableAxes({ meta: AORC_2Y, timeAxis: 0,
      ranges: [{ ...MIAMI_2Y[0], step: Number(step) }, MIAMI[1], MIAMI[2]] });
    assert(v.exact.chunksTouched === chunks,
      `step ${step}: got ${v.exact.chunksTouched} chunks, measured ${chunks}`);
    const got = (1 - v.exact.bytesCompressed / exact.bytesCompressed) * 100;
    assert(Math.abs(got - saved) < 0.1,
      `step ${step}: saves ${got.toFixed(1)}%, measured ${saved}%`);
  }
});

await test('a store with one timestep per chunk offers sub-daily strides', () => {
  /* GRIB2 families hold one hour per file, so every 6th hour there reads a
     sixth of the files -- the trade those stores are best at, and the one a
     whole-days-only candidate list silently refused to price. */
  const meta = { chunks: [1, 128, 256], shape: [8760, 4201, 8401], dtype: '<f4' };
  const v = viableAxes({ meta, ranges: MIAMI, timeAxis: 0 });
  const strides = v.trades.filter((t) => t.axis === 'time-stride').map((t) => t.step);
  assert(strides.includes(6), `a 6-hour stride must be viable here: ${strides}`);
  const six = v.trades.find((t) => t.step === 6);
  assert(Math.abs(six.savedFraction - 5 / 6) < 0.02,
    `a 6-hour stride reads a sixth of the files: saved ${six.savedFraction}`);
});

await test('the same sub-daily stride is refused on a coarse-chunked store', () => {
  /* The identical candidate, priced against AORC's 144-hour chunk: it fetches
     every chunk regardless, so it never reaches the person. This pair is the
     whole argument for pricing candidates instead of declaring them. */
  const v = viableAxes({ meta: AORC, ranges: MIAMI, timeAxis: 0 });
  const strides = v.trades.filter((t) => t.axis === 'time-stride').map((t) => t.step);
  assert(!strides.includes(6), `a 6-hour stride saves nothing on AORC: ${strides}`);
});

await test('the time axis is taken, not assumed to be axis 0', () => {
  /* Coarse ARCO-ERA5 stores write [time, longitude, latitude], and
     zarr-prefix.mjs:91 resolves axes by name for exactly this reason. Here
     time is the LAST axis, so reading axis 0 would size the stride against a
     spatial chunk width. */
  const meta = { chunks: [128, 256, 144], shape: [4201, 8401, 8760], dtype: '<i2' };
  const ranges = [MIAMI[1], MIAMI[2], { i0: 0, i1: 8759, step: 1 }];
  const v = viableAxes({ meta, ranges, timeAxis: 2 });
  const strides = v.trades.filter((t) => t.axis === 'time-stride').map((t) => t.step);
  assert(strides.every((s) => s > 144), `sized against the wrong axis: ${strides}`);
});

await test('a store with no time axis says nothing is cheaper', () => {
  const meta = { chunks: [128, 256], shape: [4201, 8401], dtype: '<i2' };
  const v = viableAxes({ meta, ranges: [MIAMI[1], MIAMI[2]], timeAxis: null });
  assert(v.trades.length === 0, 'nothing is viable without a time axis');
  assert(typeof v.why === 'string' && v.why.length > 0, 'and it must say why');
});

await test('a window shorter than one chunk offers nothing', () => {
  /* A one-day question selects 24 of a chunk's 144 hours. No stride drops a
     chunk, so there is nothing to offer and the card says so without a click. */
  const v = viableAxes({ meta: AORC, timeAxis: 0,
    ranges: [{ i0: 0, i1: 23, step: 1 }, MIAMI[1], MIAMI[2]] });
  assert(v.trades.length === 0, `offered a trade on a single chunk: ${JSON.stringify(v.trades)}`);
  assert(/one chunk|minimum/i.test(v.why ?? ''), `why must name the floor: ${v.why}`);
});

/* Derived from the geometry rather than hand-copied, and from the ONE-YEAR
   selection, because that is what the route resolves: discovery picks one
   candidate per yearly AORC store, so /api/fidelity prices against 61 chunks
   and 384 MB, not the two-year 122 and 768. Hand-copying the two-year figures
   here is what hid a budget that could never fire -- every row on the live
   card came back unmeasured until this fixture was made to match. */
const GEOM = viableAxes({ meta: AORC, ranges: MIAMI, timeAxis: 0 });
const MIAMI_PROBE = {
  exactBytes: GEOM.exact.bytesCompressed,
  chunkSteps: 144,
  totalSteps: MIAMI[0].i1 - MIAMI[0].i0 + 1,
  bytesPerChunk: GEOM.exact.bytesCompressed / GEOM.exact.chunksTouched,
};
/* The offered trade for a stride, by its step, so a test states the stride it
   means and takes the price the geometry gives it. */
const tradeFor = (step) => {
  const t = GEOM.trades.find((x) => x.axis === 'time-stride' && x.step === step);
  if (!t) throw new Error(`the geometry offers no stride of ${step}: ${
    GEOM.trades.map((x) => x.step)}`);
  return t;
};

await test('a probe window holds five periods of its own stride', () => {
  /* A 14-day stride measured on 18 days would have one sample a phase, which
     is an artifact of the probe rather than a property of the trade. Asserted
     on a trade the budget can actually measure -- an unmeasurable one has no
     window to size, and says so in its reason instead. */
  const p = probePlan({ ...MIAMI_PROBE,
    trade: tradeFor(336) });
  assert(p.ok, `expected a measurable trade: ${p.why}`);
  assert(p.steps >= 5 * 336, `window too short: ${p.steps} steps`);
  assert(p.steps % 144 === 0, `window must be whole chunks: ${p.steps}`);
});

await test('an unmeasurable trade still says how long it would have needed', () => {
  /* The card shows this reason in the error column, so it has to carry the
     arithmetic rather than just declining. */
  const p = probePlan({ ...MIAMI_PROBE,
    trade: tradeFor(168) });
  assert(!p.ok, 'the 7-day stride cannot be measured within its budget');
  assert(/MB/.test(p.why) && /budget/i.test(p.why),
    `the reason must carry the arithmetic: ${p.why}`);
});

await test('a 7-day stride on this query cannot be measured within budget', () => {
  /* It saves 101 MB; 20% of that is 20 MB. Five periods is 35 days, six
     chunks, 38 MB -- for one window, let alone three. */
  const p = probePlan({ ...MIAMI_PROBE, trade: tradeFor(168) });
  assert(!p.ok, 'must not claim it can measure this');
  assert(/cost more than it saves|budget/i.test(p.why ?? ''),
    `why must name the budget: ${p.why}`);
});

await test('a 14-day stride drops to one window and fits', () => {
  /* It saves 428 MB; 20% is 86 MB. Five periods is 70 days, twelve chunks,
     76 MB -- one window fits, three do not. The span it needs is more than a
     quarter of the two-year window, which is the only condition under which
     one window is accepted. */
  const p = probePlan({ ...MIAMI_PROBE, trade: tradeFor(336) });
  assert(p.ok, `must fit: ${p.why}`);
  assert(p.windows === 1, `wanted one window, got ${p.windows}`);
  assert(p.bytes <= p.allowance, `${p.bytes} over allowance ${p.allowance}`);
});

await test('a cheap store measures a stride on three windows', () => {
  /* One timestep a chunk and a small chunk: five periods of a 24-step stride
     is 120 steps, and three windows of that are a rounding error against what
     the trade saves. */
  const p = probePlan({ exactBytes: 1e9, chunkSteps: 1, totalSteps: 8760,
    bytesPerChunk: 1e9 / 8760,
    trade: { axis: 'time-stride', step: 24, bytes: 1e9 / 24,
      savedFraction: 1 - 1 / 24 } });
  assert(p.ok && p.windows === 3, `wanted three windows: ${JSON.stringify(p)}`);
});

await test('a window trade is never probed', () => {
  const p = probePlan({ ...MIAMI_PROBE,
    trade: { axis: 'window', bytes: GEOM.exact.bytesCompressed / 2,
      savedFraction: 0.5 } });
  assert(!p.ok, 'a window trade has no error to measure');
  assert(/different question/i.test(p.why ?? ''), `why must say so: ${p.why}`);
});

/* Values laid out as the collector produces them: one value per (hour, cell),
   hours non-decreasing. `perHour` builds a flat selection from a function of
   the hour, with `cells` cells at each hour. */
function selection(hours, perHour, cells = 1) {
  const values = [], hs = [];
  for (let h = 0; h < hours; h++)
    for (let c = 0; c < cells; c++) { values.push(perHour(h, c)); hs.push(h); }
  return { values: Float64Array.from(values), hours: Int32Array.from(hs) };
}

await test('a constant field has no phase spread', () => {
  const collected = selection(24 * 40, () => 25, 4);
  const m = measureTrade({ collected,
    trade: { axis: 'time-stride', step: 24 * 7 },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } });
  assert(m.ok, `must be measurable: ${m.why}`);
  assert(m.high - m.low < 1e-9, `a flat field must not vary: ${m.low}..${m.high}`);
  assert(Math.abs(m.exact - 25) < 1e-9, `exact ${m.exact}`);
});

await test('a tail in one phase is caught as a wide spread', () => {
  /* Every 7th day carries the only rain. A 7-day stride either lands on those
     days or never sees them, which is the Miami objection in miniature. */
  const collected = selection(24 * 70, (h) => (Math.floor(h / 24) % 7 === 3 ? 100 : 0), 2);
  const m = measureTrade({ collected,
    trade: { axis: 'time-stride', step: 24 * 7 },
    reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } });
  assert(m.ok, `must be measurable: ${m.why}`);
  assert(m.high - m.low > 50, `the spread must expose the tail: ${m.low}..${m.high}`);
});

await test('too few samples a phase is not quoted as a spread', () => {
  /* A 14-day stride over 18 days gives one sample a phase. A wide spread from
     one sample is the probe's artifact, not the trade's instability. */
  const collected = selection(24 * 18, (h) => h % 13, 1);
  const m = measureTrade({ collected,
    trade: { axis: 'time-stride', step: 24 * 14 },
    reduce: { op: 'mean', over: ['time'] } });
  assert(!m.ok, 'must refuse to quote a spread');
  assert(m.low === null && m.high === null, 'and must not report bounds');
  assert(/window this size|too few/i.test(m.why ?? ''), `why: ${m.why}`);
});

await test('the phase count is the stride, and samples are counted in timesteps', () => {
  /* 40 days, a 7-day stride: 168 phases by hour, and each phase holds about
     6 timesteps -- not 6 values. With 4 cells an hour the value count is four
     times that, and counting values would wrongly pass the five-sample floor. */
  const collected = selection(24 * 40, (h) => h, 4);
  const m = measureTrade({ collected,
    trade: { axis: 'time-stride', step: 24 * 7 },
    reduce: { op: 'mean', over: ['time'] } });
  assert(m.phases.length === 24 * 7, `wanted 168 phases, got ${m.phases.length}`);
  assert(m.samplesPerPhase >= 5 && m.samplesPerPhase <= 6,
    `samples a phase should be ~6 timesteps, got ${m.samplesPerPhase}`);
});

const VIABLE = [
  { axis: 'time-stride', step: 168, label: 'every 7th day', savedFraction: 0.131 },
  { axis: 'time-stride', step: 336, label: 'every 14th day', savedFraction: 0.557 },
  { axis: 'window', label: 'the later half of the window', savedFraction: 0.5 },
];
const QUERY = { variable: 'APCP', region: 'Miami-Dade County, Florida',
  time: { start: '2022-01-01', end: '2023-12-31' },
  reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } };
const ASK = { question: 'Give me the 96th percentile of precipitation over Miami Dade county from 2022 through 2025 using AORC',
  query: QUERY, ruledOut: ['every 6th hour', 'every 24th hour'], viable: VIABLE };

await test('the prompt carries the savings and forbids arithmetic', () => {
  const p = tradesPrompt(ASK);
  assert(/every 14th day/.test(p), 'the viable trades must be named');
  assert(/every 6th hour/.test(p), 'and what the geometry ruled out');
  assert(/Do not calculate/.test(p), 'the model must be told not to compute');
  assert(/96th percentile|percentile/.test(p), 'the statistic must be stated');
});

await test('a model refusal and a model blessing both come back', async () => {
  const inferImpl = async () => JSON.stringify({ trades: [
    { axis: 'time-stride', step: 336, valid: false,
      why: 'the wet-season tail sits in a few convective days a fortnight would skip' },
    { axis: 'window', months: [6, 7, 8, 9, 10], valid: true,
      why: 'the annual maximum falls in the wet season, so the dry half changes little' },
  ] });
  const out = await proposeTrades(ASK, { inferImpl, timeoutMs: 1000 });
  assert(out.length === 2, `wanted two trades, got ${out.length}`);
  assert(out[0].valid === false && /convective/.test(out[0].why), 'the refusal must survive');
});

await test('a bad parameter is dropped before it can be priced', async () => {
  /* rangeOnTime clamps a bad step to 1 (reduce.mjs:203), so an unvalidated
     step of 0 would be priced as the exact read and offered as a saving. */
  const inferImpl = async () => JSON.stringify({ trades: [
    { axis: 'time-stride', step: 0, valid: true, why: 'zero' },
    { axis: 'time-stride', step: -24, valid: true, why: 'negative' },
    { axis: 'nonsense', valid: true, why: 'not an axis' },
    { axis: 'time-stride', step: 336, valid: true, why: 'the only good one' },
  ] });
  const out = await proposeTrades(ASK, { inferImpl, timeoutMs: 1000 });
  assert(out.length === 1 && out[0].step === 336,
    `only the valid parameter may survive: ${JSON.stringify(out)}`);
});

await test('an unreachable model returns nothing rather than throwing', async () => {
  const inferImpl = async () => { throw new Error('service unreachable'); };
  const out = await proposeTrades(ASK, { inferImpl, timeoutMs: 1000 });
  assert(Array.isArray(out) && out.length === 0, 'must fail soft to an empty list');
});

await test('an off-schema reply returns nothing rather than throwing', async () => {
  const inferImpl = async () => 'I think reading less would be fine, honestly.';
  const out = await proposeTrades(ASK, { inferImpl, timeoutMs: 1000 });
  assert(Array.isArray(out) && out.length === 0, 'prose is not a decision');
});

await test('a window row never carries an error', async () => {
  const out = await offerTrades({
    question: 'q', query: QUERY, meta: AORC, ranges: MIAMI, timeAxis: 0,
    bytesPerChunk: MIAMI_PROBE.bytesPerChunk,
  }, {
    inferImpl: async () => JSON.stringify({ trades: [
      { axis: 'window', valid: true, why: 'the dry half changes little' }] }),
    readImpl: async () => selection(24 * 70, () => 1, 1),
    timeoutMs: 1000,
  });
  const w = out.rows.find((r) => r.axis === 'window');
  assert(w, 'a window row must be offered');
  assert(w.error === null, 'a window trade has no error');
  assert(/different question/i.test(w.note), `note must say so: ${w.note}`);
  /* viableAxes speaks index units; a run needs dates, and the client's
     runTrade reads row.time. Without this the window row runs the full
     window and the "saving" is a lie. */
  assert(w.time?.start && w.time?.end, `a window row must carry dates: ${JSON.stringify(w.time)}`);
  assert(w.time.start > QUERY.time.start,
    `the later half must start later than the window: ${w.time.start}`);
});

await test('an unmeasurable subset row is still offered, labelled', async () => {
  /* The 7-day stride on this query: 13.9% saved, so 20% of that saving does
     not cover the 36 days the measurement needs. Refusing to OFFER it on that
     ground would put the dead end back -- it is offered, priced, and labelled
     unmeasured. */
  const out = await offerTrades({
    question: 'q', query: QUERY, meta: AORC, ranges: MIAMI, timeAxis: 0,
    bytesPerChunk: MIAMI_PROBE.bytesPerChunk,
  }, {
    inferImpl: async () => JSON.stringify({ trades: [] }),
    readImpl: async () => selection(24 * 70, () => 1, 1),
    timeoutMs: 1000,
  });
  const r = out.rows.find((x) => x.axis === 'time-stride' && x.step === 168);
  assert(r, `a stride row must be offered: ${JSON.stringify(out.rows.map((x) => x.step))}`);
  assert(r.measured === false, 'and marked unmeasured when the budget refuses it');
  assert(r.bytes > 0 && r.savedFraction > 0, 'and still priced');
});

await test('an unreachable model leaves the rows standing, not judged', async () => {
  const out = await offerTrades({
    question: 'q', query: QUERY, meta: AORC, ranges: MIAMI, timeAxis: 0,
    bytesPerChunk: MIAMI_PROBE.bytesPerChunk,
  }, {
    inferImpl: async () => { throw new Error('down'); },
    readImpl: async () => selection(24 * 70, () => 1, 1),
    timeoutMs: 1000,
  });
  assert(out.rows.length > 0, 'rows must survive a model outage');
  assert(out.rows.every((r) => r.why === 'not judged'),
    `every row must say it was not judged: ${out.rows.map((r) => r.why)}`);
});

await test('a model refusal the measurement contradicts is marked disagreed', async () => {
  /* The control probe: the model calls a trade invalid, the probe finds the
     phases agree, so the card says they disagree rather than taking the
     model's word -- the move /api/pilot already makes against characterOf. */
  const out = await offerTrades({
    question: 'q', query: QUERY, meta: AORC, ranges: MIAMI, timeAxis: 0,
    bytesPerChunk: MIAMI_PROBE.bytesPerChunk,
  }, {
    inferImpl: async () => JSON.stringify({ trades: [
      { axis: 'time-stride', step: 336, valid: false, why: 'I expect a tail' }] }),
    readImpl: async () => selection(24 * 140, () => 25, 1),
    timeoutMs: 1000,
  });
  const r = out.rows.find((x) => x.axis === 'time-stride' && x.measured);
  assert(r, `a measured row was expected: ${JSON.stringify(out.rows)}`);
  assert(r.disagreed === true, 'a flat field contradicts a predicted tail');
});

await test('a mean with no viable stride still gets its tolerance rows', async () => {
  /* The regression this guards: offerTrades used to return early when the
     geometry offered no stride, which skipped the sampling offer entirely --
     so a mean question on a store with nothing to stride got NOTHING, where
     the pilot this feature replaced always offered its tolerance rows.
     Day-sampling needs no viable stride: it reads scattered whole days, and a
     chunk holding several days means each scattered day costs its own chunk. */
  /* Ninety days of AORC. Strides are VIABLE here -- they drop chunks -- but
     none is MEASURABLE: a 7-day stride saves 3 chunks of 15 and its probe
     would need 6, a 14-day saves 8 and its probe needs 12. So no stride probe
     runs, `lastCollected` stays empty, and the sampling offer is the only
     thing left that could answer "can this be cheaper". */
  const sel = [{ i0: 0, i1: 2159, step: 1 }, MIAMI[1], MIAMI[2]];
  const geom = viableAxes({ meta: AORC, ranges: sel, timeAxis: 0 });
  assert(geom.trades.some((t) => t.axis === 'time-stride'),
    'strides must be viable here, just not measurable');

  const out = await offerTrades({
    question: 'average rainfall', meta: AORC, ranges: sel, timeAxis: 0,
    bytesPerChunk: geom.exact.bytesCompressed / geom.exact.chunksTouched,
    query: { variable: 'APCP', time: { start: '2022-01-01', end: '2022-03-31' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
  }, {
    inferImpl: async () => JSON.stringify({ trades: [] }),
    /* A spread field, so sigma is non-zero and a tolerance needs fewer days
       than the window holds. */
    readImpl: async () => selection(24 * 15, (h) => (h * 37) % 23, 2),
    timeoutMs: 1000,
  });
  const sample = out.rows.filter((r) => r.kind === 'sample');
  assert(sample.length > 0,
    `a mean must still be offered tolerance rows: ${JSON.stringify(out.rows)}`);
  assert(out.probeBytes > 0, 'and the probe it read must be charged for');
});

await test('a percentile with no viable stride is not probed for sampling', async () => {
  /* The sampling probe is for means only, because daysFor is the standard
     error of a mean. A percentile gets the verdict and no probe -- no bytes
     spent on an offer that sampleable would refuse anyway. */
  const sel = [{ i0: 0, i1: 2159, step: 1 }, MIAMI[1], MIAMI[2]];
  const geom2 = viableAxes({ meta: AORC, ranges: sel, timeAxis: 0 });
  let read = 0;
  const out = await offerTrades({
    question: 'p96', meta: AORC, ranges: sel, timeAxis: 0,
    bytesPerChunk: geom2.exact.bytesCompressed / geom2.exact.chunksTouched,
    query: { variable: 'APCP', time: { start: '2022-01-01', end: '2022-03-31' },
      reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } },
  }, {
    inferImpl: async () => JSON.stringify({ trades: [] }),
    readImpl: async () => { read++; return selection(24 * 15, () => 1, 1); },
    timeoutMs: 1000,
  });
  assert(read === 0, 'no sampling probe may be read for a percentile');
  assert(!out.rows.some((r) => r.kind === 'sample'),
    `and no tolerance rows offered: ${JSON.stringify(out.rows)}`);
  assert(out.probeBytes === 0, 'and nothing charged');
});

await test('daily means are grouped per day, and split where the probe jumped', () => {
  /* Two probe windows, 6 days each, 48 hours apart in index terms: a gap
     wider than a day means a new block, or poolStats would treat the seam as
     two adjacent days and understate rho. */
  const a = selection(24 * 6, () => 2, 3);
  const b = selection(24 * 6, () => 8, 3);
  const shift = 24 * 30;
  const collected = {
    values: Float64Array.from([...a.values, ...b.values]),
    hours: Int32Array.from([...a.hours, ...Array.from(b.hours, (h) => h + shift)]),
  };
  const blocks = dailyBlocks({ collected, stepsPerDay: 24 });
  assert(blocks.length === 2, `wanted two blocks, got ${blocks.length}`);
  assert(blocks[0].length === 6 && blocks[1].length === 6,
    `six days each: ${blocks.map((x) => x.length)}`);
  assert(Math.abs(blocks[0][0] - 2) < 1e-9 && Math.abs(blocks[1][0] - 8) < 1e-9,
    'each day is the mean of its own values');
});

await test('a mean question gets tolerance rows priced by chunk', () => {
  /* A scattered day lands in its own chunk, so N days cost N chunks -- not
     N/6 as a bytes-per-day extrapolation over a 144-hour chunk would say. */
  const collected = selection(24 * 60, (h) => 20 + (Math.floor(h / 24) % 7), 2);
  const rows = sampleRows({ collected, stepsPerDay: 24,
    query: { reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
    windowDays: 730, exactBytes: 767557632, bytesPerChunk: 767557632 / 122,
    chunkSteps: 144, character: null });
  assert(rows.length > 0, 'a mean must get rows');
  const r = rows[0];
  assert(r.kind === 'sample', `kind must be sample: ${r.kind}`);
  assert(/±|\+\/-/.test(r.label) || /^±/.test(r.label),
    `the label is the tolerance: ${r.label}`);
  assert(r.bytes > 0 && r.bytes < 767557632, `must save something: ${r.bytes}`);
  assert(Math.abs(r.bytes - r.days * (767557632 / 122)) < 1,
    `priced at one chunk a sampled day: ${r.bytes} for ${r.days} days`);
});

await test('a percentile gets no tolerance rows at all', () => {
  /* sampleable still refuses it, and daysFor is mean arithmetic. The rows the
     geometry offers stand on their own; this adds nothing here. */
  const collected = selection(24 * 60, (h) => h % 11, 2);
  const rows = sampleRows({ collected, stepsPerDay: 24,
    query: { reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } },
    windowDays: 730, exactBytes: 767557632, bytesPerChunk: 767557632 / 122,
    chunkSteps: 144, character: null });
  assert(rows.length === 0, `a percentile must get no sample rows: ${rows.length}`);
});

await test('a tolerance needing the whole window is not offered', () => {
  /* offerFor already marks it; it must not reach the table as a saving. */
  const collected = selection(24 * 60, (h) => (h * 7919) % 1000, 2);
  const rows = sampleRows({ collected, stepsPerDay: 24,
    query: { reduce: { op: 'mean', over: ['time'] } },
    windowDays: 10, exactBytes: 767557632, bytesPerChunk: 767557632 / 122,
    chunkSteps: 144, character: null });
  assert(rows.every((r) => r.days < 10),
    `no row may need the whole window: ${JSON.stringify(rows.map((r) => r.days))}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
