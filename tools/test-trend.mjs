#!/usr/bin/env node
// tools/test-trend.mjs - the trend reduction.
//
// "Where did summer temperature increase most strongly" is a slope per cell,
// and a slope is the one reduction here whose accumulator needs the INDEPENDENT
// variable as well as the value. Everything else folds v alone.
//
// A least-squares slope reduces to five running counters -- n, St, Sv, Stv, Stt
// -- all of which add. That is what lets it merge across archives like every
// other op, and it is the property these tests exist to protect: a trend
// stitched from two segments must equal the trend of one unbroken pass, or a
// window spanning AORC and HRRR would answer differently from one that did not.

import { makeAcc, fold, finish, mergeAcc, scaleAcc, spliceAcc, accumulatorBytes, STREAMING } from '../lib/fold.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

console.log('trend reduction\n');

console.log('[recovering a known slope]');
test('a perfect line comes back as its own slope', () => {
  /* v = 3 + 2t, so the slope is 2 whatever the intercept. */
  const acc = makeAcc('trend', 1);
  for (let t = 0; t < 10; t++) fold(acc, 0, 3 + 2 * t, t);
  const out = finish(acc);
  assert(near(out[0], 2), `expected slope 2, got ${out[0]}`);
});

test('a flat series has no trend, not a missing one', () => {
  const acc = makeAcc('trend', 1);
  for (let t = 0; t < 10; t++) fold(acc, 0, 7, t);
  const out = finish(acc);
  assert(near(out[0], 0), `a constant series should read 0, got ${out[0]}`);
});

test('a falling series is negative', () => {
  const acc = makeAcc('trend', 1);
  for (let t = 0; t < 10; t++) fold(acc, 0, 100 - 0.5 * t, t);
  assert(near(finish(acc)[0], -0.5), `expected -0.5, got ${finish(acc)[0]}`);
});

test('noise orthogonal to t leaves the line exactly recovered', () => {
  /* Residuals cancel only when BOTH sums vanish: Se = 0 and S(t*e) = 0. An
     earlier version of this test used [.5,-.5,...], which satisfies the first
     and not the second (S(t*e) = -1.5), and asserted the slope was still 4.
     It is not -- it is 411/105 = 3.9142857, which is what the code returned.
     The test was wrong, so the noise is now genuinely orthogonal. That is the
     real property anyway: least squares is not fooled by symmetric-looking
     noise, only by noise uncorrelated with t. */
  const acc = makeAcc('trend', 1);
  const noise = [1, -1, 0, 0, -1, 1];        /* Se = 0, S(t*e) = 0 */
  for (let t = 0; t < 6; t++) fold(acc, 0, 10 + 4 * t + noise[t], t);
  assert(near(finish(acc)[0], 4, 1e-6), `expected 4, got ${finish(acc)[0]}`);
});

test('noise correlated with t bends the slope, and is not hidden', () => {
  /* The companion to the case above, kept because it is the one that caught a
     bad assumption: this must NOT come back as 4. */
  const acc = makeAcc('trend', 1);
  const noise = [0.5, -0.5, 0.5, -0.5, 0.5, -0.5];
  for (let t = 0; t < 6; t++) fold(acc, 0, 10 + 4 * t + noise[t], t);
  assert(near(finish(acc)[0], 411 / 105, 1e-6),
    `expected 411/105 = ${(411 / 105).toFixed(7)}, got ${finish(acc)[0]}`);
});

console.log('\n[what cannot be a line]');
test('one point has no slope, and says so with NaN', () => {
  const acc = makeAcc('trend', 1);
  fold(acc, 0, 5, 0);
  assert(Number.isNaN(finish(acc)[0]), 'a single reading cannot define a trend');
});

test('no points at all is NaN, not zero', () => {
  /* Zero would read as "no change measured here", which is a claim. NaN is the
     absence of one, and the difference matters on a map where empty cells sit
     beside real ones. */
  const acc = makeAcc('trend', 1);
  assert(Number.isNaN(finish(acc)[0]), 'an empty cell must not report 0');
});

test('every reading at the same instant is NaN, not a division blow-up', () => {
  const acc = makeAcc('trend', 1);
  for (const v of [1, 2, 3]) fold(acc, 0, v, 5);
  assert(Number.isNaN(finish(acc)[0]), 'zero variance in t cannot yield a slope');
});

