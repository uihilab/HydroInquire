#!/usr/bin/env node
// A named season or month range must read exactly the dates it names.

import assert from 'node:assert/strict';
import { expandCadence, preParse, verify, narrowWindow } from '../lib/planner.mjs';

const draft = {
  source: 'era5', variable: 'TMP', bbox: [2.22, 48.81, 2.47, 48.90],
  op: 'mean', over: 'whole-area',
};

let passed = 0;
for (const [question, months] of [
  ['July to September', [7, 8, 9]],
  ['from June through August', [6, 7, 8]],
  ['November to February', [11, 12, 1, 2]],
  ['between July and September', [7, 8, 9]],
  ['July–September', [7, 8, 9]],
  ['November thru February', [11, 12, 1, 2]],
  ['July and September', [7, 9]],
  ['July, September', [7, 9]],
]) {
  assert.deepEqual(preParse(question).months, months, `${question}: months`);
  passed++;
}

const cases = [
  ['winter 2020–21', '2020-12-01', '2021-02-28', [12, 1, 2]],
  ['winter 2020—21', '2020-12-01', '2021-02-28', [12, 1, 2]],
  ['winter 2020-21', '2020-12-01', '2021-02-28', [12, 1, 2]],
  ['winter 2020/21', '2020-12-01', '2021-02-28', [12, 1, 2]],
  ['winter 2020–2021', '2020-12-01', '2021-02-28', [12, 1, 2]],
  ['from December 2020 to February 2021', '2020-12-01', '2021-02-28', null],
  ['winter 2021', '2020-12-01', '2021-02-28', [12, 1, 2]],
  ['winter 2023–24', '2023-12-01', '2024-02-29', [12, 1, 2]],
  ['summer 2019', '2019-06-01', '2019-08-31', [6, 7, 8]],
];

for (const [question, start, end, months] of cases) {
  const hints = preParse(question);
  const expected = { start, end };
  if (question.startsWith('winter') || question.startsWith('from'))
    assert.deepEqual(hints.window, expected, `${question}: parsed window`);
  assert.deepEqual(hints.months, months, `${question}: months`);
  const result = await verify(draft, hints, { families: ['era5'], question });
  assert.equal(result.errors, undefined, `${question}: ${result.errors?.join('; ')}`);
  assert.deepEqual(result.query.time, expected, `${question}: query.time`);
  assert.deepEqual(result.askedWindow, expected, `${question}: askedWindow`);
  passed++;
}

for (const [question, years] of [
  ['winters 2010–2020', [2010, 2020]],
  ['every winter from 2000 to 2020', [2000, 2020]],
]) {
  const hints = preParse(question);
  assert.deepEqual(hints.years, years, `${question}: years`);
  assert.deepEqual(hints.months, [12, 1, 2], `${question}: months`);
  assert.equal(hints.window, undefined, `${question}: no single window`);
  const result = await verify(draft, hints, { families: ['era5'], question });
  assert.equal(result.errors, undefined, `${question}: ${result.errors?.join('; ')}`);
  assert.deepEqual(result.query.time,
    { start: `${years[0]}-01-01`, end: `${years[1]}-12-31` },
    `${question}: query.time`);
  passed++;
}

/* A season word names a different quarter south of the equator: winter in
   Johannesburg is Jun–Aug, and the season that crosses the year is summer.
   An explicit code (djf, jja) names its months wherever it is asked. */
