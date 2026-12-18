#!/usr/bin/env node
// tools/test-measurements.mjs - a question that names two measurements.
//
// One question, one variable: that is what the reader reads and what SCHEMA
// says. A question naming two was not refused for naming two -- it reached the
// model, which answered with two, and `"variable" must be a string, got
// object` was fed back as a correction to be retried. Every round made the
// same true statement and the person waited through all of them for a schema
// error about a question that was perfectly clear.
//
// Clear, and arithmetic: which words name measurements is a lookup, so it is
// code's to get right rather than the model's. See the model/code split in
// AI.md.
import { MEASUREMENT_PHRASES, measurementsIn, splitMeasurements, unheldIn, requestedUnheldIn } from '../lib/measurements.mjs';
import { isDerived } from '../lib/derived.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('two-measurement questions\n');

console.log('[what the words name]');
test('unheld quantities match complete phrases without stealing held words', () => {
  for (const phrase of ['PM2.5', 'PM10', 'air quality', 'soil moisture', 'sea-surface temperature',
    'river discharge', 'UV index', 'lightning'])
    assert(unheldIn(`mean ${phrase} in Delhi`).length === 1, phrase);
  assert(unheldIn('mean rain and PM2.5 in Delhi')[0].phrase === 'PM2.5');
  assert(measurementsIn('sea-surface temperature').length === 0,
    'sea-surface temperature must not become air temperature');
  assert(unheldIn('PM2.50').length === 0, 'PM2.5 must not match a longer number');
});

test('an unheld word in an event description is not the requested measurement', () => {
  assert(requestedUnheldIn('How much rain fell in Iowa during the lightning storm in 2020?').length === 0);
  assert(requestedUnheldIn('Temperature in Iowa during a smog event').length === 0);
  assert(requestedUnheldIn('rain and PM2.5 in Iowa').length === 1);
  assert(requestedUnheldIn('mean lightning in Iowa').length === 1);
});
test('the phrases the prompt teaches the model, read by code instead', () => {
  const one = (t) => measurementsIn(t).map((m) => m.variable);
  assert(one('how hot was it').join() === 'TMP', one('how hot was it'));
  /* The prompt's own rule: "how much rain", "rainfall", "precipitation" all
     mean APCP. Written down once here so the two cannot drift apart. */
  for (const s of ['how much rain fell', 'the rainfall', 'total precipitation'])
    assert(one(s).join() === 'APCP', `${s} -> ${one(s)}`);
  assert(one('dew point').join() === 'DPT', one('dew point'));
  assert(one('relative humidity').join() === 'RH', one('relative humidity'));
});
test('heat, cold and specific humidity keep their own measurements', () => {
  const one = text => measurementsIn(text).map(m => m.variable);
  assert(one('heat index and wind chill in Chicago').join() === 'HINDEX,WCHILL', 'two apparent temperatures');
  assert(one('specific humidity').join() === 'SPFH', 'specific humidity must not become RH');
  assert(one('apparent temperature').join() === 'HINDEX', 'apparent temperature');
  assert(one('feels like').join() === 'HINDEX', 'phrase splitter uses heat index');
});
test('gust words name gust speed without absorbing a separate wind speed', () => {
  const one = text => measurementsIn(text).map(m => m.variable);
  for (const [question, expected] of [
    ['the highest wind gust in Phoenix', 'GUST'],
    ['wind gusts', 'GUST'],
    ['gust', 'GUST'],
    ['gusty', 'GUST'],
    ['how gusty was it', 'GUST'],
    ['wind speed and gusts', 'WIND,GUST'],
    ['wind', 'WIND'],
  ]) assert(one(question).join() === expected, `${question} -> ${one(question)}`);
});
test('a longer phrase wins over a shorter one inside it', () => {
  /* "dew point temperature" contains "temperature". Matching the short word
     first would report two measurements in a question that names one, and
     then split a question that never needed splitting. */
  const m = measurementsIn('the dew point temperature in Tampa');
  assert(m.length === 1, `${m.length} matches: ${m.map((x) => x.phrase)}`);
  assert(m[0].variable === 'DPT', m[0].variable);
});
test('a word inside another word is not a match', () => {
  /* "temp" must not fire on "temporary" or "attempt", and "rain" must not
     fire on "drainage" or "terrain" -- which is where a region name lives. */
  for (const s of ['a temporary outage', 'the attempt failed', 'the drainage basin',
                   'over mountainous terrain', 'the Grand Prairie'])
    assert(measurementsIn(s).length === 0, `${s} -> ${measurementsIn(s).map((m) => m.phrase)}`);
});
test('the same measurement named twice is still one measurement', () => {
  const m = measurementsIn('temperature, and the temperature trend');
  assert(m.length === 1, `${m.length}: ${m.map((x) => x.variable)}`);
});

