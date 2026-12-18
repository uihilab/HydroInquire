#!/usr/bin/env node
// tools/test-followup.mjs - the model proposes, the table disposes.
//
// A follow-up intent arrives from a language model, and `needs` is the model's
// claim about where the answer can come from. It is checked, never followed.
// The case that matters: asked for a trend over a grid whose time axis was
// already collapsed into one number per cell, a model will confidently answer
// `needs: 'digest'`. There is no time axis there to fit a line to, and honouring
// that claim would produce a slope from a single point -- a number, correctly
// formatted, meaning nothing. Same shape as AI.md rule 4, where a
// model-supplied URL is the last candidate probed rather than the first
// trusted.

import { INTENT_SCHEMA, OPS_FOLLOWUP, sourceFor, vizFor, knownMeasures,
  sourceForMeasure, newMeasure, eventParts } from '../lib/followup.mjs';
import { familiesFor } from '../lib/source-templates.mjs';
import { validate, STRONG_MODEL, FAST_MODEL } from '../lib/infer.mjs';
import { readFileSync } from 'node:fs';

let passed = 0, failed = 0, skipped = 0;
const stormEvent = { parts: [{ measure: 'GUST', daily: 'max', above: 15 },
  { measure: 'APCP', daily: 'sum', above: 20 }], where: { kind: 'any' }, unit: 'day' };
const stormBase = { bbox: [-113, 33, -111, 34], time: { start: '2015-05-01', end: '2023-09-30' } };
const stormParts = eventParts(stormEvent, stormBase);
if (stormParts.parts.map((part) => part.source).join(',') !== 'hrrr,aorc') throw new Error('storm source defaults');
if (eventParts(stormEvent, stormBase, { pinned: ['hrrr'] }).parts[1].source !== 'hrrr') throw new Error('storm pin');
if (eventParts(stormEvent, stormBase, { pinned: ['ghcn'] }).parts[1].source !== 'aorc') throw new Error('unusable storm pin');
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) {
    if (e && e.skip) { skipped++; console.log(`SKIP (${e.message})`); return; }
    failed++; console.log('FAIL'); console.error('    ->', e.message);
  }
}

console.log('follow-up intent tests\n');

const phoenixQuery = { source: 'aorc', variable: 'UGRD',
  bbox: [-112.32, 33.29, -111.93, 33.92],
  time: { start: '2015-06-01', end: '2023-08-31' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
const phoenixDigest = { key: 'phoenix0000000000', kind: 'series', variable: 'UGRD',
  window: phoenixQuery.time, bbox: phoenixQuery.bbox,
  series: [{ label: '2015', value: 2 }], coverage: { finite: 1, total: 1 } };
const parisMapQuery = { source: 'era5', variable: 'TMP',
  bbox: [2.22, 48.81, 2.47, 48.90],
  time: { start: '2020-07-01', end: '2020-07-31' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
const parisMapDigest = { kind: 'value', variable: 'TMP',
  bbox: parisMapQuery.bbox, window: parisMapQuery.time };
const londonGeometry = JSON.parse(readFileSync(new URL('./fixtures/london-outline.json', import.meta.url)));
const measureIntent = (measure, op = 'mean') => ({ op, over: 'time', viz: 'bars',
  needs: 'digest', measure, why: 'new measurement' });

const stormIntent = { op: 'count', over: 'time', viz: 'bars', needs: 'new-run',
  compound: true, why: 'the question asks about wind and rain together' };
const stormDraft = { parts: [
  { measure: 'GUST', daily: 'max', above: '17' },
  { measure: 'APCP', daily: 'sum', above: '5' },
], where: { kind: 'share', sharePercent: '10' }, unit: 'day',
why: 'a local monsoon cell may cover a small share of Phoenix' };
const stormQuery = { ...phoenixQuery, source: 'hrrr', variable: 'GUST',
  time: { start: '2021-07-01', end: '2023-09-30' }, months: [7, 8, 9] };

await test('alternatives cover the measurement, place and full window', async () => {
  const { alternativesFor } = await import('../lib/followup.mjs');
  const gust = alternativesFor(stormQuery, 'GUST', 'hrrr').map(f => f.source);
  const rain = alternativesFor(stormQuery, 'APCP', 'aorc').map(f => f.source);
  assert(gust[0] === 'hrrr' && gust.includes('gfs') && !gust.includes('era5'), String(gust));
  assert(rain[0] === 'aorc' && rain[1] === 'nldas3' && rain.includes('era5'), String(rain));
});

await test('a storm follow-up proposes HRRR gust and AORC rain', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const models = [];
  const r = await respond('Were those actual storms, with rain too?',
    { ...phoenixDigest, variable: 'GUST' }, stormQuery,
    { readSources: ['hrrr'], inferImpl: async (_prompt, opts) => {
      models.push(opts.model);
      return opts.schema === INTENT_SCHEMA ? stormIntent : stormDraft; } });
  assert(models.length === 1 && models[0] === FAST_MODEL, String(models));
  assert(r.outcome === 'proposed' && r.kind === 'event', JSON.stringify(r));
  assert(r.event.parts[0].above === 17 && r.event.parts[1].above === 5,
    'threshold strings were not converted to numbers');
  assert(r.event.where.share === 0.1 && r.why === stormDraft.why,
    'share percent or event reason was lost');
  assert(String(r.parts.map(p => p.source)) === 'hrrr,aorc', JSON.stringify(r.parts));
  assert(String(r.parts.map(p => p.query.resample.op)) === 'max,sum', 'daily ops');
  assert(r.parts.every(p => p.query.event && String(p.query.reduce.over) === 'time'), 'event read');
  assert(r.parts.every(p => !p.query.level && !p.query.derived && !p.query.candidates),
    'stale variable fields');
  assert(r.reviewed === null && r.suggestion.needs.includes('wind gust') &&
    r.suggestion.needs.includes('precipitation') &&
    r.suggestion.fetch.map(p => p.source).join(',') === 'hrrr,aorc', JSON.stringify(r.suggestion));
  assert(/Met all of/.test(r.suggestion.rule) &&
    r.suggestion.fetch.every(p => p.title && p.format && p.reason), JSON.stringify(r.suggestion));
});

await test('plain words redraft an event and pin ERA5 rain without reading', async () => {
  const { respond, reviseProposal } = await import('../lib/followup.mjs');
  const digest = { ...phoenixDigest, variable: 'GUST' };
  const prior = await respond('Were those storms?', digest, stormQuery,
    { inferImpl: async (_p, opts) => opts.schema === INTENT_SCHEMA ? stormIntent : stormDraft });
  prior.event.minDays = 4;
  let prompt = '', calls = 0;
  const revised = await reviseProposal('Were those storms?', 'use ERA5 for the rain',
    prior, digest, stormQuery, { inferImpl: async (p) => { prompt = p; calls++; return stormDraft; } });
  assert(calls === 1 && prompt.includes('The person asked for this change: use ERA5 for the rain') &&
    prompt.includes('Current suggestion') && prompt.includes('"minDays":"4"'), prompt);
  assert(revised.outcome === 'proposed' && revised.parts.find(p => p.measure === 'APCP').source === 'era5',
    JSON.stringify(revised));
  assert(revised.event.minDays === 4, JSON.stringify(revised.event));
});

await test('a typed archive without the measure is refused with the old suggestion', async () => {
  const { respond, reviseProposal } = await import('../lib/followup.mjs');
  const digest = { ...phoenixDigest, variable: 'GUST' };
  const prior = await respond('Were those storms?', digest, stormQuery,
    { inferImpl: async (_p, opts) => opts.schema === INTENT_SCHEMA ? stormIntent : stormDraft });
  const revised = await reviseProposal('Were those storms?', 'use ERA5 for the gusts',
    prior, digest, stormQuery, { inferImpl: async () => stormDraft });
  assert(revised.outcome === 'refused' && /ERA5|era5/.test(revised.reason) &&
    revised.proposal === prior, JSON.stringify(revised));
});

await test('a typed archive outside the window is refused', async () => {
  const { respond, reviseProposal } = await import('../lib/followup.mjs');
  const digest = { ...phoenixDigest, variable: 'GUST' };
  const query = { ...stormQuery, time: { start: '2015-07-01', end: '2015-07-31' } };
  const prior = await respond('Were those storms?', digest, query,
    { inferImpl: async () => stormDraft });
  prior.suggestion.fetch[1].alternatives.push({ source: 'gfs', title: 'GFS' });
  const revised = await reviseProposal('Were those storms?', 'use GFS for rain',
    prior, digest, query, { inferImpl: async () => stormDraft });
  assert(revised.outcome === 'refused' && /does not cover APCP/.test(revised.reason) &&
    revised.proposal === prior, JSON.stringify(revised));
});

await test('hourly and radar requests refuse without drafting or reading', async () => {
  const { respond, reviseProposal } = await import('../lib/followup.mjs');
  const digest = { ...phoenixDigest, variable: 'GUST' };
  const prior = await respond('Were those storms?', digest, stormQuery,
    { inferImpl: async (_p, opts) => opts.schema === INTENT_SCHEMA ? stormIntent : stormDraft });
  for (const instruction of ['use hourly', 'use radar']) {
    const revised = await reviseProposal('Were those storms?', instruction, prior,
      digest, stormQuery, { inferImpl: async () => { throw Error('drafted'); } });
    assert(revised.outcome === 'refused' && revised.proposal === prior && revised.reason,
      JSON.stringify(revised));
  }
  const plain = await respond('What about wind?', phoenixDigest, phoenixQuery,
    { inferImpl: async () => measureIntent('WIND') });
  const hourly = await reviseProposal('What about wind?', 'use hourly', plain,
    phoenixDigest, phoenixQuery, { inferImpl: async () => { throw Error('drafted'); } });
  assert(hourly.outcome === 'refused' && /hourly/.test(hourly.reason));
});

await test('a person can change the heatwave threshold to 43 degrees Celsius', async () => {
  const { respond, reviseProposal } = await import('../lib/followup.mjs');
  const heat = { parts: [{ measure: 'TMP', daily: 'max', above: '38' }],
    where: { kind: 'whole' }, unit: 'day', minDays: '3', why: 'heat spans the city' };
  const digest = { ...phoenixDigest, variable: 'TMP' };
  const query = { ...stormQuery, variable: 'TMP', source: 'aorc' };
  const prior = await respond('Was it a heatwave?', digest, query,
    { inferImpl: async () => heat });
  prior.parts[0].source = 'era5';
  prior.parts[0].query.source = 'era5';
  Object.assign(prior.suggestion.fetch[0], { source: 'era5',
    title: 'ERA5 reanalysis (ECMWF, Google ARCO copy)', format: 'zarr' });
  const revised = await reviseProposal('Was it a heatwave?', 'use 43 °C', prior,
    digest, query, { inferImpl: async () => heat });
  assert(revised.outcome === 'proposed' && revised.event.parts[0].above === 43 &&
    revised.suggestion.rule.includes('43') && revised.parts[0].source === 'era5',
    JSON.stringify(revised));
});

await test('an implausible first event threshold is re-asked', async () => {
  const { respond, REVIEW_SCHEMA } = await import('../lib/followup.mjs');
  let calls = 0, correction = '';
  const r = await respond('Was it a storm?', { ...phoenixDigest, variable: 'GUST' },
    stormQuery, { inferImpl: async (prompt, opts) => {
      calls++;
      if (opts.schema === INTENT_SCHEMA) return stormIntent;
      if (opts.schema === REVIEW_SCHEMA)
        return { verdict: 'ok', problem: '', field: 'threshold' };
      if (calls === 2) correction = prompt;
      return calls === 1 ? { ...stormDraft,
        parts: [{ ...stormDraft.parts[0], above: '120' }, stormDraft.parts[1]] }
        : stormDraft;
    } });
  assert(calls === 2 && /GUST.*0 to 80/.test(correction), 'no validation feedback');
  assert(r.outcome === 'proposed' && r.kind === 'event', JSON.stringify(r));
});

await test('two invalid event drafts refuse with validator sentences', async () => {
  const { respond } = await import('../lib/followup.mjs');
  let calls = 0;
  const r = await respond('Was it a storm?', { ...phoenixDigest, variable: 'GUST' },
    stormQuery, { inferImpl: async (_prompt, opts) => {
      calls++;
      return opts.schema === INTENT_SCHEMA ? stormIntent : { ...stormDraft,
        parts: [{ ...stormDraft.parts[0], above: '120' }, stormDraft.parts[1]] };
    } });
  assert(calls === 3 && r.outcome === 'refused', JSON.stringify(r));
  assert(/GUST.*0 to 80 m\/s/.test(r.reason), r.reason);
});

await test('an event draft timeout refuses without retrying', async () => {
  const { respond } = await import('../lib/followup.mjs');
  let calls = 0;
  const r = await respond('Was it a storm?', { ...phoenixDigest, variable: 'GUST' },
    stormQuery, { inferImpl: async (_prompt, opts) => {
      calls++;
      if (opts.schema === INTENT_SCHEMA) return stormIntent;
      throw Object.assign(new Error('event draft timed out'),
        { timedOut: true, jobId: 'event-42' });
    } });
  assert(calls === 1 && r.outcome === 'refused' && r.timedOut === true,
    JSON.stringify(r));
  assert(r.modelUnavailable === true && r.jobId === 'event-42', JSON.stringify(r));
});

await test('a false storm cue falls back to intent after two invalid event drafts', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const calls = [];
  const r = await respond('What is storm drain capacity?', phoenixDigest, phoenixQuery, {
    inferImpl: async (_prompt, opts) => { calls.push(opts.schema);
      return opts.schema === INTENT_SCHEMA
        ? { op: 'describe', over: 'none', viz: 'none', needs: 'digest', why: 'not weather data' }
        : { ...stormDraft, parts: [{ ...stormDraft.parts[0], above: '120' }] }; },
  });
  assert(calls.length === 3 && calls[2] === INTENT_SCHEMA && r.outcome !== 'proposed',
    JSON.stringify({ calls: calls.length, r }));
});

await test('an intent timeout preserves its job ID in the refusal', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond('What about wind?', phoenixDigest, phoenixQuery, {
    inferImpl: async () => { throw Object.assign(new Error('intent timed out'),
      { timedOut: true, jobId: 'intent-42' }); },
  });
  assert(r.outcome === 'refused' && r.modelUnavailable === true &&
    r.timedOut === true && r.jobId === 'intent-42', JSON.stringify(r));
});

await test('ordinary follow-ups never call the event drafter', async () => {
  const { respond } = await import('../lib/followup.mjs');
  let calls = 0;
  const r = await respond('What about wind?', phoenixDigest, phoenixQuery,
    { inferImpl: async () => { calls++; return measureIntent('WIND'); } });
  assert(calls === 1 && r.outcome === 'proposed', JSON.stringify(r));
  assert(r.suggestion.needs.includes('wind speed instead of eastward wind') &&
    r.suggestion.rule.includes('read wind speed from NOAA AORC') &&
    r.suggestion.fetch[0].reason.includes('aorc can read WIND'), JSON.stringify(r.suggestion));
});

await test('uncued windy and wet question uses intent then event draft', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const models = [];
  const r = await respond('Were those windy days also wet?', phoenixDigest, stormQuery, {
    inferImpl: async (_prompt, opts) => { models.push(opts.model);
      return opts.schema === INTENT_SCHEMA ? stormIntent : stormDraft; },
  });
  assert(r.kind === 'event' && models.length === 2 && models.every(m => m === FAST_MODEL),
    JSON.stringify({ r, models }));
});