console.log('\n[merging, which is what makes it work across archives]');
test('two halves merge to the same slope as one pass', () => {
  const whole = makeAcc('trend', 1);
  for (let t = 0; t < 12; t++) whole.count && fold(whole, 0, 5 + 1.5 * t, t);

  const a = makeAcc('trend', 1), b = makeAcc('trend', 1);
  for (let t = 0; t < 6; t++) fold(a, 0, 5 + 1.5 * t, t);
  for (let t = 6; t < 12; t++) fold(b, 0, 5 + 1.5 * t, t);
  mergeAcc(a, b);

  assert(near(finish(a)[0], finish(whole)[0], 1e-9),
    `merged ${finish(a)[0]} against unbroken ${finish(whole)[0]}`);
  assert(near(finish(a)[0], 1.5), `expected 1.5, got ${finish(a)[0]}`);
});

test('per-cell trends stay independent of one another', () => {
  const acc = makeAcc('trend', 3);
  for (let t = 0; t < 5; t++) {
    fold(acc, 0, 2 * t, t);        /* rising */
    fold(acc, 1, 10, t);           /* flat */
    fold(acc, 2, -3 * t, t);       /* falling */
  }
  const out = finish(acc);
  assert(near(out[0], 2) && near(out[1], 0) && near(out[2], -3),
    `expected [2, 0, -3], got [${out[0]}, ${out[1]}, ${out[2]}]`);
});

console.log('\n[it behaves like the other ops]');
test('trend streams, so it is not capped like percentile', () => {
  assert(STREAMING.has('trend'),
    'trend holds five counters per cell, not the values, so it streams');
});

test('its memory is counted, or the budget gate under-charges', () => {
  const bytes = accumulatorBytes('trend', 100);
  const mean = accumulatorBytes('mean', 100);
  assert(bytes > mean, `trend holds more than mean: ${bytes} against ${mean}`);
  assert(bytes === 8 * 100 * 5,
    `five Float64 counters per cell is ${8 * 100 * 5}, got ${bytes}`);
});

test('a unit conversion scales the values without tilting the slope', () => {
  /* Found by running it, not by writing it: scaleAcc had no trend case, so it
     built a fresh accumulator, copied count over four zeroed sums, and every
     cell finished NaN -- denominator zero. Only the VALUE sums may scale;
     scaling time as well would change the slope by the factor squared. */
  const acc = makeAcc('trend', 1);
  for (let t = 0; t < 6; t++) fold(acc, 0, 2 * t, t);
  const doubled = scaleAcc(acc, 2);
  assert(Number.isFinite(finish(doubled)[0]),
    'a scaled trend must still be a number, not NaN');
  assert(near(finish(doubled)[0], 4),
    `doubling the values doubles the slope: expected 4, got ${finish(doubled)[0]}`);
  assert(near(finish(acc)[0], 2), 'and the original is untouched');
});

test('a banded per-cell output keeps each band\'s sums', () => {
  /* The second half of the same mistake, and the one that actually showed up
     live: a threaded per-cell read assembles its output with spliceAcc, not
     mergeAcc. With no trend case there either, every cell of a 120x120 map
     came back NaN while the inline path -- taken whenever the read was small
     enough not to thread -- was perfect. A bug that only appears above a size
     threshold is the worst kind to leave to chance. */
  const whole = makeAcc('trend', 4);
  const band = makeAcc('trend', 2);
  for (let t = 0; t < 5; t++) { fold(band, 0, 3 * t, t); fold(band, 1, -t, t); }
  spliceAcc(whole, band, 2);
  const out = finish(whole);
  assert(Number.isNaN(out[0]) && Number.isNaN(out[1]), 'untouched cells stay empty');
  assert(near(out[2], 3) && near(out[3], -1),
    `spliced band should read [3, -1], got [${out[2]}, ${out[3]}]`);
});

test('merging a trend into another op is refused', () => {
  let threw = false;
  try { mergeAcc(makeAcc('trend', 1), makeAcc('mean', 1)); } catch { threw = true; }
  assert(threw, 'mismatched ops must not merge');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
