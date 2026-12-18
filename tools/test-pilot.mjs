#!/usr/bin/env node
// tools/test-pilot.mjs - pilot statistics.
import { pilotStats, poolStats, decorrelationDays, daysFor, maxIndependent }
  from '../lib/pilot.mjs';
import { pilotSpans } from '../lib/pilot.mjs';
import { dailyStageFor } from '../lib/runner.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('pilot statistics tests\n');

/* Synthetic AR(1) data gives the tests a known rho; real data cannot tell us
   whether an autocorrelation estimate recovered the right answer. */
function ar1(n, { sigma = 1, rho = 0, seed = 1 } = {}) {
  let s = seed >>> 0;
  const rand = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const gauss = () => {
    const u = Math.max(rand(), 1e-12), v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const innov = sigma * Math.sqrt(1 - rho * rho);
  const out = new Array(n);
  let x = gauss() * sigma;
  for (let i = 0; i < n; i++) { x = rho * x + innov * gauss(); out[i] = x; }
  return out;
}

test('sigma is recovered from a series of known spread', () => {
  const s = pilotStats(ar1(20000, { sigma: 3, rho: 0 })).sigma;
  assert(Math.abs(s - 3) < 0.1, `sigma ${s}, wanted 3`);
});

test('rho is recovered from a series of known autocorrelation', () => {
  for (const want of [0, 0.5, 0.9]) {
    const got = pilotStats(ar1(20000, { sigma: 2, rho: want })).rho;
    assert(Math.abs(got - want) < 0.05, `rho ${got}, wanted ${want}`);
  }
});

test('the effective sample size shrinks the way AR(1) says it does', () => {
  /* At rho 0.9, nEff is n/19. Ignoring this would claim about 4.4 times
     more precision than the consecutive days support. */
  const { n, nEff } = pilotStats(ar1(1900, { sigma: 1, rho: 0.9 }));
  assert(Math.abs(nEff - n * 0.0526) < n * 0.02, `nEff ${nEff} of n ${n}`);
});

test('an uncorrelated series keeps all its samples', () => {
  const { n, nEff } = pilotStats(ar1(2000, { sigma: 1, rho: 0 }));
  assert(nEff > n * 0.85, `nEff ${nEff} of n ${n}`);
});

test('a constant series needs one day, not infinitely many', () => {
  /* A flat field must not turn sigma zero into a zero-day offer. */
  const st = pilotStats([25, 25, 25, 25, 25, 25]);
  assert(st.sigma === 0, `sigma ${st.sigma}`);
  assert(daysFor({ sigma: 0, tolerance: 0.1 }) === 1,
    `a flat series needs 1 day, got ${daysFor({ sigma: 0, tolerance: 0.1 })}`);
});

test('rho is clamped at both ends rather than producing nonsense', () => {
  assert(decorrelationDays(0) === 0, 'no correlation means no spacing needed');
  assert(decorrelationDays(-0.5) === 0, 'an alternating series must not inflate');
  assert(Number.isFinite(decorrelationDays(0.999)),
    'rho near 1 must give a finite, large spacing rather than Infinity');
  assert(Number.isFinite(decorrelationDays(1)), 'rho of exactly 1 must be finite');
});

test('rho is measured within blocks, never across the gap between them', () => {
  /* Treating a gap between blocks as one day invents a lag-1 pair. */
  const a = ar1(200, { sigma: 1, rho: 0.9, seed: 1 });
  const b = ar1(200, { sigma: 1, rho: 0.9, seed: 99 });
  const pooled = poolStats([a, b]);
  const single = pilotStats(a);
  assert(Math.abs(pooled.rho - single.rho) < 0.08,
    `pooled rho ${pooled.rho} should match the within-block rho ${single.rho}`);
  assert(pooled.n === 400, `pooled n ${pooled.n}`);
});

test('days needed scales with the square of the precision asked for', () => {
  /* Independent ceilings give 16 and 62, so test the ratio rather than
     demanding exact multiplication of rounded day counts. */
  const loose = daysFor({ sigma: 2, tolerance: 1 });
  const tight = daysFor({ sigma: 2, tolerance: 0.5 });
  assert(Math.abs(tight / loose - 4) < 0.2,
    `halving the tolerance must roughly quadruple the days: ${loose} -> ${tight}`);
});

test('a window holds only so many independent samples', () => {
  /* At rho 0.9 tau is 9.49 days; independence needs two taus, so a
     30-day window holds one sample, not three. */
  const few = maxIndependent({ windowDays: 30, rho: 0.9 });
  assert(few === 1, `30 days at rho 0.9 gives ${few} independent samples, wanted 1`);
  const many = maxIndependent({ windowDays: 10958, rho: 0 });
  assert(many >= 10000, `an uncorrelated 30-year window gives ${many}`);
});

test('a tail is measured at p99, because p95 runs backwards here', () => {
  /* With 95% zeros, p95 sits at zero and misses the rare spikes: its ratio
     was 0.23 while normal was 1.65. At p99 the order reverses. */
  const normal = pilotStats(ar1(20000, { sigma: 1, rho: 0 })).tailRatio;
  assert(Math.abs(normal - 2.326) < 0.25, `a normal series has tailRatio ${normal}`);
  const spiky = pilotStats([...new Array(190).fill(0), ...new Array(10).fill(40)]);
  assert(spiky.tailRatio > 3.0, `a mostly-zero series has tailRatio ${spiky.tailRatio}`);
  assert(spiky.tailRatio > normal, 'the spiky field must rate heavier than the normal one');
});

/* ── where the pilot's blocks go ─────────────────────────────────────────── */

const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000) + 1;
const inMonths = (iso, months) => months.includes(Number(iso.slice(5, 7)));