await test('answered data in hand uses gemma once and no review', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const models = [];
  const r = await respond('Describe this result', { ...phoenixDigest, summary: { mean: 2 } }, phoenixQuery, {
    inferImpl: async (_prompt, opts) => { models.push(opts.model);
      return { op: 'describe', over: 'none', viz: 'none', needs: 'digest', why: 'already here' }; },
  });
  assert(r.outcome === 'answered' && String(models) === FAST_MODEL, JSON.stringify({ r, models }));
});

await test('a fetch proposal skips review by default', async () => {
  const { respond, REVIEW_SCHEMA } = await import('../lib/followup.mjs');
  delete process.env.HYDROINQUIRE_FOLLOWUP_REVIEW;
  const models = [];
  const r = await respond('What about wind?', phoenixDigest, phoenixQuery, {
    inferImpl: async (_prompt, opts) => { models.push(opts.model);
      if (opts.schema === REVIEW_SCHEMA) throw new Error('review was called');
      return measureIntent('WIND'); },
  });
  assert(r.reviewed === null && String(models) === FAST_MODEL, JSON.stringify({ r, models }));
});

/* The case that refused live (conversation 950415b0cb56bcd1): a temperature
   series over 2000-2023 summers, then a follow-up that names its own season and
   years. The proposal kept the old window, HRRR (from 2014) could not cover
   2000, and the card blamed "that area and variable". */
const phoenixTemps = { source: 'aorc', variable: 'TMP', level: '2 m above ground',
  bbox: phoenixQuery.bbox, time: { start: '2000-06-01', end: '2023-08-31' },
  windows: [{ label: '2000', start: '2000-06-01', end: '2000-12-31' },
    { label: '2001', start: '2001-01-01', end: '2001-12-31' }],
  months: [6, 7, 8], season: 'summer',
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
const tempsDigest = { ...phoenixDigest, variable: 'TMP', window: phoenixTemps.time };
const gustAsked = 'What was the highest wind gust in Phoenix each monsoon (July to September), 2021 to 2023?';

await test('a follow-up that names its own season and years reads that window', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond(gustAsked, tempsDigest, phoenixTemps, { skipReview: true,
    inferImpl: async () => ({ ...measureIntent('GUST', 'max'), needs: 'new-run' }) });
  assert(r.outcome === 'proposed', JSON.stringify(r));
  const q = r.query;
  assert(q.source === 'hrrr' && q.variable === 'GUST', `${q.source} ${q.variable}`);
  assert(q.time.start === '2021-07-01' && q.time.end === '2023-09-30', JSON.stringify(q.time));
  assert(String(q.months) === '7,8,9', `months ${q.months}`);
  assert(q.season !== 'summer', `season ${q.season}`);
  assert(q.windows?.map((w) => w.label).join() === '2021,2022,2023',
    JSON.stringify(q.windows));
});

await test('a follow-up naming only years keeps the season it was asked in', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond('And the gusts from 2016 to 2018?', tempsDigest, phoenixTemps,
    { skipReview: true,
      inferImpl: async () => ({ ...measureIntent('GUST', 'max'), needs: 'new-run' }) });
  const q = r.query;
  assert(q.time.start === '2016-06-01' && q.time.end === '2018-08-31', JSON.stringify(q.time));
  assert(String(q.months) === '6,7,8' && q.season === 'summer', `${q.months} ${q.season}`);
});

await test('a follow-up that names no dates keeps the earlier window', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond('And the gusts?', tempsDigest, phoenixTemps, { skipReview: true,
    inferImpl: async () => ({ ...measureIntent('GUST', 'max'), needs: 'new-run' }) });
  assert(r.outcome === 'proposed', JSON.stringify(r));
  assert(r.query.time.start === '2000-06-01' && r.query.time.end === '2023-08-31',
    JSON.stringify(r.query.time));
  assert(r.query.season === 'summer' && r.query.windows.length === 2);
});

await test('a window the archive cannot cover is refused by its dates, not its area', async () => {
  const { validateQuery } = await import('../lib/planner.mjs');
  /* What the card priced live: HRRR gusts over summers from 2000. HRRR
     starts in 2014, so this must fail, and say which years it could not read. */
  const r = await validateQuery({ ...phoenixTemps, source: 'hrrr', variable: 'GUST',
    level: undefined, reduce: { op: 'max', over: ['time', 'lat', 'lon'] } });
  assert(!r.ok, JSON.stringify(r));
  const msg = r.errors.join(' ');
  assert(/between 2000 and 2023/.test(msg), msg);
  assert(!/area and variable\./.test(msg), msg);
});

process.env.HYDROINQUIRE_FOLLOWUP_REVIEW = '1';
await test('a fetch proposal is drafted by gemma and checked by qwen', async () => {
  const { respond, REVIEW_SCHEMA } = await import('../lib/followup.mjs');
  const models = [];
  const r = await respond('What about wind?', phoenixDigest, phoenixQuery, {
    inferImpl: async (_prompt, opts) => { models.push(opts.model);
      return opts.schema === REVIEW_SCHEMA
        ? { verdict: 'ok', problem: '', field: 'measure' } : measureIntent('WIND'); },
  });
  assert(r.outcome === 'proposed' && r.reviewed === true && !r.disputed,
    JSON.stringify(r));
  assert(String(models) === `${FAST_MODEL},${STRONG_MODEL}`, String(models));
  assert(r.drafter === FAST_MODEL && r.reviewer === STRONG_MODEL);
});

await test('a reviewer complaint triggers one redraft and another review', async () => {
  const { respond, REVIEW_SCHEMA } = await import('../lib/followup.mjs');
  const models = [], prompts = [];
  let reviews = 0;
  const r = await respond('What about wind?', phoenixDigest, phoenixQuery, {
    inferImpl: async (prompt, opts) => {
      models.push(opts.model); prompts.push(prompt);
      if (opts.schema === REVIEW_SCHEMA) return ++reviews === 1
        ? { verdict: 'revise', problem: 'Use gusts for extreme wind.', field: 'measure' }
        : { verdict: 'ok', problem: '', field: 'measure' };
      return reviews ? measureIntent('GUST') : measureIntent('WIND');
    },
  });
  assert(r.outcome === 'proposed' && r.measure === 'GUST' && r.reviewed === true,
    JSON.stringify(r));
  assert(String(models) === `${FAST_MODEL},${STRONG_MODEL},${FAST_MODEL},${STRONG_MODEL}`);
  assert(prompts[2].includes('Use gusts for extreme wind.'), prompts[2]);
});

await test('two reviewer disagreements leave a disputed proposal', async () => {
  const { respond, REVIEW_SCHEMA } = await import('../lib/followup.mjs');
  let reviews = 0;
  const r = await respond('What about wind?', phoenixDigest, phoenixQuery, {
    inferImpl: async (_prompt, opts) => opts.schema === REVIEW_SCHEMA
      ? { verdict: 'revise', problem: `Concern ${++reviews}`, field: 'measure' }
      : measureIntent('WIND'),
  });
  assert(reviews === 2 && r.outcome === 'proposed' && r.disputed === true &&
    r.review.problem === 'Concern 2', JSON.stringify(r));
});

await test('review timeout keeps the proposal visible as unreviewed', async () => {
  const { respond, REVIEW_SCHEMA } = await import('../lib/followup.mjs');
  const r = await respond('What about wind?', phoenixDigest, phoenixQuery, {
    inferImpl: async (_prompt, opts) => {
      if (opts.schema === REVIEW_SCHEMA) throw Object.assign(new Error('timeout'), { timedOut: true });
      return measureIntent('WIND');
    },
  });
  assert(r.outcome === 'proposed' && r.reviewed === false && !r.disputed,
    JSON.stringify(r));
});

await test('event review receives every part, scope, duration and why', async () => {
  const { respond, REVIEW_SCHEMA } = await import('../lib/followup.mjs');
  let reviewPrompt = '';
  const draft = { ...stormDraft, minDays: '3', parts: [...stormDraft.parts,
    { measure: 'RH', daily: 'mean', below: '30' }] };
  const r = await respond('Were those storms?', { ...phoenixDigest, variable: 'GUST' },
    stormQuery, { inferImpl: async (prompt, opts) => {
      if (opts.schema === INTENT_SCHEMA) return stormIntent;
      if (opts.schema === REVIEW_SCHEMA) { reviewPrompt = prompt;
        return { verdict: 'ok', problem: '', field: 'parts' }; }
      return draft;
    } });
  assert(r.outcome === 'proposed' && r.reviewed === true &&
    ['GUST', 'APCP', 'RH', 'minDays', 'share', draft.why].every(x => reviewPrompt.includes(x)),
  reviewPrompt);
});

await test('an uncovered third event part is refused with its archive reason', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const query = { ...stormQuery,
    time: { start: '2015-07-01', end: '2015-07-31' } };
  const draft = { ...stormDraft, parts: [...stormDraft.parts,
    { measure: 'TCDC', daily: 'mean', above: '80' }] };
  const r = await respond('Was there a storm?', { ...phoenixDigest, variable: 'GUST' },
    query, { inferImpl: async (_prompt, opts) =>
      opts.schema === INTENT_SCHEMA ? stormIntent : draft });
  assert(r.outcome === 'refused' && /TCDC.*2015/.test(r.reason), JSON.stringify(r));
});

await test('review callback receives verdict, model and elapsed time', async () => {
  const { respond, REVIEW_SCHEMA } = await import('../lib/followup.mjs');
  const reviews = [];
  await respond('What about wind?', phoenixDigest, phoenixQuery, {
    onReview: item => reviews.push(item),
    inferImpl: async (_prompt, opts) => opts.schema === REVIEW_SCHEMA
      ? { verdict: 'ok', problem: '', field: 'measure' } : measureIntent('WIND'),
  });
  assert(reviews.length === 1 && reviews[0].verdict === 'ok' &&
    reviews[0].model === STRONG_MODEL && Number.isFinite(reviews[0].ms),
  JSON.stringify(reviews));
});
delete process.env.HYDROINQUIRE_FOLLOWUP_REVIEW;

await test('an uncovered rain window switches archive or refuses by name', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const q = { ...stormQuery, time: { start: '2024-07-01', end: '2024-09-30' } };
  const r = await respond('Were those storms?', { ...phoenixDigest, variable: 'GUST' },
    q, { inferImpl: async (_prompt, opts) =>
      opts.schema === INTENT_SCHEMA ? stormIntent : stormDraft });
  assert((r.outcome === 'proposed' && r.parts[1].source !== 'aorc') ||
    (r.outcome === 'refused' && /APCP.*2024/.test(r.reason)), JSON.stringify(r));
});

