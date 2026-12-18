#!/usr/bin/env node
// tools/test-map-words.mjs - one wording rule for spatial answers, shared by
// first questions and follow-ups so a plain location clause stays a scalar.

import { asksForMap } from '../lib/map-words.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

test('spatial wording asks for cells', () => {
  const words = ['map it', 'mapped rainfall', 'mapping drought', 'on a map',
    'spatial pattern of rain', 'spatially variable rain', 'across the county',
    'across the state', 'rain across Texas',
    'which parts warmed', 'which part is wettest', 'where in Iowa was it wettest',
    'hotspots of rain', 'a hotspot', 'per cell', 'each cell', 'every cell',
    'heatmap of July rain'];
  assert(words.length > 0, 'no positive examples were exercised');
  for (const word of words)
    assert(asksForMap(word) === true, `missed ${word}`);
});

test('a location or an unrelated word is not a map request', () => {
  const words = ['rain where I live', 'where is Paris', 'a mapmaker',
    'mappingly', 'per cellular unit', 'the patternless years', 'summary of rain',
    'how did it change across the year', 'rain across the decade',
    'the seasonal pattern of temperature', 'rainfall patterns over 2010-2020',
    'is there a pattern in summer heat', 'across July', 'across the seasons',
    'across 2010-2020',
    ...['year', 'years', 'decade', 'decades', 'century', 'centuries',
      'season', 'seasons', 'summer', 'summers', 'winter', 'winters',
      'spring', 'springs', 'autumn', 'autumns', 'fall', 'month', 'months',
      'week', 'weeks', 'day', 'days', 'hour', 'hours', 'period', 'periods',
      'record', 'time', 'board', 'January', 'February', 'March', 'April',
      'May', 'June', 'July', 'August', 'September', 'October', 'November',
      'December'].flatMap(word => [`across ${word}`, `across the ${word}`])];
  assert(words.length > 0, 'no negative examples were exercised');
  for (const word of words)
    assert(asksForMap(word) === false, `false map request: ${word}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
