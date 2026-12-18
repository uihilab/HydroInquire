#!/usr/bin/env node
import assert from 'node:assert/strict';
import { draftSteps, reviseSteps, exampleFor } from '../lib/step-plan.mjs';

const stormQuestion = 'How many thunderstorm days did Houston have each May to September from 2015 to 2023, and did NOAA report them?';
assert.match(exampleFor(stormQuestion), /"kind":"event"/);
const stormSteps = [
  { id: 's1', kind: 'place', title: 'Find Houston', name: 'Houston' },
  { id: 's2', kind: 'event', title: 'Count storm days', area: 's1',
    parts: [{ measure: 'GUST', daily: 'max', above: 15 }, { measure: 'APCP', daily: 'sum', above: 20 }],
    where: { kind: 'any' }, years: [2015, 2023], months: [5, 6, 7, 8, 9] },
  { id: 's3', kind: 'reports', title: 'Read NOAA reports', of: 's2' },
  { id: 's4', kind: 'compare', title: 'Compare days', of: ['s2', 's3'] },
];
assert.equal((await draftSteps(stormQuestion, { inferImpl: async () => JSON.stringify({ steps: stormSteps, choices: [] }) })).ok, true);
const boxSteps = stormSteps.map((step) => step.kind === 'place' ? { ...step, aroundKm: 25 } : step);
const boxDraft = await draftSteps('Storm days within 25 km of the centre of Houston', {
  inferImpl: async (prompt) => {
    assert.match(prompt, /Use aroundKm when the question asks for a distance around a city centre/);
    return JSON.stringify({ steps: boxSteps, choices: [] });
  },
});
assert.equal(boxDraft.ok, true);
assert.deepEqual(boxDraft.steps[0], boxSteps[0]);
assert.equal((await draftSteps(stormQuestion, { inferImpl: async () => JSON.stringify({
  steps: stormSteps.map((step) => step.kind === 'event' ? { ...step, source: 'hrrr' } : step), choices: [] }) })).ok, false);
/* "Thunderstorm" names no NOAA report type: the reports step keeps the
   measurement defaults (wind and rain), not Thunderstorm Wind alone, which
   scored Phoenix 10 of 13 against the paper's 12 (2026-12-03). */
{
  const narrowed = stormSteps.map((step) => step.kind === 'reports' ? { ...step, types: ['Thunderstorm Wind'] } : step);
  const plain = await draftSteps(stormQuestion, { inferImpl: async () => JSON.stringify({ steps: narrowed, choices: [] }) });
  assert.equal(plain.steps.find((step) => step.kind === 'reports').types, undefined, 'unnamed types are dropped');
  const named = await draftSteps('How many storm days did Houston have in 2023, and did NOAA log Thunderstorm Wind or Hail reports?', {
    inferImpl: async () => JSON.stringify({ steps: stormSteps.map((step) => step.kind === 'reports'
      ? { ...step, types: ['Thunderstorm Wind', 'Hail', 'Tornado'] } : step), choices: [] }) });
  assert.deepEqual(named.steps.find((step) => step.kind === 'reports').types, ['Thunderstorm Wind', 'Hail'], 'types the question names are kept');
  const kept = await reviseSteps(stormQuestion, narrowed, 'use June to August', {
    inferImpl: async () => JSON.stringify({ steps: narrowed, choices: [] }) });
  assert.deepEqual(kept.steps.find((step) => step.kind === 'reports').types, ['Thunderstorm Wind'], 'types already in the list survive a revision');
}

const valid = [
  { id: 's1', kind: 'place', title: 'Find the Alps', name: 'Alps', widenKm: 100 },
  { id: 's2', kind: 'fetch', title: 'Read temperature', ask: '1991–2020 mean temperature per cell', area: 's1' },
];
const stationDraft = [valid[0],
  { id: 's2', kind: 'points', title: 'Find stations', area: 's1', measure: 'temperature', years: [1991, 2020] },
  { id: 's3', kind: 'station-fetch', title: 'Read station temperatures', of: 's2' },
  { id: 's4', kind: 'elevation', title: 'Find elevation', of: 's3' },
  { id: 's5', kind: 'relate', title: 'Fit lapse rate', x: 's4', y: 's3' }];
const stationResult = await draftSteps('Find weather stations near the Alps', {
  inferImpl: async (prompt) => {
    assert.match(prompt, /station-fetch/);
    assert.match(prompt, /only when the question asks for stations/);
    return JSON.stringify({ steps: stationDraft, choices: [] });
  },
});
assert(stationResult.steps.length > 0, 'station draft selection must be non-empty');
assert.equal(stationResult.ok, true);
const reply = (steps) => JSON.stringify({ steps, choices: [{ step: 's1', what: 'Widening', value: '100 km' }] });
let prompts = [];
const scripted = (responses) => async (prompt) => { prompts.push(prompt); return responses.shift(); };
const invalid = reply([{ ...valid[0], name: 'Alps' }, { ...valid[1], area: 's3' }]);
/* The retry loop still works when more rounds are asked for. */
const drafted = await draftSteps('Temperature over the Alps', { rounds: 5, inferImpl: scripted([invalid, reply(valid)]) });
assert(drafted.steps.length > 0, 'drafted selection must be non-empty');
assert.equal(drafted.ok, true);
assert.equal(drafted.attempts, 2);
assert(prompts[1].includes('s2') && prompts[1].includes('s3'), 'retry must name checker error');
prompts = [];
const refused = await draftSteps('Temperature over the Alps', {
  rounds: 5, inferImpl: scripted(Array(5).fill(invalid)),
});
assert.equal(refused.ok, false);
assert.match(refused.error, /s2/);
assert.equal(refused.attempts, 5);