const south = { ...draft, bbox: [27.335, -26.546, 28.549, -25.601] };
for (const [question, start, end, months] of [
  ['winter 2021', '2021-06-01', '2021-08-31', [6, 7, 8]],
  ['summer 2020–21', '2020-12-01', '2021-02-28', [12, 1, 2]],
  ['summer 2021', '2020-12-01', '2021-02-28', [12, 1, 2]],
  ['spring 2019', '2019-09-01', '2019-11-30', [9, 10, 11]],
  ['autumn 2019', '2019-03-01', '2019-05-31', [3, 4, 5]],
  ['djf 2021', '2020-12-01', '2021-02-28', [12, 1, 2]],
  ['jja 2021', '2021-06-01', '2021-08-31', [6, 7, 8]],
]) {
  const result = await verify(south, preParse(question), { families: ['era5'], question });
  assert.equal(result.errors, undefined, `south ${question}: ${result.errors?.join('; ')}`);
  assert.deepEqual(result.query.time, { start, end }, `south ${question}: query.time`);
  assert.deepEqual(result.askedWindow, { start, end }, `south ${question}: askedWindow`);
  assert.deepEqual(result.query.months, months, `south ${question}: months`);
  passed++;
}
{
  const question = 'winters 2010–2020';
  const result = await verify(south, preParse(question), { families: ['era5'], question });
  assert.deepEqual(result.query.months, [6, 7, 8], `south ${question}: months`);
  assert.deepEqual(result.query.time, { start: '2010-06-01', end: '2020-08-31' },
    `south ${question}: query.time`);
  passed++;
}

/* A year in a per-year series is whole when it holds every month the question
   asks for. "Summers 1979–2024" starts in June 1979 and ends in August 2024,
   and both of those summers are complete; dropping them dropped the year the
   question was about. */
const now = new Date('2026-10-20T00:00:00Z');
const phoenix = { ...draft, bbox: [-112.2, 33.3, -111.9, 33.7] };
{
  const range = { start: '2021-06-01', end: '2023-08-31' };
  const summer = expandCadence(range, 'season', { months: [6, 7, 8] });
  assert.deepEqual(summer.windows.map((w) => w.label),
    ['JJA 2021', 'JJA 2022', 'JJA 2023'], 'each summer yields only summers');
  passed++;

  const everySeason = expandCadence(range, 'season');
  assert.deepEqual(everySeason.windows.map((w) => w.label),
    ['JJA 2021', 'SON 2021', 'DJF 2022', 'MAM 2022',
      'JJA 2022', 'SON 2022', 'DJF 2023', 'MAM 2023', 'JJA 2023'],
    'no months still gives every season');
  passed++;
}
{
  const julSep = expandCadence({ start: '2021-07-01', end: '2023-09-30' },
    'season', { months: [7, 8, 9] });
  assert.deepEqual(julSep.windows, [2021, 2022, 2023].map(y => ({
    label: `Jul–Sep ${y}`, start: `${y}-07-01`, end: `${y}-09-30`,
  })));
  passed++;

  const jja = expandCadence({ start: '2021-06-01', end: '2023-08-31' },
    'season', { months: [6, 7, 8] });
  assert.deepEqual(jja.windows.map(w => w.label), ['JJA 2021', 'JJA 2022', 'JJA 2023']);
  passed++;

  const novFeb = expandCadence({ start: '2020-11-01', end: '2023-02-28' },
    'season', { months: [11, 12, 1, 2] });
  assert.deepEqual(novFeb.windows, [2021, 2022, 2023].map(y => ({
    label: `Nov–Feb ${y}`, start: `${y - 1}-11-01`,
    end: `${y}-02-28`,
  })));
  passed++;
}
{
  const question = 'What was the highest wind gust in Phoenix each monsoon season (July to September) from 2021 to 2023?';
  const result = await verify({ ...phoenix, source: 'hrrr', variable: 'GUST', op: 'max', per: 'season' },
    preParse(question, { now }), { families: ['hrrr'], question, now });
  assert.equal(result.errors, undefined, `${question}: ${result.errors?.join('; ')}`);
  assert.deepEqual(result.query.time, { start: '2021-07-01', end: '2023-09-30' });
  assert.deepEqual(result.query.months, [7, 8, 9]);
  assert.deepEqual(result.query.windows, [2021, 2022, 2023].map(y => ({
    label: `Jul–Sep ${y}`, start: `${y}-07-01`, end: `${y}-09-30`,
  })));
  passed++;
}
const seriesOf = async (question) => {
  const result = await verify(phoenix, preParse(question, { now }),
    { families: ['era5'], question, now });
  assert.equal(result.errors, undefined, `${question}: ${result.errors?.join('; ')}`);
  return result;
};
{
  const question = 'What was the average u-wind in Phoenix each summer from 2021 to 2023?';
  const hints = preParse(question, { now });
  assert.deepEqual(hints.months, [6, 7, 8], `${question}: months`);
  const result = await verify({ ...phoenix, variable: 'UGRD', per: 'season' }, hints,
    { families: ['era5'], question, now });
  assert.equal(result.errors, undefined, `${question}: ${result.errors?.join('; ')}`);
  assert.deepEqual(result.query.windows.map((w) => w.label),
    ['JJA 2021', 'JJA 2022', 'JJA 2023'], `${question}: three summers`);
  passed++;
}
{
  const question = 'average summer temperature in Phoenix for each year from 1979 to 2024';
  const result = await seriesOf(question);
  const windows = result.query.windows;
  assert.equal(windows.length, 46, `${question}: one window per summer`);
  assert.deepEqual([windows[0].label, windows.at(-1).label], ['1979', '2024'], question);
  assert.deepEqual(result.query.months, [6, 7, 8], `${question}: months`);
  assert.deepEqual(result.query.time, { start: '1979-06-01', end: '2024-08-31' }, question);
  assert.ok(!result.notes.some((n) => /whole periods only/.test(n)), `${question}: nothing trimmed`);
  passed++;
}

