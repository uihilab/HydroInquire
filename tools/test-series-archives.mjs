#!/usr/bin/env node
// tools/test-series-archives.mjs - which archives a period-by-period series may use.
//
// A series reads one archive at normal effort, so a change between bars is the
// weather and not the instrument. Extra hard, and a scientist who picked more
// than one archive, may switch where the first stops reaching: "Phoenix summers
// 1979-2024" is AORC to 2023 and has to be another archive for 2024, and the
// one-archive rule pinned AORC to all 46 summers, including the one it lacks.

import assert from 'node:assert/strict';
import { seriesArchives, planSegments, planSeries } from '../lib/stitch.mjs';
import { profileFor } from '../lib/effort.mjs';
import { verify, validateQuery } from '../lib/planner.mjs';
import { candidatesFor, SOURCE_FAMILIES } from '../lib/source-templates.mjs';

let passed = 0;
const phoenix = [-112.3240289, 33.2904827, -111.9255304, 33.9183794];
const query = { source: 'aorc', variable: 'TMP', level: '2 m above ground', bbox: phoenix,
  months: [6, 7, 8], time: { start: '2019-06-01', end: '2024-08-31' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };

assert.deepEqual(seriesArchives(query, profileFor('normal')), { stitch: false, families: null },
  'normal effort keeps one archive');
assert.deepEqual(seriesArchives(query, profileFor('extra-hard')), { stitch: true, families: null },
  'extra hard may switch, among every archive');
assert.deepEqual(seriesArchives({ ...query, families: ['aorc', 'nam'] }, profileFor('scientist-guided')),
  { stitch: true, families: ['aorc', 'nam'] }, 'a scientist who picked two archives may switch between them');
assert.deepEqual(seriesArchives({ ...query, families: ['aorc'] }, profileFor('scientist-guided')),
  { stitch: false, families: null }, 'one archive picked is one archive read');
passed += 4;

/* Each period then takes the best archive among those allowed that reaches it. */
const allowed = ['aorc', 'nam'].map((id) => SOURCE_FAMILIES.find((f) => f.id === id));
for (const [time, want] of [
  [{ start: '2023-06-01', end: '2023-12-31' }, 'aorc'],
  [{ start: '2024-01-01', end: '2024-08-31' }, 'nam'],
]) {
  const q = { ...query, time, candidates: candidatesFor({ ...query, time }, { families: ['aorc', 'nam'] }) };
  const plan = planSegments(q, { effort: 'scientist-guided', families: allowed });
  assert.deepEqual(plan.segments.map((s) => s.family), [want], `${time.start}: ${want}`);
  passed++;
}

/* The picked archives ride on the query from the plan to the run, through a
   re-costing, which rebuilds the query from scratch. */
{
  const draft = { source: 'aorc', variable: 'TMP', bbox: phoenix, op: 'mean', over: 'whole-area' };
  const hints = { years: [2019, 2024], months: [6, 7, 8], window: null, region: null, q: null };
  const r = await verify(draft, hints, { families: ['aorc', 'nam'], question: 'summer temperature, Phoenix, 2019-2024' });
  assert.equal(r.errors, undefined, r.errors?.join('; '));
  assert.deepEqual(r.query.families, ['aorc', 'nam'], 'verify carries the picks');
  const v = await validateQuery(r.query);
  assert.equal(v.ok, true, v.errors?.join('; '));
  assert.deepEqual(v.query.families, ['aorc', 'nam'], 'validateQuery keeps them');
  const one = await verify(draft, hints, { families: ['aorc'], question: 'summer temperature, Phoenix, 2019-2024' });
  assert.equal(one.query?.families, undefined, 'a single pick adds nothing');
  passed += 3;
}

/* The plan card previews what the run will read: per period, among the
   allowed archives, with neighbouring periods from one archive merged. It
   showed NAM for a scientist who had picked AORC and HRRR. */
{
  const series = { ...query, families: ['aorc', 'hrrr'],
    time: { start: '2022-06-01', end: '2024-08-31' },
    windows: [
      { label: '2022', start: '2022-06-01', end: '2022-12-31' },
      { label: '2023', start: '2023-01-01', end: '2023-12-31' },
      { label: '2024', start: '2024-01-01', end: '2024-08-31' }] };
  const p = planSeries(series, profileFor('scientist-guided'));
  assert.deepEqual(p.segments.map((s) => [s.family, s.time.start, s.time.end]),
    [['aorc', '2022-06-01', '2023-12-31'], ['hrrr', '2024-01-01', '2024-08-31']],
    JSON.stringify(p.segments.map((s) => [s.family, s.time])));
  assert.equal(planSeries({ ...series, families: undefined }, profileFor('normal')), null,
    'a series that cannot switch keeps the single-archive preview');
  passed += 2;
}

/* The label follows the archives the scientist picked, not the model's draft. */
{
  const draft = { source: 'era5', variable: 'TMP', bbox: phoenix, op: 'mean', over: 'whole-area' };
  const hints = { years: [2019, 2023], months: [6, 7, 8], window: null, region: null, q: null };
  const r = await verify(draft, hints, { families: ['aorc', 'hrrr'], question: 'summer temperature, Phoenix' });
  assert.equal(r.errors, undefined, r.errors?.join('; '));
  assert.ok(['aorc', 'hrrr'].includes(r.query.source), `labelled ${r.query.source}`);
  passed++;
}

/* A series reads one period at a time, so the file limit is a limit per
   period. "HRRR, Phoenix summers 2014-2023" was refused as 81,096 files --
   every day of ten years -- though each summer is 2,208 hourly files. */
{
  const draft = { source: 'hrrr', variable: 'TMP', bbox: phoenix, op: 'mean', over: 'whole-area', per: 'year' };
  const hints = { years: [2014, 2023], months: [6, 7, 8], window: null, region: null, q: null, cadence: 'year' };
  const r = await verify(draft, hints, { families: ['hrrr'], question: 'summer temperature in Phoenix each year 2014-2023' });
  assert.equal(r.errors, undefined, r.errors?.join('; '));
  assert.equal(r.query.windows.length, 10, 'one window per summer');
  assert.deepEqual(r.query.candidates.map((c) => c.family), ['hrrr']);
  passed++;
}

/* The file-limit note no longer calls a finer archive coarser, nor says one
   archive answers a window it only partly covers. */
{
  const draft = { source: 'aorc', variable: 'TMP', bbox: phoenix, op: 'mean', over: 'whole-area' };
  const hints = { years: [1979, 2024], months: [6, 7, 8], window: null, region: null, q: null };
  const r = await verify(draft, hints, { question: 'summer temperature, Phoenix, 1979-2024' });
  const note = r.notes.find((n) => /more files than I will read/.test(n)) ?? '';
  assert.match(note, /not used for all of it/, note);
  assert.doesNotMatch(note, /aorc is coarser|uses aorc instead/, note);
  passed++;
}

console.log(`${passed} series-archive cases passed`);
