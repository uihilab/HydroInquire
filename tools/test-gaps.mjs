#!/usr/bin/env node
// tools/test-gaps.mjs - what the analysis could not work out, as questions.
//
// The rule these tests enforce: analysis never guesses. When it cannot resolve
// something it produces a slot with a hint saying what a good answer looks
// like, which is lib/planner.mjs:978's relativeDate message generalised.

import { findGaps, DETERMINISTIC } from '../lib/gaps.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

const slots = (gaps) => gaps.map((g) => g.slot).sort();

/* A fully-resolved context: query 1, everything worked out. */
const COMPLETE = {
  question: 'daily maximum temperature in Paris 1991-2020, 95th percentile by date',
  hints: { years: [1991, 2020], months: null, season: null, relativeDate: null },
  draft: { variable: 'TMP', op: 'percentile', q: 95 },
  families: ['era5'],
  place: { bbox: [2.22, 48.81, 2.47, 48.90], extent: 'urban-footprint', label: 'Paris' },
};

console.log('gap analysis tests\n');

console.log('[the common case: nothing to ask]');

test('a complete question produces no gaps', () => {
  const gaps = findGaps(COMPLETE);
  assert(gaps.length === 0, `expected none, got ${JSON.stringify(slots(gaps))}`);
});

console.log('\n[every gap carries a hint]');

test('a missing window asks for one, and says what it costs', () => {
  const gaps = findGaps({ ...COMPLETE, hints: { ...COMPLETE.hints, years: null } });
  assert(gaps.length === 1, `expected one gap, got ${JSON.stringify(slots(gaps))}`);
  const g = gaps[0];
  assert(g.slot === 'window', g.slot);
  assert(g.input === 'year-range', g.input);
  assert(/1940/.test(g.hint), `ERA5 reaches back to 1940; the hint must say so: ${g.hint}`);
  assert(g.why && g.why.length > 0, 'a gap must say why it is being asked');
});

test('every gap has a why, a hint and an input type', () => {
  const gaps = findGaps({
    ...COMPLETE, hints: { ...COMPLETE.hints, years: null }, place: null,
    draft: { variable: null, op: null },
  });
  assert(gaps.length >= 3, `expected several, got ${gaps.length}`);
  for (const g of gaps) {
    assert(typeof g.slot === 'string' && g.slot, 'slot');
    assert(typeof g.why === 'string' && g.why, `why missing on ${g.slot}`);
    assert(typeof g.hint === 'string' && g.hint, `hint missing on ${g.slot}`);
    assert(['choice', 'year-range', 'text'].includes(g.input), `input on ${g.slot}: ${g.input}`);
  }
});

console.log('\n[the place, which is where guessing is most expensive]');

test('an unresolved place asks for one', () => {
  const gaps = findGaps({ ...COMPLETE, place: null });
  assert(slots(gaps).includes('place'), JSON.stringify(slots(gaps)));
  const g = gaps.find((x) => x.slot === 'place');
  assert(g.input === 'text', g.input);
});

test('an ambiguous place offers both extents with their sizes', () => {
  const gaps = findGaps({
    ...COMPLETE,
    place: {
      ambiguous: true, label: 'Paris',
      candidates: [
        { extent: 'urban-footprint', bbox: [2.22, 48.81, 2.47, 48.90], km: { width: 105, height: 90 } },
        { extent: 'country-outline', bbox: [-5.1, 41.3, 9.6, 51.1], km: { width: 1000, height: 1000 } },
      ],
    },
  });
  const g = gaps.find((x) => x.slot === 'place');
  assert(g, 'an ambiguous place must produce a gap');
  assert(g.input === 'choice', g.input);
  assert(g.options.length === 2, `expected 2 options, got ${g.options.length}`);
  assert(g.options.some((o) => /105/.test(o.label)), `sizes must show: ${JSON.stringify(g.options)}`);
});

console.log('\n[a variable the family does not hold]');

test('asking AORC for visibility names what AORC actually holds', () => {
  const gaps = findGaps({
    ...COMPLETE, families: ['aorc'], draft: { variable: 'VIS', op: 'mean' },
  });
  const g = gaps.find((x) => x.slot === 'variable');
  assert(g, `expected a variable gap, got ${JSON.stringify(slots(gaps))}`);
  assert(/APCP/.test(g.hint) && /TMP/.test(g.hint),
    `the hint must name what AORC holds: ${g.hint}`);
  assert(g.input === 'choice', g.input);
  assert(g.options.length === 6, `AORC holds six variables, got ${g.options.length}`);
});

test('a variable the family does hold produces no gap', () => {
  const gaps = findGaps({
    ...COMPLETE, families: ['aorc'], draft: { variable: 'APCP', op: 'mean' },
  });
  assert(!slots(gaps).includes('variable'), JSON.stringify(slots(gaps)));
});

console.log('\n[a window outside what the family covers]');

test('asking AORC about 2024 says when AORC stops', () => {
  const gaps = findGaps({
    ...COMPLETE, families: ['aorc'],
    draft: { variable: 'APCP', op: 'mean' },
    hints: { ...COMPLETE.hints, years: [2024, 2024] },
  });
  const g = gaps.find((x) => x.slot === 'window');
  assert(g, `expected a window gap, got ${JSON.stringify(slots(gaps))}`);
  assert(/2023/.test(g.hint), `the hint must name AORC's last year: ${g.hint}`);
});

console.log('\n[the statistic]');

test('no implied statistic asks which one', () => {
  const gaps = findGaps({ ...COMPLETE, draft: { variable: 'TMP', op: null } });
  const g = gaps.find((x) => x.slot === 'statistic');
  assert(g, `expected a statistic gap, got ${JSON.stringify(slots(gaps))}`);
  assert(g.input === 'choice', g.input);
  assert(g.options.some((o) => o.value === 'mean'), 'mean must be offered');
});

console.log('\n[what can be asked before a model round is spent]');

test('a missing window is found with no draft at all', () => {
  /* The point: this needs preParse and the catalog, nothing else. Asking
     someone to wait out two rounds of a queueing lab service only to be told
     "name the years" spends the exact budget the guided route protects. */
  const gaps = findGaps(
    { question: 'daily maximum temperature in Paris', families: ['era5'],
      hints: { years: null }, place: null },
    { only: DETERMINISTIC });
  assert(gaps.length === 1, `expected one gap, got ${JSON.stringify(gaps.map(g=>g.slot))}`);
  assert(gaps[0].slot === 'window', gaps[0].slot);
  assert(/1940/.test(gaps[0].hint), gaps[0].hint);
});

test('the deterministic set excludes anything needing the draft', () => {
  /* variable and statistic both read the model's draft, so they cannot be
     asked before it exists. If one is ever added here, it will silently ask
     about a variable nobody proposed. */
  assert(!DETERMINISTIC.includes('variable'), 'variable needs the draft');
  assert(!DETERMINISTIC.includes('statistic'), 'statistic needs the draft');
});

test('a complete window asks nothing in the early phase', () => {
  const gaps = findGaps(
    { ...COMPLETE }, { only: DETERMINISTIC });
  assert(gaps.length === 0, `expected none, got ${JSON.stringify(gaps.map(g=>g.slot))}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