await test('a follow-up may name a measurement', () => {
  assert(validate(measureIntent('WIND'), INTENT_SCHEMA).length === 0);
});
await test('knownMeasures holds stored and derived names', () => {
  const names = knownMeasures();
  for (const name of ['UGRD', 'WIND', 'GUST', 'TMP', 'RH']) assert(names.has(name), name);
  assert(!names.has('FOO'));
});
await test('a new measurement always needs a new run', () => {
  assert(newMeasure(measureIntent('WIND'), phoenixDigest) === 'WIND');
  assert(sourceFor(measureIntent('WIND'), 'series', 'UGRD') === 'new-run');
});
await test('naming the measurement already shown changes nothing', () => {
  assert(newMeasure(measureIntent('UGRD'), phoenixDigest) === null);
  assert(sourceFor(measureIntent('UGRD'), 'series', 'UGRD') ===
    sourceFor(measureIntent(undefined), 'series', 'UGRD'));
});
await test('describe with a measure proposes with the base op', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond('how about wind speed?', phoenixDigest, phoenixQuery,
    { inferImpl: async () => measureIntent('WIND', 'describe') });
  assert(r.outcome === 'proposed', r.reason);
  assert(r.query.reduce.op === 'mean');
});
await test('a proposal joins a sentence-ending reason without doubling the period', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond('how about wind speed?', phoenixDigest, phoenixQuery,
    { inferImpl: async () => ({ ...measureIntent('WIND'),
      why: 'wind speed needs its component. ' }) });
  assert(r.outcome === 'proposed', r.reason);
  assert(r.why.includes('component. aorc') && !r.why.includes('..'), r.why);
});
await test('an unknown measure is refused by name', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond('how about FOO?', phoenixDigest, phoenixQuery,
    { inferImpl: async () => measureIntent('FOO') });
  assert(r.outcome === 'refused' && r.reason.includes('FOO'));
});
await test('wind speed stays on AORC', () => {
  const r = sourceForMeasure(phoenixQuery, 'WIND');
  assert(r.ok && r.source === 'aorc' && !r.switched, JSON.stringify(r));
});
await test('the archive read wins over the plan label', async () => {
  const { baseForFollowup } = await import('../lib/followup.mjs');
  const plan = { ...phoenixQuery, source: 'era5' };
  const base = baseForFollowup(plan, ['aorc'], 'WIND');
  assert(base.source === 'aorc', JSON.stringify(base));
  assert(plan.source === 'era5', 'the plan query was mutated');
});
await test('unknown read sources are ignored', async () => {
  const { baseForFollowup } = await import('../lib/followup.mjs');
  const plan = { ...phoenixQuery, source: 'era5' };
  assert(baseForFollowup(plan, ['../x'], 'WIND').source === 'era5');
});
await test('mixed reads prefer one that can serve the measure', async () => {
  const { baseForFollowup } = await import('../lib/followup.mjs');
  const plan = { ...phoenixQuery, source: 'era5' };
  for (const measure of ['GUST', 'WIND'])
    assert(baseForFollowup(plan, ['aorc', 'hrrr'], measure).source === 'hrrr', measure);
});
await test('a new measure proposal starts from the archive read', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const plan = { ...phoenixQuery, source: 'era5' };
  const r = await respond('how about wind speed?', phoenixDigest, plan, {
    readSources: ['aorc'], inferImpl: async () => measureIntent('WIND'),
  });
  assert(r.outcome === 'proposed', r.reason);
  assert(r.fromSource === 'aorc' && r.toSource === 'aorc' && r.query.source === 'aorc',
    JSON.stringify(r));
});
await test('gusts leave AORC for a source that has them', () => {
  const r = sourceForMeasure(phoenixQuery, 'GUST');
  const first = familiesFor({ bbox: phoenixQuery.bbox, time: phoenixQuery.time,
    variable: 'GUST' })[0];
  assert(first?.id === 'hrrr' && r.ok && r.source === first.id && r.switched,
    JSON.stringify(r));
  assert(r.reason.includes('aorc') && r.reason.includes('GUST'));
});
await test('nothing covers it', () => {
  const r = sourceForMeasure({ ...phoenixQuery,
    time: { start: '1990-01-01', end: '1995-12-31' } }, 'GUST');
  assert(!r.ok && /GUST.*1990/.test(r.reason), JSON.stringify(r));
});
await test('queryFor drops what belonged to the old measurement', async () => {
  const { queryFor } = await import('../lib/followup.mjs');
  const base = { ...phoenixQuery, derived: { id: 'X' }, candidates: [{}],
    geometry: { type: 'Polygon', coordinates: [] }, windows: [{ label: '2015' }],
    stages: [{ id: 'read' }] };
  const q = queryFor(measureIntent('WIND'), phoenixDigest, base);
  assert(q.variable === 'WIND' && q.source === 'aorc');
  assert(!('derived' in q) && !('candidates' in q));
  for (const field of ['bbox', 'time', 'geometry', 'windows', 'stages'])
    assert(JSON.stringify(q[field]) === JSON.stringify(base[field]), field);
  assert(q.reduce.op === 'mean');
});
await test('a new measurement drops the old level', async () => {
  const { queryFor } = await import('../lib/followup.mjs');
  const base = { ...phoenixQuery, level: '10 m above ground' };
  for (const measure of ['GUST', 'WIND']) {
    const query = queryFor(measureIntent(measure), phoenixDigest, base);
    assert(query.level === undefined, `${measure} kept ${query.level}`);
  }
});
await test('the proposal says where it moves', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond('and the gusts?', phoenixDigest, phoenixQuery,
    { inferImpl: async () => measureIntent('GUST') });
  assert(r.outcome === 'proposed', r.reason);
  assert(r.fromSource === 'aorc' && r.toSource === 'hrrr' && r.query.source === 'hrrr');
  assert(r.why.includes(sourceForMeasure(phoenixQuery, 'GUST').reason));
});
await test('nine summer periods validate separately for the HRRR follow-up', async () => {
  const { queryFor } = await import('../lib/followup.mjs');
  const { validateQuery } = await import('../lib/planner.mjs');
  const windows = Array.from({ length: 9 }, (_, i) => ({
    label: String(2015 + i), start: `${2015 + i}-06-01`, end: `${2015 + i}-08-31`,
  }));
  const q = queryFor(measureIntent('GUST'), phoenixDigest, { ...phoenixQuery, windows });
  const v = await validateQuery(q);
  assert(v.ok && v.query.source === 'hrrr' && v.query.windows?.length === 9,
    v.errors?.join('; '));
});

await test('a well-formed intent validates against the shared validator', () => {
  const errs = validate({ op: 'max', over: 'space', rank: 'desc', limit: 5,
    viz: 'map', needs: 'digest', why: 'the grid holds one value per cell' },
    INTENT_SCHEMA);
  assert(errs.length === 0, `rejected a good intent: ${errs.join('; ')}`);
});

await test('an op nobody implements is rejected by name', () => {
  const errs = validate({ op: 'forecast', over: 'time', viz: 'curve',
    needs: 'series', why: 'x' }, INTENT_SCHEMA);
  assert(errs.some((e) => e.includes('op')), `errors were ${errs.join('; ')}`);
});

await test('a made-up field is rejected, so a model cannot smuggle instructions', () => {
  const errs = validate({ op: 'max', over: 'space', viz: 'map', needs: 'digest',
    why: 'x', sql: 'SELECT * FROM grid' }, INTENT_SCHEMA);
  assert(errs.some((e) => e.includes('sql')), `errors were ${errs.join('; ')}`);
});

await test('every op in the schema is one the table knows how to place', () => {
  for (const op of OPS_FOLLOWUP) {
    for (const kind of ['grid', 'series', 'climatology']) {
      const s = sourceFor({ op, over: 'space' }, kind);
      assert(['digest', 'series', 'new-run'].includes(s),
        `${op} over space on ${kind} placed nowhere: ${s}`);
    }
  }
  assert(INTENT_SCHEMA.properties.op.enum.length === OPS_FOLLOWUP.length,
    'the schema enum and the op list have drifted apart');
});

await test('a trend over a collapsed grid needs a new run, whatever the model claimed', () => {
  /* The flagship case. One number per cell, time already reduced away. */
  const s = sourceFor({ op: 'trend', over: 'time', needs: 'digest' }, 'grid');
  assert(s === 'new-run', `placed a grid trend at ${s}`);
});

await test('a trend over a comparison is answered from the digest it already carries', () => {
  const s = sourceFor({ op: 'trend', over: 'time', needs: 'new-run' }, 'series');
  assert(s === 'digest', `placed a series trend at ${s}`);
});

await test('a trend over a climatology comes off the disk, free', () => {
  const s = sourceFor({ op: 'trend', over: 'time', needs: 'digest' }, 'climatology');
  assert(s === 'series', `placed a climatology trend at ${s}`);
});

await test('a spatial question about an area-reduced climatology needs a new run', () => {
  /* runClimatology refuses a per-cell map outright (lib/runner.mjs:243), so a
     climatology has one number per day for the whole box and no space in it. */
  const s = sourceFor({ op: 'max', over: 'space', needs: 'digest' }, 'climatology');
  assert(s === 'new-run', `found space in a climatology: ${s}`);
});

await test('an extreme over a grid is free, at native resolution', () => {
  assert(sourceFor({ op: 'max', over: 'space' }, 'grid') === 'digest');
  assert(sourceFor({ op: 'min', over: 'space' }, 'grid') === 'digest');
});

await test('a named place always needs a run, because the box comes from the geocoder', () => {
  /* data/places.json holds 252 country bounding boxes and 34,144 cities -- no
     states and no polygons. A real outline comes from lib/geocode.mjs and is
     applied by polygonMask in reduce.mjs, which means reading, not reslicing a
     digest. */
  const s = sourceFor({ op: 'mean', over: 'space', scope: { place: 'Iowa' } }, 'grid');
  assert(s === 'new-run', `resolved a place without reading: ${s}`);
});

await test('a sub-box of a grid is answered coarsely rather than re-read', () => {
  const s = sourceFor({ op: 'mean', over: 'space',
    scope: { bbox: [-95, 41, -93, 43] } }, 'grid');
  assert(s === 'digest', `re-read a box already in hand: ${s}`);
});

await test('describe never needs anything', () => {
  for (const kind of ['grid', 'series', 'climatology'])
    assert(sourceFor({ op: 'describe', over: 'none' }, kind) === 'digest',
      `describe on ${kind} wanted more than it has`);
});

await test('a percentile over a climatology is a free re-cut off the disk', () => {
  /* The entire reason series-store exists: re-cutting 95th to 99th must not
     re-read 20 GB. */
  const s = sourceFor({ op: 'percentile', over: 'time', needs: 'new-run' }, 'climatology');
  assert(s === 'series', `charged for a re-cut: ${s}`);
});

await test('a map of the same grid statistic re-shows its digest', () => {
  const intent = { op: 'mean', over: 'space', viz: 'map' };
  assert(sourceFor(intent, 'grid', 'TMP', 'mean') === 'digest');
  assert(vizFor(intent, 'digest', 'grid') === 'map');
});
await test('a map of a different grid statistic needs a per-cell read', () => {
  const intent = { op: 'max', over: 'space', viz: 'map' };
  assert(sourceFor(intent, 'grid', 'TMP', 'mean') === 'new-run');
  assert(vizFor(intent, 'new-run', 'grid') === 'map');
});
await test('a map of a newly named place does not reuse the old grid', () => {
  const intent = { op: 'mean', over: 'space', viz: 'map', scope: { place: 'Iowa' } };
  assert(sourceFor(intent, 'grid', 'TMP', 'mean') === 'new-run');
});

await test('a per-cell answer keeps the map the model asked for', () => {
  const v = vizFor({ op: 'max', over: 'space', viz: 'map', limit: 10 }, 'digest', 'grid');
  assert(v === 'map', `chose ${v}`);
});

await test('a map of a series needs a per-cell read', () => {
  const intent = { op: 'mean', over: 'time', viz: 'map' };
  assert(sourceFor(intent, 'series') === 'new-run');
  assert(vizFor(intent, 'new-run', 'series') === 'map');
});

await test('a map of a value offers a wider Paris box when the grid has fewer than nine cells', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond('show me that on a map', parisMapDigest, parisMapQuery, {
    intentOverride: { op: 'mean', over: 'space', viz: 'table', needs: 'digest', why: 'show the value by cell' },
    skipReview: true,
  });
  assert(r.outcome === 'too-few-cells', JSON.stringify(r));
  assert(r.cells > 0 && r.cells < 9, `cells ${r.cells}`);
  assert(r.cells === 1 && /Only 1 grid cell covers that area/.test(r.reason), r.reason);
  assert(r.offer?.source === 'era5' && r.offer?.reduce?.over?.join() === 'time',
    JSON.stringify(r.offer));
  assert(r.offer.bbox[2] - r.offer.bbox[0] >= 1, JSON.stringify(r.offer.bbox));
});

await test('the widened box keeps a place label and display outline but reads the whole box', async () => {
  const { widerMapQuery, mapCells } = await import('../lib/map-cells.mjs');
  const geometry = { type: 'Polygon', coordinates: [[
    [2.30, 48.84], [2.32, 48.84], [2.32, 48.86], [2.30, 48.86], [2.30, 48.84]]] };
  const original = { ...parisMapQuery, region: 'Paris', geometry };
  const wider = widerMapQuery(original);
  assert(wider.region === 'a 1° box around Paris', wider.region);
  assert(wider.outline && JSON.stringify(wider.outline) === JSON.stringify(geometry),
    'city outline was dropped');
  assert(!wider.geometry && mapCells(wider) >= 9 && mapCells(wider) > mapCells(original),
    JSON.stringify(wider));
  const { validateQuery } = await import('../lib/planner.mjs');
  const checked = await validateQuery(wider);
  assert(checked.ok && checked.query.outline && checked.query.region === wider.region,
    JSON.stringify(checked));
});

await test('a four-cell follow-up map uses a plural verb', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const query = { ...parisMapQuery, bbox: [2.1, 48.7, 2.6, 49.2] };
  const r = await respond('show me that on a map',
    { ...parisMapDigest, bbox: query.bbox }, query,
    { intentOverride: { op: 'mean', over: 'space', viz: 'table', needs: 'digest', why: 'map' },
      skipReview: true });
  assert(r.outcome === 'too-few-cells' && r.cells === 4, JSON.stringify(r));
  assert(/Only 4 grid cells cover that area/.test(r.reason), r.reason);
});

