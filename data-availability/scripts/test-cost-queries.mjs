import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
const REPO = process.env.HYDROINQUIRE_REPO || new URL('../..', import.meta.url).pathname;
const { SOURCE_FAMILIES, answerable, coverageEnd } = await import(`${REPO}/lib/source-templates.mjs`);

const queries = JSON.parse(readFileSync(new URL('./cost-queries.json', import.meta.url))).queries;
const originalIds = new Set([
  'aorc-nola-month', 'aorc-nola-year', 'aorc-la-map', 'aorc-iowa-tmp',
  'era5-hanoi-day', 'era5-paris-month', 'era5-kathmandu-day', 'era5-delhi-month',
  'era5-johannesburg-day', 'era5-capetown-month', 'gfs-nairobi-day',
  'hrrr-iowa-day', 'gfs-vietnam-day', 'nam-la-day', 'rap-texas-day',
  'nldas3-iowacity-day',
]);
const preserved = [
  ['aorc-nola-month', 'total rain in New Orleans in August 2021', 'aorc', 'New Orleans', 'APCP', 'sum', 'whole-area'],
  ['aorc-la-map', 'map of total rain over Louisiana in June 2020', 'aorc', 'Louisiana', 'APCP', 'sum', 'per-cell'],
  ['era5-hanoi-day', 'mean temperature in Hanoi on 1 June 2020', 'era5', 'Hanoi', 'TMP', 'mean', 'whole-area'],
  ['era5-paris-month', 'highest temperature in Paris in July 2019', 'era5', 'Paris', 'TMP', 'max', 'whole-area'],
  ['hrrr-iowa-day', 'total rain in Iowa on 15 August 2023', 'hrrr', 'Iowa', 'APCP', 'sum', 'whole-area'],
  ['gfs-nairobi-day', 'total rain in Nairobi on 15 April 2023', 'gfs', 'Nairobi', 'APCP', 'sum', 'whole-area'],
  ['nldas3-iowacity-day', 'mean temperature in Iowa City on 1 January 2015', 'nldas3', 'Iowa City', 'TMP', 'mean', 'whole-area'],
];

function datesIn(question, window) {
  const day = question.match(/\bon (\d{1,2} [A-Za-z]+ \d{4})\b/);
  if (window === 'day' && day) {
    const date = new Date(`${day[1]} UTC`).toISOString().slice(0, 10);
    return [date, date];
  }
  const month = question.match(/\bin ([A-Za-z]+ \d{4})\b/);
  if (window === 'month' && month) {
    const start = new Date(`1 ${month[1]} UTC`);
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
    return [start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)];
  }
  const year = question.match(/\bin (\d{4})\b/);
  if (window === 'year' && year) return [`${year[1]}-01-01`, `${year[1]}-12-31`];
  throw new Error(`cannot parse ${window} from ${question}`);
}

test('query selection meets geographic and variable targets', () => {
  assert.equal(queries.length, 150);
  assert.equal(new Set(queries.map(q => q.id)).size, 150);
  assert.ok(queries.filter(q => q.continent !== 'North America').length >= 55, 'outside North America');
  for (const continent of ['Africa', 'Asia', 'Europe', 'North America', 'South America', 'Oceania'])
    assert.ok(queries.filter(q => q.continent === continent).length >= 10, continent);
  for (const [tag, minimum] of [['island', 4], ['mountain', 3], ['desert', 3], ['polar', 2], ['small-town', 6]])
    assert.ok(queries.filter(q => q.tags.includes(tag)).length >= minimum, tag);
  const counts = new Map();
  for (const q of queries) counts.set(q.draft.variable, (counts.get(q.draft.variable) ?? 0) + 1);
  for (const [variable, count] of counts) assert.ok(count >= 3, variable);
  const newQueries = queries.filter(q => !originalIds.has(q.id));
  // Temperature and rain may be at most half of the queries beyond the core cases.
  assert.ok(newQueries.filter(q => ['TMP', 'APCP'].includes(q.draft.variable)).length <= newQueries.length / 2);
  assert.deepEqual(new Set(queries.map(q => q.source)), new Set(SOURCE_FAMILIES.map(f => f.id)));
});

test('the seven expert-comparison questions retain their original content', () => {
  for (const [id, q, source, region, variable, op, over] of preserved)
    assert.deepEqual(queries.find(row => row.id === id), {
      ...queries.find(row => row.id === id), q, source,
      draft: { region, variable, op, over },
    }, id);
});

test('coordinates and question windows fall inside source coverage', () => {
  for (const q of queries) {
    const family = SOURCE_FAMILIES.find(f => f.id === q.source);
    assert.ok(family, q.id);
    const [west, south, east, north] = family.coverage.bbox;
    assert.ok(Number.isFinite(q.lat) && Number.isFinite(q.lon), q.id);
    assert.ok(q.lon >= west && q.lon <= east && q.lat >= south && q.lat <= north, q.id);
    const [start, end] = datesIn(q.q, q.window);
    assert.ok(start >= family.coverage.start && end <= coverageEnd(family.coverage), q.id);
    assert.ok(answerable(family).includes(q.draft.variable), `${q.id}: ${q.draft.variable}`);
  }
});