console.log('\n[splitting]');
test('the question that started this: temperature and precipitation', () => {
  const q = 'Give me the 96th percentile of temperature and precipitation '
    + 'over Florida from 2018 through 2025';
  const s = splitMeasurements(q);
  assert(s.question === 'Give me the 96th percentile of temperature '
    + 'over Florida from 2018 through 2025', `first: ${s.question}`);
  assert(s.deferred.length === 1, `${s.deferred.length} deferred`);
  assert(s.deferred[0].variable === 'APCP', s.deferred[0].variable);
  assert(s.deferred[0].question === 'Give me the 96th percentile of precipitation '
    + 'over Florida from 2018 through 2025', `second: ${s.deferred[0].question}`);
});
test('every part keeps the window, the place and the operation', () => {
  /* The whole point of rewriting rather than asking again: the second question
     must be the same question. If the window or the place were dropped the
     person would get an answer to something they did not ask. */
  const s = splitMeasurements('mean rainfall and wind over Miami in 2020');
  for (const q of [s.question, ...s.deferred.map((d) => d.question)]) {
    assert(/^mean /.test(q), `lost the op: ${q}`);
    assert(/over Miami in 2020$/.test(q), `lost place or window: ${q}`);
  }
});
test('three measurements leave two to come back for, in the order asked', () => {
  const s = splitMeasurements('max temperature, humidity and wind over Texas in 2021');
  assert(s.deferred.map((d) => d.variable).join() === 'RH,WIND',
    s.deferred.map((d) => d.variable).join());
});
test('one measurement is left exactly as it was', () => {
  const q = 'Give me the 96th percentile of precipitation over Miami Dade from 2022 through 2025';
  const s = splitMeasurements(q);
  assert(s.question === q, 'an untouched question must be identical');
  assert(s.deferred.length === 0, `${s.deferred.length} deferred`);
});
test('no measurement at all is left alone too', () => {
  /* The model still names the variable in most questions -- "how bad was 2020
     in Houston" names none, and must reach it unchanged. */
  const q = 'how bad was 2020 in Houston';
  assert(splitMeasurements(q).question === q);
  assert(splitMeasurements(q).deferred.length === 0);
});

console.log('\n[what must not be split]');
test('two measurements that are not a list are left to the model', () => {
  /* "temperature where precipitation was highest" is one question about two
     fields, not two questions. Splitting it would answer neither. The test is
     adjacency: a list is phrases joined by a connective and nothing else. */
  for (const q of ['temperature in places where precipitation was highest in Iowa in 2020',
                   'the temperature on the day precipitation peaked over Texas in 2019']) {
    const s = splitMeasurements(q);
    assert(s.question === q && s.deferred.length === 0,
      `split what it should not have: ${JSON.stringify(s)}`);
  }
});
test('a conjunction of places is not a conjunction of measurements', () => {
  const q = 'mean temperature over Florida and Georgia in 2020';
  const s = splitMeasurements(q);
  assert(s.deferred.length === 0, `deferred ${JSON.stringify(s.deferred)}`);
  assert(s.question === q);
});

test('wind speed means the magnitude, not one component', () => {
  /* It mapped to UGRD, which is how a signed east-west component came to be
     reported as a wind speed. */
  assert(MEASUREMENT_PHRASES['wind speed'] === 'WIND',
    `wind speed maps to ${MEASUREMENT_PHRASES['wind speed']}`);
  assert(MEASUREMENT_PHRASES['wind'] === 'WIND',
    `wind maps to ${MEASUREMENT_PHRASES['wind']}`);
  /* And every phrase still names something real: either a stored variable or
     a derived one. A typo here is a question that silently cannot be routed. */
  for (const [phrase, v] of Object.entries(MEASUREMENT_PHRASES))
    assert(isDerived(v) || /^[A-Z][A-Z0-9_]*$/.test(v),
      `"${phrase}" maps to "${v}", which is neither a GRIB name nor derived`);
});

test('a wind speed question is one measurement, not two', () => {
  /* "wind speed" must not split into two questions the way "temperature and
     precipitation" does: it is ONE measurement that happens to read two
     arrays. */
  const r = splitMeasurements('give me the 96th percentile of wind speed over New Orleans from 2018 to 2022');
  assert(r.deferred.length === 0,
    `nothing may be deferred: ${JSON.stringify(r.deferred)}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