prompts = [];
const kept = await reviseSteps('Temperature over the Alps',
  [valid[0], { ...valid[1], source: 'era5' }], 'Use 50 km', {
    inferImpl: scripted([reply([{ ...valid[0], widenKm: 50 }, valid[1]])]),
  });
assert(kept.steps.length > 0, 'revised selection must be non-empty');
assert.equal(kept.steps[1].source, 'era5');
assert(!prompts[0].includes('"source":"era5"'), 'model must not see source pins');
const dropped = await reviseSteps('Temperature over the Alps',
  [valid[0], { ...valid[1], source: 'era5' }], 'Remove the read', {
    inferImpl: scripted([reply([valid[0], { ...valid[1], id: 's2', kind: 'fetch', source: 'hrrr' },
      { id: 's3', kind: 'compare', title: 'Compare', of: ['s2', 's2'] }])]),
  });
assert(dropped.steps.length > 0, 'revised selection must be non-empty');
assert.equal(dropped.steps[1].source, 'era5');
const gone = await reviseSteps('Temperature over the Alps',
  [valid[0], { ...valid[1], source: 'era5' }], 'Replace the read', {
    inferImpl: scripted([reply([{ id: 's1', kind: 'fetch', title: 'Read the globe',
      ask: 'Mean temperature per cell in 2020', area: 'globe' }])]),
  });
assert(gone.steps.length > 0, 'replacement selection must be non-empty');
assert.deepEqual(gone.pinsDropped, ['s2']);
console.log('step drafting and revision OK');
const cmip = await draftSteps('Using CMIP6 historical simulations, compare global warming with observations', {
  inferImpl: async (prompt) => {
    assert.match(prompt, /model-runs.*anomaly.*ensemble.*observations.*anomaly.*compare/s);
    assert.match(prompt, /member rule.*spread/is);
    return JSON.stringify({steps:[
      {id:'s1',kind:'model-runs',title:'Read models',experiment:'historical',variable:'tas',years:[1850,2014]},
      {id:'s2',kind:'anomaly',title:'Model anomalies',of:'s1',baseline:[1850,1900]},
      {id:'s3',kind:'ensemble',title:'Ensemble',of:'s2',spread:[5,95]},
      {id:'s4',kind:'observations',title:'HadCRUT5',dataset:'hadcrut5'},
      {id:'s5',kind:'anomaly',title:'Observation anomalies',of:'s4',baseline:[1850,1900]},
      {id:'s6',kind:'compare',title:'Compare',of:['s3','s5']}
    ],choices:[]});
  },rounds:1
});
assert(cmip.steps.length > 0,'CMIP draft selection must be non-empty');
assert.equal(cmip.ok,true);