await test('a value in Texas becomes a costed per-cell map', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const query = { ...parisMapQuery, bbox: [-106.6, 25.8, -93.5, 36.5] };
  const digest = { ...parisMapDigest, bbox: query.bbox };
  const r = await respond('map it', digest, query, {
    intentOverride: { op: 'mean', over: 'space', viz: 'table', needs: 'digest', why: 'one mean' },
    skipReview: true,
  });
  assert(r.outcome === 'proposed' && r.viz === 'map', JSON.stringify(r));
  assert(r.query?.reduce?.over?.join() === 'time', JSON.stringify(r.query));
});
await test('a London follow-up map read keeps overlap cells; an existing grid map stays unchanged', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const bbox = [-0.5103751, 51.2867601, 0.3340155, 51.6918741];
  const query = { ...parisMapQuery, region: 'London', bbox, geometry: londonGeometry };
  const digest = { ...parisMapDigest, bbox };
  const options = { intentOverride: { op: 'mean', over: 'space', viz: 'table',
    needs: 'digest', why: 'map' }, skipReview: true };
  const fresh = await respond('show that on a map', digest, query, options);
  assert(fresh.outcome === 'proposed' && fresh.query.cover === 'overlap', JSON.stringify(fresh));
  assert(fresh.query.askedBbox?.[0] === bbox[0] && fresh.query.bbox[0] === bbox[0] - 0.125,
    JSON.stringify(fresh.query));
  const held = await respond('show that on a map', { ...digest, kind: 'grid',
    grid: { values: [1], shape: [1, 1] } }, { ...query, reduce: { op: 'mean', over: ['time'] } }, options);
  assert(held.outcome === 'answered' && held.reuseMap && !held.query?.cover, JSON.stringify(held));
});
await test('a whole-area follow-up from an overlap map restores the asked box', async () => {
  const { queryFor } = await import('../lib/followup.mjs');
  const askedBbox = [-0.5, 51.3, 0.3, 51.7];
  const q = queryFor({ op: 'mean', viz: 'number' }, { variable: 'TMP' }, {
    ...parisMapQuery, bbox: [-0.625, 51.175, 0.425, 51.825],
    askedBbox, geometry: londonGeometry, cover: 'overlap' });
  assert(JSON.stringify(q.bbox) === JSON.stringify(askedBbox) &&
    !q.cover && !q.askedBbox, JSON.stringify(q));
});
await test('a map follow-up scoped to a new box does not reuse the old overlap box', async () => {
  const { queryFor } = await import('../lib/followup.mjs');
  const bbox = [2.2, 48.8, 2.5, 49];
  const q = queryFor({ op: 'mean', viz: 'map', scope: { bbox } },
    { variable: 'TMP' }, { ...parisMapQuery, bbox: [-0.625, 51.175, 0.425, 51.825],
      askedBbox: [-0.5, 51.3, 0.3, 51.7], cover: 'overlap' });
  assert(JSON.stringify(q.bbox) === JSON.stringify(bbox) && !q.askedBbox && !q.cover,
    JSON.stringify(q));
});
await test('only map proposals are marked autoRunIfFree', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const query = { ...parisMapQuery, bbox: [-106.6, 25.8, -93.5, 36.5] };
  const digest = { ...parisMapDigest, bbox: query.bbox };
  const map = await respond('show it on a map', digest, query, {
    intentOverride: { op: 'mean', over: 'space', viz: 'table', needs: 'digest', why: 'map' },
    skipReview: true });
  const other = await respond('show the wind gust', tempsDigest, phoenixTemps, {
    intentOverride: { ...measureIntent('GUST', 'max'), needs: 'new-run' }, skipReview: true });
  assert(map.outcome === 'proposed' && map.viz === 'map' && map.autoRunIfFree === true, JSON.stringify(map));
  assert(other.outcome === 'proposed' && other.viz !== 'map' && other.autoRunIfFree === undefined,
    JSON.stringify(other));
});
await test('map it keeps the statistic of the value already on screen', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const query = { ...parisMapQuery, bbox: [-106.6, 25.8, -93.5, 36.5],
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] } };
  const r = await respond('map it', { ...parisMapDigest, bbox: query.bbox }, query, {
    intentOverride: { op: 'mean', over: 'space', viz: 'table', needs: 'digest', why: 'map it' },
    skipReview: true,
  });
  assert(r.outcome === 'proposed' && r.query?.reduce?.op === 'max', JSON.stringify(r));
});

await test('a series change map fits a trend over its whole window', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const query = { ...phoenixQuery, time: { start: '2015-06-01', end: '2020-08-31' },
    months: [6, 7, 8], resample: { every: 'day', op: 'mean' },
    stages: [{ id: 'old-series' }],
    windows: [{ label: '2015', start: '2015-06-01', end: '2015-08-31' }] };
  const r = await respond('map how it changed', phoenixDigest, query, {
    intentOverride: { op: 'mean', over: 'time', viz: 'table', needs: 'digest', why: 'change' },
    skipReview: true,
  });
  assert(r.outcome === 'proposed' && r.viz === 'map', JSON.stringify(r));
  assert(r.query?.reduce?.op === 'trend' && !r.query.windows && !r.query.stages,
    JSON.stringify(r.query));
  assert(r.query.reduce.over.join() === 'time' && !r.query.resample,
    JSON.stringify(r.query));
  assert(r.query.months.join() === '6,7,8', JSON.stringify(r.query.months));
  assert(r.query.time.start === query.time.start && r.query.time.end === query.time.end,
    JSON.stringify(r.query.time));
});

await test('an area trend still uses daily resampling', async () => {
  const { queryFor } = await import('../lib/followup.mjs');
  const q = queryFor({ op: 'trend', over: 'time', viz: 'bars' }, phoenixDigest,
    { ...phoenixQuery, months: [6, 7, 8] });
  assert(q.reduce.over.join() === 'time,lat,lon' &&
    q.resample?.every === 'day' && q.resample.op === 'mean', JSON.stringify(q));
});

await test('a climatology map asks for a month and drops daily resampling', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const query = { ...parisMapQuery, bbox: [-106.6, 25.8, -93.5, 36.5],
    resample: { every: 'day', op: 'max' }, group: { by: 'monthday', op: 'percentile', q: 95 },
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] } };
  const digest = { ...parisMapDigest, kind: 'climatology', bbox: query.bbox };
  const intent = { op: 'percentile', q: 95, over: 'time', viz: 'map', needs: 'digest', why: 'map the month' };
  const missing = await respond('map it', digest, query, { intentOverride: intent, skipReview: true });
  assert(missing.outcome === 'refused' && /which month/i.test(missing.reason), JSON.stringify(missing));
  const july = await respond('map July', digest, query, { intentOverride: intent, skipReview: true });
  assert(july.outcome === 'proposed', JSON.stringify(july));
  assert(july.query?.months?.join() === '7' && july.query?.reduce?.op === 'percentile' &&
    !july.query.resample && !july.query.group && !july.query.stages,
    JSON.stringify(july.query));
});

await test('where I live stays a scalar follow-up', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const r = await respond('rain where I live', parisMapDigest, parisMapQuery, {
    intentOverride: { op: 'mean', over: 'none', viz: 'table', needs: 'digest', why: 'the area mean' },
    skipReview: true,
  });
  assert(r.outcome !== 'too-few-cells' && r.viz !== 'map', JSON.stringify(r));
});
await test('an event map uses saved cell days and a recut changes counts', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const { saveCellDays, profileKey } = await import('../lib/events.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const old = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-followup-event-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const query = { ...parisMapQuery, bbox: [-112.2, 33.4, -111.9, 33.6] };
    const part = { measure: 'GUST', daily: 'max', source: 'hrrr', query };
    saveCellDays(profileKey(query, 'GUST', 'max'), { cells: 2, shape: [1, 2],
      lats: [33.5], lons: [-112.1, -112],
      days: ['2021-07-01', '2021-07-02', '2021-07-03'].map(Date.parse),
      cellDays: Float32Array.from([20, 0, 20, 0, 0, 0]) });
    const event = { parts: [{ measure: 'GUST', daily: 'max', above: 17 }],
      where: { kind: 'any' }, unit: 'day' };
    const digest = { ...parisMapDigest, kind: 'event', event, eventParts: [part] };
    const intentOverride = { op: 'count', over: 'time', viz: 'map',
      needs: 'digest', why: 'map storm days' };
    const first = await respond('map the storm days', digest, query,
      { intentOverride, skipReview: true });
    assert(first.outcome === 'answered' && first.source === 'event-cells' &&
      String(first.grid?.values) === '2,0', JSON.stringify(first));
    const recut = await respond('map the storm days', { ...digest,
      event: { ...event, parts: [{ ...event.parts[0], above: 21 }] } }, query,
      { intentOverride, skipReview: true });
    assert(recut.outcome === 'answered' && String(recut.grid?.values) === '0,0',
      JSON.stringify(recut));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = old;
  }
});

await test('where is it highest on an event map names the top cells', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const { saveCellDays, profileKey } = await import('../lib/events.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const old = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-followup-event-top-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const query = { ...parisMapQuery, bbox: [-112.2, 33.4, -111.9, 33.6] };
    const part = { measure: 'GUST', daily: 'max', source: 'hrrr', query };
    saveCellDays(profileKey(query, 'GUST', 'max'), { cells: 3, shape: [1, 3],
      lats: [33.5], lons: [-112.1, -112, -111.9],
      days: ['2021-07-01', '2021-07-02', '2021-07-03'].map(Date.parse),
      cellDays: Float32Array.from([20, 0, 20, 0, 0, 0, 20, 0, 0]) });
    const event = { parts: [{ measure: 'GUST', daily: 'max', above: 17 }],
      where: { kind: 'any' }, unit: 'day' };
    const digest = { ...parisMapDigest, kind: 'event', event, eventParts: [part] };
    const r = await respond('where is it highest?', digest, query,
      { intentOverride: { op: 'max', over: 'space', viz: 'map', needs: 'digest',
        why: 'highest cell' }, skipReview: true });
    assert(r.outcome === 'answered' && String(r.grid?.values) === '2,0,1', JSON.stringify(r));
    assert(/\b2 event days\b/.test(r.narration) && r.narration.includes('33.500°N, 112.100°W'),
      r.narration);
    assert(r.cells?.[0]?.value === 2 && r.cells.length === 1, JSON.stringify(r.cells));
    const low = await respond('where is it lowest?', digest, query,
      { intentOverride: { op: 'min', over: 'space', viz: 'map', needs: 'digest',
        why: 'lowest cell' }, skipReview: true });
    assert(/\b0 event days\b/.test(low.narration) && low.narration.includes('112.000°W'), low.narration);
    const plain = await respond('map the storm days', digest, query,
      { intentOverride: { op: 'count', over: 'time', viz: 'map', needs: 'digest',
        why: 'map' }, skipReview: true });
    assert(!plain.cells && /^Event days per cell/.test(plain.narration), plain.narration);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = old;
  }
});

await test('an event map without saved cells is a costed event read', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const event = { parts: [{ measure: 'GUST', daily: 'max', above: 17 }],
    where: { kind: 'any' }, unit: 'day' };
  const part = { measure: 'GUST', daily: 'max', source: 'hrrr', query: parisMapQuery };
  const r = await respond('map the storm days', { ...parisMapDigest, kind: 'event',
    event, eventParts: [part] }, parisMapQuery,
  { intentOverride: { op: 'count', over: 'time', viz: 'map',
    needs: 'digest', why: 'map storm days' }, skipReview: true });
  assert(r.outcome === 'proposed' && r.kind === 'event' && r.map === true &&
    r.parts?.[0]?.query?.event === true, JSON.stringify(r));
});

await test('a saved monthly grid answers difference, trend and named month maps for free', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const { makeMonthly, foldMonthly, monthlyKey, saveMonthly, loadMonthly } =
    await import('../lib/monthly-store.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const old = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-followup-monthly-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const query = { ...parisMapQuery, bbox: [-106.6, 25.8, -93.5, 36.5],
      time: { start: '2000-01-01', end: '2019-12-31' },
      reduce: { op: 'mean', over: ['time'] } };
    /* Every January of both decades: the store can only compare the 2000s
       with the 2010s when it holds every year of both (2026-11-01). */
    const store = makeMonthly([1, 2], 1);
    for (let y = 2000; y <= 2019; y++)
      (y < 2010 ? [10, 20] : [16, 17]).forEach((v, c) => foldMonthly(store, y * 100 + 1, c, v));
    saveMonthly(monthlyKey(query), query, store, [30], [-100, -99], 'K');
    assert(loadMonthly(monthlyKey(query))?.months.size === 20, 'monthly file did not load');
    const digest = { ...parisMapDigest, kind: 'grid', bbox: query.bbox,
      window: query.time, variable: 'TMP' };
    const intentOverride = { op: 'mean', over: 'time', viz: 'map',
      needs: 'new-run', why: 'show change' };
    const difference = await respond('difference between 2000s and 2010s on a map',
      digest, query, { intentOverride, skipReview: true });
    assert(difference.outcome === 'answered' && difference.source === 'monthly-store' &&
      String(difference.grid?.values) === '6,-3', `difference ${JSON.stringify(difference)}`);
    const trend = await respond('map how it changed', digest, query,
      { intentOverride, skipReview: true });
    assert(trend.outcome === 'answered' && trend.grid?.units === 'K/year' &&
      trend.grid.values[0] > 0 && trend.grid.values[1] < 0, `trend ${JSON.stringify(trend)}`);
    const month = await respond('map January mean', digest, query,
      { intentOverride, skipReview: true });
    assert(month.outcome === 'answered' && String(month.grid?.values) === '13,18.5',
      `month ${JSON.stringify(month)}`);
    /* The 1990s are not in the store: a change the store cannot answer is a
       costed read, never the map already on the page relabelled. */
    const missing = await respond('difference between 1990s and 2010s on a map',
      digest, query, { intentOverride, skipReview: true });
    assert(missing.outcome === 'proposed' && !missing.reuseMap, `missing ${JSON.stringify(missing)}`);
    assert(missing.query.time.start === '1990-01-01' && missing.query.time.end === '2019-12-31'
      && String(missing.query.reduce.over) === 'time' && /no cost/.test(missing.why),
      `the read of both periods: ${JSON.stringify(missing.query?.time)} ${missing.why}`);
    const percentile = await respond('map the 95th percentile', digest, query,
      { intentOverride: { ...intentOverride, op: 'percentile', q: 95 }, skipReview: true });
    assert(percentile.outcome === 'proposed' && percentile.source !== 'monthly-store',
      JSON.stringify(percentile));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = old;
  }
});

await test('a seasonal answer is the annual curve', () => {
  const v = vizFor({ op: 'mean', over: 'time', viz: 'bars', scope: { months: 'all' } },
    'series', 'climatology');
  assert(v === 'curve', `chose ${v}`);
});

/* ── drafting ─────────────────────────────────────────────────────────────
   The model is injected, as everywhere else in this codebase, so the suite
   never waits on the lab service. */

const { intentPrompt, draftIntent, draftEvent, eventDraftPrompt, EVENT_DRAFT_SCHEMA } =
  await import('../lib/followup.mjs');

const gridDigest = {
  key: 'abc0000000000000', kind: 'grid', variable: 'APCP', units: 'mm',
  window: { start: '2020-01-01', end: '2020-12-31' }, bbox: [-96, 40, -90, 44],
  shape: [40, 60],
  summary: { count: 2400, min: 0.1, max: 41.2, mean: 3.4 },
  quantiles: { p5: 0.4, p50: 3.1, p95: 9.8 },
  topN: [{ lat: 43.1, lon: -91.2, value: 41.2 }],
  bottomN: [{ lat: 40.2, lon: -95.8, value: 0.1 }],
  coarse: { shape: [8, 8], lats: [], lons: [], values: [], degreesPerCell: 0.5 },
  coverage: { finite: 2400, total: 2400, gaps: [], fileGaps: [] },
  series: null,
};

const saying = (obj) => async () => obj;