test('blocks are spread across the window, not bunched at one end', () => {
  const spans = pilotSpans({ start: '2018-01-01', end: '2020-12-31', blocks: 10, blockDays: 5 });
  assert(spans.length === 10, `expected 10 blocks, got ${spans.length}`);
  for (const s of spans) assert(days(s.start, s.end) === 5, `block is ${days(s.start, s.end)} days`);
  assert(spans[0].start === '2018-01-01', `first block starts ${spans[0].start}`);
  const last = spans[spans.length - 1];
  assert(last.end === '2020-12-31', `last block ends ${last.end}`);
  /* No overlaps, and in order. */
  for (let i = 1; i < spans.length; i++)
    assert(Date.parse(spans[i].start) > Date.parse(spans[i - 1].end),
      `blocks ${i - 1} and ${i} overlap or touch`);
});

test('a month filter keeps every sampled day inside the months asked for', () => {
  /* Reported from a real run. A block landing in January for a June-August
     question read no days at all, and runPilot threw "found no daily value".
     The months filter is applied in the fold, so a block placed on calendar
     days alone can select a span the reader will return nothing for. */
  const months = [6, 7, 8];
  const spans = pilotSpans({ start: '2018-01-01', end: '2020-12-31', months, blocks: 10, blockDays: 5 });
  assert(spans.length > 0, 'a three-summer window must yield blocks');
  for (const s of spans) {
    for (let d = Date.parse(s.start); d <= Date.parse(s.end); d += 86400000) {
      const iso = new Date(d).toISOString().slice(0, 10);
      assert(inMonths(iso, months), `block ${s.start}..${s.end} includes ${iso}, outside the months`);
    }
  }
});

test('a block never straddles the gap between two seasons', () => {
  /* Consecutive days within a block are what measure lag-1 autocorrelation.
     31 August to 1 June the next year are adjacent in the filtered list and
     ten months apart in reality; treating them as consecutive would invent a
     correlation between unrelated instants. */
  const months = [6, 7, 8];
  const spans = pilotSpans({ start: '2018-01-01', end: '2020-12-31', months, blocks: 12, blockDays: 5 });
  for (const s of spans) {
    const y0 = s.start.slice(0, 4), y1 = s.end.slice(0, 4);
    assert(y0 === y1, `block ${s.start}..${s.end} spans two years`);
  }
});

test('a window with no eligible day yields no blocks rather than throwing', () => {
  const spans = pilotSpans({ start: '2018-01-01', end: '2018-03-31', months: [7], blocks: 10, blockDays: 5 });
  assert(Array.isArray(spans) && spans.length === 0,
    `a window holding none of the months must give no blocks, got ${JSON.stringify(spans)}`);
});

test('a window too short for the layout gives fewer blocks, never overlapping ones', () => {
  const spans = pilotSpans({ start: '2020-01-01', end: '2020-01-12', blocks: 10, blockDays: 5 });
  assert(spans.length >= 1, 'a 12-day window must still yield at least one block');
  for (let i = 1; i < spans.length; i++)
    assert(Date.parse(spans[i].start) > Date.parse(spans[i - 1].end), 'blocks must not overlap');
  for (const s of spans)
    assert(Date.parse(s.end) <= Date.parse('2020-01-12'), `block ${s.end} runs past the window`);
});

test('a window reduction with no stage gets a daily mean', () => {
  /* The planner sets resample only for questions asking a daily statistic, so
     an ordinary "average over this window" arrives with none -- and the pilot
     measures daily values, so it has to supply one. */
  const q = { reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const s = dailyStageFor(q);
  assert(s && s.every === 'day' && s.op === 'mean',
    `wanted a daily mean stage, got ${JSON.stringify(s)}`);
});

test('a query that already has a stage is left alone', () => {
  const q = { resample: { every: 'day', op: 'max' },
    reduce: { op: 'mean', over: ['time'] } };
  assert(dailyStageFor(q) === null, 'an existing stage must not be replaced');
});

test('a non-mean window reduction gets no stage', () => {
  /* The offer arithmetic is the standard error of a MEAN (daysFor), and
     /api/sampled reports the mean of the sampled days. A daily stage for a
     window total would make that mean look like the total. */
  const q = { reduce: { op: 'sum', over: ['time', 'lat', 'lon'] } };
  assert(dailyStageFor(q) === null, 'only a mean may have a stage derived');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
