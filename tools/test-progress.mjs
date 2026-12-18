#!/usr/bin/env node
// tools/test-progress.mjs - the time left must not grow while the read runs.
//
// The reader learns the job store by store: AORC keeps one store per year, and
// each store adds its chunks to progress.total only when it is opened. A
// 24-summer Phoenix read therefore said "about 6 seconds left" after the first
// year and kept raising it. The cost card already knew the whole job (2,838
// chunks), so the report measures against that once it is given.

import { progressReport } from '../lib/progress.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('read progress tests\n');

const t0 = 1_000_000;
/* A rate of one chunk a second: 60 of 2,838 done after 60 s. Only the first
   store (120 chunks) has been opened. */
const early = { done: 60, total: 120, startedAt: t0, expected: 2838 };

test('the total is the approved job, not the stores opened so far', () => {
  const r = progressReport(early, t0 + 60_000);
  assert(r.total === 2838, `total ${r.total}`);
  assert(r.etaSeconds === 2778, `eta ${r.etaSeconds}`);
});

test('time left falls as stores open, instead of rising', () => {
  const steps = [[60, 120], [300, 360], [1200, 1320], [2400, 2520]];
  let last = Infinity;
  for (const [done, total] of steps) {
    const r = progressReport({ ...early, done, total }, t0 + done * 1000);
    assert(r.etaSeconds < last, `eta rose to ${r.etaSeconds} at ${done}`);
    last = r.etaSeconds;
  }
});

test('more read than the card priced still reports what was opened', () => {
  const r = progressReport({ done: 3000, total: 3100, startedAt: t0, expected: 2838 },
    t0 + 3000_000);
  assert(r.total === 3100, `total ${r.total}`);
});

test('without an approved count it behaves as before', () => {
  const r = progressReport({ done: 60, total: 120, startedAt: t0 }, t0 + 60_000);
  assert(r.total === 120 && r.etaSeconds === 60, JSON.stringify(r));
});

test('no estimate until enough is done to mean anything', () => {
  const r = progressReport({ ...early, done: 20 }, t0 + 5_000);
  assert(r.etaSeconds === null && r.seconds === 5, JSON.stringify(r));
});

test('a bad approved count is ignored, not trusted', () => {
  for (const expected of [-5, 0, 'lots', 1e12, NaN])
    assert(progressReport({ ...early, expected }, t0 + 60_000).total === 120, String(expected));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