/* A month named at one end of a range is where the window ends, not a filter
   to that month in every year, and the period it cuts is kept and labelled. */
for (const [question, window, first, last] of [
  ['average temperature in Phoenix each year from 2000 up to August 2026',
    { start: '2000-01-01', end: '2026-08-31' },
    { label: '2000', start: '2000-01-01', end: '2000-12-31' },
    { label: '2026 (Jan–Aug)', start: '2026-01-01', end: '2026-08-31' }],
  ['average temperature in Phoenix each year from January 2000 to August 2026',
    { start: '2000-01-01', end: '2026-08-31' },
    { label: '2000', start: '2000-01-01', end: '2000-12-31' },
    { label: '2026 (Jan–Aug)', start: '2026-01-01', end: '2026-08-31' }],
  ['average temperature in Phoenix each year from March 2000 to 2010',
    { start: '2000-03-01', end: '2010-12-31' },
    { label: '2000 (Mar–Dec)', start: '2000-03-01', end: '2000-12-31' },
    { label: '2010', start: '2010-01-01', end: '2010-12-31' }],
]) {
  const hints = preParse(question, { now });
  assert.deepEqual(hints.window, window, `${question}: parsed window`);
  assert.equal(hints.months, null, `${question}: not a month filter`);
  const result = await seriesOf(question);
  assert.deepEqual(result.query.windows[0], first, `${question}: first period`);
  assert.deepEqual(result.query.windows.at(-1), last, `${question}: last period`);
  assert.deepEqual(result.query.time, window, `${question}: query.time`);
  passed++;
}

/* A yearly period of an "each summer" series spans the whole calendar year
   (expandCadence keeps it whole so the label is the year). Read that way, the
   Zarr reader fetched all twelve months and kept three: summer 2019 over
   Phoenix was 122 chunks for an answer that needs 32. narrowWindow is what a
   period is read as. */
