#!/usr/bin/env node
// tools/test-planner.mjs - the model drafts a staged query, and the verifier
// checks it.
//
// No network: inferImpl is stubbed, so these tests pin the contract between the
// planner and the model rather than the model's mood. The stub answers the
// critic separately, the way tools/test-effort.mjs's does -- one function
// serves both calls and tells them apart by the prompt.

import { plan, verify, preParse, validateQuery } from '../lib/planner.mjs';
import { reviewModelFor, QUICK_REVIEW_MODEL } from '../lib/critic.mjs';
import { FAST_MODEL, STRONG_MODEL } from '../lib/infer.mjs';
import { validate } from '../lib/infer.mjs';
import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clearGeocodeCache } from '../lib/geocode.mjs';

/* Planner tests never contact Nominatim. Individual lookup cases replace this stub. */
globalThis.fetch = async () => ({ ok: true, json: async () => [] });

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

/* By how the prompt OPENS, not by a word anywhere in it: the planner's retry
   quotes the rejected draft back, so a draft containing the critic's own field
   names would otherwise be misread as a critic call (critic.mjs:75). */
const isCritic = (p) => p.startsWith("Read a person's question");

/** Always returns the same draft. `seen` holds only the PLANNER prompts. */
function stub(draft) {
  const seen = [];
  const fn = async (prompt) => {
    if (isCritic(prompt))
      return { expected_statistic: 'percentile', expected_scope: 'one-number', reason: 'stub' };
    seen.push(prompt);
    return draft;
  };
  return { fn, seen };
}

const PARIS = [2.22, 48.81, 2.47, 48.90];
await test('unreachable place lookup refuses a named map', async () => {
  clearGeocodeCache();
  const before = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 429 });
  try {
    const q = 'Map temperature in Unreachable Mapville during July 2019';
    const r = await verify({ source: 'era5', variable: 'TMP', region: 'Unreachable Mapville',
      bbox: [-0.5, 51, 0.5, 52], op: 'mean', over: 'per-cell' }, preParse(q),
    { question: q, families: ['era5'] });
    assert(r.errors?.some(e => e.includes('OpenStreetMap could not be reached') &&
      e.includes('map cannot be cut')), JSON.stringify(r));
  } finally { globalThis.fetch = before; }
});

await test('unreachable place lookup labels the model box for whole-area', async () => {
  clearGeocodeCache();
  const before = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 429 });
  try {
    const q = 'Average temperature in Unreachable Areaville during July 2019';
    const r = await verify({ source: 'era5', variable: 'TMP', region: 'Unreachable Areaville',
      bbox: [-0.5, 51, 0.5, 52], op: 'mean', over: 'whole-area' }, preParse(q),
    { question: q, families: ['era5'] });
    assert(!r.errors && JSON.stringify(r.query.bbox) === '[-0.5,51,0.5,52]' &&
      r.notes.some(n => n.includes("OpenStreetMap could not be reached; the area is the model's own box.")),
    JSON.stringify(r));
  } finally { globalThis.fetch = before; }
});
const LONDON_OUTLINE = JSON.parse(readFileSync(new URL('./fixtures/london-outline.json', import.meta.url)));
const PARIS_OUTLINE = JSON.parse(readFileSync(new URL('./fixtures/paris-outline.json', import.meta.url)));
async function withOutline(name, bbox, geometry, fn) {
  const before = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => [{
    display_name: `${name}, United Kingdom`,
    boundingbox: [bbox[1], bbox[3], bbox[0], bbox[2]], geojson: geometry,
  }] });
  try { return await fn(); } finally { globalThis.fetch = before; }
}
const QUESTION =
  'Using ERA5 hourly 2-m temperature, the climatological distribution of daily ' +
  'maximum temperature for Paris from 1991-2020, 95th percentile by date';

const GOOD = {
  source: 'era5', variable: 'TMP', bbox: PARIS,
  op: 'percentile', q: 95, over: 'whole-area',
  stages: [
    { kind: 'resample', every: 'day', op: 'max' },
    { kind: 'group', by: 'monthday', op: 'percentile', q: 95 },
  ],
};

console.log('planner tests\n');

console.log('[asked measurement is the answer measurement]');
await test('unheld air and soil measurements refuse before drafting', async () => {
  for (const term of ['PM2.5', 'air quality', 'soil moisture', 'rain and PM2.5']) {
    const r = await plan(`mean ${term} in Delhi in 2022`, {
      inferImpl: async () => { throw new Error('a model must not be asked'); },
    });
    assert(r.ok === false && /no .*data|unavailable/i.test(r.error), `${term}: ${r.error}`);
    assert(/PM2\.5|air.quality|soil moisture/i.test(r.error), `${term}: ${r.error}`);
  }
});
await test('a contextual unheld word does not pre-refuse the requested rain', async () => {
  let asked = 0;
  const q = 'How much rain fell in Iowa during the lightning storm in 2020?';
  await plan(q, { bbox: [-96.6, 40.4, -90.1, 43.5], rounds: 1,
    inferImpl: async () => { asked++; throw new Error('draft reached'); } });
  assert(asked === 1, `the rain question was refused before drafting (${asked} calls)`);
  const r = await verify({ source: 'aorc', variable: 'APCP', bbox: [-96.6, 40.4, -90.1, 43.5],
    op: 'mean', over: 'whole-area' }, preParse(q), { question: q });
  assert(!r.errors, JSON.stringify(r.errors));
});
await test('a dated unservable gust refuses before any model call', async () => {
  let asked = 0;
  const r = await plan('wind gust in Lagos on 10 March 2021', {
    bbox: [3.2, 6.4, 3.5, 6.7],
    inferImpl: async () => { asked++; throw new Error('a model must not be asked'); },
  });
  assert(!r.ok && asked === 0, JSON.stringify({ r, asked }));
  assert(/2021-03-23/.test(r.error), r.error);
});
await test('an unservable place and period names the real snow archives', async () => {
  const r = await plan('snow depth in Kabul in 2015', {
    bbox: [69.1, 34.4, 69.3, 34.6],
    inferImpl: async () => { throw new Error('a model must not be asked'); },
  });
  assert(r.ok === false && /snow depth/i.test(r.error), JSON.stringify(r));
  assert(/HRRR.*US|HRRR.*continental/i.test(r.error), r.error);
  assert(/GFS.*2021-03-23/.test(r.error), r.error);
});
await test('Kabul snow depth in 2023 reaches the GFS draft', async () => {
  let asked = 0;
  await plan('snow depth in Kabul on 15 January 2023', {
    bbox: [69.1, 34.4, 69.3, 34.6],
    inferImpl: async () => {
      asked++; throw Object.assign(new Error('stop'), { validation: ['stub'] });
    },
  });
  assert(asked > 0, 'GFS can answer this measurement here and now');
});
await test('available snow and rain measurements still reach drafting', async () => {
  for (const [q, bbox] of [
    ['snow depth in Denver in January 2023', [-105.1, 39.7, -104.9, 39.8]],
    ['rain in Lagos in 2020', [3.3, 6.4, 3.5, 6.6]],
  ]) {
    let asked = 0;
    await plan(q, { bbox, inferImpl: async () => {
      asked++; throw Object.assign(new Error('stop'), { validation: ['stub'] });
    } });
    assert(asked > 0, `${q} never reached the model`);
  }
});
await test('a draft cannot substitute pressure or rain for the asked quantity', async () => {
  for (const [q, variable, bbox] of [
    ['PM2.5 in Delhi in 2022', 'PRES', [77.1, 28.5, 77.3, 28.7]],
    ['snow depth in Kabul in 2023', 'APCP', [69.1, 34.4, 69.3, 34.6]],
  ]) {
    const r = await verify({ source: 'era5', variable, bbox, op: 'mean',
      over: 'whole-area' }, preParse(q), { question: q });
    assert(r.errors?.some(e => /PM2\.5|snow depth/i.test(e)), `${q}: ${JSON.stringify(r)}`);
  }
  const q = 'dew point temperature in Iowa in 2022';
  const r = await verify({ source: 'era5', variable: 'DPT', bbox: [-96, 41, -91, 43],
    op: 'mean', over: 'whole-area' }, preParse(q), { question: q });
  assert(!r.errors, JSON.stringify(r.errors));
});

