#!/usr/bin/env node
// tools/test-stages.mjs - the vocabulary a model needs to draft a staged query.
//
// The one-stage schema is why scientist spends no model rounds (lib/effort.mjs:47).
// These tests pin the stage list that replaces it: what is legal, what is
// refused, and the English it produces for the cost card.

import {
  STAGE_KINDS, validateStages, describeStages, stagesPrompt, fromLegacy, toLegacy,
} from '../lib/stages.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('stage registry tests\n');

/* Query 1: ERA5 hourly 2-m temperature, Paris, 1991-2020, daily maximum,
   95th percentile by calendar date. */
const QUERY1 = [
  { kind: 'resample', every: 'day', op: 'max' },
  { kind: 'group', by: 'monthday', op: 'percentile', q: 95 },
];

console.log('[what is legal]');

test('query 1 validates', () => {
  const errs = validateStages(QUERY1);
  assert(errs.length === 0, errs.join('; '));
});

test('an empty stage list is legal -- not every question is staged', () => {
  assert(validateStages([]).length === 0, 'empty must pass');
});

test('an unknown kind is refused by name', () => {
  const errs = validateStages([{ kind: 'anomaly', baseline: [1961, 1990] }]);
  assert(errs.length === 1, `expected one error, got ${errs.length}`);
  assert(/anomaly/.test(errs[0]), `must name the kind: ${errs[0]}`);
});

console.log('\n[ordering, which is a correctness constraint]');

test('group before resample is refused', () => {
  const errs = validateStages([QUERY1[1], QUERY1[0]]);
  assert(errs.length >= 1, 'reversed order must fail');
  assert(/resample/.test(errs.join(' ')) && /group/.test(errs.join(' ')),
    `must name both stages: ${errs.join('; ')}`);
});

test('two resamples are refused', () => {
  const errs = validateStages([QUERY1[0], QUERY1[0]]);
  assert(errs.length >= 1, 'a second resample must fail');
});

console.log('\n[the leap-year refusal]');

test('ordinal day-of-year is refused, and the error says why', () => {
  const errs = validateStages([
    { kind: 'resample', every: 'day', op: 'max' },
    { kind: 'group', by: 'dayofyear', op: 'percentile', q: 95 },
  ]);
  assert(errs.length >= 1, 'dayofyear must fail');
  assert(/leap/i.test(errs.join(' ')),
    `the error must explain the leap year: ${errs.join('; ')}`);
  assert(/monthday/.test(errs.join(' ')), 'it must name the accepted value');
});

console.log('\n[percentile needs its q]');

test('percentile without q is refused', () => {
  const errs = validateStages([{ kind: 'group', by: 'month', op: 'percentile' }]);
  assert(errs.length >= 1, 'percentile without q must fail');
  assert(/q/.test(errs.join(' ')), `must name q: ${errs.join('; ')}`);
});

test('q outside 0-100 is refused', () => {
  const errs = validateStages([{ kind: 'group', by: 'month', op: 'percentile', q: 195 }]);
  assert(errs.length >= 1, '195 is not a percentile');
});

console.log('\n[English for the cost card]');

test('query 1 describes itself in words a person can check', () => {
  const s = describeStages(QUERY1);
  assert(/day/.test(s) && /maximum/i.test(s), `must mention the daily maximum: ${s}`);
  assert(/95/.test(s), `must mention the percentile: ${s}`);
  assert(!/monthday/.test(s), `must not leak the field name: ${s}`);
});

test('an empty list describes as nothing, not as "undefined"', () => {
  assert(describeStages([]) === '', `got "${describeStages([])}"`);
});

console.log('\n[the prompt is generated, not written twice]');

test('every registered kind appears in the model prompt', () => {
  const p = stagesPrompt();
  for (const k of Object.keys(STAGE_KINDS))
    assert(p.includes(k), `${k} missing from the prompt`);
});