await test('intent keeps the short compound flag and no event section', () => {
  const fields = Object.keys(INTENT_SCHEMA.properties).sort().join(',');
  assert(fields === 'against,by,compound,limit,measure,needs,op,over,q,rank,scope,viz,why',
    fields);
  assert(INTENT_SCHEMA.properties.compound.type === 'boolean', 'compound is not boolean');
  const p = intentPrompt('Were those storms?', gridDigest);
  assert(p.includes('compound true when') &&
    p.includes('one-part heatwave or frost') && !/^  event\s/m.test(p),
    'intent prompt still asks for the event rule');
});

await test('a non-boolean compound flag is rejected', async () => {
  const r = await draftIntent('Was it a storm?', gridDigest, [], {
    rounds: 1, inferImpl: saying({ ...stormIntent, compound: 'yes' }),
  });
  assert(!r.ok && /compound.*boolean/.test(r.error), JSON.stringify(r));
});

await test('event grammar uses strings rather than free numbers', () => {
  const types = [];
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    if (value.type) types.push(value.type);
    for (const child of Object.values(value)) walk(child);
  };
  walk(EVENT_DRAFT_SCHEMA);
  assert(!types.includes('number'), JSON.stringify(types));
  assert(EVENT_DRAFT_SCHEMA.properties.parts.minItems === 1 &&
    EVENT_DRAFT_SCHEMA.properties.parts.maxItems === 3, 'wrong part count');
  assert(EVENT_DRAFT_SCHEMA.properties.minDays.type === 'string', 'minDays must be a string');
});

await test('event prompt puts physical scope first and gives exact JSON', () => {
  const prompt = eventDraftPrompt('Was it a heatwave?', gridDigest);
  assert(prompt.indexOf('Physical scale') < prompt.indexOf('Rule fields'), prompt);
  assert(prompt.includes('monsoon') && prompt.includes('sharePercent') &&
    prompt.includes('"minDays": "3"') && prompt.includes('Reply with only that JSON object.'), prompt);
  for (const name of ['storm', 'dust storm', 'heatwave', 'dry heat', 'humid heat',
    'tropical night', 'frost', 'cold snap', 'heavy rain', 'fire weather', 'fog'])
    assert(prompt.includes(name), `missing ${name}`);
});

await test('negative threshold and minDays string convert from a fenced reply', async () => {
  const draft = { ...stormDraft, parts: [{ measure: 'TMP', daily: 'min', below: '-2.5' }],
    minDays: '3', where: { kind: 'share', sharePercent: '20' } };
  const r = await draftEvent('Was there frost?', gridDigest, {
    inferImpl: async () => `Here is the rule:\n\`\`\`json\n${JSON.stringify(draft)}\n\`\`\`` });
  assert(r.ok && r.event.parts[0].below === -2.5 && r.event.minDays === 3, JSON.stringify(r));
});

await test('event drafting uses the fast model and a four minute deadline', async () => {
  let seen;
  const r = await draftEvent('Was it a storm?', gridDigest, {
    inferImpl: async (_prompt, opts) => { seen = opts; return stormDraft; },
  });
  assert(r.ok && seen.model === FAST_MODEL &&
    seen.timeoutMs === 240000, JSON.stringify(seen));
});

await test('event grammar rejections are re-asked with their complaint', async () => {
  let calls = 0;
  const r = await draftEvent('Was it a storm?', gridDigest, {
    inferImpl: async (prompt) => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('bad JSON'),
        { validation: ['parts must contain exactly two measurements'] });
      assert(prompt.includes('exactly two measurements'), 'missing complaint');
      return stormDraft;
    },
  });
  assert(r.ok && calls === 2, JSON.stringify(r));
});

await test('the prompt states the units and the coarse resolution it has', () => {
  const p = intentPrompt("where's it wettest?", gridDigest, []);
  assert(p.includes('mm'), 'the prompt hid the unit');
  assert(p.includes('0.5'), 'the prompt hid the coarse resolution');
  assert(p.includes('grid'), 'the prompt hid what kind of result this is');
});

await test('the prompt warns that this result has no time axis', () => {
  /* Cheaper to tell the model than to reject its answer twice. The table still
     overrides it either way. */
  const p = intentPrompt('is it rising?', gridDigest, []);
  assert(/no time axis|time (was )?(already )?collapsed|one value per cell/i.test(p),
    'the prompt did not say the time axis is gone');
});

await test('prior turns enter the prompt as questions and intents', () => {
  const p = intentPrompt('now just Iowa', gridDigest,
    [{ question: "where's it wettest?", intent: { op: 'max', over: 'space', viz: 'map' } }]);
  assert(p.includes("where's it wettest?"), 'the earlier question is missing');
  assert(p.includes('max'), 'the earlier intent is missing');
});

await test('a conforming draft is accepted in one round', async () => {
  const r = await draftIntent("where's it wettest?", gridDigest, [], {
    inferImpl: saying({ op: 'max', over: 'space', rank: 'desc', limit: 5,
      viz: 'map', needs: 'digest', why: 'one value per cell, ranked' }),
  });
  assert(r.ok, `refused: ${r.error}`);
  assert(r.intent.op === 'max', `op ${r.intent.op}`);
  assert(r.rounds === 1, `took ${r.rounds} rounds`);
});

await test('a draft missing only viz takes it from the question\'s words', async () => {
  /* Live, 2026-12-09: "show that trend on a map" after a Phoenix temperature
     series. The model left viz out on both rounds and the person was told
     '"viz" is required and was missing'. The question already says map. */
  const missing = { op: 'trend', over: 'space', needs: 'digest', why: 'trend per cell' };
  let seen = 0;
  const thrown = await draftIntent('show that trend on a map', gridDigest, [], {
    inferImpl: async () => { seen++;
      throw Object.assign(new Error('"viz" is required and was missing'),
        { validation: ['"viz" is required and was missing'], draft: { ...missing } }); },
  });
  assert(thrown.ok && thrown.intent.viz === 'map' && seen === 1, JSON.stringify(thrown));
  const plain = await draftIntent('show that trend on a map', gridDigest, [], {
    inferImpl: saying({ ...missing }) });
  assert(plain.ok && plain.intent.viz === 'map', JSON.stringify(plain));
  const chart = await draftIntent('plot it per year', gridDigest, [], {
    inferImpl: saying({ ...missing, over: 'time' }) });
  assert(chart.ok && chart.intent.viz === 'curve', JSON.stringify(chart));
  /* No shape word: still a complaint, never a guess. */
  const vague = await draftIntent('what about it?', gridDigest, [], {
    inferImpl: saying({ ...missing }) });
  assert(!vague.ok && /viz/.test(vague.error), JSON.stringify(vague));
});

await test('a malformed draft is retried with the complaints fed back', async () => {
  let seen = 0;
  const r = await draftIntent('q', gridDigest, [], {
    inferImpl: async (prompt) => {
      seen++;
      if (seen === 1) return { op: 'nonsense', over: 'sideways', viz: 'map',
        needs: 'digest', why: 'x' };
      /* Round two must be told what was wrong with round one, or the retry is
         just a second blind guess. */
      assert(prompt.includes('nonsense'), 'the retry did not carry the rejection');
      return { op: 'max', over: 'space', viz: 'map', needs: 'digest', why: 'x' };
    },
  });
  assert(r.ok, `refused: ${r.error}`);
  assert(seen === 2, `called the model ${seen} times`);
  assert(r.rounds === 2, `reported ${r.rounds} rounds`);
});

await test('a draft rejected by infer ITSELF is retried, not mistaken for an outage',
  async () => {
  /* The case a stub returning a plain object cannot reach. infer() enforces the
     schema after the fact and THROWS on a bad draft, attaching `.validation`
     (lib/infer.mjs:295). A catch that treats every throw as a dead service
     would refuse on round one and never feed the complaints back -- the retry
     budget would exist on paper only. lib/planner.mjs:1285 is the pattern. */
  let seen = 0;
  const r = await draftIntent('q', gridDigest, [], {
    inferImpl: async (prompt) => {
      seen++;
      if (seen === 1) throw Object.assign(new Error('"op" must be one of max, min'),
        { validation: ['"op" must be one of max, min, got "nonsense"'] });
      assert(prompt.includes('must be one of'), 'the retry did not carry the rejection');
      return { op: 'max', over: 'space', viz: 'map', needs: 'digest', why: 'x' };
    },
  });
  assert(r.ok, `refused a recoverable draft: ${r.error}`);
  assert(seen === 2, `called the model ${seen} times`);
});

await test('two bad drafts are a refusal, not a third attempt', async () => {
  let seen = 0;
  const r = await draftIntent('q', gridDigest, [], {
    inferImpl: async () => { seen++; return { op: 'nope', over: 'nope', viz: 'nope',
      needs: 'nope', why: 'x' }; },
  });
  assert(!r.ok, 'accepted two malformed drafts');
  assert(seen === 2, `called the model ${seen} times`);
  assert(/op/.test(r.error), `error did not name the field: ${r.error}`);
  assert(r.unavailable !== true, 'reported a malformed draft as an outage');
});

await test('a model that never answers is a refusal, never a hang', async () => {
  const r = await draftIntent('q', gridDigest, [], {
    inferImpl: async () => { throw new Error('infer service: still queued after 120s'); },
  });
  assert(!r.ok, 'a dead service produced an intent');
  assert(/queued/.test(r.error), `error was ${r.error}`);
  /* The two need opposite advice -- one is retried unchanged, the other is
     rewritten -- so a caller must not have to match on message text to tell
     them apart. Same reasoning as planner.mjs:1286. */
  assert(r.unavailable === true, 'an outage was reported as a bad draft');
});

await test('the fast model drafts intent', async () => {
  let model = null;
  await draftIntent('q', gridDigest, [], {
    inferImpl: async (_p, o) => { model = o?.model; return { op: 'max', over: 'space',
      viz: 'map', needs: 'digest', why: 'x' }; },
  });
  assert(model === FAST_MODEL, `asked ${model}`);
});

/* ── computing and narrating ───────────────────────────────────────────── */

const { answerFrom, queryFor, respond } = await import('../lib/followup.mjs');

await test('ranked cells come out with their coordinates and the native label', () => {
  const d = { ...gridDigest, topN: [
    { lat: 43.1, lon: -91.2, value: 41.2 },
    { lat: 42.9, lon: -91.0, value: 39.8 },
    { lat: 42.4, lon: -90.6, value: 37.1 }] };
  const a = answerFrom({ op: 'max', over: 'space', rank: 'desc', limit: 2 }, d, 'digest');
  assert(a.numbers.cells.length === 2, `${a.numbers.cells.length} cells`);
  assert(a.numbers.cells[0].value === 41.2, `top ${a.numbers.cells[0].value}`);
  /* Exact, from topN, at the grid's own resolution. It must not claim the
     coarse resolution. */
  assert(a.resolution === 'native', `resolution ${a.resolution}`);
});

await test('a coarse answer says it is coarse, in degrees', () => {
  const d = { ...gridDigest, coarse: { shape: [2, 2], lats: [41, 43], lons: [-95, -91],
    values: [1, 2, 3, 4], degreesPerCell: 0.5 } };
  const a = answerFrom({ op: 'mean', over: 'space',
    scope: { bbox: [-96, 40, -92, 42] } }, d, 'digest');
  assert(a.resolution === 'coarse', `resolution ${a.resolution}`);
  assert(a.numbers.degreesPerCell === 0.5, `degrees ${a.numbers.degreesPerCell}`);
  assert(a.caveats.some((c) => /0\.5/.test(c)),
    `no caveat named the resolution: ${a.caveats.join('; ')}`);
});

await test('a trend over labelled periods is a slope per year, not per period', () => {
  const d = { ...gridDigest, kind: 'series', coarse: null, series: [
    { label: '2000', value: 10, start: '2000-01-01', end: '2000-12-31' },
    { label: '2010', value: 20, start: '2010-01-01', end: '2010-12-31' },
    { label: '2020', value: 30, start: '2020-01-01', end: '2020-12-31' }] };
  const a = answerFrom({ op: 'trend', over: 'time' }, d, 'digest');
  /* Ten units per decade is one per year. Reported per period it would read as
     10, which is the same arithmetic error the /year unit suffix in
     reduce.mjs:545 exists to prevent. */
  assert(Math.abs(a.numbers.perYear - 1) < 0.05, `slope ${a.numbers.perYear}`);
  assert(/\/year$/.test(a.numbers.units), `units ${a.numbers.units}`);
});

await test('a trend needs at least two periods and refuses one', () => {
  const d = { ...gridDigest, kind: 'series', coarse: null,
    series: [{ label: '2020', value: 10, start: '2020-01-01', end: '2020-12-31' }] };
  const a = answerFrom({ op: 'trend', over: 'time' }, d, 'digest');
  assert(a.numbers.perYear === null, `fitted a line to one point: ${a.numbers.perYear}`);
  assert(a.caveats.length > 0, 'fitted one point without saying so');
});

await test('a null unit stays absent from the numbers', () => {
  const a = answerFrom({ op: 'max', over: 'space', limit: 1 },
    { ...gridDigest, units: null }, 'digest');
  assert(a.numbers.units === null, `invented ${a.numbers.units}`);
});

