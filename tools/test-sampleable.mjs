#!/usr/bin/env node
// tools/test-sampleable.mjs - rules for when a sampled mean is honest.
import { sampleable, offerFor } from '../lib/sampleable.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('sampleability tests\n');

const smooth = { n: 200, sigma: 2, rho: 0.3, nEff: 107, tailRatio: 2.3 };
const meanQuery = { resample: { every: 'day', op: 'mean' }, reduce: { op: 'mean' } };

test('unsupported operations are refused for their own reasons', () => {
  for (const op of ['max', 'min', 'percentile', 'trend']) {
    for (const query of [
      { resample: { every: 'day', op }, reduce: { op: 'mean' } },
      { resample: { every: 'day', op: 'mean' }, reduce: { op } },
    ]) {
      const r = sampleable({ query, stats: smooth, character: null, windowDays: 10958 });
      assert(!r.ok, `${op} must be refused`);
      const evidence = {
        max: /understate/.test(r.why) && /6\.82/.test(r.why) && /12\.82/.test(r.why),
        min: /overstate/.test(r.why),
        percentile: /tail/.test(r.why) && /season/.test(r.why)
          && !/30 samples/.test(r.why),
        trend: /slope/.test(r.why) && /variance/.test(r.why),
      };
      assert(evidence[op], `${op} reason must state its actual failure: ${r.why}`);
    }
  }
});

test('a mean is allowed', () => {
  const r = sampleable({ query: meanQuery, stats: smooth, character: null, windowDays: 10958 });
  assert(r.ok && r.why === null, `a mean must be sampleable: ${r.why}`);
});

test('a window too short for independent samples is refused', () => {
  /* At rho 0.9 tau is 9.49 days, and independence needs two taus: at one
     tau correlation is still 1/e. Thirty days therefore holds one sample. */
  const r = sampleable({
    query: meanQuery,
    stats: { n: 30, sigma: 2, rho: 0.9, nEff: 1.6, tailRatio: 2.3 },
    character: null, windowDays: 30,
  });
  assert(!r.ok, 'a short, strongly correlated window must be refused');
  assert(/independent/.test(r.why) && /1\b/.test(r.why),
    `reason should name the one independent sample: ${r.why}`);
});

test('a heavy tail is refused when the model called it intermittent', () => {
  const r = sampleable({
    query: meanQuery,
    stats: { n: 200, sigma: 5, rho: 0.1, nEff: 160, tailRatio: 4.3 },
    character: { character: 'intermittent', sampleable: false, unit: 'week', why: 'mostly dry days' },
    windowDays: 10958,
  });
  assert(!r.ok, 'model and measurement agreeing on a tail must refuse');
  assert(/tail/.test(r.why), `reason should name the tail: ${r.why}`);
});

test('a disagreement between model and measurement refuses and says both', () => {
  const r = sampleable({
    query: meanQuery,
    stats: { n: 200, sigma: 5, rho: 0.1, nEff: 160, tailRatio: 4.3 },
    character: { character: 'smooth', sampleable: true, unit: 'day', why: 'temperature is smooth' },
    windowDays: 10958,
  });
  assert(!r.ok, 'a disagreement must refuse rather than pick a side');
  assert(/smooth/.test(r.why) && /tail/.test(r.why) && /disagree/.test(r.why),
    `the refusal must state both readings and the disagreement: ${r.why}`);
});

test('a model refusal is quoted even when the measurement is smooth', () => {
  const r = sampleable({
    query: meanQuery, stats: smooth,
    character: { character: 'intermittent', sampleable: false, unit: 'week', why: 'mostly dry days' },
    windowDays: 10958,
  });
  assert(!r.ok && /mostly dry days/.test(r.why), `model reason must be shown: ${r.why}`);
});

test('an unreachable model does not block a clearly smooth field', () => {
  const r = sampleable({ query: meanQuery, stats: smooth, character: null, windowDays: 10958 });
  assert(r.ok, `measurement alone must suffice when the field is clearly smooth: ${r.why}`);
});

test('a tolerance of zero is refused rather than costed', () => {
  const rows = offerFor({ stats: smooth, windowDays: 10958, tolerances: [0, -1, 0.5] });
  assert(!rows[0].ok && !rows[1].ok, 'zero and negative tolerances must be refused');
  assert(rows[0].days === Infinity && rows[1].days === Infinity,
    'non-positive tolerances must keep the daysFor result');
  assert(rows[2].ok && rows[2].days === 62, 'a real tolerance must be offered at its calculated cost');
});

test('a row that needs the whole window is marked as no saving', () => {
  const rows = offerFor({
    stats: { n: 200, sigma: 50, rho: 0, nEff: 200, tailRatio: 2.3 },
    windowDays: 100, tolerances: [0.01],
  });
  assert(!rows[0].ok, 'needing more days than the window holds is not an offer');
  assert(/nothing to save|whole window/.test(rows[0].why), rows[0].why);
});

await test('with nothing measured yet, only the op rules apply', () => {
  /* /api/pilot calls this before it reads, because whether a percentile can be
     sampled depends on the question and not on the data -- and a refusal that
     first spent bytes would be the opposite of the point. Without this, an
     allowed op with no stats threw a TypeError on stats.rho. */
  const q = (op) => ({ resample: { every: 'day', op: 'mean' }, reduce: { op } });
  const ok = sampleable({ query: q('mean'), stats: null, character: null, windowDays: null });
  assert(ok.ok, `a mean with nothing measured must pass the op gate: ${ok.why}`);
  const no = sampleable({ query: q('percentile'), stats: null, character: null, windowDays: null });
  assert(!no.ok, 'a percentile must still be refused before anything is read');
  assert(/tail/.test(no.why), `the op reason must survive: ${no.why}`);
});

test('a non-mean window reduction is refused, naming the arithmetic', () => {
  /* daysFor is the standard error of a MEAN. sum, count and std reached
     /api/sampled, which answers with the mean of the sampled days -- a mean
     daily total presented as a window total. */
  for (const op of ['sum', 'count', 'std']) {
    const r = sampleable({ query: { reduce: { op, over: ['time'] } },
      stats: smooth, character: null, windowDays: 10958 });
    assert(!r.ok, `${op} must be refused`);
    assert(/mean/.test(r.why), `${op} reason must name the mean: ${r.why}`);
  }
});

test('a mean with a daily mean stage is still allowed', () => {
  const r = sampleable({ query: meanQuery, stats: smooth, character: null,
    windowDays: 10958 });
  assert(r.ok && r.why === null, `a mean must stay sampleable: ${r.why}`);
});

test('a mean with no stage at all is allowed', () => {
  /* The shape the planner actually produces for "average X over this window",
     and the shape Task 1 lets the pilot read. */
  const r = sampleable({ query: { reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
    stats: smooth, character: null, windowDays: 730 });
  assert(r.ok && r.why === null, `a bare mean must be sampleable: ${r.why}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
