#!/usr/bin/env node
// Exercise the server's grid selection without importing its listening route.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const start = source.indexOf('async function startOnGridThatFits(');
if (start < 0) { console.error('startOnGridThatFits missing'); process.exit(1); }
const open = source.indexOf('{', start);
let depth = 0, end = open;
for (; end < source.length; end++) {
  if (source[end] === '{') depth++;
  if (source[end] === '}' && --depth === 0) break;
}
const body = source.slice(start, end + 1);
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ${name} ... OK`); }
  catch (e) { failed++; console.error(`  ${name} ... FAIL: ${e.message}`); }
}
const planned = { source: 'era5', variable: 'TMP', bbox: [0, 0, 2, 2] };
const grids = [
  { id: 'wide', title: 'read 1.50 degree grid', kind: 'space', canAnswer: true, resolutionDeg: 1.5 },
  { id: 'fine', title: 'read 0.70 degree grid', kind: 'space', canAnswer: true, resolutionDeg: 0.7 },
  { id: 'time', title: 'every 6th hour', kind: 'time', canAnswer: true },
];
const startOnGridThatFits = new Function('variantsFor', 'applyRung', 'profileFor',
  `return (${body});`)(
  () => grids,
  (p, id) => ({ query: { ...p.query, variant: grids.find(g => g.id === id) },
    taken: grids.find(g => g.id === id), refusal: null }),
  (name) => ({ name }));
const over = { ok: true, query: planned, estimate: { bytesCompressed: 50 },
  budget: { ok: false, confirmable: false, reason: 'This would take about 5 hours.' } };

await test('a plan past the ceiling opens on the finest coarser grid with the note', async () => {
  const tried = [];
  const p = { ok: true, query: planned, notes: [] };
  const got = await startOnGridThatFits(p, planned, over, async (candidate) => {
    tried.push(candidate.query.variant.id);
    return { ok: true, query: candidate.query, estimate: { bytesCompressed: 10 },
      budget: { ok: candidate.query.variant.id === 'wide', confirmable: false } };
  });
  assert.deepEqual(tried, ['fine', 'wide']);
  assert.equal(got.taken.id, 'wide');
  assert.equal(got.p.query.variant.id, 'wide');
  assert.equal(got.result.budget.ok, true);
  assert.match(got.result.notes[0], /^Reading 1\.50 degree grid:.*about 5 hours/);
});
await test('a confirmable plan and a fitting native grid are not swapped', async () => {
  for (const budget of [{ ok: false, confirmable: true }, { ok: true }]) {
    const p = { ok: true, query: planned, notes: [] };
    const result = { ...over, budget };
    const got = await startOnGridThatFits(p, planned, result, async () => {
      throw Error('unexpected re-cost');
    });
    assert.equal(got.p, p); assert.equal(got.result, result); assert.equal(got.taken, null);
  }
});
await test('a typed plan keeps its effort profile when costing a coarser grid', async () => {
  const p = { ok: true, query: planned, notes: [] };
  let selected;
  await startOnGridThatFits(p, planned, { ...over, effort: 'normal' },
    async (_candidate, mode) => {
      selected = mode.name;
      return { ok: true, estimate: {}, budget: { ok: true }, notes: [] };
    });
  assert.equal(selected, 'normal');
});
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