console.log('[source refusals name the missing dimension]');
await test('a missing gust variable is named before the year', async () => {
  const q = 'highest wind gust in Nairobi in 2015';
  const r = await verify({ source: 'era5', variable: 'GUST', bbox: [36.7, -1.4, 37, -1.2],
    op: 'max', over: 'whole-area' }, preParse(q), { question: q });
  const msg = r.errors?.join(' ') ?? '';
  assert(/ERA5.*no wind gust/i.test(msg), msg);
  assert(/GFS.*gust.*2021-03-23/i.test(msg), msg);
  assert(!/ERA5.*cannot answer that in 2015/i.test(msg), msg);
});
await test('a missing period names the start and the place', async () => {
  const q = 'average temperature in Lagos in 1935';
  const r = await verify({ source: 'era5', variable: 'TMP', bbox: [3.2, 6.4, 3.5, 6.7],
    op: 'mean', over: 'whole-area' }, preParse(q), { question: q });
  const msg = r.errors?.join(' ') ?? '';
  assert(/ERA5 starts in 1940/i.test(msg), msg);
  assert(/nothing here covers Lagos in 1935/i.test(msg), msg);
});
await test('a period gap names an available replacement without claiming none exists', async () => {
  const q = 'rain in Iowa in 1980';
  const r = await verify({ source: 'hrrr', variable: 'APCP', bbox: [-96.6, 40.4, -90.1, 43.5],
    op: 'mean', over: 'whole-area' }, preParse(q), { question: q });
  const msg = r.errors?.join(' ') ?? '';
  assert(/HRRR starts (?:in 2014|on 2014-07-30)/i.test(msg), msg);
  assert(/AORC/i.test(msg), msg);
  assert(!/nothing here covers/i.test(msg), msg);
});
await test('a missing area names the continental US and usable alternative', async () => {
  const q = 'rain in Lagos in 2020';
  const r = await verify({ source: 'aorc', variable: 'APCP', bbox: [3.2, 6.4, 3.5, 6.7],
    op: 'mean', over: 'whole-area' }, preParse(q), { question: q });
  const msg = r.errors?.join(' ') ?? '';
  assert(/AORC covers the continental US only/i.test(msg), msg);
  assert(/Lagos.*ERA5/i.test(msg), msg);
  assert(/Use era5 instead/i.test(msg), msg);
});
await test('a regional North American archive does not claim a CONUS-only footprint', async () => {
  const q = 'rain in Lagos in 2020';
  const r = await verify({ source: 'nam', variable: 'APCP', bbox: [3.2, 6.4, 3.5, 6.7],
    op: 'mean', over: 'whole-area' }, preParse(q), { question: q });
  const msg = r.errors?.join(' ') ?? '';
  assert(/NAM does not cover Lagos/i.test(msg), msg);
  assert(!/continental US only/i.test(msg), msg);
});
await test('pre-v16 GFS dates refuse with the actual archive start', async () => {
  const q = 'rain in Lagos on 10 March 2021';
  const r = await verify({ source: 'gfs', variable: 'APCP', bbox: [3.2, 6.4, 3.5, 6.7],
    op: 'mean', over: 'whole-area' }, preParse(q), { question: q });
  assert(r.errors?.some(e => /GFS starts on 2021-03-23/i.test(e)),
    JSON.stringify(r.errors));
});

console.log('[named archive substitutions are visible]');
await test('a named AORC outside its area explains the ERA5 substitution', async () => {
  const q = 'Using AORC, mean rain in Lagos in 2020';
  const r = await verify({ source: 'era5', variable: 'APCP', bbox: [3.2, 6.4, 3.5, 6.7],
    op: 'mean', over: 'whole-area' }, preParse(q), { question: q });
  assert(!r.errors, JSON.stringify(r.errors));
  assert(r.query.source === 'era5', r.query.source);
  assert(r.notes.some(n => /AORC covers the continental US only, so this uses ERA5/i.test(n)),
    JSON.stringify(r.notes));
});
await test('using the named archive adds no substitution note', async () => {
  const q = 'Using AORC, mean rain in Iowa in 2020';
  const r = await verify({ source: 'aorc', variable: 'APCP', bbox: [-96.6, 40.4, -90.1, 43.5],
    op: 'mean', over: 'whole-area' }, preParse(q), { question: q });
  assert(!r.errors, JSON.stringify(r.errors));
  assert(r.query.source === 'aorc', r.query.source);
  assert(!r.notes.some(n => /covers the continental US only, so this uses/.test(n)),
    JSON.stringify(r.notes));
});

console.log('[the stage vocabulary reaches the model]');

await test('the prompt tells the model what stages exist', async () => {
  const s = stub(GOOD);
  await plan(QUESTION, { effort: 'scientist-guided', families: ['era5'], inferImpl: s.fn });
  assert(s.seen.length > 0, 'the model must be asked at least once');
  const p = s.seen[0];
  assert(p.includes('resample'), 'the prompt must offer resample');
  assert(p.includes('group'), 'the prompt must offer group');
  assert(p.includes('monthday'), 'the prompt must name the accepted grouping');
  assert(p.includes('HINDEX') && p.includes('WCHILL') && p.includes('SPFH'),
    'the prompt must offer derived measurements');
});

console.log('\n[the person chooses how hard the plan is reviewed]');

await test('a quick review uses a small model that did not draft the plan', () => {
  assert(QUICK_REVIEW_MODEL !== FAST_MODEL,
    `the quick reviewer ${QUICK_REVIEW_MODEL} is the drafter: it would endorse its own mistakes`);
  assert(QUICK_REVIEW_MODEL !== STRONG_MODEL, 'quick must be the lighter model');
  assert(reviewModelFor('quick', 'normal') === QUICK_REVIEW_MODEL);
  assert(reviewModelFor('quick', 'scientist-guided') === QUICK_REVIEW_MODEL);
});

await test('a thorough review, or no choice, keeps the strong reviewer', () => {
  assert(reviewModelFor('thorough', 'normal') === undefined);
  assert(reviewModelFor(undefined, 'normal') === undefined);
  assert(reviewModelFor('anything else', 'normal') === undefined);
});

await test('extra hard is always reviewed by the strong model', () => {
  /* Its promise is a checked answer; a quick review would break it. */
  assert(reviewModelFor('quick', 'extra-hard') === undefined);
});

await test('the quick reviewer is the one the plan is reviewed by', async () => {
  const models = [];
  const fn = async (prompt, o) => {
    if (isCritic(prompt)) { models.push(o.model);
      return { expected_statistic: 'percentile', expected_scope: 'one-number', reason: 'stub' }; }
    return GOOD;
  };
  const quick = await plan(QUESTION, { effort: 'scientist-guided', families: ['era5'],
    inferImpl: fn, criticModel: reviewModelFor('quick', 'scientist-guided') });
  assert(String(models) === QUICK_REVIEW_MODEL, `reviewed by ${models}`);
  assert(quick.review?.model === QUICK_REVIEW_MODEL, `reported ${quick.review?.model}`);
  models.length = 0;
  await plan(QUESTION, { effort: 'scientist-guided', families: ['era5'], inferImpl: fn });
  assert(String(models) === STRONG_MODEL, `default reviewed by ${models}`);
});

console.log('\n[a good draft survives]');

await test('a staged draft comes back on the query', async () => {
  const s = stub(GOOD);
  const r = await plan(QUESTION, {
    effort: 'scientist-guided', families: ['era5'], inferImpl: s.fn,
  });
  assert(r.ok, `plan failed: ${r.error}`);
  assert(Array.isArray(r.query.stages), 'query.stages must exist');
  assert(r.query.stages.length === 2, `expected 2 stages, got ${r.query.stages.length}`);
  /* The runner reads the legacy fields, so they must be there too. */
  assert(r.query.resample?.op === 'max', 'resample must be attached for the runner');
  assert(r.query.group?.q === 95, 'group must be attached for the runner');
});

console.log('\n[a bad draft is rejected, and the model is told why]');

await test('an illegal grouping is fed back to the next round', async () => {
  const s = stub({
    ...GOOD,
    stages: [
      { kind: 'resample', every: 'day', op: 'max' },
      { kind: 'group', by: 'dayofyear', op: 'percentile', q: 95 },
    ],
  });
  const r = await plan(QUESTION, {
    effort: 'scientist-guided', families: ['era5'], inferImpl: s.fn,
  });
  assert(!r.ok, 'a dayofyear grouping must not produce a valid plan');
  assert(s.seen.length === 2, `both rounds must be spent, saw ${s.seen.length}`);
  assert(/leap/i.test(s.seen[1]),
    `round 2 must be told why round 1 failed: ${s.seen[1].slice(-300)}`);
});

console.log('\n[a question with no stages is still a question]');

await test('an unstaged draft plans fine', async () => {
  const s = stub({
    source: 'era5', variable: 'TMP', bbox: PARIS,
    op: 'mean', over: 'whole-area',
  });
  const r = await plan('average temperature in Paris in 2015', {
    effort: 'scientist-guided', families: ['era5'], inferImpl: s.fn,
  });
  assert(r.ok, `plan failed: ${r.error}`);
  assert(!r.query.stages || r.query.stages.length === 0, 'no stages expected');
});