await test('a new-run intent produces a query, and never runs it', async () => {
  const base = { source: 'aorc', variable: 'APCP', bbox: [-96, 40, -90, 44],
    time: { start: '2020-01-01', end: '2020-12-31' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const q = queryFor({ op: 'trend', over: 'time', viz: 'map' }, gridDigest, base);
  assert(q.reduce.op === 'trend', `op ${q.reduce.op}`);
  /* Per cell: time reduced away, lat and lon kept. */
  assert(q.reduce.over.includes('time'), 'a per-cell trend must reduce over time');
  assert(!q.reduce.over.includes('lat'), 'a per-cell trend must keep lat');
  assert(q.source === 'aorc', `lost the pinned source: ${q.source}`);
});

await test('the whole turn refuses out-of-scope without spending a question', async () => {
  const r = await respond('why did that happen?', gridDigest, {}, {
    inferImpl: saying({ op: 'describe', over: 'none', viz: 'none', needs: 'digest',
      why: 'the question asks for a cause, which this data cannot support' }),
  });
  assert(r.outcome === 'refused', `outcome ${r.outcome}`);
});

await test('the whole turn proposes rather than reads, when data is missing', async () => {
  const base = { source: 'aorc', variable: 'APCP', bbox: [-96, 40, -90, 44],
    time: { start: '2020-01-01', end: '2020-12-31' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const r = await respond('is it rising, per cell?', gridDigest, base, {
    inferImpl: saying({ op: 'trend', over: 'time', viz: 'map', needs: 'digest',
      why: 'fit a slope per cell' }),
  });
  assert(r.outcome === 'proposed', `outcome ${r.outcome}`);
  assert(r.query && r.query.reduce.op === 'trend', 'no runnable query came back');
  /* Nothing is described before it is computed, and nothing is computed before
     the person agrees to pay for it. */
  assert(r.narration === undefined, `described an answer that does not exist: ${r.narration}`);
});

await test('the whole turn answers from the digest and reports the viz it settled on', async () => {
  const r = await respond("where's it wettest?", gridDigest, {}, {
    inferImpl: saying({ op: 'max', over: 'space', rank: 'desc', limit: 5,
      viz: 'map', needs: 'digest', why: 'rank the cells' }),
  });
  assert(r.outcome === 'answered', `outcome ${r.outcome}`);
  assert(r.viz === 'map', `viz ${r.viz}`);
  assert(r.narration.length > 0, 'no narration');
  assert(r.answer.numbers.cells.length === 1, 'the fixture has one topN cell');
});

/* ── the override is asymmetric ─────────────────────────────────────────────
   Found by running the feature, not by reading it. Asked "show me the biggest
   trend" about a time-collapsed grid, the live strong model reasoned correctly
   -- "the time axis is collapsed into a single monthly total, so it cannot show
   trends over time; a new run with time-series data is required" -- and set
   needs: 'new-run'. It expressed that as op 'describe', which sourceFor
   short-circuited to 'digest', so the turn ANSWERED with summary statistics
   that had nothing to do with the question, and charged a question for it.

   The rule the table was missing: a model may escalate and may not
   de-escalate. It must never claim data is cheaper to reach than it is, which
   is what the trend-over-a-grid case protects. But when it says a question
   needs more than the shape suggests, it knows something about the question
   that the shape does not, and that is worth honouring. */

await test('a describe paired with new-run is the one claim the table honours', () => {
  /* describe requests no computation, so this pairing is not a cost claim -- it
     is "I have no op for this question here", which is the one thing the table
     cannot work out, because it sees the intent and never the question. */
  const s1 = sourceFor({ op: 'describe', over: 'none', needs: 'new-run' }, 'grid');
  assert(s1 === 'new-run', `swallowed the one signal that matters: ${s1}`);
});

await test('a new-run claim over a real op is still ignored, in both directions', () => {
  /* The narrowness is deliberate. Honouring every escalation would introduce
     the opposite bug to the one this fixed: a model claiming a mean over a grid
     it already has needs a new run would spend bytes for nothing. */
  const s = sourceFor({ op: 'mean', over: 'space', needs: 'new-run' }, 'grid');
  assert(s === 'digest', `paid to re-read a grid already in hand: ${s}`);
});

await test('a model may NOT de-escalate a question the data cannot answer', () => {
  /* The original case, and it must keep working: this is the whole reason the
     table has the last word. */
  const s = sourceFor({ op: 'trend', over: 'time', needs: 'digest' }, 'grid');
  assert(s === 'new-run', `honoured a false cheap claim: ${s}`);
});

await test('describe still needs nothing when the model does not ask for more', () => {
  assert(sourceFor({ op: 'describe', over: 'none', needs: 'digest' }, 'grid') === 'digest');
  assert(sourceFor({ op: 'describe', over: 'none' }, 'grid') === 'digest');
});

await test('a describe that only means "not here" refuses, naming the gap', async () => {
  /* The intent the live model actually returned for "show me the biggest trend"
     before the prompt was split. `describe` carries no op, so there is nothing
     honest to run: inferring `trend` from the words in the question would be
     the model's job done by a regex, which is the one thing this codebase does
     not do. A refusal that repeats the model's own reasoning is the truthful
     answer, and it costs the person nothing. */
  const r = await respond('show me the biggest trend', gridDigest,
    { source: 'aorc', variable: 'APCP', bbox: [-96, 40, -90, 44],
      time: { start: '2020-06-01', end: '2020-06-30' },
      reduce: { op: 'mean', over: ['time'] } }, {
    inferImpl: saying({ op: 'describe', over: 'none', rank: 'desc', limit: 1,
      viz: 'none', needs: 'new-run',
      why: 'the time axis is collapsed, so a new run with a time series is required' }),
  });
  assert(r.outcome === 'refused', `outcome ${r.outcome}`);
  assert(/time axis/.test(r.reason), `reason lost the model's own words: ${r.reason}`);
  /* Specifically NOT a proposal built on the base query's op: that would offer
     to spend bytes computing a mean nobody asked for. */
  assert(!r.query, 'offered to run something the person did not ask for');
});

await test('the flagship question, asked the way the fixed prompt elicits, proposes a trend',
  async () => {
  const r = await respond('show me the biggest trend', gridDigest,
    { source: 'aorc', variable: 'APCP', bbox: [-96, 40, -90, 44],
      time: { start: '2020-06-01', end: '2020-06-30' },
      reduce: { op: 'mean', over: ['time'] } }, {
    inferImpl: saying({ op: 'trend', over: 'time', rank: 'desc', limit: 5,
      viz: 'map', needs: 'new-run',
      why: 'this grid has no time axis, so the slope has to be read per cell' }),
  });
  assert(r.outcome === 'proposed', `outcome ${r.outcome}`);
  assert(r.query.reduce.op === 'trend', `proposed op ${r.query.reduce.op}`);
  assert(!r.query.resample, 'a per-cell trend must fit raw values without daily grids');
  /* Per cell: time reduced away, lat and lon kept, because viz survived as a
     map for five ranked cells. */
  assert(r.query.reduce.over.includes('time') && !r.query.reduce.over.includes('lat'),
    `reduce.over ${r.query.reduce.over}`);
  assert(r.query.source === 'aorc', 'a follow-up must not re-choose the archive');
});

await test('the prompt separates "needs another run" from "not about this data"', () => {
  const p = intentPrompt('show me the biggest trend', gridDigest, []);
  /* The bug was one instruction covering both, so a question needing a second
     read came back as `describe` and got answered from the summary. */
  assert(/needs? a new run|new-run/i.test(p), 'the prompt never mentions escalating');
  assert(/cause|forecast|attribut/i.test(p), 'the prompt lost the out-of-scope case');
  const iDescribe = p.indexOf('describe');
  assert(iDescribe > 0, 'describe is not explained at all');
});

/* ── the seasonal curve, and the question that got answered wrongly ─────────
   A real wrong answer, kept as a fixture. Asked

     "Find the steepest positive change in the day-of-year 95th-percentile
      temperature curve. What is the slope, and on what date/month does it
      occur?"

   against an 11-year ERA5 climatology over Paris, the feature replied
   "+0.098, fitted over 5,844 points" and the narration added "this occurs on a
   date that corresponds to 5844 points". Four things were wrong at once:

     * `trend` over a climatology fits one line across the whole record. The
       question asked for the steepest step between adjacent days of the
       year -- a different quantity entirely.
     * it fitted 5,844 days beginning 2005-01-01, while the card on screen
       showed 2010-01-01 to 2020-12-31, which is 4,018 days. seriesKey excludes
       the window by design, so the store had another run's days in it.
     * the question asked for a date and the answer carried none, so the small
       narration model turned a point count into one.
     * the model had said needs 'new-run' with correct reasoning, and the table
       de-escalated it.

   The fix is an op that computes what was asked, a window clip, and a refusal
   when a "when" question comes back without a date. */

const climDigest = {
  key: 'b27fca8de73f06e8', kind: 'climatology', variable: '2m_temperature',
  units: null,
  window: { start: '2010-01-01', end: '2020-12-31' },
  bbox: [2.224122, 48.8155755, 2.4697602, 48.902156],
  shape: null, coarse: null, topN: [], bottomN: [], series: null,
  summary: { count: 5, min: 270, max: 300, mean: 284 },
  quantiles: null,
  /* Five days, hand-built so every expectation is checkable: the jump from
     0103 to 0104 is +8, the largest positive step. */
  curve: {
    keys: ['0101', '0102', '0103', '0104', '0105'],
    values: [270, 272, 271, 279, 280],
    counts: [11, 11, 11, 11, 11],
  },
  coverage: { finite: 5, total: 5, gaps: [], fileGaps: [] },
};

await test('the steepest step on the curve comes back with the date it falls on', () => {
  const a = answerFrom({ op: 'curveSlope', over: 'time', rank: 'desc', limit: 1 },
    climDigest, 'digest');
  const s = a.numbers.steepest;
  assert(Array.isArray(s) && s.length === 1, `steepest ${JSON.stringify(s)}`);
  /* 271 -> 279 between 0103 and 0104. */
  assert(Math.abs(s[0].change - 8) < 1e-9, `change ${s[0].change}`);
  assert(s[0].to === '0104', `to key ${s[0].to}`);
  /* The thing the wrong answer could not produce: a date a person can read. */
  assert(/Jan/i.test(s[0].date), `date label ${s[0].date}`);
  assert(s[0].month === 'January', `month ${s[0].month}`);
});

await test('the steepest step is ranked, and asc finds the steepest fall', () => {
  const top = answerFrom({ op: 'curveSlope', over: 'time', rank: 'desc', limit: 3 },
    climDigest, 'digest').numbers.steepest;
  assert(top.length === 3, `${top.length} ranked`);
  assert(top[0].change >= top[1].change && top[1].change >= top[2].change,
    `not ranked: ${top.map((x) => x.change)}`);
  const down = answerFrom({ op: 'curveSlope', over: 'time', rank: 'asc', limit: 1 },
    climDigest, 'digest').numbers.steepest;
  /* 272 -> 271 is the only fall in the fixture. */
  assert(Math.abs(down[0].change + 1) < 1e-9, `steepest fall ${down[0].change}`);
});

await test('a step across a hole in the curve is not a step', () => {
  /* Two keys either side of a missing day are two days apart, and differencing
     them as though they were adjacent would report a two-day change as a
     one-day one. */
  const holed = { ...climDigest, curve: {
    keys: ['0101', '0102', '0103'], values: [270, null, 290], counts: [11, 0, 11] } };
  const a = answerFrom({ op: 'curveSlope', over: 'time', rank: 'desc', limit: 5 },
    holed, 'digest');
  assert(a.numbers.steepest.length === 0, `invented ${a.numbers.steepest.length} steps`);
  assert(a.caveats.length > 0, 'skipped every step without saying so');
});

await test('a step resting on too few years is skipped and named', () => {
  const thin = { ...climDigest, curve: {
    keys: ['0101', '0102', '0103'], values: [270, 271, 295], counts: [11, 11, 2] } };
  const a = answerFrom({ op: 'curveSlope', over: 'time', rank: 'desc', limit: 5 },
    thin, 'digest');
  /* The +24 step into a key resting on two years is noise, not a season. */
  assert(a.numbers.steepest.every((s) => s.change < 20),
    `a thin step was ranked: ${JSON.stringify(a.numbers.steepest)}`);
  assert(a.caveats.some((c) => /fewer than|thin|years/i.test(c)),
    `no caveat about thin keys: ${a.caveats.join('; ')}`);
});

await test('a unitless curve reports a unitless change rather than inventing one', () => {
  /* ERA5 2m_temperature came back with units null in the real case, which is
     why the wrong answer read "+0.098" with no dimension at all. */
  const a = answerFrom({ op: 'curveSlope', over: 'time', limit: 1 }, climDigest, 'digest');
  assert(a.numbers.units === null, `invented ${a.numbers.units}`);
});

await test('curveSlope is served from the digest for a climatology and refused elsewhere', () => {
  assert(sourceFor({ op: 'curveSlope', over: 'time' }, 'climatology') === 'digest');
  /* A grid has no day-of-year curve and a comparison has one number per period. */
  assert(sourceFor({ op: 'curveSlope', over: 'time' }, 'grid') === 'new-run');
  assert(sourceFor({ op: 'curveSlope', over: 'time' }, 'series') === 'new-run');
});

await test('a curve question draws the annual curve', () => {
  assert(vizFor({ op: 'curveSlope', over: 'time', viz: 'table' }, 'digest', 'climatology')
    === 'curve');
});

/* ── the window clip ─────────────────────────────────────────────────────── */

await test('a record trend is fitted only over the window the card shows', () => {
  /* The store holds days outside the window, because seriesKey deliberately
     excludes the window so two halves of one question extend one series. That
     is right for reading and wrong for answering: the answer must match the
     card. */
  const day = 86400000;
  const buckets = new Map();
  const start = Date.parse('2005-01-01T00:00:00Z');
  for (let i = 0; i < 6000; i++) buckets.set(start + i * day, 270 + i * 0.001);
  const a = answerFrom({ op: 'trend', over: 'time' }, climDigest, 'series',
    { loadImpl: () => ({ buckets }) });
  const want = Math.round(
    (Date.parse('2020-12-31T00:00:00Z') - Date.parse('2010-01-01T00:00:00Z')) / day) + 1;
  assert(a.numbers.points === want,
    `fitted ${a.numbers.points} points, the window holds ${want}`);
  assert(a.numbers.window && a.numbers.window.start === '2010-01-01',
    `the answer did not state its window: ${JSON.stringify(a.numbers.window)}`);
});

await test('days held outside the window are reported, not silently dropped', () => {
  const day = 86400000;
  const buckets = new Map();
  const start = Date.parse('2005-01-01T00:00:00Z');
  for (let i = 0; i < 6000; i++) buckets.set(start + i * day, 270 + i * 0.001);
  const a = answerFrom({ op: 'trend', over: 'time' }, climDigest, 'series',
    { loadImpl: () => ({ buckets }) });
  assert(a.caveats.some((c) => /outside/i.test(c)),
    `no caveat about the extra days: ${a.caveats.join('; ')}`);
});

await test('a window holding too few days refuses to fit rather than fitting anyway', () => {
  const buckets = new Map([[Date.parse('2010-06-01T00:00:00Z'), 280]]);
  const a = answerFrom({ op: 'trend', over: 'time' }, climDigest, 'series',
    { loadImpl: () => ({ buckets }) });
  assert(a.numbers.perYear === null, `fitted one point: ${a.numbers.perYear}`);
  assert(a.caveats.length > 0, 'fitted one point silently');
});

/* ── the shape check ─────────────────────────────────────────────────────── */

await test('a question asking WHEN is refused when the op returns no date', async () => {
  /* The exact failure from the HAR. `trend` answers a slope and no date; the
     question demanded both. Refusing is the only honest reply, and it is what
     stops a narration model filling the hole -- which is what happened: it
     wrote "this occurs on a date that corresponds to 5844 points".

     A regex on the question is acceptable HERE, where it was not acceptable for
     choosing an op, because the asymmetry is safe: a false positive is a
     refusal and a false negative is merely no guard. It never fabricates. */
  const day = 86400000;
  const buckets = new Map();
  for (let i = 0; i < 4100; i++)
    buckets.set(Date.parse('2010-01-01T00:00:00Z') + i * day, 270 + i * 0.001);
  const r = await respond(
    'Find the steepest positive change in the day-of-year 95th-percentile ' +
    'temperature curve. What is the slope, and on what date does it occur?',
    climDigest, {}, {
      inferImpl: saying({ op: 'trend', over: 'time', rank: 'desc', limit: 1,
        viz: 'table', needs: 'series', why: 'fit a slope over the daily series' }),
      loadImpl: () => ({ buckets }),
    });
  assert(r.outcome === 'refused', `outcome ${r.outcome}`);
  assert(/date|when|month/i.test(r.reason), `reason ${r.reason}`);
});

await test('the same question answered by curveSlope is allowed through', () => {
  return respond(
    'What is the steepest positive change and on what date does it occur?',
    climDigest, {}, {
      inferImpl: saying({ op: 'curveSlope', over: 'time', rank: 'desc', limit: 1,
        viz: 'curve', needs: 'digest', why: 'difference adjacent days of the year' }),
    }).then((r) => {
      assert(r.outcome === 'answered', `outcome ${r.outcome}`);
      assert(r.answer.numbers.steepest[0].date, 'no date in an answer that promised one');
    });
});

await test('an op whose computation loses its own declared field is caught', async () => {
  /* Drift insurance, separate from the question check above: if `trend` ever
     stops returning `perYear`, the turn must refuse rather than hand a
     narration model an object with nothing in it. */
  const r = await respond('what is the trend', climDigest, {}, {
    inferImpl: saying({ op: 'trend', over: 'time', viz: 'bars', needs: 'series',
      why: 'x' }),
    loadImpl: () => null,
    answerImpl: () => ({ numbers: { units: null }, resolution: 'native', caveats: [] }),
  });
  assert(r.outcome === 'refused', `outcome ${r.outcome}`);
  assert(/perYear|incomplete|shape/i.test(r.reason), `reason ${r.reason}`);
});

await test('the prompt tells the model which op answers a "when" question', () => {
  const p = intentPrompt('when does it rise fastest?', climDigest, []);
  assert(p.includes('curveSlope'), 'the prompt never offers curveSlope');
  /* The distinction has to be stated, not implied: the model reached for
     `trend` because it was the only word on offer, and it was not wrong to. */
  assert(/trend[\s\S]{0,400}curveSlope|curveSlope[\s\S]{0,400}trend/.test(p),
    'the prompt does not contrast the two ops');
  assert(/NO date|no date/.test(p), 'the prompt does not say trend has no date');
  assert(p.includes('MMDD'), 'the prompt does not describe the curve keys');
});

await test('a climatology with no curve does not describe one', () => {
  /* `curveSlope` stays in the op enum -- every op is always listed -- but the
     paragraph explaining the curve must not appear when there is no curve, or
     the model is being told about data it has not been given. */
  const p = intentPrompt('when does it rise fastest?',
    { ...climDigest, curve: { keys: [], values: [], counts: [] } }, []);
  assert(!/day-of-year curve of \d+ calendar keys/.test(p),
    'described a curve that is not there');
  assert(!p.includes('MMDD'), 'described curve keys that do not exist');
  /* And with a curve, it must. */
  const withCurve = intentPrompt('when does it rise fastest?', climDigest, []);
  assert(/day-of-year curve of \d+ calendar keys/.test(withCurve),
    'failed to describe a curve that is there');
});

await test('the prompt states which statistic the curve already is', () => {
  /* qwen proposed a paid re-run to "compute the requested percentile" over a
     curve that was already the 95th percentile. It had no way to know. */
  const withStat = { ...climDigest, curve: { ...climDigest.curve,
    stat: { op: 'percentile', q: 95, by: 'monthday', label: '95th percentile per calendar date' } } };
  const p = intentPrompt('steepest rise and when?', withStat, []);
  assert(/95th percentile/.test(p), 'the prompt hides what the curve is');
  assert(/does not need recomputing/.test(p),
    'the prompt does not say the statistic is already applied');
});

await test('an undeclared statistic is called undeclared, not assumed', () => {
  const p = intentPrompt('steepest rise and when?',
    { ...climDigest, curve: { ...climDigest.curve, stat: null } }, []);
  assert(/not declared/.test(p), 'the prompt assumed a statistic');
  assert(!/does not need recomputing/.test(p),
    'claimed a statistic was applied when none is declared');
});

/* ── the sentence, built rather than generated ──────────────────────────────
   Two independent qwen3.6:27b calls, 40-90 seconds each, produced this sentence
   byte for byte identically:

     "The steepest positive change in the day-of-year 95th-percentile
      temperature curve occurs on 29 April. The slope of this change is 0.75 K
      per day. This result is based on data spanning 11 years."

   Every value in it is a field. A 27B reasoning model was interpolating four
   numbers, at the cost of doubling a question's wall clock and keeping a
   fabrication surface open -- the small model that held this job before had
   turned an observation count into a date. A bigger model makes that rarer; a
   builder makes it impossible. */

const { describeAnswer } = await import('../lib/followup.mjs');

await test('a curve answer names the change, the unit, the dates and the years', () => {
  const a = answerFrom({ op: 'curveSlope', over: 'time', rank: 'desc', limit: 1 },
    { ...climDigest, units: 'K' }, 'digest');
  const t = describeAnswer({ op: 'curveSlope', rank: 'desc' }, a, { ...climDigest, units: 'K' });
  assert(/\+8/.test(t), `no change in: ${t}`);
  assert(/K per day/.test(t), `no per-day unit in: ${t}`);
  assert(/4 January/.test(t), `no date in: ${t}`);
  assert(/11 years/.test(t), `no year count in: ${t}`);
});

await test('a curve answer asked for a fall says fall, not rise', () => {
  const d = { ...climDigest, units: 'K' };
  const a = answerFrom({ op: 'curveSlope', over: 'time', rank: 'asc', limit: 1 }, d, 'digest');
  const t = describeAnswer({ op: 'curveSlope', rank: 'asc' }, a, d);
  assert(/fall|drop|decrease/i.test(t), `an asc rank read as a rise: ${t}`);
  assert(!/steepest rise/i.test(t), `called a fall a rise: ${t}`);
});

await test('a unitless answer carries no unit at all rather than a bare number with one', () => {
  const a = answerFrom({ op: 'curveSlope', over: 'time', limit: 1 }, climDigest, 'digest');
  const t = describeAnswer({ op: 'curveSlope', rank: 'desc' }, a, climDigest);
  assert(!/K|kelvin|degree|mm/i.test(t), `invented a unit: ${t}`);
  assert(/per day/i.test(t), `lost the per-day sense: ${t}`);
});

await test('a trend answer states the window it was fitted over', () => {
  const t = describeAnswer({ op: 'trend' },
    { numbers: { perYear: 0.312, units: 'K/year', points: 4018,
        window: { start: '2010-01-01', end: '2020-12-31' } },
      resolution: 'native', caveats: [] },
    { ...climDigest, units: 'K' });
  assert(/\+0\.312/.test(t), `no slope: ${t}`);
  assert(/K\/year/.test(t), `no unit: ${t}`);
  assert(/4,018/.test(t), `no point count: ${t}`);
  /* The window is the whole reason the clip exists. A reader must be able to
     see which days the figure describes. */
  assert(/2010-01-01/.test(t) && /2020-12-31/.test(t), `no window: ${t}`);
});

await test('a trend that could not be fitted says so instead of reporting zero', () => {
  const t = describeAnswer({ op: 'trend' },
    { numbers: { perYear: null, units: null, points: 1 }, resolution: 'native',
      caveats: ['a trend needs at least two points and this has 1'] },
    climDigest);
  assert(/could not|no trend|not enough/i.test(t), `reported a non-fit as a fit: ${t}`);
  assert(/two points/.test(t), `dropped the caveat: ${t}`);
  assert(!/\b0\b/.test(t.replace(/2010|2020|\d{4}-\d{2}-\d{2}/g, '')),
    `a null slope read as zero: ${t}`);
});

await test('a ranked-cell answer names the place, not just the value', () => {
  const t = describeAnswer({ op: 'max', rank: 'desc' },
    { numbers: { cells: [{ lat: 43.1, lon: -91.2, value: 41.2 }], units: 'mm' },
      resolution: 'native', caveats: [] }, gridDigest);
  assert(/41\.2/.test(t), `no value: ${t}`);
  assert(/mm/.test(t), `no unit: ${t}`);
  /* A number without a coordinate is what the summary already said. */
  assert(/43\.1/.test(t) && /91\.2/.test(t), `no coordinate: ${t}`);
  assert(/N/.test(t) && /W/.test(t), `no hemisphere: ${t}`);
});

await test('a coarse answer says so, in degrees, without being asked', () => {
  const t = describeAnswer({ op: 'mean' },
    { numbers: { value: 3.2, units: 'mm', cells: 6, degreesPerCell: 0.5 },
      resolution: 'coarse',
      caveats: ['computed from a 0.5 degree downsample of the grid, not from its ' +
        'native cells, so this is a block average rather than a measurement at a point'] },
    gridDigest);
  assert(/0\.5/.test(t), `no resolution named: ${t}`);
  assert(/block average|downsample/i.test(t), `no coarseness stated: ${t}`);
});

await test('every caveat reaches the sentence', () => {
  const t = describeAnswer({ op: 'trend' },
    { numbers: { perYear: 1, units: null, points: 10 }, resolution: 'native',
      caveats: ['first thing', 'second thing', 'third thing'] }, climDigest);
  for (const c of ['first thing', 'second thing', 'third thing'])
    assert(t.includes(c), `lost caveat "${c}" from: ${t}`);
});

await test('the builder never writes a date when the answer holds none', () => {
  /* The failure that started this: a slope and a point count, a question asking
     "on what date", and a sentence that answered it anyway. A builder cannot. */
  const t = describeAnswer({ op: 'trend' },
    { numbers: { perYear: 0.098, units: null, points: 5844 }, resolution: 'native',
      caveats: [] }, climDigest);
  assert(!/January|February|March|April|May|June|July|August|September|October|November|December/.test(t),
    `invented a month: ${t}`);
  /* And the point count must read as a count. */
  assert(/5,844 (day|point|value|observation)/.test(t), `the count reads oddly: ${t}`);
});

await test('the builder is deterministic, which is the whole point', () => {
  const a = answerFrom({ op: 'curveSlope', over: 'time', limit: 2 },
    { ...climDigest, units: 'K' }, 'digest');
  const one = describeAnswer({ op: 'curveSlope', rank: 'desc' }, a, { ...climDigest, units: 'K' });
  const two = describeAnswer({ op: 'curveSlope', rank: 'desc' }, a, { ...climDigest, units: 'K' });
  assert(one === two, 'two calls produced two sentences');
  assert(one.length > 20, `suspiciously short: ${one}`);
});

await test('a whole turn now needs one model call, not two', async () => {
  let calls = 0;
  const r = await respond('where is it wettest?', gridDigest, {}, {
    inferImpl: async () => { calls++; return { op: 'max', over: 'space', rank: 'desc',
      limit: 3, viz: 'map', needs: 'digest', why: 'rank the cells' }; },
  });
  assert(r.outcome === 'answered', `outcome ${r.outcome}`);
  /* One: the intent. The sentence is built, not generated. */
  assert(calls === 1, `made ${calls} model calls`);
  assert(r.narration && r.narration.length > 0, 'no sentence was produced');
});

console.log('\n[a follow-up can ask for months]');

await test('the schema can express a monthly grouping at all', () => {
  /* Without this there is no legal way to say "a bar per month". Asked for
     one, a model could only emit op:mean over:time -- collapse the whole axis
     to a single number -- and that is what came back: "the mean is 288.23 K,
     over 4,018 values". Not a misread; the closest legal answer to a question
     the vocabulary could not hold. */
  assert(INTENT_SCHEMA.properties.by, 'INTENT_SCHEMA needs a `by` field');
  const e = INTENT_SCHEMA.properties.by.enum;
  assert(e.includes('month') && e.includes('monthday') && e.includes('none'),
    `by must offer month, monthday and none, got ${JSON.stringify(e)}`);
});

await test('a monthly grouping returns one value per calendar month', async () => {
  const { answerFrom } = await import('../lib/followup.mjs');
  /* Three Julys and three Januaries, so pooling is visible: every January day
     is 2, every July day is 20. A correct monthly mean is 2 and 20, not the
     11 a collapse over the whole axis would give. */
  const buckets = new Map();
  for (const y of [2018, 2019, 2020]) {
    for (const [m, v] of [[0, 2], [6, 20]]) {
      for (let d = 1; d <= 28; d++) buckets.set(Date.UTC(y, m, d), v);
    }
  }
  const digest = { kind: 'climatology', key: 'k', units: 'K',
    window: { start: '2018-01-01', end: '2020-12-31' } };
  const a = answerFrom({ op: 'mean', over: 'time', by: 'month' }, digest, 'series',
    { loadImpl: () => ({ buckets }) });
  const m = a.numbers.months;
  assert(Array.isArray(m), `expected a months array, got ${JSON.stringify(a.numbers)}`);
  assert(m.length === 2, `two months have data, got ${m.length}`);
  const jan = m.find((x) => x.month === 1), jul = m.find((x) => x.month === 7);
  assert(jan && jul, `expected months 1 and 7, got ${m.map((x) => x.month).join(',')}`);
  assert(jan.value === 2 && jul.value === 20,
    `January must pool to 2 and July to 20, got ${jan.value} and ${jul.value}`);
  assert(jan.count === 84 && jul.count === 84,
    `each pools 3 years x 28 days = 84, got ${jan.count} and ${jul.count}`);
  assert(a.numbers.units === 'K', 'the unit travels with the bars');
});

await test('a monthly grouping is drawn as bars, not collapsed to one figure', async () => {
  const { vizFor } = await import('../lib/followup.mjs');
  assert(vizFor({ op: 'mean', over: 'time', by: 'month', viz: 'bars' }, 'series', 'climatology')
    === 'bars', 'months are bars');
  /* And the model asking for the wrong picture does not override the shape:
     twelve numbers are not one number. */
  assert(vizFor({ op: 'mean', over: 'time', by: 'month', viz: 'none' }, 'series', 'climatology')
    === 'bars', 'a monthly answer is bars whatever the model asked for');
});

await test('the prompt tells the model that months are askable', async () => {
  const { intentPrompt } = await import('../lib/followup.mjs');
  const p = intentPrompt('bar chart of each month', { kind: 'climatology', units: 'K' });
  assert(/\bby\b/.test(p) && /month/i.test(p),
    'the prompt must name the `by` field and months, or the model cannot use it');
});

await test('a grouped answer satisfies the shape guard, which checks for bars not a scalar', async () => {
  /* The guard asks whether an answer contains what its op promised: RETURNS.mean
     is 'value'. A monthly answer has `months` and no `value`, so a correct
     twelve-bar result was refused with "the mean computation returned no value,
     so there is nothing here to report" -- the guard doing its job against a
     contract that had not been told about grouping. */
  const { respond } = await import('../lib/followup.mjs');
  const buckets = new Map();
  for (const y of [2018, 2019]) {
    for (const [m, v] of [[0, 2], [6, 20]]) {
      for (let d = 1; d <= 28; d++) buckets.set(Date.UTC(y, m, d), v);
    }
  }
  const digest = { kind: 'climatology', key: 'k', units: 'K',
    window: { start: '2018-01-01', end: '2019-12-31' } };
  const r = await respond('mean for each calendar month as a bar chart', digest, {}, {
    inferImpl: async () => ({ op: 'mean', over: 'time', by: 'month',
      viz: 'bars', needs: 'series', why: 'one mean per calendar month' }),
    loadImpl: () => ({ buckets }),
  });
  assert(r.outcome !== 'refused',
    `a grouped answer must not be refused: ${r.reason ?? ''}`);
  assert(r.viz === 'bars', `expected bars, got ${r.viz}`);
  assert(r.answer?.numbers?.months?.length === 2,
    `expected two months, got ${JSON.stringify(r.answer?.numbers)}`);
});

await test('20 saved Julys answer each year with count-weighted area values and no read', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const { makeMonthly, foldMonthly, saveMonthly, monthlyKey } =
    await import('../lib/monthly-store.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const old = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-followup-period-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  const query = { source: 'aorc', variable: 'TMP', bbox: phoenixQuery.bbox,
    time: { start: '2000-07-01', end: '2019-07-31' }, months: [7],
    reduce: { op: 'mean', over: ['time'] } };
  const digest = { kind: 'grid', key: 'saved-julys', variable: 'TMP',
    window: query.time, bbox: query.bbox, units: 'K' };
  const intentOverride = { op: 'mean', over: 'time', viz: 'table',
    needs: 'new-run', why: 'one mean for each year' };
  try {
    const store = makeMonthly([1, 3]);
    for (let y = 2000; y <= 2019; y++) {
      foldMonthly(store, y * 100 + 7, 0, 300 + y - 2000);
      foldMonthly(store, y * 100 + 7, 0, 302 + y - 2000);
      foldMonthly(store, y * 100 + 7, 1, 310 + y - 2000);
    }
    saveMonthly(monthlyKey(query), query, store, [33], [-112, -111, -110], 'K');
    const r = await respond('What was the average July temperature in Phoenix for each year from 2000 to 2019?',
      digest, query, { intentOverride, skipReview: true });
    assert(r.outcome === 'answered' && r.source === 'monthly-store' && r.viz === 'line',
      JSON.stringify(r));
    assert(r.series?.length === 20 && r.series[0].label === '2000' &&
      r.series[19].label === '2019', JSON.stringify(r.series));
    for (let i = 0; i < 20; i++)
      assert(Math.abs(r.series[i].value - (912 + 3 * i) / 3) < 1e-4 &&
        r.series[i].cells === 2, JSON.stringify(r.series[i]));
    assert(/saved monthly/i.test(r.narration) && /nothing.*read/i.test(r.narration), r.narration);
    /* The live model repeats the place on screen as scope.place (2026-11-01),
       which routed every such follow-up to a new read. The same place is the
       same place; another one still needs a read. */
    const named = { ...query, region: 'Phoenix, Maricopa County, Arizona, United States' };
    const same = await respond('What was the average July temperature in Phoenix for each year from 2000 to 2019?',
      digest, named, { intentOverride: { ...intentOverride, scope: { place: 'Phoenix' } }, skipReview: true });
    assert(same.outcome === 'answered' && same.source === 'monthly-store' && same.series?.length === 20,
      `the place on screen, named again: ${JSON.stringify(same).slice(0, 300)}`);
    const other = await respond('What was the average July temperature in Tucson for each year from 2000 to 2019?',
      digest, named, { intentOverride: { ...intentOverride, scope: { place: 'Tucson' } }, skipReview: true });
    assert(other.source !== 'monthly-store', `another place answered from Phoenix's store: ${other.source}`);
    const scalar = await respond('average July temperature in Phoenix', digest, query,
      { intentOverride, skipReview: true });
    assert(!scalar.series && scalar.outcome === 'proposed' && !scalar.query.windows,
      JSON.stringify(scalar));
    store.months.delete(200707);
    rmSync(join(dir, 'monthly', `${monthlyKey(query)}.mcs`));
    saveMonthly(monthlyKey(query), query, store, [33], [-112, -111, -110], 'K');
    const missing = await respond('What was the average July temperature in Phoenix for each year from 2000 to 2019?',
      digest, query, { intentOverride, skipReview: true });
    assert(missing.outcome === 'proposed' && missing.query.windows?.length === 20,
      JSON.stringify(missing));
    assert(String(missing.query.months) === '7' &&
      String(missing.query.reduce.over) === 'time,lat,lon', JSON.stringify(missing.query));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = old;
  }
});

await test('line chart wording uses a saved area series by year or by month', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const { makeMonthly, foldMonthly, saveMonthly, monthlyKey } =
    await import('../lib/monthly-store.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const old = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-followup-chart-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  const intentOverride = { op: 'describe', over: 'none', viz: 'table',
    needs: 'digest', why: 'show the result' };
  try {
    const query = { source: 'aorc', variable: 'TMP', bbox: phoenixQuery.bbox,
      region: 'Phoenix, Arizona', months: [7],
      time: { start: '2000-07-01', end: '2019-07-31' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
    const store = makeMonthly([1, 1]);
    for (let y = 2000; y <= 2019; y++) foldMonthly(store, y * 100 + 7, 0, y - 1700);
    saveMonthly(monthlyKey(query), query, store, null, null, 'K');
    const digest = { key: 'area-chart', kind: 'value', variable: 'TMP',
      window: query.time, bbox: query.bbox, units: 'K', place: query.region };
    const yearly = await respond('give me a line chart', digest, query,
      { intentOverride, skipReview: true });
    assert(yearly.outcome === 'answered' && yearly.source === 'monthly-store' &&
      yearly.viz === 'line' && yearly.series?.length === 20,
      JSON.stringify(yearly).slice(0, 500));
    const bareTrend = await respond('trend', digest, query,
      { intentOverride, skipReview: true });
    assert(bareTrend.outcome === 'answered' && bareTrend.source === 'monthly-store' &&
      bareTrend.series?.length === 20, JSON.stringify(bareTrend).slice(0, 500));
    const same = await respond('give me a line chart in Phoenix', digest, query,
      { intentOverride: { ...intentOverride, scope: { place: 'Phoenix' } }, skipReview: true });
    assert(same.outcome === 'answered' && same.series?.length === 20, JSON.stringify(same).slice(0, 500));

    const short = { ...query, months: null,
      time: { start: '2020-01-01', end: '2020-06-30' } };
    const shortStore = makeMonthly([1, 1]);
    for (let m = 1; m <= 6; m++) foldMonthly(shortStore, 202000 + m, 0, 10 + m);
    saveMonthly(monthlyKey(short), short, shortStore, null, null, 'K');
    const monthly = await respond('give me a line chart',
      { ...digest, window: short.time }, short, { intentOverride, skipReview: true });
    assert(monthly.outcome === 'answered' && monthly.source === 'monthly-store' &&
      monthly.viz === 'line' && monthly.series?.length === 6 &&
      monthly.series[0].label.includes('Jan'), JSON.stringify(monthly).slice(0, 500));

    const maximum = { ...query, reduce: { op: 'max', over: ['time', 'lat', 'lon'] } };
    const peaks = makeMonthly([1, 1]);
    for (let y = 2000; y <= 2019; y++) {
      foldMonthly(peaks, y * 100 + 7, 0, y - 1710);
      foldMonthly(peaks, y * 100 + 7, 0, y - 1690);
    }
    saveMonthly(monthlyKey(maximum), maximum, peaks, null, null, 'K');
    const maxLine = await respond('give me a line chart', digest, maximum,
      { intentOverride, skipReview: true });
    assert(maxLine.outcome === 'answered' && maxLine.series?.length === 20 &&
      maxLine.series[0].value === 310 && maxLine.series[19].value === 329,
      JSON.stringify(maxLine).slice(0, 500));

    const total = { ...query, reduce: { op: 'sum', over: ['time', 'lat', 'lon'] } };
    const cellsOnly = makeMonthly([1, 2]);
    for (let y = 2000; y <= 2019; y++) {
      foldMonthly(cellsOnly, y * 100 + 7, 0, 2);
      foldMonthly(cellsOnly, y * 100 + 7, 1, 4);
    }
    saveMonthly(monthlyKey({ ...total, reduce: { op: 'sum', over: ['time'] } }),
      total, cellsOnly, [33], [-112, -111], 'K');
    const noAreaSum = await respond('give me a line chart', digest, total,
      { intentOverride, skipReview: true });
    assert(noAreaSum.source !== 'monthly-store',
      'a cell store cannot recover the original area sum divisor');

    const fallback = { ...query, bbox: [-110, 33, -109, 34],
      time: { start: '2000-07-01', end: '2002-07-31' } };
    const incompleteArea = makeMonthly([1, 1]);
    foldMonthly(incompleteArea, 200007, 0, 300);
    saveMonthly(monthlyKey(fallback), fallback, incompleteArea, null, null, 'K');
    const completeCells = makeMonthly([1, 1]);
    for (let y = 2000; y <= 2002; y++) foldMonthly(completeCells, y * 100 + 7, 0, y - 1700);
    const cellFallback = { ...fallback, reduce: { op: 'mean', over: ['time'] } };
    saveMonthly(monthlyKey(cellFallback), cellFallback, completeCells, [33], [-110], 'K');
    const fromCells = await respond('give me a line chart',
      { ...digest, bbox: fallback.bbox, window: fallback.time }, fallback,
      { intentOverride, skipReview: true });
    assert(fromCells.outcome === 'answered' && fromCells.source === 'monthly-store' &&
      fromCells.series?.length === 3 && fromCells.series[2].value === 302,
      JSON.stringify(fromCells).slice(0, 500));

    const wrongTotal = await respond('give me a total line chart', digest, query,
      { intentOverride: { ...intentOverride, op: 'sum' }, skipReview: true });
    assert(wrongTotal.source !== 'monthly-store',
      'raw means from the area store cannot stand in for normalized area sums');
    const normalized = makeMonthly([1, 1]);
    for (let y = 2000; y <= 2019; y++) foldMonthly(normalized, y * 100 + 7, 0, (y - 1700) / 2);
    saveMonthly(monthlyKey(total), total, normalized, null, null, 'K');
    const meanFromSum = await respond('give me an average line chart', digest, total,
      { intentOverride: { ...intentOverride, op: 'mean' }, skipReview: true });
    assert(meanFromSum.source === 'monthly-store' && meanFromSum.series?.[0].value === 300,
      JSON.stringify(meanFromSum).slice(0, 500));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = old;
  }
});

await test('annual and monthly wording each produce separate area windows', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const query = { ...phoenixQuery, variable: 'TMP',
    time: { start: '2020-01-01', end: '2021-12-31' } };
  const digest = { ...phoenixDigest, kind: 'grid', variable: 'TMP', window: query.time };
  const intentOverride = { op: 'mean', over: 'time', viz: 'table',
    needs: 'new-run', why: 'one area mean per period' };
  const yearly = await respond('annual temperature in Phoenix', digest, query,
    { intentOverride, skipReview: true });
  assert(yearly.outcome === 'proposed' && yearly.viz === 'line' &&
    yearly.query.windows?.map((w) => w.label).join() === '2020,2021',
    JSON.stringify(yearly));
  const monthly = await respond('temperature each month in 2020', digest, query,
    { intentOverride, skipReview: true });
  assert(monthly.outcome === 'proposed' && monthly.query.windows?.length === 12 &&
    String(monthly.query.reduce.over) === 'time,lat,lon', JSON.stringify(monthly));
});

await test('a map requested for each year refuses the unavailable map series', async () => {
  const { respond } = await import('../lib/followup.mjs');
  const query = { ...phoenixQuery, variable: 'TMP',
    time: { start: '2020-01-01', end: '2021-12-31' } };
  const digest = { ...phoenixDigest, kind: 'grid', variable: 'TMP', window: query.time };
  const r = await respond('map average temperature for each year', digest, query,
    { intentOverride: { op: 'mean', over: 'time', viz: 'map',
      needs: 'new-run', why: 'one map for each year' }, skipReview: true });
  assert(r.outcome === 'refused' && /map for each period is not built/i.test(r.reason),
    JSON.stringify(r));
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed > 0 ? 1 : 0);