/* The archive rule: a set archive is where the first read must look. */
{
  const pinnedGhcn = await draftSteps('Weather stations near the Alps and elevation', {
    pinned: ['ghcn'],
    inferImpl: async (prompt) => {
      assert.match(prompt, /set these archives: ghcn/);
      return JSON.stringify({ steps: stationDraft, choices: [] });
    },
  });
  assert.equal(pinnedGhcn.ok, true);
  assert.equal(pinnedGhcn.steps.find((s) => s.id === 's2').source, 'ghcn',
    'the first fetching step reads from the archive the person set');

  /* A first read that cannot use the set archive goes back to the model as an error. */
  const seen = [];
  const corrected = await draftSteps('Weather stations near the Alps and elevation', {
    pinned: ['ghcn'], rounds: 5,
    inferImpl: async (prompt) => {
      seen.push(prompt);
      return seen.length === 1 ? reply(valid) : JSON.stringify({ steps: stationDraft, choices: [] });
    },
  });
  assert.equal(corrected.ok, true);
  assert.equal(corrected.attempts, 2);
  assert.match(seen[1], /s2 must read from ghcn, which the person set; a fetch step cannot/);

  /* ERA5 set and the model keeps drafting stations: refused in plain words, never swapped. */
  const refused = await draftSteps('Stations near the Alps', {
    pinned: ['era5'], rounds: 2,
    inferImpl: async () => JSON.stringify({ steps: stationDraft, choices: [] }),
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /must read from era5/);

  const era5 = await draftSteps('ERA5 cells near the Alps', {
    pinned: ['era5'], inferImpl: async () => reply(valid),
  });
  assert.equal(era5.steps.find((s) => s.id === 's2').source, 'era5');

  /* A revision keeps the pin the rule set. */
  const revised = await reviseSteps('ERA5 cells near the Alps', era5.steps, 'widen by 50 km', {
    pinned: ['era5'], inferImpl: async () => reply(valid),
  });
  assert.equal(revised.steps.find((s) => s.id === 's2').source, 'era5');
}
console.log('archive rule OK');

/* A service failure is not a bad draft: retrying it with "fix these errors"
   only waits out the lab's 600 s cap again, up to five times (a live job,
   2026-11-02, was killed at 600 s on its first round). Stop and say so. */
{
  let calls = 0;
  const down = await draftSteps('Stations near the Alps', {
    inferImpl: async () => { calls++; throw new Error('infer service: failed - inference timed out after 600s'); },
  });
  assert.equal(down.ok, false);
  assert.equal(down.unavailable, true);
  assert.equal(calls, 1, 'a service failure is not retried');
  assert.match(down.error, /timed out after 600s/);
  /* A reply that is not JSON is still the model's to fix. */
  let tries = 0;
  const garbled = await draftSteps('Stations near the Alps', {
    rounds: 5, inferImpl: async () => (++tries === 1 ? 'not json at all' : JSON.stringify({ steps: stationDraft, choices: [] })),
  });
  assert.equal(garbled.ok, true);
  assert.equal(garbled.attempts, 2);
}
console.log('service failures OK');

/* By default a draft sends the strong model ONE request (the person's call,
   2026-11-02): a rejected draft is reported, not retried. */
{
  let sent = 0;
  const once = await draftSteps('Temperature over the Alps', {
    inferImpl: async () => { sent++; return reply([{ ...valid[0] }, { ...valid[1], area: 's3' }]); } });
  assert.equal(sent, 1, 'one request by default');
  assert.equal(once.ok, false);
  assert.equal(once.attempts, 1);
  assert.match(once.error, /s2/, 'the checker reason is reported');
  let revisedSent = 0;
  await reviseSteps('Temperature over the Alps', valid, 'widen', {
    inferImpl: async () => { revisedSent++; return 'not json'; } });
  assert.equal(revisedSent, 1, 'a change also sends one request');
}
console.log('one request OK');

/* plan()'s `rounds` lowers a profile's count and never raises it. */
{
  const { plan } = await import('../lib/planner.mjs');
  const count = async (opts) => { let n = 0;
    await plan('1991–2020 mean 2 m temperature, one value per grid cell', { bbox: [5, 44, 16, 48],
      inferImpl: async () => { n++; return {}; }, ...opts });
    return n; };
  assert.equal(await count({ effort: 'extra-hard' }), 5);
  assert.equal(await count({ effort: 'extra-hard', rounds: 1 }), 1);
  assert.equal(await count({ effort: 'normal', rounds: 9 }), 3);
}
console.log('planner rounds cap OK');

/* Worked examples steer the model toward their shape and cost it thinking
   time, so a draft carries only the one example its question matches, and an
   unrelated question carries none (2026-11-02). */
{
  const promptFor = async (question) => { let sent = '';
    await draftSteps(question, { inferImpl: async (p) => { sent = p; return 'not json'; } });
    return sent; };
  const cmipPrompt = await promptFor('Using CMIP6 historical simulations, calculate the ensemble mean global mean surface temperature anomaly from 1850–2014. Compare it with observations.');
  assert.match(cmipPrompt, /"kind":"model-runs"/);
  assert.doesNotMatch(cmipPrompt, /"name":"Alps"/, 'a CMIP6 draft carries no Alps example');
  const stationPrompt = await promptFor('Find all weather stations within 100 km of the Alps and how temperature changes with elevation.');
  assert.match(stationPrompt, /"kind":"station-fetch","title"/);
  assert.doesNotMatch(stationPrompt, /"kind":"model-runs","title"/);
  assert.doesNotMatch(stationPrompt, /"ask":"1991–2020 mean 2 m temperature, one value per grid cell"/, 'only the stations example');
  const iowaPrompt = await promptFor('Compare HRRR with ERA5 rainfall over Iowa in 2020');
  assert.doesNotMatch(iowaPrompt, /"name":"Alps"|"kind":"model-runs","title"/, 'a comparison carries no Alps or CMIP6 example');
  assert.match(iowaPrompt, /"kind":"compare","title"/, 'a comparison gets the comparison example, titles included');
  assert(iowaPrompt.length < 2500, `comparison prompt is short: ${iowaPrompt.length} chars`);
  const plainPrompt = await promptFor('Weekly rainfall totals in Lagos, then the wettest week');
  assert.doesNotMatch(plainPrompt, /Example for/, 'an unrelated question carries no full example');
  assert.match(plainPrompt, /Common shapes/, 'it still gets the short pattern lines');
  assert(cmipPrompt.length < 3100, `CMIP6 prompt is shorter than the three-example one: ${cmipPrompt.length} chars`);
}
console.log('one matching example OK');