await test('a gust question keeps GUST through review and verification', async () => {
  const question = 'What was the highest wind gust in Phoenix each monsoon season (July to September) from 2021 to 2023?';
  const draft = { source: 'hrrr', variable: 'GUST', bbox: [-112.2, 33.3, -111.9, 33.7],
    op: 'max', over: 'whole-area', per: 'season' };
  const prompts = [];
  const inferImpl = async prompt => {
    prompts.push(prompt);
    return isCritic(prompt)
      ? { expected_statistic: 'max', expected_scope: 'one-number', expected_quantity: 'GUST' }
      : { ...draft };
  };
  const result = await plan(question, { effort: 'scientist-guided', families: ['hrrr'], inferImpl });
  assert(result.ok, `plan failed: ${result.error}`);
  assert(result.query.variable === 'GUST', `variable ${result.query.variable}`);
  assert(JSON.stringify(result.query.time) === JSON.stringify({ start: '2021-07-01', end: '2023-09-30' }),
    `time ${JSON.stringify(result.query.time)}`);
  assert(JSON.stringify(result.query.windows.map(w => w.label)) ===
    JSON.stringify(['Jul–Sep 2021', 'Jul–Sep 2022', 'Jul–Sep 2023']),
    `windows ${JSON.stringify(result.query.windows)}`);
  assert(/GUST wind gust/.test(prompts[0]), 'planner must distinguish gusts from wind speed');
  assert(prompts.some(isCritic), 'reviewer must check the gust plan');
});

console.log('\n[the family pick narrows discovery]');

/* Iowa is the case worth testing: hrrr, nam, rap, era5 and gfs all cover it,
   so an unnarrowed list has several families and a narrowed one has exactly
   the picked members. Paris would prove nothing -- only ERA5 reaches it before
   2021, so the list is one long either way.
   June rather than the whole year because verify drops TRUNCATED candidates:
   a year is 8,784 hourly HRRR files, over the series ceiling, so HRRR is
   correctly dropped and the narrowing would be untestable against it. */
const IOWA = { source: 'era5', variable: 'TMP', bbox: [-96.6, 40.4, -90.1, 43.5],
  op: 'mean', over: 'whole-area' };
const IOWA_Q = 'average temperature over Iowa in June 2022';