test('every example in the prompt is itself a valid stage', () => {
  /* The bug this pins: the examples once omitted "kind", qwen3.5:4b copied
     them exactly, and validateStages could only report two stages called
     "undefined". A model reproduces the shape it is shown, so the shape it is
     shown has to pass the validator that will judge its reply. */
  const p = stagesPrompt();
  const examples = [...p.matchAll(/\{[^{}]*\}/g)].map((m) => m[0]);
  assert(examples.length >= 2, `expected examples in the prompt, found ${examples.length}`);
  for (const raw of examples) {
    let obj;
    try { obj = JSON.parse(raw); }
    catch { throw new Error(`example is not valid JSON, so it cannot be copied: ${raw}`); }
    const errs = validateStages([obj]);
    assert(errs.length === 0, `the prompt shows an invalid stage ${raw}: ${errs.join('; ')}`);
  }
});

test('the prompt names the accepted groupings', () => {
  const p = stagesPrompt();
  assert(p.includes('monthday') && p.includes('month'), 'groupings must be listed');
});

console.log('\n[legacy round-trip: the form keeps its wire format]');

test('the form shape converts to stages', () => {
  const stages = fromLegacy({
    resample: { every: 'day', op: 'max' },
    group: { by: 'monthday', op: 'percentile', q: 95 },
  });
  assert(stages.length === 2, `expected 2 stages, got ${stages.length}`);
  assert(stages[0].kind === 'resample', 'resample comes first');
  assert(stages[1].kind === 'group', 'group comes second');
  assert(validateStages(stages).length === 0, 'the converted list must be valid');
});

test('a query with neither converts to an empty list', () => {
  assert(fromLegacy({}).length === 0, 'nothing in, nothing out');
});

test('stages convert back for the runner, unchanged', () => {
  const legacy = toLegacy(QUERY1);
  assert(legacy.resample.every === 'day' && legacy.resample.op === 'max', 'resample');
  assert(legacy.group.by === 'monthday' && legacy.group.q === 95, 'group');
  assert(legacy.group.kind === undefined, 'the kind tag must not leak to the runner');
});

test('round-trip is lossless', () => {
  const back = fromLegacy(toLegacy(QUERY1));
  assert(JSON.stringify(back) === JSON.stringify(QUERY1),
    `${JSON.stringify(back)} != ${JSON.stringify(QUERY1)}`);
});

console.log('\n[validateQuery speaks stages]');

const { validateQuery } = await import('../lib/planner.mjs');

await (async () => {
  const name = 'a form-shaped query comes back carrying a stage list';
  process.stdout.write(`  ${name} ... `);
  try {
    const r = await validateQuery({
      source: 'era5',
      variable: 'TMP',
      bbox: [2.22, 48.81, 2.47, 48.90],
      bboxSource: 'urban-footprint',
      time: { start: '1991-01-01', end: '2020-12-31' },
      reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
      resample: { every: 'day', op: 'max' },
      group: { by: 'monthday', op: 'percentile', q: 95 },
    });
    assert(r.ok, `validateQuery rejected it: ${JSON.stringify(r.errors)}`);
    assert(Array.isArray(r.query.stages), 'query.stages must exist');
    assert(r.query.stages.length === 2, `expected 2 stages, got ${r.query.stages.length}`);
    /* The runner still reads the legacy fields, so they must survive. */
    assert(r.query.resample?.every === 'day', 'resample must survive for the runner');
    assert(r.query.group?.by === 'monthday', 'group must survive for the runner');
    passed++; console.log('OK');
  } catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
})();

await (async () => {
  const name = 'an illegal stage list is rejected, not passed through';
  process.stdout.write(`  ${name} ... `);
  try {
    const r = await validateQuery({
      source: 'era5',
      variable: 'TMP',
      bbox: [2.22, 48.81, 2.47, 48.90],
      time: { start: '1991-01-01', end: '2020-12-31' },
      reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
      group: { by: 'dayofyear', op: 'percentile', q: 95 },
    });
    assert(!r.ok, 'dayofyear must be refused');
    assert(/leap/i.test(r.errors.join(' ')), `must explain why: ${r.errors.join('; ')}`);
    passed++; console.log('OK');
  } catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
})();

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