for (const [why, window, months, want] of [
  ['a whole year narrows to its summer',
    { label: '2019', start: '2019-01-01', end: '2019-12-31' }, [6, 7, 8],
    { label: '2019', start: '2019-06-01', end: '2019-08-31' }],
  ['a monsoon ends on the last of September',
    { label: '2021', start: '2021-01-01', end: '2021-12-31' }, [7, 8, 9],
    { label: '2021', start: '2021-07-01', end: '2021-09-30' }],
  ['a period that starts late keeps its own start',
    { label: '2018', start: '2018-06-15', end: '2018-12-31' }, [6, 7, 8],
    { label: '2018', start: '2018-06-15', end: '2018-08-31' }],
  ['a period that ends early keeps its own end',
    { label: '2023', start: '2023-01-01', end: '2023-07-20' }, [6, 7, 8],
    { label: '2023', start: '2023-06-01', end: '2023-07-20' }],
  ['February in a leap year ends on the 29th',
    { label: '2024', start: '2024-01-01', end: '2024-12-31' }, [1, 2],
    { label: '2024', start: '2024-01-01', end: '2024-02-29' }],
]) {
  assert.deepEqual(narrowWindow(window, months), want, why);
  passed++;
}
for (const [why, window, months] of [
  ['no months leaves the period alone', { label: '2019', start: '2019-01-01', end: '2019-12-31' }, null],
  ['a winter wraps the year and keeps it whole', { label: '2019', start: '2019-01-01', end: '2019-12-31' }, [12, 1, 2]],
  ['July and September are not one span', { label: '2019', start: '2019-01-01', end: '2019-12-31' }, [7, 9]],
  ['a period over two years is not narrowed', { label: '2019-20', start: '2019-01-01', end: '2020-12-31' }, [6, 7, 8]],
]) {
  assert.deepEqual(narrowWindow(window, months), window, why);
  passed++;
}
assert.equal(narrowWindow({ label: '2019', start: '2019-09-01', end: '2019-12-31' }, [6, 7, 8]), null,
  'a period holding none of the months reads nothing');
passed++;

/* A range of days is a window, not its last day. London q8 (2026-11-08):
   "during the July 2022 heatwave, 16–20 July" read 20 July alone. The ISO
   case is the one open since 2026-10-03 (a year collapsed to its first day). */
for (const [question, window] of [
  ['Daily maximum heat index in London during the July 2022 heatwave, 16–20 July',
    { start: '2022-07-16', end: '2022-07-20' }],
  ['heat index in London from 16 to 20 July 2022', { start: '2022-07-16', end: '2022-07-20' }],
  ['heat index in London July 16–20, 2022', { start: '2022-07-16', end: '2022-07-20' }],
  ['Average daily rainfall in Iowa from 2022-01-01 to 2022-12-31',
    { start: '2022-01-01', end: '2022-12-31' }],
]) {
  const hints = preParse(question, { now });
  assert.deepEqual(hints.window, window, `${question}: parsed window`);
  assert.equal(hints.day, undefined, `${question}: not a single day`);
  /* The draft names what the question asks: the planner now rejects a draft
     whose variable differs from the measurement the question names (D2). */
  const variable = /heat index/.test(question) ? 'HINDEX' : /rain/.test(question) ? 'APCP' : draft.variable;
  const result = await verify({ ...draft, variable }, hints, { families: ['era5'], question, now });
  assert.equal(result.errors, undefined, `${question}: ${result.errors?.join('; ')}`);
  assert.deepEqual(result.query.time, window, `${question}: query.time`);
  passed++;
}
/* Two full dates name the exact window even when the month or year changes.
   An impossible or backward pair must leave it unparsed. */
for (const [name, question, window, years] of [
  ['day_month_year_range_across_years', 'from 29 December 2023 to 3 January 2024',
    { start: '2023-12-29', end: '2024-01-03' }, [2023, 2024]],
  ['day_month_year_range_same_year', 'from 3 January 2024 to 9 January 2024',
    { start: '2024-01-03', end: '2024-01-09' }, [2024, 2024]],
  ['us_month_day_year_range', 'from December 29, 2023 to January 3, 2024',
    { start: '2023-12-29', end: '2024-01-03' }, [2023, 2024]],
  ['range_with_between_and', 'between 1 March 2021 and 15 March 2021',
    { start: '2021-03-01', end: '2021-03-15' }, [2021, 2021]],
  ['end_before_start_not_a_window', 'from 10 January 2024 to 3 January 2024',
    null, [2024, 2024]],
  ['impossible_date_not_a_window', 'from 31 February 2024 to 3 March 2024',
    null, [2024, 2024]],
  ['em_dash_range', 'from 1 March 2021 — 15 March 2021',
    { start: '2021-03-01', end: '2021-03-15' }, [2021, 2021]],
  ['ordinal_days_range', 'from 1st March 2021 to 15th March 2021',
    { start: '2021-03-01', end: '2021-03-15' }, [2021, 2021]],
  ['leap_day_2024_range', 'from 29 February 2024 to 1 March 2024',
    { start: '2024-02-29', end: '2024-03-01' }, [2024, 2024]],
  ['not_leap_1900_not_a_window', 'from 29 February 1900 to 3 March 1900',
    null, [1900, 1900]],
]) {
  const hints = preParse(question, { now });
  assert.deepEqual(hints.window ?? null, window, `${name}: window`);
  assert.deepEqual(hints.years, years, `${name}: years`);
  if (window) {
    const result = await verify(draft, hints, { families: ['era5'], question, now });
    assert.equal(result.errors, undefined, `${name}: ${result.errors?.join('; ')}`);
    assert.deepEqual(result.askedWindow, window, `${name}: askedWindow`);
  }
  passed++;
}

