#!/usr/bin/env node
// tools/test-series-read.mjs - periods read side by side, answers kept in order.
//
// A series read one period at a time is mostly waiting: four Phoenix summers
// took 20.3 s one after another and 11.1 s side by side, the same 32 chunks
// each. How many go at once comes from the size of a period, because an HRRR
// summer is 2,208 files and already fills every decode thread by itself.

import { periodConcurrency, mapInOrder } from '../lib/series-read.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('series read tests\n');

await test('small periods go four at a time, big ones one at a time', () => {
  assert(periodConcurrency({ unitsPerPeriod: 32 }) === 4, 'an AORC summer over Phoenix');
  assert(periodConcurrency({ unitsPerPeriod: 122 }) === 2, 'an AORC year');
  assert(periodConcurrency({ unitsPerPeriod: 744 }) === 1, 'an HRRR month');
  assert(periodConcurrency({ unitsPerPeriod: 2208 }) === 1, 'an HRRR summer');
});

await test('a per-cell map holds a grid per period, so at most two', () => {
  assert(periodConcurrency({ unitsPerPeriod: 32, perCell: true }) === 2);
  assert(periodConcurrency({ unitsPerPeriod: 2208, perCell: true }) === 1);
});

await test('an unknown size goes two at a time, and never more than the periods', () => {
  assert(periodConcurrency({}) === 2);
  assert(periodConcurrency({ unitsPerPeriod: NaN }) === 2);
  assert(periodConcurrency({ unitsPerPeriod: 32, periods: 3 }) === 3);
  assert(periodConcurrency({ unitsPerPeriod: 32, periods: 1 }) === 1);
});

await test('the ceiling can be lowered, and 1 restores one at a time', () => {
  const before = process.env.HYDROINQUIRE_PERIOD_CONCURRENCY;
  try {
    process.env.HYDROINQUIRE_PERIOD_CONCURRENCY = '1';
    assert(periodConcurrency({ unitsPerPeriod: 32 }) === 1);
    process.env.HYDROINQUIRE_PERIOD_CONCURRENCY = '3';
    assert(periodConcurrency({ unitsPerPeriod: 32 }) === 3);
  } finally {
    if (before === undefined) delete process.env.HYDROINQUIRE_PERIOD_CONCURRENCY;
    else process.env.HYDROINQUIRE_PERIOD_CONCURRENCY = before;
  }
});

await test('results come back in the order of the periods, whatever finishes first', async () => {
  const delays = [40, 5, 25, 1, 15];
  const out = await mapInOrder(delays, 3, async (ms, i) => { await sleep(ms); return i; });
  assert(String(out) === '0,1,2,3,4', String(out));
});

await test('no more than the limit are in flight at once', async () => {
  let live = 0, peak = 0;
  await mapInOrder(Array.from({ length: 10 }, (_, i) => i), 3, async () => {
    live++; peak = Math.max(peak, live); await sleep(5); live--;
  });
  assert(peak === 3, `peak ${peak}`);
});

await test('side by side is faster than one after another', async () => {
  const items = [20, 20, 20, 20];
  let t = Date.now(); await mapInOrder(items, 1, (ms) => sleep(ms)); const one = Date.now() - t;
  t = Date.now(); await mapInOrder(items, 4, (ms) => sleep(ms)); const four = Date.now() - t;
  assert(four < one / 2, `four at once ${four} ms, one at a time ${one} ms`);
});

await test('a failure is thrown after the others settle, not left running', async () => {
  const started = [], finished = [];
  let error = null;
  try {
    await mapInOrder([1, 2, 3, 4], 2, async (n) => {
      started.push(n);
      await sleep(n * 5);
      if (n === 2) throw new Error('period 2 failed');
      finished.push(n);
    });
  } catch (e) { error = e; }
  assert(error?.message === 'period 2 failed', String(error));
  /* 3 had already started when 2 failed, so it finishes; 4 never starts. */
  assert(String(finished) === '1,3' && !started.includes(4),
    `started ${started}, finished ${finished}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
