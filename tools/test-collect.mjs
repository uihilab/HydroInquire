#!/usr/bin/env node
// tools/test-collect.mjs - the selected values, for measuring a trade.
//
// Against the committed demo store, so this needs no network. reduceRange
// takes the store BYTES rather than a path, the way tools/test-reduce.mjs
// reads the same fixture.
import '../lib/env.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { reduceRange } from '../lib/reduce.mjs';
import { memoryCapBytes } from '../lib/limits.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('collect tests\n');

const ZIP = 'data/gulf-precip.zarr.zip';
const bytes = existsSync(ZIP) ? new Uint8Array(readFileSync(ZIP)) : null;

/* The demo store holds `precip` from 1990. A month over a small box keeps the
   selection small enough to hold comfortably. */
const BASE = { variable: 'precip', bbox: [-92, 28, -89, 31],
  time: { start: '1990-01-01', end: '1990-01-31' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };

if (!bytes) {
  console.log(`  (${ZIP} is missing; run "npm run data". Skipped.)`);
} else {
  await test('collect returns one value per selected cell, with its hour', async () => {
    const r = await reduceRange(bytes, { ...BASE, collect: true });
    assert(r.collected, 'collected must be present when asked for');
    const { values, hours } = r.collected;
    assert(values.length > 0, 'values must not be empty');
    assert(values.length === hours.length,
      `${values.length} values but ${hours.length} hours`);
    /* NOT sorted, and nothing may assume it is. The reader walks chunk by
       chunk -- every time-chunk, then every y-chunk, then every x-chunk -- so
       time ascends within one spatial chunk and restarts at the next.
       Measured here on the demo store: hour 30 is followed by hour 0 at index
       3224. Every consumer therefore has to group by the hour's VALUE rather
       than walk the array in order. */
    const distinct = new Set(Array.from(hours));
    assert(distinct.size === 31,
      `a January selection holds 31 daily timesteps, got ${distinct.size}`);
    for (const h of distinct)
      assert(Number.isInteger(h) && h >= 0,
        `every hour must be a real time index: ${h}`);
  });

  await test('the collected values agree with the folded answer', async () => {
    /* The whole feature rests on this. measureTrade computes the exact answer
       from these values and compares a trade against it, so if the collector
       picks up values the fold did not -- edge-chunk padding, a masked cell,
       fill -- every error it reports is measured against the wrong baseline. */
    const r = await reduceRange(bytes, { ...BASE, collect: true });
    const vs = Array.from(r.collected.values).filter(Number.isFinite);
    assert(vs.length > 0, 'nothing finite was collected');
    const mean = vs.reduce((a, b) => a + b, 0) / vs.length;
    const folded = r.values[0];
    assert(Number.isFinite(folded), `no folded answer: ${JSON.stringify(Object.keys(r))}`);
    /* Tolerance, not equality: summation order differs between the
       accumulator and this loop, and float addition is not associative. */
    assert(Math.abs(mean - folded) <= 1e-6 * Math.max(1, Math.abs(folded)),
      `collected mean ${mean} against folded ${folded}`);
  });

  await test('the fold is unchanged when nothing is collected', async () => {
    const plain = await reduceRange(bytes, BASE);
    const withIt = await reduceRange(bytes, { ...BASE, collect: true });
    assert(!plain.collected, 'a normal read must not pay for collection');
    assert(Math.abs(plain.values[0] - withIt.values[0])
      <= 1e-9 * Math.max(1, Math.abs(plain.values[0])),
      `collecting changed the answer: ${plain.values[0]} vs ${withIt.values[0]}`);
  });

  await test('a selection too big to hold is refused, not attempted', async () => {
    /* Capped by the ceiling that already governs the accumulator. A second
       ceiling in a different unit is the mistake lib/limits.mjs:17 records. */
    const prev = process.env.HYDROINQUIRE_MEMORY_CAP_BYTES;
    process.env.HYDROINQUIRE_MEMORY_CAP_BYTES = '1024';
    try {
      let threw = null;
      try { await reduceRange(bytes, { ...BASE, collect: true }); }
      catch (e) { threw = e; }
      assert(threw, 'a selection over the ceiling must throw rather than allocate');
      assert(/memory ceiling|over the/i.test(threw.message),
        `the refusal must name the ceiling: ${threw.message}`);
      assert(memoryCapBytes() === 1024, 'the cap must be read per call, not at import');
    } finally {
      if (prev === undefined) delete process.env.HYDROINQUIRE_MEMORY_CAP_BYTES;
      else process.env.HYDROINQUIRE_MEMORY_CAP_BYTES = prev;
    }
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
