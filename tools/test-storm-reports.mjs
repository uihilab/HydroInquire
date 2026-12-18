#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaultTypes, latestFiles, parseCsv, utcDate, selectReports, matchDays } from '../lib/storm-reports.mjs';

const rows = parseCsv(readFileSync(new URL('./fixtures/storm-events-sample.csv', import.meta.url), 'utf8'));
assert.equal(utcDate('10-JUL-21 18:30:00', 'MST-7'), '2021-07-11');
assert.deepEqual(defaultTypes(['GUST', 'APCP']), ['Thunderstorm Wind', 'High Wind', 'Dust Storm', 'Heavy Rain', 'Flash Flood']);
assert.equal(parseCsv('A,B\n"one,two",three\n')[0].A, 'one,two');
const phoenix = selectReports(rows, { state: 'Arizona', counties: ['Maricopa County'], city: 'Phoenix',
  bbox: [-113, 33, -111, 34], years: [2021, 2022], months: [7, 8, 9], types: defaultTypes(['GUST', 'APCP']) });
assert.equal(phoenix.reports.length, 2);
assert(phoenix.zonesUsed.includes('CENTRAL PHOENIX'));
assert(selectReports(rows, { state: 'Arizona', counties: [], city: 'Phoenix, Arizona',
  bbox: [-113, 33, -111, 34], years: [2021], months: [7], types: defaultTypes(['GUST', 'APCP']) })
  .zonesUsed.includes('CENTRAL PHOENIX'));
assert.equal(phoenix.reports[0].date, '2021-07-11');
const houston = selectReports(rows, { state: 'Texas', counties: ['Harris County', 'Fort Bend County'], city: 'Houston',
  bbox: [-96, 29, -95, 30], years: [2021], months: [7], types: defaultTypes(['GUST', 'APCP']) });
assert(houston.countiesUsed.includes('FORT BEND'));
assert(houston.countiesUsed.includes('HARRIS'));
assert(!houston.countiesUsed.includes('MONTGOMERY'));
const pairedRows = ['NEW JERSEY|HUDSON', 'NEW YORK|KINGS', 'NEW YORK|HUDSON'].map((value) => {
  const [STATE, CZ_NAME] = value.split('|');
  return { STATE, CZ_NAME, CZ_TYPE: 'C', EVENT_TYPE: 'Heavy Rain',
    BEGIN_DATE_TIME: '10-JUL-21 18:30:00', CZ_TIMEZONE: 'EST-5' };
});
const paired = selectReports(pairedRows, { areas: [
  { state: 'NEW YORK', county: 'KINGS' }, { state: 'NEW JERSEY', county: 'HUDSON' }],
  state: 'NEW YORK', counties: ['KINGS', 'HUDSON'], city: 'New York',
  years: [2021], months: [7], types: ['Heavy Rain'] });
assert.deepEqual(paired.reports.map((row) => row.cz), ['HUDSON', 'KINGS']);
assert.deepEqual(paired.countyAreasUsed, [
  { state: 'NEW JERSEY', county: 'HUDSON' }, { state: 'NEW YORK', county: 'KINGS' }]);
const files = latestFiles('StormEvents_details-ftp_v1.0_d2021_c20220101.csv.gz StormEvents_details-ftp_v1.0_d2021_c20230101.csv.gz', [2021]);
assert.match(files.get(2021), /c20230101/);
assert.throws(() => latestFiles('', [2022]), /No NOAA Storm Events file listed for 2022/);
const matched = matchDays({ days: [
  { date: '2021-07-10', event: true, parts: { GUST: true, APCP: true } },
  { date: '2021-07-11', event: false, parts: { GUST: true, APCP: false } },
  { date: '2021-07-12', event: false, parts: { GUST: false, APCP: true } },
], perSeason: [{ label: '2021' }, { label: '2022' }] },
{ reports: [{ date: '2021-07-11', type: 'Heavy Rain' }] });
assert.equal(matched.perSeason[0].eventDays, 1);
assert.equal(matched.perSeason[0].eventHit, 0);
assert.equal(matched.perSeason[0].partOnly.GUST.hit, 1);
assert.equal(matched.perSeason[0].reportDaysFlagged, 1);
assert.equal(matched.perSeason[0].plusMinusOne.eventHit, 1);
assert.equal(matched.perSeason[1].reportDays, 0);
const yearEdge = matchDays({ days: [{ date: '2021-12-31', event: true, parts: { GUST: true } }],
  perSeason: [{ label: '2021' }, { label: '2022' }] },
{ reports: [{ date: '2022-01-01', type: 'Thunderstorm Wind' }] });
assert.equal(yearEdge.perSeason[0].plusMinusOne.eventHit, 1);
assert.equal(yearEdge.perSeason[1].plusMinusOne.reportDaysFlagged, 1);
console.log('storm reports OK');