/* A full range that names two dates but cannot be one window is NOT read as
   something smaller: falling through used to give the first date as a single
   day ("from 10 January 2024 to 3 January 2024" read as 10 January). */
for (const question of ['from 10 January 2024 to 3 January 2024',
  'from 31 February 2024 to 3 March 2024', 'from 29 February 2023 to 3 March 2023']) {
  const hints = preParse(question, { now });
  assert.equal(hints.day ?? null, null, `${question}: became a single day`);
  assert.equal(hints.window ?? null, null, `${question}: became a window`);
  assert.equal(hints.months ?? null, null, `${question}: became a month filter ${JSON.stringify(hints.months)}`);
  assert.ok(hints.badRange, `${question}: no badRange hint`);
  /* ...and verify refuses it rather than reading the years the scan found. */
  const result = await verify(draft, hints, { families: ['era5'], question, now });
  assert.ok(result.errors?.some((e) => /not one period|end is before|does not exist/.test(e)),
    `${question}: verify gave ${JSON.stringify(result.errors ?? result.askedWindow)}`);
  passed++;
}

/* Unchanged by the full-range branch. */
for (const [question, window, years] of [
  ['between 1991 and 2020', null, [1991, 2020]],
  ['from 1 to 10 July 2020', { start: '2020-07-01', end: '2020-07-10' }, [2020, 2020]],
]) {
  const hints = preParse(question, { now });
  assert.deepEqual(hints.window ?? null, window, `${question}: window`);
  assert.deepEqual(hints.years, years, `${question}: years`);
  passed++;
}
{
  const hints = preParse('How much rain fell in Iowa on 11 August 2024', { now });
  assert.deepEqual(hints.day, { year: 2024, month: 8, day: 11 }, 'a single day is still a day');
  passed++;
}

/* Split-year seasons at both ends of a range: London q10 (2026-11-08),
   "2010–11 to 2019–20" read as 2010 to 2019 and lost the last winter. */
{
  const question = 'Lowest wind chill in London each winter, 2010–11 to 2019–20';
  const hints = preParse(question, { now });
  assert.deepEqual(hints.years, [2010, 2020], `${question}: years`);
  assert.deepEqual(hints.months, [12, 1, 2], `${question}: months`);
  const result = await verify({ ...draft, variable: 'WCHILL', op: 'min', per: 'season' }, hints,
    { families: ['era5'], question, now });
  assert.equal(result.errors, undefined, `${question}: ${result.errors?.join('; ')}`);
  const w = result.query.windows;
  assert.equal(w.length, 10, `${question}: ten winters, got ${w.map((x) => x.label)}`);
  assert.deepEqual([w[0].start, w[0].end], ['2010-12-01', '2011-02-28'], `${question}: first winter`);
  assert.deepEqual([w.at(-1).start, w.at(-1).end], ['2019-12-01', '2020-02-29'], `${question}: last winter`);
  passed++;
}

console.log(`${passed} season and month-range date cases passed`);