await test('an unpinned query is labelled with the archive it reads, not the draft', async () => {
  /* The planner drafted "era5" for Phoenix summers 1979-2024 at Extra Hard;
     the candidates ranked AORC first and AORC was read, yet the card said
     "era5 used for this answer", offered ERA5's coarser grids, and priced
     the series against ERA5 -- 101,568 chunks for a read of 3,648. */
  const r = await verify({ ...IOWA }, preParse(IOWA_Q), { question: IOWA_Q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  const top = r.query.candidates[0]?.family;
  assert(top && top !== 'era5', `expected a finer archive ranked first, got ${top}`);
  assert(r.query.source === top, `labelled ${r.query.source}, reads ${top}`);
});

await test('a wind gust is read at the surface, where HRRR and GFS file it', async () => {
  /* Extra Hard drafted GUST at "10 m above ground" for "highest wind gust in
     Phoenix each monsoon season 2021-2023" (2026-11-24). Both archives index
     GUST only as "GUST:surface", so no message matched and the answer was
     "no message falls in the window 2021-07-01..2023-09-30". */
  const gustQ = 'highest wind gust over Iowa in June 2022';
  const g = await verify({ ...IOWA, source: 'hrrr', variable: 'GUST', op: 'max', level: '10 m above ground' },
    preParse(gustQ), { question: gustQ });
  assert(!g.errors, (g.errors || []).join('; '));
  assert(g.query.level === 'surface', g.query.level);
  assert(g.notes.some((n) => /surface/.test(n) && /10 m above ground/.test(n)), 'the change is stated');
});

await test('GRIB wind components use 10 m when the draft omits a level', async () => {
  const q = 'east-west component over Iowa in June 2022';
  const r = await verify({ ...IOWA, source: 'hrrr', variable: 'UGRD', level: undefined },
    preParse(q), { question: q, families: ['hrrr'] });
  assert(!r.errors, (r.errors || []).join('; '));
  assert(r.query.source === 'hrrr', r.query.source);
  assert(r.query.level === '10 m above ground', r.query.level);
});
await test('GRIB level follows the selected archive when it replaces the draft source', async () => {
  const q = 'east-west component over Iowa on 15 January 2024';
  const r = await verify({ ...IOWA, source: 'era5', variable: 'UGRD', level: undefined },
    preParse(q), { question: q });
  assert(!r.errors, JSON.stringify(r.errors));
  assert(r.query.source === 'hrrr', r.query.source);
  assert(r.query.level === '10 m above ground', r.query.level);
});
await test('GRIB cloud cover overrides a proposed surface level', async () => {
  const q = 'mean cloud cover over Iowa in June 2022';
  const r = await verify({ ...IOWA, source: 'gfs', variable: 'TCDC', level: 'surface' },
    preParse(q), { question: q });
  assert(!r.errors, (r.errors || []).join('; '));
  assert(r.query.level === 'entire atmosphere', r.query.level);
  assert(r.notes.some(n => /surface.*entire atmosphere|entire atmosphere.*surface/.test(n)),
    JSON.stringify(r.notes));
});
await test('GRIB reflectivity uses the entire atmosphere', async () => {
  const q = 'mean reflectivity over Iowa in June 2022';
  const r = await verify({ ...IOWA, source: 'hrrr', variable: 'REFC', level: undefined },
    preParse(q), { question: q });
  assert(!r.errors, (r.errors || []).join('; '));
  assert(r.query.level === 'entire atmosphere', r.query.level);
});

await test('temperature means air temperature unless the question asks for the ground', async () => {
  /* The model drafted level "surface" for "average summer temperature in
     Phoenix": AORC has only 2 m air temperature, but HRRR's surface TMP is the
     ground's skin temperature, and the 2024 summer came back 311.2 K against
     308.4 K at 2 m (2026-11-04). */
  const air = await verify({ ...IOWA, level: 'surface' }, preParse(IOWA_Q), { question: IOWA_Q });
  assert(!air.errors, (air.errors || []).join('; '));
  assert(air.query.level === '2 m above ground', air.query.level);
  assert(air.notes.some((n) => /2 m above ground/.test(n)), 'the change is stated');
  const unset = await verify({ ...IOWA, level: undefined }, preParse(IOWA_Q), { question: IOWA_Q });
  assert(unset.query.level === '2 m above ground', unset.query.level);
  const skinQ = 'average land surface temperature over Iowa in June 2022';
  const skin = await verify({ ...IOWA, level: 'surface' }, preParse(skinQ), { question: skinQ });
  assert(skin.query.level === 'surface', skin.query.level);
  const rainQ = 'total rainfall over Iowa in June 2022';
  const rain = await verify({ ...IOWA, variable: 'APCP', op: 'sum', level: 'surface' }, preParse(rainQ), { question: rainQ });
  assert(rain.query.level === 'surface', `rain keeps its level: ${rain.query.level}`);
});

await test('a pinned query keeps its pin as the label', async () => {
  const r = await verify({ ...IOWA }, preParse(IOWA_Q), { question: IOWA_Q, pinned: true });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.source === 'era5', r.query.source);
  assert(r.query.candidates.every((c) => c.family === 'era5'), 'the pin narrows the read');
});

await test('a caller-resolved CONUS box bypasses place lookup', async () => {
  const box = [-124.848974, 24.396308, -66.885444, 49.384358];
  const s = stub({ source: 'era5', variable: 'TMP', region: 'CONUS',
    op: 'mean', over: 'whole-area' });
  const oldFetch = globalThis.fetch;
  let geocodes = 0;
  globalThis.fetch = async () => { geocodes++; throw new Error('unexpected geocode'); };
  try {
    const r = await plan('Average temperature over CONUS in June 2022', {
      effort: 'scientist-guided', inferImpl: s.fn,
      bbox: box, bboxLabel: 'Contiguous United States',
    });
    assert(r.ok, `plan failed: ${r.error}`);
    assert(JSON.stringify(r.query.bbox) === JSON.stringify(box), 'caller box must win');
    assert(r.query.bboxSource === 'Contiguous United States', 'caller label must reach verify');
    assert(r.query.geometry == null, 'caller box has no outline');
    assert(geocodes === 0, `geocoded ${geocodes} times`);
  } finally { globalThis.fetch = oldFetch; }
});

await test('the model source comparison keeps the where-most map scope', async () => {
  const q = 'Where was temperature highest in Iowa during June 2022?';
  const draft = { source: 'gfs', variable: 'TMP', bbox: IOWA.bbox,
    op: 'max', over: 'whole-area' };
  const inferImpl = async (prompt) => isCritic(prompt)
    ? { expected_statistic: 'max', expected_scope: 'map', expected_quantity: 'TMP' }
    : { ...draft };
  const r = await plan(q, { effort: 'scientist-guided', source: 'era5', inferImpl });
  assert(r.ok, `plan failed: ${r.error}`);
  assert(r.modelPreferredSource?.query, JSON.stringify(r.modelPreferredSource));
  assert(!r.modelPreferredSource.query.reduce.over.includes('lat'),
    'the model source comparison must return a per-cell map');
});

await test('without a pick, Iowa offers several families', async () => {
  const s = stub(IOWA);
  const r = await plan(IOWA_Q, { effort: 'normal', inferImpl: s.fn });
  assert(r.ok, `plan failed: ${r.error}`);
  const fams = new Set(r.query.candidates.map((c) => c.family));
  assert(fams.size > 1, `expected several families, got ${[...fams].join(', ')}`);
});

await test('picking one family leaves only that family as a candidate', async () => {
  const s = stub(IOWA);
  const r = await plan(IOWA_Q, {
    effort: 'scientist-guided', families: ['era5'], inferImpl: s.fn,
  });
  assert(r.ok, `plan failed: ${r.error}`);
  const fams = [...new Set(r.query.candidates.map((c) => c.family))];
  assert(fams.length === 1 && fams[0] === 'era5',
    `expected era5 alone, got ${fams.join(', ')}`);
});

await test('picking two families leaves exactly those two', async () => {
  const s = stub(IOWA);
  const r = await plan(IOWA_Q, {
    effort: 'scientist-guided', families: ['era5', 'hrrr'], inferImpl: s.fn,
  });
  assert(r.ok, `plan failed: ${r.error}`);
  const fams = new Set(r.query.candidates.map((c) => c.family));
  assert(fams.size === 2 && fams.has('era5') && fams.has('hrrr'),
    `expected era5 and hrrr, got ${[...fams].join(', ')}`);
});

console.log('\n[the spatial op when stages carry the computation]');

await test('a draft with stages and no op is accepted, not rejected', async () => {
  /* Verbatim from qwen3.5:4b, job 9782c8e2: the stages were perfect and it set
     op:null, reasoning -- correctly -- that the stages already said what to
     compute. `op` was in the schema's required list, so the draft died on
     transport as "required and was missing" and the model looked broken while
     the model was right. `op` is the SPATIAL collapse; with stages present the
     area average is the ordinary answer. */
  const Q = 'Using ERA5 hourly 2-m temperature data, the climatological ' +
    'distribution of daily maximum temperature for Paris from 2017-2020, 95th percentile';
  const draft = { source: 'era5', variable: 'TMP', level: '2 m above ground',
    region: 'Paris', bbox: PARIS, op: null, over: 'whole-area', per: null,
    stages: [{ kind: 'resample', every: 'day', op: 'max' },
             { kind: 'group', by: 'monthday', op: 'percentile', q: 95 }] };
  const r = await verify(draft, preParse(Q), { families: ['era5'], question: Q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.reduce.op === 'mean', `spatial op should default to mean, got ${r.query.reduce.op}`);
  assert(r.query.stages.length === 2, 'the stages must survive');
  assert(r.notes.some((n) => /averaged into one value/.test(n)),
    'and the defaulting must be stated, not silent');
});

await test('no op and no stages is still a real gap', async () => {
  /* The default is only safe because the stages compute something. With
     neither, nothing is calculating anything and that must be said. */
  const Q = 'temperature in Paris in 2019';
  const r = await verify(
    { source: 'era5', variable: 'TMP', bbox: PARIS, over: 'whole-area' },
    preParse(Q), { families: ['era5'], question: Q });
  assert(r.errors, 'a query that computes nothing must be refused');
  assert(/no calculation was named/.test(r.errors.join(' ')), r.errors.join('; '));
});

console.log('\n[stages the question states are read from the question]');

const { deriveStages } = await import('../lib/planner.mjs');

await test('the flagship question works even when the model sends no stages', async () => {
  /* The real failure, three times over: qwen3.5:4b omitted stages however it
     was asked -- shown the shape, given a worked example, handed its own
     rejected draft and told the exact stage to add. So the stages are read from
     the question, which is this project's own rule: the model makes semantic
     judgements, code does what can be got wrong by arithmetic (AI.md). */
  const Q = 'Using ERA5 hourly 2-m temperature data, calculate the climatological ' +
    'distribution of daily maximum temperature for Paris from 1991-2020. Identify ' +
    'the 95th percentile threshold and plot how the threshold changes throughout the year.';
  const draft = { source: 'era5', variable: 'TMP', bbox: PARIS,
    op: 'percentile', q: 95, over: 'whole-area' };   /* no stages, as observed */
  const r = await verify(draft, preParse(Q), { families: ['era5'], question: Q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.stages.length === 2, JSON.stringify(r.query.stages));
  assert(r.query.stages[0].op === 'max', 'the daily step is a maximum');
  assert(r.query.stages[1].q === 95, 'the 95th percentile survives');
  assert(!r.query.windows, 'one climatology, not a per-day breakdown');
  assert(r.notes.some((n) => /summarise by/.test(n)), 'the reading must be stated');
});

await test('an impossible breakdown is rescued even when the MODEL chose it', async () => {
  /* The rescue used to be skipped whenever draft.per was set, on the reasoning
     that a breakdown the model named deliberately should be respected.
     llama3.1:8b answered per:"day" for a thirty-year climatology -- eleven
     thousand periods -- and the guard turned a rescuable misreading into a dead
     end. This branch is only reached once the breakdown is already proved
     impossible, so who proposed it cannot matter. */
  const Q = 'Using ERA5 hourly 2-m temperature data, the climatological ' +
    'distribution of daily maximum temperature for Paris from 2017-2020, ' +
    '95th percentile, plotted through the year';
  const draft = { source: 'era5', variable: 'TMP', region: 'Paris', bbox: PARIS,
    op: 'percentile', q: 95, over: 'whole-area', per: 'day' };
  const r = await verify(draft, preParse(Q), { families: ['era5'], question: Q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.stages?.length === 2, JSON.stringify(r.query.stages));
  assert(!r.query.windows, 'one climatology, not eleven thousand periods');
});

await test('a breakdown that IS possible is still a breakdown', async () => {
  /* The rescue must not swallow real breakdowns. Twelve months is twelve
     answers and never reaches the overflow branch at all. */
  const Q = 'Mean rainfall each month in Iowa during 2022';
  const r = await verify(
    { source: 'aorc', variable: 'APCP', region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5],
      op: 'mean', over: 'whole-area', per: 'month' },
    preParse(Q), { families: ['aorc'], question: Q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.windows?.length === 12, `expected 12 windows, got ${r.query.windows?.length}`);
  assert(!r.query.stages?.length, 'and no stages invented');
});

await test('it reads the op from the right cadence word', async () => {
  /* "Using ERA5 HOURLY 2-m temperature data ... of DAILY MAXIMUM temperature"
     has two cadence words and only the second carries the op. Taking the first
     match found nothing and derived nothing. */
  const Q = 'Using ERA5 hourly 2-m temperature data, the daily maximum temperature ' +
    'for Paris, climatology by date';
  const got = deriveStages(Q, preParse(Q), { op: 'percentile', q: 95 });
  assert(got && got[0].op === 'max', `got ${JSON.stringify(got)}`);
});

await test('the op beside the cadence word wins, the one after it first', async () => {
  /* Planner benchmark C2, 2026-11-03: "average daily total precipitation"
     read as a daily MEAN because "average" was checked before "total". The
     daily op is the word that modifies the day ("daily total", "daily
     minimum"); a word before it is the fallback ("maximum daily ..."). */
  const cases = [
    ['Using AORC, for each month of the year, what was the average daily total precipitation over Houston from 2000 to 2020?', 'sum'],
    ['Using NLDAS-3, compute the mean daily minimum temperature for each calendar day in Denver from 2001 to 2020.', 'min'],
    ['maximum daily temperature in Paris for each month of the year 1991-2020', 'max'],
    ['Using ERA5 hourly 2-m temperature data, the daily maximum temperature for Paris, climatology by date', 'max'],
  ];
  for (const [Q, op] of cases) {
    const got = deriveStages(Q, preParse(Q), {});
    assert(got?.length > 0, `no stages derived for: ${Q}`);
    assert(got[0].op === op, `${Q} -> ${JSON.stringify(got)}`);
  }
});

await test('it refuses to guess when the question does not say', async () => {
  /* A wrong stage is worse than an absent one: it silently answers a different
     question. "Daily temperature" does not say how to combine the hours. */
  const Q = 'daily temperature in Paris 1991-2020';
  assert(deriveStages(Q, preParse(Q), { op: 'mean' }) === null, 'must not guess an op');
});

await test('a legitimate breakdown is left alone', async () => {
  /* Twelve periods is a real breakdown and never reaches the deriver, because
     it is only consulted once the breakdown reading is arithmetically
     impossible. */
  const Q = 'rainfall each month in Iowa in 2020';
  const r = await verify({ source: 'aorc', variable: 'APCP', bbox: [-96.6, 40.4, -90.1, 43.5],
    op: 'mean', over: 'whole-area' }, preParse(Q), { families: ['aorc'], question: Q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.windows && r.query.windows.length === 12,
    `a monthly breakdown must stay a breakdown: ${r.query.windows?.length}`);
  assert(!r.query.stages?.length, 'and must not gain derived stages');
});

console.log('\n[a misread cadence is correctable, not a dead end]');

await test('"daily" over thirty years is refused with instructions, then recovers', async () => {
  /* Reported from a real run: qwen3.5:4b omitted stages, so "daily" was read as
     a breakdown and the query asked for ~11,000 periods. The refusal said "ask
     for a coarser step or a shorter range" -- advice that cannot help, because
     the question was right and only the reading of it was wrong. Round 2 is now
     told what to do instead, and this stub takes that instruction. */
  let round = 0;
  const fn = async (prompt) => {
    if (isCritic(prompt))
      return { expected_statistic: 'percentile', expected_scope: 'one-number' };
    round++;
    const base = { source: 'era5', variable: 'TMP', bbox: PARIS,
      op: 'percentile', q: 95, over: 'whole-area' };
    if (round === 1) return base;                 /* no stages: the real failure */
    assert(/put it in "stages"/.test(prompt),
      'round 2 must carry the instruction that makes recovery possible');
    return { ...base, stages: [
      { kind: 'resample', every: 'day', op: 'max' },
      { kind: 'group', by: 'monthday', op: 'percentile', q: 95 },
    ] };
  };
  const r = await plan(
    'Using ERA5 hourly 2-m temperature data, calculate the climatological ' +
    'distribution of daily maximum temperature for Paris from 1991-2020. ' +
    'Identify the 95th percentile threshold.',
    { effort: 'scientist-guided', families: ['era5'], inferImpl: fn });
  assert(r.ok, `should have recovered on round 2: ${r.error}`);
  assert(r.query.stages?.length === 2, `stages missing: ${JSON.stringify(r.query.stages)}`);
  assert(!r.query.windows, 'it must be one climatology, not a per-day breakdown');
});

console.log('\n[a sentence opener is not a place]');


await test('a capitalised verb at the start of a sentence is not read as a place', async () => {
  /* Observed in a real run: the hints handed to the model said
     unknownPlace:"Using", from "Using ERA5 hourly 2-m temperature data, ...".
     The prompt presents hints as facts to trust, so this was actively
     misleading, and the same text reached the person as "I could not place
     Using". Capitalisation at a sentence start is grammar, not a signal. */
  const h = preParse('Using ERA5 hourly 2-m temperature data, calculate the ' +
    'climatological distribution of daily maximum temperature for Paris from 1991-2020.');
  assert(h.unknownPlace !== 'Using', 'the opening verb must not be a place');
  assert(h.unknownPlace === 'Paris', `the real place should win: ${h.unknownPlace}`);
});

await test('no sentence opener is ever read as the place', async () => {
  /* The matrix, because the bug was reported once and would have been reported
     again per verb. The rule is positional, so one case per opener is enough to
     show the position is what is being skipped. */
  for (const [q, want] of [
    ['Using ERA5 hourly 2-m temperature data, calculate the daily maximum for Paris from 1991-2020.', 'Paris'],
    ['Calculate the climatological distribution for Hanoi from 2000-2010.', 'Hanoi'],
    ['Identify the 95th percentile threshold for Tokyo in 2015.', 'Tokyo'],
    ['Plot how the threshold changes for Reykjavik through the year, 2010-2020.', 'Reykjavik'],
    ['Determine the seasonal mean over Iowa from 2015 to 2020.', 'Iowa'],
    ['Compute rainfall in Lagos during 2019.', 'Lagos'],
    ['Compare temperature in Berlin and Madrid, 2018.', 'Berlin'],
    ['Find all stations near the Alps and their 1991-2020 climatology.', 'Alps'],
  ]) {
    const got = preParse(q).unknownPlace;
    const opener = q.split(/[\s,]/)[0];
    assert(got !== opener, `the opener "${opener}" was read as a place`);
    assert(got === want, `${JSON.stringify(q.slice(0, 40))} -> ${JSON.stringify(got)}, wanted ${want}`);
  }
});

await test('the place a question names resolves to a real box', async () => {
  /* Extracting the right word is only half of it: it has to resolve. Cities
     come from the offline gazetteer; a state or a mountain range does not and
     falls through to the geocoder, which is the documented design rather than
     a gap (AI.md, lib/places.mjs). */
  const { resolvePlaces } = await import('../lib/places.mjs');
  for (const name of ['Paris', 'Hanoi', 'Tokyo', 'Berlin', 'Madrid']) {
    const r = resolvePlaces([name]);
    assert(r.found.length === 1, `${name} did not resolve offline`);
    assert(Array.isArray(r.bbox) && r.bbox.length === 4, `${name} has no box`);
  }
});

await test('openers other than Using are covered too', async () => {
  /* Skipping the POSITION rather than blocklisting words is what makes this
     hold for Compute, Determine, Plot and everything else. */
  for (const [q, want] of [
    ['Calculate the mean for Iowa', 'Iowa'],
    ['Plot how it changes in Freedonia', 'Freedonia'],
    ['Determine the trend over Ruritania', 'Ruritania'],
  ]) {
    const got = preParse(q).unknownPlace;
    assert(got === want, `${JSON.stringify(q)} -> ${JSON.stringify(got)}, wanted ${want}`);
  }
});

await test('a place that genuinely opens a sentence is still found later', async () => {
  /* The cost of the rule: a place in first position is skipped. It is only a
     loss when the place is named nowhere else, and a question of that shape
     ("Vietnam rainfall") still resolves through the model's own bbox. */
  const h = preParse('Rainfall in Vietnam during 2019');
  assert(h.unknownPlace === 'Vietnam', `got ${h.unknownPlace}`);
});

/* ── coordinates stated in the question ─────────────────────────────────── */

await test('coordinate forms become one place in decimal degrees', () => {
  for (const [place, lat, lon] of [
    ['51.5075 N, 0.1275 W', 51.5075, -0.1275],
    ['51.5075°N 0.1275°W', 51.5075, -0.1275],
    ['51.5075N 0.1275W', 51.5075, -0.1275],
    ['51.5075 S, 0.1275 W', -51.5075, -0.1275],
    ['lat 51.5075, lon -0.1275', 51.5075, -0.1275],
    ['latitude 51.5075, longitude -0.1275', 51.5075, -0.1275],
    ['(51.5075, -0.1275)', 51.5075, -0.1275],
    ['51.5075, -0.1275', 51.5075, -0.1275],
  ]) {
    const h = preParse(`Average temperature at ${place} in July 2019`);
    assert(JSON.stringify(h.point) === JSON.stringify({ lat, lon }),
      `${place} -> ${JSON.stringify(h.point)}`);
    assert(h.region == null && h.unknownPlace == null,
      `${place} should be the place, got ${JSON.stringify(h)}`);
  }
});

await test('years, out-of-range pairs and lone numbers are not points', () => {
  for (const place of ['2010, 2020', '91.5 N, 0.1275 W',
    '51.5075 N, 180.5 W', '51.5075, -181.0', '51.5075']) {
    const h = preParse(`Average temperature at ${place} in July 2019`);
    assert(!h.point, `${place} became ${JSON.stringify(h.point)}`);
  }
});

await test('questions without coordinates keep their exact hints', () => {
  for (const [q, want] of [
    ['average temperature in Paris in 2015',
      { years: [2015, 2015], months: null, season: null, region: null, q: null,
        cadenceHours: null, unknownPlace: 'Paris' }],
    ['rainfall in Iowa in July 2019',
      { years: [2019, 2019], months: [7], season: null, region: null, q: null,
        cadenceHours: null, unknownPlace: 'Iowa' }],
    ['Rainfall in Vietnam during 2019',
      { years: [2019, 2019], months: null, season: null, region: null, q: null,
        cadenceHours: null, unknownPlace: 'Vietnam' }],
  ]) assert(JSON.stringify(preParse(q)) === JSON.stringify(want), q);
});

await test('a typed point overrides a malformed draft without geocoding', async () => {
  const q = 'Average 2 m temperature at 51.5075 N, 0.1275 W in July 2019';
  const oldFetch = globalThis.fetch;
  let geocodes = 0;
  globalThis.fetch = async () => { geocodes++; throw new Error('unexpected geocode'); };
  try {
    const r = await verify({ source: 'era5', variable: 'TMP', region: 'London',
      bbox: [51.5075, -0.1275], op: 'mean', over: 'per-cell' },
    preParse(q), { families: ['era5'], question: q });
    assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
    assert(JSON.stringify(r.query.bbox) === JSON.stringify([-0.1285, 51.5065, -0.1265, 51.5085]),
      JSON.stringify(r.query.bbox));
    assert(r.query.bboxSource === 'coordinates', r.query.bboxSource);
    assert(r.query.geometry == null, 'point has no outline');
    assert(r.query.region === '51.5075 N, 0.1275 W', r.query.region);
    assert(JSON.stringify(r.query.reduce.over) === '["time","lat","lon"]',
      JSON.stringify(r.query.reduce.over));
    assert(r.notes.includes('the place is the coordinates you typed'), JSON.stringify(r.notes));
    assert(geocodes === 0, `geocoded ${geocodes} times`);
  } finally { globalThis.fetch = oldFetch; }
});

await test('a point label keeps the typed decimal precision and hemispheres', async () => {
  const q = 'Mean temperature at 51.50750 S, 0.12750 W in July 2019';
  const r = await verify({ source: 'era5', variable: 'TMP', op: 'mean' },
    preParse(q), { families: ['era5'], question: q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.region === '51.50750 S, 0.12750 W', r.query.region);
});

await test('a point draft reaches verification despite missing over and a two-item bbox', async () => {
  const q = 'Average 2 m temperature at 51.5075 N, 0.1275 W in July 2019';
  const draft = { source: 'era5', variable: 'TMP', region: 42,
    bbox: [51.5075, -0.1275], op: 'mean' };
  const prompts = [];
  const inferImpl = async (prompt, { schema }) => {
    if (isCritic(prompt))
      return { expected_statistic: 'mean', expected_scope: 'one-number', reason: 'stub' };
    prompts.push(prompt);
    const errors = validate(draft, schema);
    if (errors.length) { const e = new Error(errors.join('; ')); e.validation = errors; throw e; }
    return draft;
  };
  const r = await plan(q, { effort: 'scientist-guided', families: ['era5'], inferImpl });
  assert(r.ok, `plan failed: ${r.error}`);
  assert(r.query.bboxSource === 'coordinates', r.query.bboxSource);
  assert(JSON.stringify(r.query.reduce.over) === '["time","lat","lon"]');
  assert(prompts[0].includes('"point":{"lat":51.5075,"lon":-0.1275}'),
    'the drafter did not receive the point');
});

await test('the form validator carries a coordinates source label through', async () => {
  const r = await validateQuery({ source: 'era5', variable: 'TMP',
    bbox: [-0.1285, 51.5065, -0.1265, 51.5085], bboxSource: 'coordinates',
    time: { start: '2019-07-01', end: '2019-07-31' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } });
  assert(r.ok, `form validation failed: ${(r.errors || []).join('; ')}`);
  assert(r.query.bboxSource === 'coordinates', r.query.bboxSource);
});

await test('validateQuery keeps the outline it was given', async () => {
  const geometry = { type: 'Polygon', coordinates: [[
    [-0.1285, 51.5065], [-0.1265, 51.5065],
    [-0.1265, 51.5085], [-0.1285, 51.5085], [-0.1285, 51.5065],
  ]] };
  const r = await validateQuery({ source: 'era5', variable: 'TMP',
    bbox: [-0.1285, 51.5065, -0.1265, 51.5085],
    bboxSource: 'geocoder-outline', geometry, region: 'London',
    time: { start: '2019-07-01', end: '2019-07-31' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } });
  assert(r.ok, `form validation failed: ${(r.errors || []).join('; ')}`);
  deepStrictEqual(r.query.geometry, geometry);
  assert(r.query.bboxSource === 'geocoder-outline', r.query.bboxSource);
  assert(!(r.notes ?? []).some(n => n.includes('null')), JSON.stringify(r.notes));
  assert(r.notes.some(n => n.includes('"London"')), JSON.stringify(r.notes));
});

await test('validateQuery adds no outline when none was given', async () => {
  const r = await validateQuery({ source: 'era5', variable: 'TMP',
    bbox: [-0.1285, 51.5065, -0.1265, 51.5085],
    time: { start: '2019-07-01', end: '2019-07-31' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } });
  assert(r.ok, `form validation failed: ${(r.errors || []).join('; ')}`);
  assert(r.query.geometry == null, `unexpected outline: ${JSON.stringify(r.query.geometry)}`);
});

/* ── a coarser cadence asked for in words ──────────────────────────────────
   The rung ladder has always worked, and has always been reachable only by
   clicking it on the cost card. Somebody who writes "ERA5 6th hour" in the
   question has said what they want; ignoring it and planning the hourly store
   cost a real user 400 GB where 67 GB was asked for. Deterministic, like the
   dates: a cadence in words is not something a model should be guessing at. */
await test('a six-hourly request is read from the question', () => {
  for (const q of [
    'Using ERA5 6th hour 2-m temperature data for Paris 2010-2020',
    'era5 6-hourly temperature over Paris, 2010 to 2020',
    'every 6 hours, temperature in Paris 2010-2020',
    'six-hourly ERA5 temperature, Paris, 2010-2020',
  ]) {
    const h = preParse(q);
    assert(h.cadenceHours === 6,
      `"${q}" -> cadenceHours ${h.cadenceHours}`);
  }
});

await test('an ordinary question asks for no particular cadence', () => {
  for (const q of [
    'daily maximum temperature in Paris 1991-2020',
    'wettest day in Iowa in 2015',
    'the 6th wettest day in Paris in 2015',
  ]) {
    const h = preParse(q);
    assert(h.cadenceHours == null,
      `"${q}" should not request a cadence, got ${h.cadenceHours}`);
  }
});

/* ── every month named, and only the months meant ────────────────────────── */

await test('every month named is kept, not just the first', async () => {
  /* The loop stopped at the first match, so "October and November" answered
     about October alone -- confidently, and with nothing to show the second
     month had been dropped. */
  const m = (q) => preParse(q).months;
  assert(JSON.stringify(m('rainfall in Iowa in October and November 2019')) === '[10,11]',
    `got ${JSON.stringify(m('rainfall in Iowa in October and November 2019'))}`);
  assert(JSON.stringify(m('temperature in Tampa in June, July and August 2018')) === '[6,7,8]',
    `got ${JSON.stringify(m('temperature in Tampa in June, July and August 2018'))}`);
  assert(JSON.stringify(m('rainfall in January and March')) === '[1,3]',
    'non-adjacent months must both survive');
});

await test('a single month still parses as one month', async () => {
  assert(JSON.stringify(preParse('rainfall in Iowa in July 2019').months) === '[7]');
  assert(JSON.stringify(preParse('rainfall in Iowa in May 2019').months) === '[5]',
    'a real May must still be found');
});

await test('the modal "may" is not mistaken for the month', async () => {
  /* "in July 2018, though it may be warmer" answered about MAY. The month loop
     ran in calendar order, so may (index 4) was found before july (index 6) and
     the break took it -- the question named one month and got another, with no
     sign anything had gone wrong. */
  const m = (q) => preParse(q).months;
  assert(JSON.stringify(m('temperature in Tampa in July 2018, though it may be warmer')) === '[7]',
    `got ${JSON.stringify(m('temperature in Tampa in July 2018, though it may be warmer'))}`);
  assert(m('rainfall in Iowa, which may rise') == null,
    `a bare modal must name no month, got ${JSON.stringify(m('rainfall in Iowa, which may rise'))}`);
  assert(JSON.stringify(m('rainfall in May 2019')) === '[5]', 'May before a year is the month');
  assert(JSON.stringify(m('rainfall in May and June')) === '[5,6]', 'May in a list is the month');
  assert(JSON.stringify(m('rainfall in April, May, June')) === '[4,5,6]',
    'May between two months is the month');
});

await test('a season still wins over a loose month name', async () => {
  const h = preParse('summer rainfall in Iowa 2019');
  assert(h.season === 'summer', `season ${h.season}`);
  assert(JSON.stringify(h.months) === '[6,7,8]', `months ${JSON.stringify(h.months)}`);
});

console.log('\n[a question naming two measurements]');

const FLORIDA = [-87.6, 24.5, -80.0, 31.0];
const TWO = 'Give me the 96th percentile of temperature and precipitation '
  + 'over Florida from 2018 through 2023';

await test('the model is asked about one measurement, not two', async () => {
  /* The bug, as an assertion. SCHEMA says `variable` is a string, so a model
     shown both answered with both and was told `"variable" must be a string,
     got object` -- fed back as a correction and retried every round. The
     question was never unclear; it just asked for two reads. Narrowed before a
     round is spent, exactly as plan() already does for an unresolvable
     relative date. */
  const s = stub({ source: 'aorc', variable: 'TMP', bbox: FLORIDA,
                   op: 'percentile', q: 96, over: 'whole-area' });
  const r = await plan(TWO, { effort: 'scientist-guided', inferImpl: s.fn });
  assert(s.seen.length > 0, 'the model must be asked');
  /* The QUESTION line, not the whole prompt: the prompt's own rules mention
     precipitation by name ('"rainfall", "precipitation" all mean APCP'), so
     searching the prompt would match the vocabulary rather than the ask. */
  const asked = s.seen[0].match(/^Question: (.*)$/m)?.[1];
  assert(asked, `no Question line in the prompt:\n${s.seen[0].slice(0, 400)}`);
  assert(/temperature/i.test(asked), `the first measurement must be asked: ${asked}`);
  assert(!/precipitation/i.test(asked),
    `the deferred measurement must NOT be asked -- that is the bug: ${asked}`);
  assert(r.deferred?.length === 1, `deferred ${JSON.stringify(r.deferred)}`);
  assert(r.deferred[0].question === 'Give me the 96th percentile of precipitation '
    + 'over Florida from 2018 through 2023', r.deferred[0].question);
});

await test('a deferred measurement survives a failed first answer', async () => {
  /* The second question is independent of the first. If temperature could not
     be answered -- no source covers it, the window is wrong -- precipitation
     might still be, and losing the button would make the person retype a
     question the server already understood. */
  const s = stub({ source: 'nonesuch', variable: 'TMP', bbox: FLORIDA,
                   op: 'percentile', q: 96, over: 'whole-area' });
  const r = await plan(TWO, { effort: 'scientist-guided', inferImpl: s.fn });
  assert(r.ok === false, 'this draft names no real source, so it must fail');
  assert(r.deferred?.length === 1, `lost on failure: ${JSON.stringify(r.deferred)}`);
});

await test('an ordinary question carries nothing extra', async () => {
  const s = stub(GOOD);
  const r = await plan(QUESTION, { effort: 'scientist-guided', families: ['era5'], inferImpl: s.fn });
  assert((r.deferred ?? []).length === 0, `deferred ${JSON.stringify(r.deferred)}`);
  assert(s.seen[0].includes(QUESTION), 'an unsplit question reaches the model verbatim');
});

await test('a single wind component is refused for a wind-speed question', async () => {
  /* Reported 2026-10-04: "the 96th percentile of wind speed over New Orleans
     from 2018 to 2022" planned to UGRD and said nothing. UGRD is signed --
     negative is westward -- so its p96 is not the p96 of its own magnitude,
     let alone the wind's. The verifier now rejects that substitution before
     review. */
  const Q = 'give me the 96th percentile of wind speed over New Orleans from 2018 to 2022';
  const r = await verify(
    { source: 'era5', variable: 'UGRD', region: 'New Orleans',
      bbox: [-90.14, 29.87, -89.63, 30.2], op: 'percentile', q: 96,
      over: 'whole-area' },
    preParse(Q), { families: ['era5'], question: Q });
  assert(r.errors?.some(e => /wind speed.*UGRD/i.test(e)),
    `the wrong quantity must be rejected: ${JSON.stringify(r.errors)}`);
});

await test('a variable that is not a wind component carries no such note', async () => {
  const Q = 'mean rainfall in Iowa in 2022';
  const r = await verify(
    { source: 'aorc', variable: 'APCP', region: 'Iowa',
      bbox: [-96.6, 40.4, -90.1, 43.5], op: 'mean', over: 'whole-area' },
    preParse(Q), { families: ['aorc'], question: Q });
  assert(!(r.notes ?? []).some((n) => /component of the wind/.test(n)),
    `rainfall must not be told about wind: ${JSON.stringify(r.notes)}`);
});

await test('a wind speed plan is accepted and keeps its derived variable', async () => {
  const Q = 'give me the 96th percentile of wind speed over New Orleans from 2018 to 2022';
  const r = await verify(
    { source: 'era5', variable: 'WIND', region: 'New Orleans',
      bbox: [-90.14, 29.87, -89.63, 30.2], op: 'percentile', q: 96,
      over: 'whole-area' },
    preParse(Q), { families: ['era5'], question: Q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.variable === 'WIND',
    `the query must carry the derived id, not a component: ${r.query.variable}`);
  /* And no component note: this plan reads both, so the warning that a
     component is not the speed would be wrong here. */
  assert(!(r.notes ?? []).some((n) => /component of the wind/.test(n)),
    `a WIND plan must not be warned about components: ${JSON.stringify(r.notes)}`);
});

await test('HRRR wind speed is accepted for its stored components', async () => {
  const Q = 'wind speed in Iowa on 2022-06-01';
  const r = await verify(
    { source: 'hrrr', variable: 'WIND', region: 'Iowa',
      bbox: [-96.6, 40.4, -90.1, 43.5], op: 'mean', over: 'whole-area' },
    preParse(Q), { families: ['hrrr'], question: Q });
  assert(!r.errors, `HRRR wind should be offered: ${r.errors?.join(' ')}`);
});

await test('a pinned source that cannot hold the measurement says so itself', async () => {
  /* AORC now computes wind speed, so visibility is the measurement it cannot
     answer. The refusal still belongs to the pinned source, before a model
     drafts a different source and reports that one's coverage gap instead. */
  const r = await plan(
    'give me the 96th percentile of visibility over New Orleans from 2018 to 2022',
    { source: 'aorc',
      inferImpl: async () => { throw new Error('a model must not be asked'); } });
  assert(!r.ok, 'a source that cannot hold the measurement must refuse');
  assert(/AORC/i.test(r.error), `it must name the source that was chosen: ${r.error}`);
  assert(/APCP/.test(r.error) && /TMP/.test(r.error),
    `and what that source does hold: ${r.error}`);
  assert(/HRRR/i.test(r.error), `and where the answer lives: ${r.error}`);
  assert(!/GFS/i.test(r.error), `and nothing about a source nobody picked: ${r.error}`);
});

await test('the guided route pins with `families`, and is guarded too', async () => {
  /* The typed box sends `source`; the guided route's grid sends `families`.
     Both have to refuse a measurement the pinned archive cannot answer. */
  const r = await plan(
    'give me the 96th percentile of visibility over New Orleans from 2018 to 2022',
    { families: ['aorc'],
      inferImpl: async () => { throw new Error('a model must not be asked'); } });
  assert(!r.ok, 'a chosen family that cannot hold the measurement must refuse');
  assert(/AORC/i.test(r.error) && !/GFS/i.test(r.error),
    `it must name what was chosen, not what was drafted: ${r.error}`);
});

await test('a pinned source that CAN hold the measurement is left alone', async () => {
  /* The guard must not fire on a question the source can serve, or every
     pinned question refuses before the model sees it. */
  let asked = 0;
  await plan('mean rainfall in Iowa in 2022',
    { source: 'aorc', inferImpl: async () => { asked++; throw Object.assign(
      new Error('stop here'), { validation: ['stub'] }); } });
  assert(asked > 0, 'a servable measurement must still reach the planner');
});

await test('a pinned source may compute the named measurement', async () => {
  let asked = 0;
  await plan('mean wind speed in Iowa in 2022', { source: 'aorc',
    inferImpl: async () => { asked++; throw Object.assign(new Error('stop here'),
      { validation: ['stub'] }); } });
  assert(asked > 0, 'AORC wind speed must reach the planner');
});

console.log('\n[a year stage is a per-year breakdown]');

/* Measured 2026-10-08: "How did the yearly mean temperature in Paris change from
   1990 to 2020?" -- the model writes year STAGES, which are not legal, both
   rounds. What was asked for is one value per year. */
const YEARLY_Q = 'How did the yearly mean temperature in Paris change from 1990 to 2020?';
const yearlyDraft = (stages, op = 'trend') => ({
  source: 'era5', variable: 'TMP', region: 'Paris', bbox: PARIS, op, over: 'whole-area', per: null, stages });
const verifyYearly = (stages, op) =>
  verify(yearlyDraft(stages, op), preParse(YEARLY_Q), { families: ['era5'], question: YEARLY_Q });

await test('the word trend overrides a mean draft for a per-cell map', async () => {
  const q = 'Map the trend in summer temperature over Florida 2000–2020 for each grid cell';
  const r = await verify({ source: 'era5', variable: 'TMP', region: 'Florida',
    bbox: [-87.7, 24.4, -80, 31], op: 'mean', over: 'per-cell' }, preParse(q),
    { families: ['era5'], question: q });
  assert(!r.errors && r.query.reduce.op === 'trend', JSON.stringify(r.errors ?? r.query.reduce));
  assert(r.notes.some(n => n.includes('change per year')), JSON.stringify(r.notes));
});
await test('a yearly trend question still becomes the yearly mean', async () => {
  const q = 'How did the trend in yearly mean temperature over Paris change from 2000 to 2020?';
  const r = await verify(yearlyDraft([], 'mean'), preParse(q), { families: ['era5'], question: q });
  assert(!r.errors && r.query.reduce.op === 'mean', JSON.stringify(r.errors ?? r.query.reduce));
});

await test('resample every year then group by month (trend) verifies to 31 yearly windows', async () => {
  const r = await verifyYearly([{ kind: 'resample', every: 'year', op: 'mean' },
    { kind: 'group', by: 'month', op: 'trend' }]);
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.windows.length === 31, `windows ${r.query.windows?.length}`);
  assert(r.query.windows[0].label.includes('1990') && r.query.windows[30].label.includes('2020'), 'range');
  assert(r.query.reduce.op === 'mean', `op ${r.query.reduce.op}`);
  assert(!r.query.stages || r.query.stages.length === 0, 'the year stages are gone');
});
await test('resample every month then group by year (trend) verifies to 31 yearly windows', async () => {
  const r = await verifyYearly([{ kind: 'resample', every: 'month', op: 'mean' },
    { kind: 'group', by: 'year', op: 'trend' }]);
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.windows.length === 31, `windows ${r.query.windows?.length}`);
  assert(r.query.reduce.op === 'mean', `op ${r.query.reduce.op}`);
});
await test('a year resample that names max keeps max', async () => {
  const r = await verifyYearly([{ kind: 'resample', every: 'year', op: 'max' }], 'mean');
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.windows.length === 31 && r.query.reduce.op === 'max', `op ${r.query.reduce?.op}`);
});
await test('a draft op other than trend is used when the stages name none usable', async () => {
  const r = await verifyYearly([{ kind: 'group', by: 'year', op: 'trend' }], 'max');
  assert(!r.errors && r.query.reduce.op === 'max', `op ${r.query?.reduce?.op} ${r.errors}`);
});
/* The other draft the model writes for the same question, live 2026-10-08:
   plain `trend`, no stages. The yearly cadence still breaks it into 31 windows,
   and each window collapsed to its own hours' slope -- a value per year that
   nobody asked for. */
await test('plain trend over a yearly breakdown becomes the yearly mean', async () => {
  const r = await verifyYearly(undefined, 'trend');
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.windows.length === 31, `windows ${r.query.windows?.length}`);
  assert(r.query.reduce.op === 'mean', `op ${r.query.reduce.op}`);
});
await test('a per-cell trend with no yearly breakdown stays a trend', async () => {
  const Q = 'Where did summer daytime temperature in Texas warm most from 2000 to 2020?';
  const r = await verify({ source: 'era5', variable: 'TMP', region: 'Texas', bbox: [-106.6, 25.8, -93.5, 36.5],
    op: 'trend', over: 'per-cell', per: null }, preParse(Q), { families: ['era5'], question: Q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.reduce.op === 'trend' && !r.query.windows, `op ${r.query.reduce.op}, windows ${r.query.windows?.length}`);
});
await test('a legal day/month stage list is left alone', async () => {
  const Q = 'daily maximum temperature for Paris 1991-2020, 95th percentile by date';
  const stages = [{ kind: 'resample', every: 'day', op: 'max' },
    { kind: 'group', by: 'monthday', op: 'percentile', q: 95 }];
  const r = await verify({ ...GOOD, stages }, preParse(Q), { families: ['era5'], question: Q });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(r.query.stages.length === 2 && !r.query.windows, 'stages untouched, no yearly windows');
});
await test('a draft with no stages is left alone', async () => {
  const Q = 'average temperature in Paris in 2015';
  const r = await verify({ source: 'era5', variable: 'TMP', bbox: PARIS, op: 'mean', over: 'whole-area' },
    preParse(Q), { families: ['era5'], question: Q });
  assert(!r.errors && !r.query.windows && r.query.reduce.op === 'mean', 'unchanged');
});

console.log('\n[where with a superlative asks for a map]');
await test('London map keeps overlapping cells on a half-cell-wider read', async () => {
  const q = 'Map the highest temperature in London during July 2019 for each grid cell';
  const bbox = [-0.5103751, 51.2867601, 0.3340155, 51.6918741];
  const r = await withOutline('London overlap fixture', bbox, LONDON_OUTLINE, () =>
    verify({ source: 'era5', variable: 'TMP', region: 'London overlap fixture', bbox,
      op: 'max', over: 'per-cell' }, preParse(q),
    { families: ['era5'], question: q }));
  assert(!r.errors && r.outcome !== 'too-few-cells', JSON.stringify(r));
  assert(r.query.cover === 'overlap', JSON.stringify(r.query));
  deepStrictEqual(r.query.askedBbox, bbox);
  deepStrictEqual(r.query.bbox, [bbox[0] - 0.125, bbox[1] - 0.125,
    bbox[2] + 0.125, bbox[3] + 0.125]);
  assert(r.notes.some(n => n.includes('Cells that overlap London')), JSON.stringify(r.notes));
});
await test('Paris outline still has too few overlapping cells', async () => {
  const q = 'Map the highest temperature in Paris during July 2019 for each grid cell';
  const bbox = [2.224122, 48.8155755, 2.4697602, 48.902156];
  const r = await withOutline('Paris overlap fixture', bbox, PARIS_OUTLINE, () =>
    verify({ source: 'era5', variable: 'TMP', region: 'Paris overlap fixture', bbox,
      op: 'max', over: 'per-cell' }, preParse(q),
    { families: ['era5'], question: q }));
  assert(r.outcome === 'too-few-cells' && r.cells === 4, JSON.stringify(r));
});
await test('London whole-area query keeps its original box and centre mask', async () => {
  const q = 'What was the average temperature in London during July 2019?';
  const bbox = [-0.5103751, 51.2867601, 0.3340155, 51.6918741];
  const r = await withOutline('London whole-area fixture', bbox, LONDON_OUTLINE, () =>
    verify({ source: 'era5', variable: 'TMP', region: 'London whole-area fixture', bbox,
      op: 'mean', over: 'whole-area' }, preParse(q),
    { families: ['era5'], question: q }));
  assert(!r.errors && !r.query.cover, JSON.stringify(r));
  deepStrictEqual(r.query.bbox, bbox);
});
await test('map of July rain in Iowa keeps native cells', async () => {
  const q = 'map of July rain in Iowa 2021';
  const r = await verify({ ...IOWA, source: 'aorc', variable: 'APCP', op: 'mean',
    over: 'whole-area' }, preParse(q), { families: ['aorc'], question: q });
  assert(!r.errors && r.query?.reduce?.over?.join() === 'time', JSON.stringify(r));
});
await test('a typed point stays one covering-cell value even when map is said', async () => {
  const q = 'rain at 41.6, -93.6 on a map in 2021';
  const r = await verify({ ...IOWA, source: 'aorc', variable: 'APCP', op: 'mean',
    over: 'per-cell' }, preParse(q), { families: ['aorc'], question: q });
  assert(!r.errors && r.query?.reduce?.over?.includes('lat'), JSON.stringify(r));
});
await test('a map per year explains the animation gap and offers two shapes', async () => {
  const q = 'a map of each year in Texas from 2018 to 2020';
  const r = await verify({ source: 'era5', variable: 'TMP', region: 'Texas',
    bbox: [-106.6, 25.8, -93.5, 36.5], op: 'mean', over: 'whole-area',
    per: 'year' }, preParse(q), { families: ['era5'], question: q });
  const reason = (r.errors ?? []).join(' ');
  assert(reason.length > 0 && /animation|time.steps/i.test(reason), JSON.stringify(r));
  assert(/one number per period/i.test(reason) && /one map over the whole window/i.test(reason), reason);
});
await test('a first-question Paris map offers a wider one-degree box', async () => {
  const q = 'map of July temperature in Paris 2020';
  const r = await verify({ source: 'era5', variable: 'TMP', bbox: PARIS,
    op: 'mean', over: 'whole-area' }, preParse(q), { families: ['era5'], question: q });
  assert(r.outcome === 'too-few-cells' && r.cells > 0 && r.cells < 9, JSON.stringify(r));
  assert(r.cells === 1 && /Only 1 grid cell covers that area/.test(r.reason), r.reason);
  assert(r.offer?.source === 'era5' && r.offer?.bbox?.[2] - r.offer?.bbox?.[0] >= 1,
    JSON.stringify(r.offer));
});
await test('a four-cell first-question map uses a plural verb', async () => {
  const q = 'map of July temperature near Paris 2020';
  const r = await verify({ source: 'era5', variable: 'TMP',
    bbox: [2.1, 48.7, 2.6, 49.2], op: 'mean', over: 'whole-area' },
    preParse(q), { families: ['era5'], question: q });
  assert(r.outcome === 'too-few-cells' && r.cells === 4, JSON.stringify(r));
  assert(/Only 4 grid cells cover that area/.test(r.reason), r.reason);
});
const texasMap = { source: 'era5', variable: 'TMP', region: 'Texas',
  bbox: [-106.6, 25.8, -93.5, 36.5], op: 'trend', over: 'whole-area', per: null };
const texasQuestion = 'Where did summer daytime land surface temperature warm most in Texas from 2005 to 2020?';
await test('where warmed most turns a whole-area trend into per-cell', async () => {
  const r = await verify(texasMap, preParse(texasQuestion),
    { families: ['era5'], question: texasQuestion });
  assert(!r.errors, `rejected: ${(r.errors || []).join('; ')}`);
  assert(JSON.stringify(r.query.reduce.over) === '["time"]', JSON.stringify(r.query.reduce));
});
await test('a prefixed where-superlative question also asks for cells', async () => {
  const q = 'In Texas, where did summer temperature warm most from 2005 to 2020?';
  const r = await verify(texasMap, preParse(q), { families: ['era5'], question: q });
  assert(!r.errors && JSON.stringify(r.query.reduce.over) === '["time"]', JSON.stringify(r));
});
await test('ordinary amount questions keep a whole-area answer', async () => {
  const q = 'How much did it rain in Iowa in June 2022?';
  const r = await verify({ ...IOWA, source: 'aorc', variable: 'APCP', op: 'sum' }, preParse(q),
    { families: ['aorc'], question: q });
  assert(!r.errors && r.query.reduce.over.includes('lat'), JSON.stringify(r));
});
await test('where without a superlative keeps the draft scope', async () => {
  const q = 'Mean rain where I live in Iowa in June 2022';
  const r = await verify({ ...IOWA, source: 'aorc', variable: 'APCP' }, preParse(q),
    { families: ['aorc'], question: q });
  assert(!r.errors && r.query.reduce.over.includes('lat'), JSON.stringify(r));
});
await test('a per-year draft is not changed to a map', async () => {
  const q = 'Where was summer temperature highest each year in Texas from 2018 to 2020?';
  const r = await verify({ ...texasMap, op: 'max', per: 'year' }, preParse(q),
    { families: ['era5'], question: q });
  assert(!r.errors && r.query.reduce.over.includes('lat'), JSON.stringify(r));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
