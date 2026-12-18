#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { mapCells, widerMapQuery } from '../lib/map-cells.mjs';

const geometry = JSON.parse(readFileSync(new URL('./fixtures/london-outline.json', import.meta.url)));
const bbox = [-0.5103751, 51.2867601, 0.3340155, 51.6918741];
const query = { source: 'era5', variable: 'TMP', bbox, geometry,
  time: { start: '2019-07-01', end: '2019-07-31' }, reduce: { op: 'max', over: ['time'] } };
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ${name} ... OK`); }
  catch (error) { failed++; console.log(`  ${name} ... FAIL: ${error.message}`); }
}
function assert(ok, message) { if (!ok) throw Error(message); }

test('London centre mask counts two cells', () => {
  assert(mapCells(query) === 2, `got ${mapCells(query)}`);
});
test('London overlap mask counts nine cells', () => {
  const overlapping = { ...query, cover: 'overlap' };
  assert(mapCells(overlapping) === 9, `got ${mapCells(overlapping)}`);
});
test('bbox-only maps still count their selected cells', () => {
  assert(mapCells({ ...query, geometry: null }) > 0, 'no cells');
});
test('the wider box offer clears overlap read flags', () => {
  const wider = widerMapQuery({ ...query, cover: 'overlap', askedBbox: bbox });
  assert(!wider.cover && !wider.askedBbox && !wider.geometry, JSON.stringify(wider));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
