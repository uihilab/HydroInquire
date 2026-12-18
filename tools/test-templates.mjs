#!/usr/bin/env node
// tools/test-templates.mjs - source families and candidate construction.
//
// Offline by construction: filling a path and ranking families are pure
// functions. Whether those paths resolve is Stage 3's job and is tested there.

import { useVariant, variantsFor, subCellNote, dateOfUrl } from '../lib/source-templates.mjs';
import { readAs, SOURCE_FAMILIES, fillTemplate, familiesFor, candidatesFor, variableIn, forecastHourFor,
         seriesFor, seriesLengthFor, MAX_SERIES, sourceOverview, componentsIn, answerable,
         coverageEnd } from '../lib/source-templates.mjs';
import { DERIVED } from '../lib/derived.mjs';
import { checkBbox, preParse, verify, expandCadence, normalizeStep,
         coverageRules } from '../lib/planner.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('source template tests\n');

console.log('[filling a path]');

await test('HRRR fills to the path that actually resolves', () => {
  const f = SOURCE_FAMILIES.find((x) => x.id === 'hrrr');
  const u = fillTemplate(f, { date: '2024-01-01', hour: 0, forecastHour: 0 });
  assert(u === 'https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.20240101/conus/hrrr.t00z.wrfsfcf00.grib2', u);
});

await test('GFS fills to the path that actually resolves', () => {
  const f = SOURCE_FAMILIES.find((x) => x.id === 'gfs');
  const u = fillTemplate(f, { date: '2024-01-01', hour: 0, forecastHour: 0 });
  assert(u === 'https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.20240101/00/atmos/gfs.t00z.pgrb2.0p25.f000', u);
});

await test('GFS offers snow depth, visibility and reflectivity worldwide', () => {
  const gfs = SOURCE_FAMILIES.find(f => f.id === 'gfs');
  for (const variable of ['SNOD', 'VIS', 'REFC'])
    assert(answerable(gfs).includes(variable), `${variable} is absent from GFS offers`);
  const kabul = [69.1, 34.4, 69.3, 34.6];
  const time = { start: '2023-01-15', end: '2023-01-15' };
  assert(familiesFor({ bbox: kabul, variable: 'SNOD', time }).some(f => f.id === 'gfs'),
    'Kabul snow depth in 2023 must be answerable by GFS');
});

await test('GFS coverage begins at the readable v16 path', () => {
  const gfs = SOURCE_FAMILIES.find(f => f.id === 'gfs');
  assert(gfs.coverage.start === '2021-03-23', gfs.coverage.start);
  const bbox = [3.2, 6.4, 3.5, 6.7];
  assert(!familiesFor({ bbox, variable: 'APCP',
    time: { start: '2021-03-10', end: '2021-03-10' } }).some(f => f.id === 'gfs'),
    'the old GFS layout must not be offered');
  assert(familiesFor({ bbox, variable: 'APCP',
    time: { start: '2021-03-23', end: '2021-03-23' } }).some(f => f.id === 'gfs'),
    'the v16 path must remain available');
});

await test('hours and forecast hours are zero-padded to the width the path wants', () => {
  const f = SOURCE_FAMILIES.find((x) => x.id === 'gfs');
  const u = fillTemplate(f, { date: '2024-07-04', hour: 6, forecastHour: 12 });
  assert(u.includes('gfs.20240704'), u);
  assert(u.includes('/06/'), `hour must be 2-wide: ${u}`);
  assert(u.includes('t06z'), u);
  assert(u.includes('.f012'), `forecast hour must be 3-wide: ${u}`);
});

await test('a cycle hour the family does not run is refused', () => {
  const f = SOURCE_FAMILIES.find((x) => x.id === 'gfs');
  let msg = '';
  try { fillTemplate(f, { date: '2024-01-01', hour: 3, forecastHour: 0 }); }
  catch (e) { msg = e.message; }
  assert(/cycle|hour/i.test(msg), `GFS runs every 6 h; 03Z is not a cycle: "${msg}"`);
});

console.log('\n[choosing a family]');

await test('a global question does not get a CONUS-only family', () => {
  const fams = familiesFor({ bbox: [102.1, 8.4, 109.5, 23.4], variable: 'TMP' });
  assert(fams.length > 0, 'something must cover Vietnam');
  assert(!fams.some((f) => f.id === 'hrrr'), 'HRRR is CONUS only and must not be offered');
  /* Was gfs before ERA5 existed, when GFS was the only global source. */
  assert(fams[0].id === 'era5', `expected era5 first, got ${fams[0] && fams[0].id}`);
});

await test('a CONUS question prefers the finer grid', () => {
  const win = { start: '2024-01-01', end: '2024-12-31' };
  const fams = familiesFor({ bbox: [-91.5, 30.2, -91.0, 30.6], variable: 'TMP', time: win });
  assert(fams[0].id === 'hrrr',
    `HRRR is 3 km against GFS at 0.25 deg; expected hrrr first, got ${fams[0] && fams[0].id}`);
  assert(fams.some((f) => f.id === 'gfs'), 'gfs must still be offered as a fallback');
  assert(!fams.some((f) => f.id === 'aorc'), 'AORC stops in 2023 and must not be offered for 2024');
});

await test('a year no forecast archive reaches falls to the historical source', () => {
  const win = { start: '2010-01-01', end: '2010-12-31' };
  const fams = familiesFor({ bbox: [-87.6, 24.5, -80.0, 31.0], variable: 'APCP', time: win });
  const ids = fams.map((f) => f.id);
  assert(ids[0] === 'aorc', `expected the analysis first, got ${ids.join(', ')}`);
  /* No forecast archive reaches 2010: HRRR starts 2014, GFS 2021, NAM 2020,
     RAP 2021. ERA5 does reach it, which is the point of adding it -- a 2010
     question now has a second archive to be checked against. */
  for (const forecast of ['hrrr', 'gfs', 'nam', 'rap'])
    assert(!ids.includes(forecast), `${forecast} does not reach 2010: ${ids.join(', ')}`);
});

await test('where they overlap, the 1 km analysis outranks the 3 km forecast', () => {
  const win = { start: '2016-01-01', end: '2016-12-31' };
  const fams = familiesFor({ bbox: [-87.6, 24.5, -80.0, 31.0], variable: 'APCP', time: win });
  /* Relative order, not the whole list: adding a global archive should not
     break a test about which of two CONUS archives wins. */
  const ids = fams.map((f) => f.id);
  assert(ids.indexOf('aorc') < ids.indexOf('hrrr'),
    `expected aorc before hrrr, got ${ids.join(', ')}`);
});

await test('a source is asked for the variable by the name it uses', () => {
  const aorc = SOURCE_FAMILIES.find((f) => f.id === 'aorc');
  assert(variableIn(aorc, 'APCP') === 'APCP_surface', variableIn(aorc, 'APCP'));
  const gfs = SOURCE_FAMILIES.find((f) => f.id === 'gfs');
  assert(variableIn(gfs, 'APCP') === 'APCP', 'GRIB sources use the short name unchanged');
});

await test('ERA5 exposes hourly surface geopotential by short name', () => {
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  assert(era5.variables.includes('Z'), 'ERA5 must offer Z');
  assert(variableIn(era5, 'Z') === 'geopotential_at_surface', variableIn(era5, 'Z'));
});

await test('a family without the variable is not offered', () => {
  const fams = familiesFor({ bbox: [-91.5, 30.2, -91.0, 30.6], variable: 'NOTAVAR' });
  assert(fams.length === 0, `${fams.length} families claimed a variable none of them have`);
});

console.log('\n[candidates]');

await test('templates come first and free-form URLs after', () => {
  const c = candidatesFor(
    { bbox: [102.1, 8.4, 109.5, 23.4], variable: 'TMP',
      time: { start: '2024-01-01', end: '2024-01-01' } },
    { extra: ['https://example.org/someone-elses.grib2'] });
  assert(c.length >= 2, `${c.length} candidates`);
  /* ERA5 leads outside North America; the property under test is that a
     template family comes before anything the model supplied itself. */
  assert(c[0].family !== null, `a template must come first, got ${c[0].url}`);
  assert(c[0].url.includes('arco-era5'), `templates first: ${c[0].url}`);
  assert(c[c.length - 1].url === 'https://example.org/someone-elses.grib2',
    'a free-form URL is tried, but last');
  /* ERA5 calls temperature 2m_temperature, so this now demonstrates the rule
     rather than passing trivially the way a GRIB source's unchanged TMP did. */
  assert(c[0].variable === '2m_temperature',
    `each candidate carries the name its source uses, got ${c[0].variable}`);
});

await test('a question with no matching family still yields the free-form URLs', () => {
  const c = candidatesFor(
    { bbox: [0, 0, 1, 1], variable: 'NOTAVAR', time: { start: '2024-01-01', end: '2024-01-01' } },
    { extra: ['https://example.org/x.grib2'] });
  assert(c.length === 1 && c[0].url === 'https://example.org/x.grib2',
    'the system must not be limited to its templates');
});

console.log('\n[source overview]');

await test('every family is listed, with a verdict', () => {
  const overview = sourceOverview({
    bbox: [102.1, 8.4, 109.5, 23.4], variable: 'TMP',
    time: { start: '2024-01-01', end: '2024-01-01' },
  });
  assert(overview.length === SOURCE_FAMILIES.length,
    `expected every family listed, got ${overview.length}`);
  const hrrr = overview.find((o) => o.id === 'hrrr');
  assert(hrrr.eligible === false, 'HRRR is CONUS only and must not cover Vietnam');
  assert(/area/i.test(hrrr.reasons.join(' ')), `reason should mention area: ${hrrr.reasons}`);
  const era5 = overview.find((o) => o.id === 'era5');
  assert(era5.eligible === true, `era5 should cover Vietnam: ${era5.reasons}`);
  assert(era5.reasons.length === 0, 'an eligible family carries no reasons');
});

await test('each entry carries a provider and a real link to land on', () => {
  const overview = sourceOverview({
    bbox: [-91.5, 30.2, -91.0, 30.6], variable: 'APCP',
    time: { start: '2020-01-01', end: '2020-01-31' },
  });
  const hrrr = overview.find((o) => o.id === 'hrrr');
  assert(hrrr.provider === 'NOAA / AWS Open Data', hrrr.provider);
  /* The template names a different file per cycle; the link must be the
     bucket root, not a URL with an unfilled {YYYYMMDD} in it. */
  assert(hrrr.link === 'https://noaa-hrrr-bdp-pds.s3.amazonaws.com/', hrrr.link);
  assert(!hrrr.link.includes('{'), `link must not carry a template placeholder: ${hrrr.link}`);

  const era5 = overview.find((o) => o.id === 'era5');
  /* ERA5 is one store for the whole record -- no placeholder to strip. */
  assert(era5.link === 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3',
    era5.link);
});

await test('a family missing the variable is rejected by name', () => {
  const overview = sourceOverview({
    bbox: [-91.5, 30.2, -91.0, 30.6], variable: 'NOTAVAR',
    time: { start: '2020-01-01', end: '2020-01-31' },
  });
  assert(overview.every((o) => o.eligible === false), 'nothing carries NOTAVAR');
  assert(overview.every((o) => /NOTAVAR/.test(o.reasons.join(' '))),
    'each reason must name the missing variable');
});

await test('a family whose archive does not reach the window is rejected, by name', () => {
  const overview = sourceOverview({
    bbox: [-91.5, 30.2, -91.0, 30.6], variable: 'APCP',
    time: { start: '2020-01-01', end: '2020-01-31' },
  });
  const gfs = overview.find((o) => o.id === 'gfs');
  assert(gfs.eligible === false, 'GFS starts 2021-02-26 and must not cover a 2020 window');
  assert(/2021/.test(gfs.reasons.join(' ')), `reason should name the coverage start: ${gfs.reasons}`);
});

console.log('\n[a model-supplied bbox is checked, not trusted]');

await test('a well-formed bbox passes', () => {
  assert(checkBbox([102.1704, 8.5998, 109.3353, 23.3521]).ok, 'Vietnam');
  assert(checkBbox([-91.5, 30.2, -91.0, 30.6]).ok, 'a small US box');
});

await test('out-of-range coordinates are refused', () => {
  for (const b of [[-200, 0, 10, 10], [0, -95, 10, 10], [0, 0, 200, 10], [0, 0, 10, 95]])
    assert(!checkBbox(b).ok, `${JSON.stringify(b)} must be refused`);
});

await test('an inverted or empty box is refused', () => {
  assert(!checkBbox([10, 0, 5, 10]).ok, 'max lon below min');
  assert(!checkBbox([0, 10, 10, 5]).ok, 'max lat below min');
  assert(!checkBbox([5, 5, 5, 5]).ok, 'zero area');
});

await test('a box covering most of the planet is refused as not a place', () => {
  const r = checkBbox([-179, -89, 179, 89]);
  assert(!r.ok, 'the whole earth is not an answer to "where"');
  assert(/whole|large|planet|global/i.test(r.why), r.why);
});

await test('an antimeridian-spanning box is refused with a useful reason', () => {
  /* Russia and Fiji both produce [-180, ..., 180] because they cross the
     date line. Natural Earth gives the same useless box, so this is a
     property of bboxes, not of the model. */
  const r = checkBbox([-180, 41.2, 180, 81.3]);
  assert(!r.ok, 'Russia must be refused');
  assert(/antimeridian|date line|crosses/i.test(r.why),
    `the reason must say why, so the person can narrow it: "${r.why}"`);
});

await test('a malformed bbox is refused rather than crashed on', () => {
  for (const b of [null, undefined, [], [1, 2, 3], ['a', 'b', 'c', 'd'], [NaN, 0, 1, 1]])
    assert(!checkBbox(b).ok, `${JSON.stringify(b)} must be refused`);
});

console.log('\n[accumulations are not read at the analysis hour]');

await test('precipitation is taken from a forecast hour, not f000', () => {
  /* GFS omits APCP from f000 entirely. HRRR and NAM publish it there as a
     "0-0 day acc fcst" -- a field of zeros -- so a wettest-day question would
     have been answered with 0 mm rather than failing. */
  const gfs = SOURCE_FAMILIES.find((f) => f.id === 'gfs');
  const hrrr = SOURCE_FAMILIES.find((f) => f.id === 'hrrr');
  assert(forecastHourFor(gfs, 'APCP') === 6, forecastHourFor(gfs, 'APCP'));
  assert(forecastHourFor(hrrr, 'APCP') === 1, forecastHourFor(hrrr, 'APCP'));
});

await test('an instantaneous variable still uses the analysis hour', () => {
  const hrrr = SOURCE_FAMILIES.find((f) => f.id === 'hrrr');
  assert(forecastHourFor(hrrr, 'TMP') === 0, 'temperature exists at f000');
});

await test('the candidate URL reflects that, per family', () => {
  const fl = [-87.6, 24.5, -80.0, 31.0];
  const win = { start: '2024-01-01', end: '2024-12-31' };
  const rain = candidatesFor({ bbox: fl, variable: 'APCP', time: win });
  assert(rain[0].url.includes('wrfsfcf01'), `expected f01, got ${rain[0].url}`);
  const temp = candidatesFor({ bbox: fl, variable: 'TMP', time: win });
  assert(temp[0].url.includes('wrfsfcf00'), `expected f00, got ${temp[0].url}`);
});

console.log('\n[a window becomes a series of cycles]');

await test('one day of GFS precipitation is four cycles', () => {
  const gfs = SOURCE_FAMILIES.find((f) => f.id === 'gfs');
  const s = seriesFor(gfs, { variable: 'APCP', time: { start: '2025-06-01', end: '2025-06-01' } });
  assert(s.length === 4, `${s.length} cycles`);
  assert(s[0].includes('/00/') && s[0].includes('f006'), s[0]);
  assert(s[3].includes('/18/'), s[3]);
});

await test('consecutive cycles tile the day without overlapping', () => {
  /* accumulationHour equals cadenceHours for every family, so cycle n covers
     [n, n+cadence) and the next starts where it stopped. If those ever diverge
     this is the test that catches the double count. */
  for (const f of SOURCE_FAMILIES.filter((x) => x.accumulated))
    assert(f.accumulationHour === f.cadenceHours,
      `${f.id}: accumulation ${f.accumulationHour}h against cadence ${f.cadenceHours}h would not tile`);
});

await test('one day of HRRR precipitation is twenty-four cycles', () => {
  const hrrr = SOURCE_FAMILIES.find((f) => f.id === 'hrrr');
  assert(seriesFor(hrrr, { variable: 'APCP', time: { start: '2024-08-11', end: '2024-08-11' } }).length === 24);
});

await test('an instantaneous variable is still one file per cycle, at f000', () => {
  const gfs = SOURCE_FAMILIES.find((f) => f.id === 'gfs');
  const s = seriesFor(gfs, { variable: 'TMP', time: { start: '2025-06-01', end: '2025-06-01' } });
  assert(s.length === 4, `${s.length} cycles`);
  assert(s.every((u) => u.includes('f000')), 'temperature comes from the analysis hour');
});

await test('a year of GFS is 1460 cycles', () => {
  const gfs = SOURCE_FAMILIES.find((f) => f.id === 'gfs');
  assert(seriesFor(gfs, { variable: 'APCP', time: { start: '2025-01-01', end: '2025-12-31' } }).length === 365 * 4);
});

await test('a per-year store is one file, not one per cycle', () => {
  const aorc = SOURCE_FAMILIES.find((f) => f.id === 'aorc');
  const s = seriesFor(aorc, { variable: 'APCP', time: { start: '2010-01-01', end: '2010-12-31' } });
  assert(s.length === 1, `${s.length} URLs; AORC holds the whole year in one store`);
  assert(s[0].includes('2010.zarr'), s[0]);
});

await test('a series longer than the ceiling is truncated, not built', () => {
  const hrrr = SOURCE_FAMILIES.find((f) => f.id === 'hrrr');
  const s = seriesFor(hrrr, { variable: 'APCP', time: { start: '2020-01-01', end: '2023-12-31' } });
  assert(s.length === MAX_SERIES,
    `${s.length} files; four years of hourly HRRR must stop at ${MAX_SERIES}`);
});

await test('a candidate carries the whole series and leads with its first file', () => {
  const c = candidatesFor({ bbox: [102.1, 8.4, 109.5, 23.4], variable: 'APCP',
    time: { start: '2025-06-01', end: '2025-06-02' } });
  /* Asked for by family rather than by position: ERA5 now leads here, and it
     is a single store, so the multi-file behaviour this test exists to check
     lives on the GFS candidate. */
  const gfs = c.find((x) => x.family === 'gfs');
  assert(gfs, `no gfs candidate among ${c.map((x) => x.family).join(', ')}`);
  assert(gfs.urls.length === 8, `${gfs.urls.length} files for two days of GFS`);
  assert(gfs.url === gfs.urls[0], 'url is the first of the series');
});

await test('a candidate says how many files the window really wanted', () => {
  const hrrr = SOURCE_FAMILIES.find((f) => f.id === 'hrrr');
  const year = { variable: 'APCP', time: { start: '2024-01-01', end: '2024-12-31' } };
  assert(seriesLengthFor(hrrr, year) === 366 * 24,
    `${seriesLengthFor(hrrr, year)}; 2024 is a leap year of hourly cycles`);
  const c = candidatesFor({ bbox: [-87.6, 24.5, -80.0, 31.0], variable: 'APCP',
    time: year.time });
  const h = c.find((x) => x.family === 'hrrr');
  assert(h.truncated === true, 'hourly HRRR cannot cover a year within the ceiling');
  assert(h.wanted === 366 * 24, `wanted ${h.wanted}`);
  const g = c.find((x) => x.family === 'gfs');
  assert(g.truncated === false, 'six-hourly GFS covers the same year in 1464 files');
});

await test('a per-year store is never truncated, whatever the window', () => {
  const aorc = SOURCE_FAMILIES.find((f) => f.id === 'aorc');
  assert(seriesLengthFor(aorc, { variable: 'APCP', time: { start: '2010-01-01', end: '2010-12-31' } }) === 1,
    'AORC holds the year in one store, so one file is the whole window');
});

console.log('\n[relative dates]');

/* A fixed clock, so these do not change meaning tomorrow. */
const NOW = new Date('2026-08-28T12:00:00Z');
const win = (q) => preParse(q, { now: NOW }).window;

await test('yesterday resolves to a single day', () => {
  /* It used to match nothing at all -- not even the relative-date guard -- so
     the window silently became the source's entire archive. */
  assert(JSON.stringify(win('highest temperature in Hanoi yesterday'))
    === '{"start":"2026-08-27","end":"2026-08-27"}', JSON.stringify(win('x yesterday')));
});

await test('today resolves to today', () => {
  assert(win('rain in Hanoi today').start === '2026-08-28');
});

await test('last week is the seven days ending yesterday, not including today', () => {
  const w = win('rain in Hanoi last week');
  assert(w.start === '2026-08-21' && w.end === '2026-08-27', JSON.stringify(w));
});

await test('past N days is honoured literally', () => {
  const w = win('rain in Hanoi past 3 days');
  assert(w.start === '2026-08-25' && w.end === '2026-08-27', JSON.stringify(w));
});

await test('last month is the previous calendar month, not the previous 30 days', () => {
  const w = win('rain in Hanoi last month');
  assert(w.start === '2026-07-01' && w.end === '2026-07-31', JSON.stringify(w));
});

await test('last year is the previous calendar year', () => {
  const w = win('rain in Hanoi last year');
  assert(w.start === '2025-01-01' && w.end === '2025-12-31', JSON.stringify(w));
});

await test('two months ago is the whole calendar month, going backward', () => {
  const w = win('rain in Hanoi two months ago');
  assert(w.start === '2026-06-01' && w.end === '2026-06-30', JSON.stringify(w));
});

await test('a digit count works the same as the spelled-out word', () => {
  const w = win('rain in Hanoi 2 months ago');
  assert(w.start === '2026-06-01' && w.end === '2026-06-30', JSON.stringify(w));
});

await test('3 years ago is the whole calendar year', () => {
  const w = win('rain in Hanoi 3 years ago');
  assert(w.start === '2023-01-01' && w.end === '2023-12-31', JSON.stringify(w));
});

await test('"a year ago" is one year back', () => {
  const w = win('rain in Hanoi a year ago');
  assert(w.start === '2025-01-01' && w.end === '2025-12-31', JSON.stringify(w));
});

const wins = (q) => preParse(q, { now: NOW }).windows;

await test('two date phrases yield two windows, in reading order', () => {
  /* The chain kept only the first match, so this question lost "two months
     ago" entirely and answered about one month. Reading order is also the
     order a chart's x-axis wants. */
  const w = wins('temperature difference between two months ago and last month in Vietnam');
  assert(w.length === 2, `expected 2 windows, got ${JSON.stringify(w)}`);
  assert(w[0].start === '2026-06-01' && w[0].end === '2026-06-30', JSON.stringify(w[0]));
  assert(w[1].start === '2026-07-01' && w[1].end === '2026-07-31', JSON.stringify(w[1]));
});

await test('a whole calendar month is labelled by its name', () => {
  const w = wins('rain in Hanoi last month');
  assert(w[0].label === 'Jul 2026', w[0].label);
});

await test('a whole year and a single day get their own labels', () => {
  assert(wins('rain in Hanoi last year')[0].label === '2025',
    wins('rain in Hanoi last year')[0].label);
  assert(wins('rain in Hanoi yesterday')[0].label === '27 Aug 2026',
    wins('rain in Hanoi yesterday')[0].label);
});

await test('this year is parsed', () => {
  const w = wins('rain in Hanoi this year');
  assert(w[0].start === '2026-01-01' && w[0].end === '2026-12-31', JSON.stringify(w[0]));
});

await test('the same period named twice is one window', () => {
  const w = wins('compare last month with last month');
  assert(w.length === 1, `expected dedupe, got ${JSON.stringify(w)}`);
});

await test('a single-window question is unchanged', () => {
  /* Every existing caller reads hints.window, hints.years, hints.day and
     hints.months. Those must mean exactly what they did before. */
  const h = preParse('rain in Hanoi last month', { now: NOW });
  assert(h.window.start === '2026-07-01' && h.window.end === '2026-07-31', JSON.stringify(h.window));
  assert(JSON.stringify(h.years) === '[2026,2026]', JSON.stringify(h.years));
  assert(JSON.stringify(h.months) === '[7]', JSON.stringify(h.months));
  const y = preParse('rain in Hanoi yesterday', { now: NOW });
  assert(JSON.stringify(y.day) === '{"year":2026,"month":8,"day":27}', JSON.stringify(y.day));
});

await test('a window crossing a month end is expressed as a window, not months', () => {
  /* This is why `window` exists: neither years nor months can say
     "29 July to 4 August". */
  const w = preParse('rain in Hanoi past 7 days', { now: new Date('2026-08-04T12:00:00Z') }).window;
  assert(w.start === '2026-07-28' && w.end === '2026-08-03', JSON.stringify(w));
});

await test('a genuinely vague date is still refused rather than guessed', () => {
  for (const q of ['rain in Hanoi recently', 'rain in Hanoi last summer', 'rain in Hanoi lately']) {
    const h = preParse(q, { now: NOW });
    assert(!h.window, `${q} must not resolve`);
    assert(h.relativeDate, `${q} must be recorded as unresolvable`);
  }
});

await test('an explicit year is untouched by any of this', () => {
  const h = preParse('rain in Hanoi in 2010', { now: NOW });
  assert(!h.window && h.years[0] === 2010, JSON.stringify(h.years));
});

console.log('\n[an open-ended window must not be rejected as NaN]');

await test('a source overlapping an open-ended "since" window is accepted', async () => {
  /* Used to build the date "null-12-31" for the open end, which made
     Number("null") NaN in spans()'s year comparison -- every family failed
     to overlap regardless of real coverage. AORC (1979-2023) genuinely
     overlaps "since 2010". */
  const hints = { years: [2010, null], months: null, season: null, region: null, q: null };
  const draft = { source: 'aorc', variable: 'APCP', region: 'Louisiana', op: 'mean', over: 'whole-area' };
  const r = await verify(draft, hints);
  assert(!r.errors, `expected success, got: ${r.errors && r.errors.join('; ')}`);
  assert(r.query.source === 'aorc', 'aorc overlaps 2010-2023 and must be accepted');
});

await test('a source that genuinely cannot reach an open-ended window is refused readably', async () => {
  const hints = { years: [null, 1990], months: null, season: null, region: null, q: null };
  const draft = { source: 'hrrr', variable: 'APCP', region: 'Louisiana', op: 'mean', over: 'whole-area' };
  const r = await verify(draft, hints);
  assert(r.errors, 'HRRR starts in 2014 and cannot reach before 1990');
  const msg = r.errors.join(' ');
  assert(/before 1990/.test(msg), `message should read naturally: ${msg}`);
  assert(!/null/.test(msg), `message must never say the literal word null: ${msg}`);
});

console.log('\n[which archive answers where]');

/* The routing rule, stated as tests. North America has the dense NOAA
   archives; everywhere else has ERA5 first and GFS behind it. Nothing here
   consults a continent list -- a family qualifies by whether its coverage box
   contains the question's box, so the geography is the coverage, not a lookup
   table that can drift away from it. */
const ROUTE = (bbox, time, variable = 'APCP') =>
  familiesFor({ variable, bbox, time }).map((f) => f.id);

await test('north america gets the NOAA archives, finest first', () => {
  const ids = ROUTE([-96.6, 40.4, -90.1, 43.5], { start: '2024-06-01', end: '2024-06-02' });
  assert(ids[0] === 'hrrr', `finest should be hrrr, got ${ids[0]}`);
  assert(ids.includes('nam') && ids.includes('rap') && ids.includes('gfs'),
    `expected the NOAA set, got ${ids.join(', ')}`);
});

await test('asia gets era5 first, then gfs', () => {
  const ids = ROUTE([102, 8, 110, 23], { start: '2024-06-01', end: '2024-06-02' });
  assert(ids[0] === 'era5', `expected era5 first, got ${ids.join(', ') || '(none)'}`);
  assert(ids[1] === 'gfs', `expected gfs second, got ${ids.join(', ')}`);
});

await test('europe, africa, south america, oceania and antarctica route the same way', () => {
  const boxes = {
    europe: [-9, 36, 30, 60], africa: [10, -30, 40, 15],
    southAmerica: [-70, -35, -45, -10], oceania: [115, -40, 155, -12],
    antarctica: [-60, -85, 0, -70],
  };
  for (const [name, bbox] of Object.entries(boxes)) {
    const ids = ROUTE(bbox, { start: '2024-06-01', end: '2024-06-02' });
    assert(ids[0] === 'era5', `${name}: expected era5 first, got ${ids.join(', ') || '(none)'}`);
    assert(ids[1] === 'gfs', `${name}: expected gfs second, got ${ids.join(', ')}`);
  }
});

await test('era5 and gfs tie on resolution, so rank is what orders them', () => {
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  const gfs = SOURCE_FAMILIES.find((f) => f.id === 'gfs');
  assert(era5, 'era5 must be a source family, not only a catalog entry');
  assert(era5.coverage.resolutionDeg === gfs.coverage.resolutionDeg,
    'both are 0.25 degree; if that stops being true this test is measuring the wrong thing');
  assert(era5.rank < gfs.rank,
    'a reanalysis outranks a forecast model at equal grid spacing');
});

await test('before GFS exists, era5 answers alone', () => {
  /* GFS starts 2021-02-26. A 2019 question about Europe has exactly one
     archive, and it is not a forecast model. */
  const ids = ROUTE([-9, 36, 30, 60], { start: '2019-06-01', end: '2019-06-02' });
  assert(ids.length === 1 && ids[0] === 'era5', `expected [era5], got ${ids.join(', ')}`);
});

await test('era5 reaches back to 1940 and no further', () => {
  const ids1940 = ROUTE([-9, 36, 30, 60], { start: '1940-06-01', end: '1940-06-02' });
  const ids1930 = ROUTE([-9, 36, 30, 60], { start: '1930-06-01', end: '1930-06-02' });
  assert(ids1940.includes('era5'), '1940 is inside ERA5');
  assert(!ids1930.includes('era5'),
    'ERA5 chunks before 1940 read back as fill; claiming them would answer 0 mm');
});

await test('north america keeps its dense archives ahead of era5', () => {
  const ids = ROUTE([-96.6, 40.4, -90.1, 43.5], { start: '2024-06-01', end: '2024-06-02' });
  assert(ids.indexOf('hrrr') < ids.indexOf('era5'),
    `3 km beats 0.25 degree on resolution alone: ${ids.join(', ')}`);
});

await test('era5 declares the variables it actually holds, under its own names', () => {
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  assert(variableIn(era5, 'APCP') === 'total_precipitation', variableIn(era5, 'APCP'));
  assert(variableIn(era5, 'TMP') === '2m_temperature', variableIn(era5, 'TMP'));
  assert(variableIn(era5, 'UGRD') === '10m_u_component_of_wind', variableIn(era5, 'UGRD'));
});

await test('a single global store is one URL, not one per day', () => {
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  const q = { variable: 'APCP', bbox: [102, 8, 110, 23],
    time: { start: '2020-01-01', end: '2020-12-31' } };
  /* The path carries no date placeholders, so a year of it is one store. If
     this ever returns 365, seriesFor is treating a store like a cycle. */
  assert(seriesLengthFor(era5, q) === 1, `wanted 1, got ${seriesLengthFor(era5, q)}`);
  assert(seriesFor(era5, q).length === 1, `wanted 1 url, got ${seriesFor(era5, q).length}`);
});

await test('era5 declares that it is not tiled, so the cost advice can fire', () => {
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  /* One chunk per timestep covering the whole globe, measured: a regional
     question decodes 2776x what it needs. budget.mjs has advice written for
     exactly this, and it only fires if the family says so. */
  assert(era5.chunking && era5.chunking.tiled === false,
    'ERA5 chunks are [1, 721, 1440] -- a global field per step');
});

console.log('\n[comparing several periods]');

const VN = { region: 'Vietnam', bbox: [102.1, 8.2, 109.5, 23.4] };

await test('a two-period question resolves to two windows on the query', async () => {
  const q = 'temperature difference between two months ago and last month in Vietnam';
  const hints = preParse(q, { now: NOW });
  const r = await verify(
    { source: 'era5', variable: 'TMP', op: 'max', over: 'whole-area', ...VN }, hints);
  assert(!r.errors, JSON.stringify(r.errors));
  assert(r.query.windows.length === 2, JSON.stringify(r.query.windows));
  assert(r.query.windows[0].label === 'Jun 2026', r.query.windows[0].label);
  assert(r.query.windows[1].label === 'Jul 2026', r.query.windows[1].label);
  /* query.time is the FIRST window, not the union: "2020 vs 2025" as a union
     would be six years and the budget gate would refuse a query that only
     ever reads two. */
  assert(r.query.time.start === '2026-06-01' && r.query.time.end === '2026-06-30',
    JSON.stringify(r.query.time));
});

await test('a single-period question carries no windows array', async () => {
  const hints = preParse('highest temperature in Vietnam last month', { now: NOW });
  const r = await verify(
    { source: 'era5', variable: 'TMP', op: 'max', over: 'whole-area', ...VN }, hints);
  assert(!r.errors, JSON.stringify(r.errors));
  assert(r.query.windows === undefined,
    `one period must not become a series: ${JSON.stringify(r.query.windows)}`);
});

await test('comparing periods as a map is refused with a reason', async () => {
  const hints = preParse('temperature two months ago and last month in Vietnam', { now: NOW });
  const r = await verify(
    { source: 'era5', variable: 'TMP', op: 'max', over: 'per-cell', ...VN }, hints);
  assert(r.errors, 'a series of maps cannot be compared cell by cell');
  assert(/one number per period|map/i.test(r.errors.join(' ')), r.errors.join('; '));
});

console.log('\n[a figure per period, from a cadence phrase]');

const CLOCK = { now: new Date('2026-09-14T12:00:00Z') };

await test('a cadence phrase is recognised, and is not a date', () => {
  assert(preParse('mean rainfall each month in Iowa', CLOCK).cadence === 'month');
  assert(preParse('rainfall monthly in Iowa', CLOCK).cadence === 'month');
  assert(preParse('rainfall per day in Iowa', CLOCK).cadence === 'day');
  assert(preParse('rainfall week by week in Iowa', CLOCK).cadence === 'week');
  assert(preParse('rainfall annually in Iowa', CLOCK).cadence === 'year');
  /* "last month" is a window, not a cadence -- one figure, not a series. */
  assert(preParse('rainfall last month in Iowa', CLOCK).cadence === undefined,
    'a relative date must not read as a cadence');
});

await test('the unfinished period is skipped, not charted as a short one', async () => {
  /* The reported case. September 2026 is 14 days; a mean over it is a fine
     number but sitting beside eight whole months it reads as a collapse in
     rainfall that did not happen. */
  const hints = preParse(
    'mean rainfall each month from the beginning of 2026 until now in Iowa', CLOCK);
  assert(hints.cadence === 'month', hints.cadence);
  const r = await verify({ source: 'nam', variable: 'APCP', op: 'mean',
    over: 'whole-area', region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5] }, hints, CLOCK);
  assert(!r.errors, JSON.stringify(r.errors));
  assert(r.query.windows.length === 8,
    `expected Jan..Aug, got ${JSON.stringify(r.query.windows.map((w) => w.label))}`);
  assert(r.query.windows[0].label === 'Jan 2026', r.query.windows[0].label);
  assert(r.query.windows[7].label === 'Aug 2026', r.query.windows[7].label);
  assert(r.query.time.end === '2026-08-31',
    `the window must stop where the series does, got ${r.query.time.end}`);
  assert(r.notes.some((n) => /whole periods only.*Jan 2026 to Aug 2026/.test(n)),
    `dropping September must be stated: ${JSON.stringify(r.notes)}`);
});

await test('one whole period is a single number, not a one-entry series', async () => {
  const hints = preParse('mean rainfall each month in Iowa last month', CLOCK);
  const r = await verify({ source: 'nam', variable: 'APCP', op: 'mean',
    over: 'whole-area', region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5] }, hints);
  assert(!r.errors, JSON.stringify(r.errors));
  assert(r.query.windows === undefined,
    `one period is the window, not a series: ${JSON.stringify(r.query.windows)}`);
});

await test('a cadence asking for a map is refused', async () => {
  const hints = preParse('rainfall each month in Iowa in 2025', CLOCK);
  const r = await verify({ source: 'nam', variable: 'APCP', op: 'mean',
    over: 'per-cell', region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5] }, hints);
  assert(r.errors, 'a map per period has no cell-by-cell correspondence');
  assert(/per month|one number per period/i.test(r.errors.join(' ')), r.errors.join('; '));
});

await test('too many periods is refused with the way out named', async () => {
  const hints = preParse('mean rainfall each day in Iowa in 2025', CLOCK);
  const r = await verify({ source: 'nam', variable: 'APCP', op: 'mean',
    over: 'whole-area', region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5] }, hints);
  assert(r.errors, '365 days is not a series one answer can carry');
  assert(/coarser step|shorter range/i.test(r.errors.join(' ')), r.errors.join('; '));
});

await test('an open vocabulary collapses to one shape', () => {
  /* Measured: the 27B answered "quarterly" on one prompt and "quarter" on
     another, for the same question. The arithmetic needs one shape. */
  const same = (a, b) => JSON.stringify(normalizeStep(a)) === JSON.stringify(normalizeStep(b));
  assert(same('quarterly', 'quarter') && same('quarter', '3 months'),
    'quarterly, quarter and 3 months are one request');
  assert(same('monthly', 'month') && same('annually', 'year') && same('daily', 'day'));
  assert(JSON.stringify(normalizeStep('10 days')) === '{"unit":"day","n":10}',
    JSON.stringify(normalizeStep('10 days')));
  assert(JSON.stringify(normalizeStep('10-day')) === '{"unit":"day","n":10}',
    JSON.stringify(normalizeStep('10-day')));
  /* Nothing recognisable must be null, never a guess. */
  for (const bad of ['fortnight', 'whenever', '', null, 'null'])
    assert(normalizeStep(bad) === null, `${JSON.stringify(bad)} -> ${JSON.stringify(normalizeStep(bad))}`);
});

await test('quarters align to the calendar, not to the range', () => {
  /* "quarterly" means Jan-Mar, not whatever three months the range opens on. */
  const q = expandCadence({ start: '2025-01-01', end: '2025-12-31' }, 'quarterly');
  assert(q.windows.length === 4, JSON.stringify(q.windows));
  assert(q.windows[0].label === 'Q1 2025' && q.windows[0].start === '2025-01-01',
    JSON.stringify(q.windows[0]));
  assert(q.windows[3].label === 'Q4 2025' && q.windows[3].end === '2025-12-31',
    JSON.stringify(q.windows[3]));
});

await test('seasons are meteorological, and a part-season is dropped', () => {
  const s = expandCadence({ start: '2025-01-01', end: '2025-12-31' }, 'season');
  /* DJF needs the previous December, which is outside the range, so a calendar
     year holds three whole seasons and not four. */
  assert(s.windows.length === 3, JSON.stringify(s.windows.map((w) => w.label)));
  assert(s.windows.map((w) => w.label).join(',') === 'MAM 2025,JJA 2025,SON 2025',
    JSON.stringify(s.windows.map((w) => w.label)));
  /* Given the December, winter is whole and is named for the year it ends in. */
  const w = expandCadence({ start: '2024-12-01', end: '2025-02-28' }, 'season');
  assert(w.windows.length === 1 && w.windows[0].label === 'DJF 2025',
    JSON.stringify(w.windows));
});

await test('the model supplies the step when no pattern recognised it', async () => {
  /* The hole the deterministic scan leaves: nothing here matches "fortnightly"
     or "split by quarter", and before `per` existed they were silently answered
     as one number. */
  const hints = preParse('mean rainfall in Iowa in 2025 with a fortnightly breakdown', CLOCK);
  assert(hints.cadence === undefined, `the parser must not claim this: ${hints.cadence}`);
  const r = await verify({ source: 'nam', variable: 'APCP', op: 'mean', over: 'whole-area',
    region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5], per: '2 weeks' }, hints);
  assert(!r.errors, JSON.stringify(r.errors));
  assert(r.query.windows.length === 26, `expected 26 fortnights, got ${r.query.windows.length}`);
});

await test('the parser beats the model when both have an opinion', async () => {
  /* Deterministic wins: the same question must not resolve two ways because a
     model guessed differently on a retry. */
  const hints = preParse('mean rainfall each month in Iowa in 2025', CLOCK);
  assert(hints.cadence === 'month');
  const r = await verify({ source: 'nam', variable: 'APCP', op: 'mean', over: 'whole-area',
    region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5], per: 'year' }, hints);
  assert(!r.errors, JSON.stringify(r.errors));
  assert(r.query.windows.length === 12,
    `the question said months, so months it is: got ${r.query.windows.length}`);
});

await test('a step nobody understands is refused, not ignored', async () => {
  const hints = preParse('mean rainfall in Iowa in 2025', CLOCK);
  const r = await verify({ source: 'nam', variable: 'APCP', op: 'mean', over: 'whole-area',
    region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5], per: 'fortnight' }, hints);
  assert(r.errors, 'silently answering one number is the bug this replaces');
  assert(/fortnight/.test(r.errors.join(' ')) && /day, week, month/.test(r.errors.join(' ')),
    r.errors.join('; '));
});

await test('the coverage rules in the prompt come from the catalog', async () => {
  /* They were hand-written and went stale: the prompt said only gfs covered
     anywhere outside North America while the generated list above it called
     era5 the default there. A contradiction the model was then retried for. */
  const rules = coverageRules();
  /* Derived, so it cannot contradict the catalog the way the hand-written
     version did once ERA5 landed. */
  const globals = SOURCE_FAMILIES
    .filter((f) => f.coverage.bbox[0] <= -179 && f.coverage.bbox[2] >= 179).map((f) => f.id);
  const regional = SOURCE_FAMILIES
    .filter((f) => !globals.includes(f.id)).map((f) => f.id);
  assert(globals.includes('era5') && globals.includes('gfs'),
    `era5 and gfs both reach anywhere on earth: ${globals.join(', ')}`);
  for (const id of globals)
    assert(new RegExp(`earth: [^.]*\\b${id}\\b`).test(rules),
      `${id} must be listed as global: ${rules}`);
  for (const id of regional)
    assert(new RegExp(`North America only: [^.]*\\b${id}\\b`).test(rules),
      `${id} must be listed as North America only: ${rules}`);
  /* Every family's real span, so a coverage change cannot leave the prompt
     claiming something else. */
  for (const f of SOURCE_FAMILIES)
    assert(rules.includes(`${f.id} ${f.coverage.start.slice(0, 4)}`),
      `${f.id} must carry its real start year: ${rules}`);
  assert(!/Only gfs/.test(rules), `the stale claim must not be regenerated: ${rules}`);
});

await test('expandCadence keeps only whole periods, at both ends', () => {
  const m = expandCadence({ start: '2026-01-15', end: '2026-04-10' }, 'month');
  /* January is ragged at the start and April at the end; February and March are
     whole. */
  assert(m.windows.length === 2, JSON.stringify(m.windows));
  assert(m.windows[0].label === 'Feb 2026' && m.windows[1].label === 'Mar 2026',
    JSON.stringify(m.windows.map((w) => w.label)));

  const y = expandCadence({ start: '2020-01-01', end: '2022-12-31' }, 'year');
  assert(y.windows.length === 3 && y.windows[0].label === '2020', JSON.stringify(y.windows));

  const d = expandCadence({ start: '2026-03-01', end: '2026-03-05' }, 'day');
  assert(d.windows.length === 5 && d.windows[0].start === d.windows[0].end,
    JSON.stringify(d.windows));

  const none = expandCadence({ start: '2026-09-02', end: '2026-09-20' }, 'month');
  assert(none.error && /whole month/.test(none.error), JSON.stringify(none));
});

console.log('\n[a live archive cannot claim data it does not have]');

await test('lagDays keeps a window past the real record out of reach', () => {
  /* ERA5 declares end: null -- still being produced -- but its data runs
     weeks behind. Trusting null answered yesterday with fill values. */
  const laggy = {
    id: 'laggy', title: 'Laggy', grid: { nx: 4, ny: 4, itemsize: 4 },
    url: 'https://example.invalid/{YYYYMMDD}.grib2', cadenceHours: 6,
    coverage: { bbox: [-180, -90, 180, 90], resolutionDeg: 0.25,
      start: '2000-01-01', end: null, lagDays: 30 },
    variables: ['TMP'], levels: ['surface'],
  };
  const now = new Date('2026-08-28T12:00:00Z');

  assert(coverageEnd(laggy.coverage, { now: now.getTime() }) === '2026-07-29',
    coverageEnd(laggy.coverage, { now: now.getTime() }));

  /* A family with no lag is still current to today. */
  assert(coverageEnd({ start: '2000-01-01', end: null }, { now: now.getTime() })
    === '2026-08-28');
  /* A closed archive is untouched by lag. */
  assert(coverageEnd({ start: '1979-01-01', end: '2023-12-31' }) === '2023-12-31');
});

await test('a window is never asked for past the end of the data', async () => {
  /* "from the beginning of 2026 until now" resolves to a bare year, and a bare
     year became the whole calendar year -- so the window ran to 2026-12-31 and
     the series carried 432 NAM cycles dated into the future. A third of 1,460
     files, every one a request that cannot succeed. The year clamp could not
     catch it because the horizon falls inside the current year. */
  const hints = preParse('mean rainfall from the beginning of 2026 until now in Iowa',
    { now: new Date('2026-09-14T12:00:00Z') });
  assert(JSON.stringify(hints.years) === '[2026,2026]', JSON.stringify(hints.years));

  const r = await verify({ source: 'nam', variable: 'APCP', op: 'mean',
    over: 'whole-area', region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5] }, hints);
  assert(!r.errors, JSON.stringify(r.errors));
  const today = new Date().toISOString().slice(0, 10);
  assert(r.query.time.end <= today,
    `window must not reach past today, got ${r.query.time.end}`);
  assert(r.notes.some((n) => /2026-12-31/.test(n)),
    `the clamp must say what it dropped: ${JSON.stringify(r.notes)}`);

  const future = r.query.candidates[0].urls.filter((u) => {
    const m = u.match(/(20\d{6})/);
    if (!m) return false;
    return `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}` > today;
  });
  assert(future.length === 0, `${future.length} files dated in the future: ${future[0]}`);
});

await test('a window entirely in the future is refused, not clamped to nothing', async () => {
  /* Caught before the horizon clamp by the coverage check, which is fine -- the
     property under test is that it is refused and says why, not which guard
     got there first. */
  const hints = preParse('mean rainfall in Iowa in 2030');
  const r = await verify({ source: 'nam', variable: 'APCP', op: 'mean',
    over: 'whole-area', region: 'Iowa', bbox: [-96.6, 40.4, -90.1, 43.5] }, hints);
  assert(r.errors, 'a year that has not happened cannot be answered');
  assert(/2030/.test(r.errors.join(' ')), r.errors.join('; '));
});

await test('eligibility is decided by date, not by year', () => {
  /* A year comparison cannot express an archive that stopped mid-year. With
     era5 declaring a 45-day lag its record ends in July, and a year check
     read that as "covers 2026" -- so August was offered, costed at 3.1 GB and
     refused by the budget gate, for an archive the day-granular overlap() in
     stitch.mjs would never have read from. */
  const mid = {
    id: 'mid', title: 'Mid-year stop', grid: { nx: 4, ny: 4, itemsize: 4 },
    url: 'https://example.invalid/{YYYYMMDD}.grib2', cadenceHours: 6,
    coverage: { bbox: [-180, -90, 180, 90], resolutionDeg: 0.25,
      start: '2000-01-01', end: '2026-07-31' },
    variables: ['TMP'], levels: ['surface'],
  };
  const eligible = (start, end) => familiesFor(
    { bbox: [102, 8, 110, 23], variable: 'TMP', time: { start, end } },
    { families: [mid] }).length === 1;

  assert(eligible('2026-07-01', '2026-07-31'), 'July is inside the record');
  assert(!eligible('2026-08-01', '2026-08-31'),
    'August is past 2026-07-31 and must not be offered, same year or not');
  /* The start bound is a date too: this archive begins 2000-01-01. */
  assert(!eligible('1999-01-01', '1999-12-31'), '1999 is before the record');
});

await test('era5 declares its lag, so a recent window is not silently fill', () => {
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  assert(era5.coverage.end === null, 'era5 is still being produced');
  assert(Number.isFinite(era5.coverage.lagDays) && era5.coverage.lagDays > 0,
    `era5 must declare how far behind it runs, got ${era5.coverage.lagDays}`);
});


console.log('\n[fallback rungs]');

await test('a space rung restates the cell size it actually read', () => {
  /* The note is the whole honesty mechanism for a space rung, and it was built
     from the FAMILY's resolution by verify(), which runs before the rung is
     chosen. Taking the 1.50 degree rung therefore printed "0.25 degrees, about
     28 km" over a read that is a 167 km cell -- a precision claim the read does
     not have, which is worse than offering no rung at all. */
  const paris = [2.2, 48.8, 2.5, 49.0];
  const family = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  const fine = subCellNote(family.coverage.resolutionDeg, paris, family.title);
  assert(fine === 'the area is smaller than one ERA5 reanalysis (ECMWF, Google ARCO copy) ' +
    'cell (0.25 degrees, about 28 km), so this is the value of the single cell ' +
    'covering it rather than an average across the place', `fine note says: ${fine}`);

  const query = { variable: 'TMP', bbox: paris,
    time: { start: '1991-01-01', end: '2020-12-31' },
    resample: { every: 'day', op: 'max' } };
  const rung = useVariant('era5', query, '1p5deg')?.variant;
  assert(rung, 'the 1.50 degree rung must answer this question');
  const coarse = subCellNote(rung.resolutionDeg, paris, rung.title);
  assert(coarse === 'the area is smaller than one 1.50 degree grid cell ' +
    '(1.50 degrees, about 167 km), so this is the value of the single cell ' +
    'covering it rather than an average across the place', `coarse note says: ${coarse}`);
  assert(subCellNote(0.25, [0, 0, 40, 40], 'ERA5') === null,
    'a box larger than a cell needs no note');
});

await test('the space rungs are offered, with their own grid', () => {
  const q = {
    variable: 'TMP', bbox: [2.2, 48.8, 2.5, 49.0],
    time: { start: '1991-01-01', end: '2020-12-31' },
    resample: { every: 'day', op: 'max' },
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
  };
  const ids = variantsFor('era5', q).map((v) => v.id);
  for (const want of ['6h', '0p7deg', '1p5deg'])
    assert(ids.includes(want), `no ${want} rung; got ${ids.join(', ')}`);

  const v = useVariant('era5', q, '1p5deg');
  assert(v, '1p5deg refused a question it can answer');
  assert(v.candidates[0].grid.nx === 240 && v.candidates[0].grid.ny === 121,
    `rung carried grid ${JSON.stringify(v.candidates[0].grid)}, not its own 240x121`);
  assert(v.variant.kind === 'space', `1p5deg is kind ${v.variant.kind}`);
  assert(v.source.includes('240x121'), `1p5deg read ${v.source}`);
});

await test('a space rung says how much less it reads, not how much less often', () => {
  /* cheaperBy used to be cadenceHours / family.cadenceHours, which is 6 for
     both space rungs and describes neither. The coarse stores are also chunked
     across time -- [8, 240, 121] against [1, 721, 1440] -- so the saving is far
     larger than the cell-count ratio. Every saving is against the hourly store,
     which is the baseline the card names. Measured over Paris 1991-2020. */
  const q = {
    variable: 'TMP', bbox: [2.2, 48.8, 2.5, 49.0],
    time: { start: '1991-01-01', end: '2020-12-31' },
    resample: { every: 'day', op: 'max' },
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
  };
  const by = Object.fromEntries(variantsFor('era5', q).map((v) => [v.id, v.cheaperBy]));
  const hourlyGb = 728.13;
  const rungsByCost = [
    ['6h', 121.36], ['12h', 60.68], ['24h', 30.34],
    ['0p7deg', 15.32], ['1p5deg', 3.39],
  ];
  for (let i = 1; i < rungsByCost.length; i++) {
    const [dearer] = rungsByCost[i - 1], [cheaper] = rungsByCost[i];
    assert(by[cheaper] > by[dearer],
      `${cheaper} costs less than ${dearer} but declares ${by[cheaper]}x against ${by[dearer]}x`);
  }
  for (const [id, gb] of rungsByCost)
    assert(by[id] === Math.round(hourlyGb / gb),
      `${id} declares ${by[id]}x, but ${hourlyGb} / ${gb} GB rounds to ${Math.round(hourlyGb / gb)}x`);
});

await test('a time rung is still a time rung', () => {
  const q = { resample: { every: 'day', op: 'max' } };
  const six = variantsFor('era5', q).find((v) => v.id === '6h');
  assert(six.kind === 'time', `6h is kind ${six.kind}`);
  assert(six.canAnswer, '6h must still answer a daily maximum');
});

await test('a rung replaces the candidates, not just the source', () => {
  /* planResult costs a query by discovering its CANDIDATES. A swap that left
     them pointing at the finest store re-found that store, re-costed it, and
     reported the same chunk count -- so the rung looked like it did nothing.
     Measured after the fix: 35,064 chunks hourly against 5,844 at 6-hourly. */
  const q = { source: 'era5', variable: 'TMP', bbox: [2.22, 48.82, 2.47, 48.90],
    time: { start: '2017-01-01', end: '2020-12-31' },
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' },
    candidates: [{ url: 'https://example.invalid/full_37-1h-0p25deg.zarr-v3',
      urls: ['https://example.invalid/full_37-1h-0p25deg.zarr-v3'],
      family: 'era5', variable: '2m_temperature' }] };

  const v = useVariant('era5', q, '6h');
  assert(v, 'the 6h rung must be usable for a daily maximum');
  assert(v.candidates.length === 1, `expected one candidate, got ${v.candidates.length}`);
  assert(!/full_37-1h/.test(JSON.stringify(v.candidates)),
    'no candidate may still point at the hourly store');
  assert(v.candidates[0].url === v.source, 'the candidate and the source must agree');
  assert(v.candidates[0].variable === '2m_temperature', 'the store spelling must travel');
  assert(v.variant.id === '6h', 'the rung must be recorded on the query');
});

await test('a rung that cannot answer returns null rather than a wrong query', () => {
  assert(useVariant('era5', { resample: { every: 'day', op: 'max' } }, 'nope') === null,
    'an unknown rung is not a query');
});

await test('12-hourly is the six-hourly store read every other step', () => {
  const q = {
    variable: 'TMP', bbox: [2.2, 48.8, 2.5, 49.0],
    time: { start: '1991-01-01', end: '2020-12-31' },
    resample: { every: 'day', op: 'max' },
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
  };
  const v = useVariant('era5', q, '12h');
  assert(v, '12h refused a question it can answer');
  assert(v.source.includes('1959-2022-6h-1440x721'),
    `12h read ${v.source}, not the six-hourly store`);
  assert(v.candidates[0].url === v.source, '12h candidate and source disagree');
  assert(v.time.step === 2, `12h set step ${v.time.step}`);
  assert(q.time.step === undefined, 'choosing 12h changed the original window');
  assert(v.variant.cadenceHours === 12, `12h is ${v.variant.cadenceHours}-hourly`);
  assert(v.variant.step === 2, `12h reports step ${v.variant.step}`);
  assert(/00Z and 12Z/.test(v.variant.biasNote), `12h note is: ${v.variant.biasNote}`);
  assert(/one-sided/.test(v.variant.biasNote), '12h omits the one-sided error');
  assert(!/\d+(?:\.\d+)? K/.test(v.variant.biasNote), '12h has an unmeasured kelvin figure');
});

await test('one reading a day is offered, and refused for a daily maximum', () => {
  /* The ladder shows a rung that cannot answer rather than hiding it: "this
     would be cheaper but answers something else" is what a person making a
     trade needs. 00Z only is measured at 6.8 K low (budget.mjs:269), so it is
     refused for a daily extreme and offered for a monthly mean. */
  const extreme = {
    resample: { every: 'day', op: 'max' },
    time: { start: '1991-01-01', end: '2020-12-31' },
  };
  const day = variantsFor('era5', extreme).find((v) => v.id === '24h');
  assert(day, 'no 24h rung at all');
  assert(!day.canAnswer, '24h must not claim to answer a daily maximum');
  assert(/6\.8 K|fixed hour/.test(day.why ?? ''), `24h reason is: ${day.why}`);
  assert(useVariant('era5', extreme, '24h') === null,
    '24h turned a refused daily maximum into a query');

  const monthly = {
    resample: { every: 'month', op: 'mean' },
    time: { start: '1991-01-01', end: '2020-12-31' },
  };
  const ok = variantsFor('era5', monthly).find((v) => v.id === '24h');
  assert(ok?.canAnswer, 'a monthly mean can be built from one reading a day');
  const v = useVariant('era5', monthly, '24h');
  assert(v?.time.step === 4, `24h set step ${v?.time.step}`);
  assert(v.source.includes('1959-2022-6h-1440x721'),
    `24h read ${v.source}, not the six-hourly store`);
  assert(/00Z only/.test(v.variant.biasNote), '24h does not say which hour it reads');
  assert(/one-sided/.test(v.variant.biasNote), '24h omits the one-sided error');
});

await test('a composed rung inherits its base rung\'s coverage', () => {
  /* The six-hourly store stops at 2021. A 12-hourly rung is that store with a
     stride, so it stops there too -- and says so by being shown disabled,
     rather than by being offered and reading fill. */
  const after = {
    resample: { every: 'day', op: 'max' },
    time: { start: '2022-01-01', end: '2022-12-31' },
  };
  const v = variantsFor('era5', after).find((x) => x.id === '12h');
  assert(v, '12h disappeared instead of being shown disabled');
  assert(!v.canAnswer, '12h claimed a window its base store does not hold');
  assert(/1959-01-01.*2021-12-31/.test(v.why ?? ''), `12h reason is: ${v.why}`);
  assert(useVariant('era5', after, '12h') === null,
    '12h turned an uncovered window into a query');
});

await test('a composed rung refuses an unknown base and a cycle', () => {
  const family = { id: 'test-composed-rung', grid: { nx: 1, ny: 1, itemsize: 4 },
    variants: [{ id: 'child', from: 'missing', samples: 'raw', cadenceHours: 12 }] };
  SOURCE_FAMILIES.push(family);
  try {
    let message = '';
    try { variantsFor(family.id); } catch (e) { message = e.message; }
    assert(/unknown rung "missing"/.test(message), `unknown base gave: ${message}`);
    family.variants = [
      { id: 'child', from: 'parent', samples: 'raw', cadenceHours: 12 },
      { id: 'parent', from: 'child', samples: 'raw', cadenceHours: 6 },
    ];
    message = '';
    try { variantsFor(family.id); } catch (e) { message = e.message; }
    assert(/composes onto itself/.test(message), `cycle gave: ${message}`);
  } finally {
    SOURCE_FAMILIES.pop();
  }
});

await test('families advertise measurements they can compute from stored inputs', () => {
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  assert(!era5.variables.includes('WIND'), 'wind is not stored on era5');
  for (const id of ['era5', 'nldas3', 'aorc']) {
    const f = SOURCE_FAMILIES.find((x) => x.id === id);
    for (const variable of ['WIND', 'RH', 'DPT', 'SPFH', 'HINDEX', 'WCHILL'])
      assert(answerable(f).includes(variable), `${id} must answer ${variable}`);
  }
  const hrrr = SOURCE_FAMILIES.find((f) => f.id === 'hrrr');
  assert(answerable(hrrr).includes('HINDEX') && answerable(hrrr).includes('WCHILL'), 'HRRR derived');
  assert(readAs(hrrr, 'RH').variable === 'RH' && !readAs(hrrr, 'RH').derived, 'stored wins');
  assert(readAs(era5, 'RH').derived.from.join() === '2m_temperature,2m_dewpoint_temperature', 'ERA5 dew point');
  const nldas = readAs(SOURCE_FAMILIES.find(f => f.id === 'nldas3'), 'RH');
  assert(nldas.derived.recipe === 1 && nldas.derived.from.join() === 'Tair,Qair,PSurf', 'NLDAS specific humidity');
  assert(readAs(hrrr, 'WCHILL').derived.levels.join() ===
    '2 m above ground,10 m above ground,10 m above ground', 'per-input GRIB levels');
  for (const f of SOURCE_FAMILIES) for (const id of Object.keys(DERIVED)) {
    if (!answerable(f).includes(id) || f.variables.includes(id)) continue;
    const read = readAs(f, id);
    const storeNames = f.variables.map(name => f.variableMap?.[name] ?? name);
    assert(read.derived && storeNames.includes(read.variable), `${f.id}/${id} variable leaked`);
    assert(read.derived.from.every(name => storeNames.includes(name)), `${f.id}/${id} input leaked`);
  }
  const ids = familiesFor({ variable: 'RH', bbox: [-94, 41, -93, 42],
    time: { start: '2005-07-01', end: '2005-07-02' } }).map(f => f.id);
  assert(['nldas3', 'aorc', 'era5'].every(id => ids.includes(id)), ids.join(','));
});

await test('NAM and RAP do not advertise unreadable shared wind messages', () => {
  for (const id of ['nam', 'rap']) {
    const family = SOURCE_FAMILIES.find(f => f.id === id);
    for (const variable of ['UGRD', 'VGRD', 'WIND', 'WCHILL'])
      assert(!answerable(family).includes(variable), `${id} must not offer ${variable}`);
    assert(answerable(family).includes('RH') && answerable(family).includes('HINDEX'),
      `${id} still answers humidity and heat index`);
  }
  const ids = familiesFor({ variable: 'WIND', bbox: [-94, 41, -93, 42],
    time: { start: '2024-07-01', end: '2024-07-01' } }).map(f => f.id);
  assert(!ids.includes('nam') && !ids.includes('rap') && ids.includes('hrrr'), ids.join(','));
  const nam = sourceOverview({ variable: 'WIND', bbox: [-94, 41, -93, 42],
    time: { start: '2024-07-01', end: '2024-07-01' } }).find(f => f.id === 'nam');
  assert(/one GRIB message/i.test(nam.reasons.join(' ')), nam.reasons.join(' '));
});

await test('a derived variable resolves to both store spellings', () => {
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  const c = componentsIn(era5, 'WIND');
  assert(Array.isArray(c) && c.length === 2, `two names: ${JSON.stringify(c)}`);
  assert(c[0] === '10m_u_component_of_wind', `u: ${c[0]}`);
  assert(c[1] === '10m_v_component_of_wind', `v: ${c[1]}`);
  assert(componentsIn(era5, 'TMP') === null, 'a stored variable has no components');
});

await test('a candidate for a derived variable carries both names', () => {
  const cands = candidatesFor({ variable: 'WIND',
    bbox: [-90.14, 29.87, -89.63, 30.2],
    time: { start: '2018-01-01', end: '2018-01-31' } })
    .filter((c) => c.family === 'era5');
  assert(cands.length > 0, 'era5 must offer a candidate for WIND');
  const c = cands[0];
  assert(c.derived, `the candidate must carry its components: ${JSON.stringify(c)}`);
  assert(c.derived.id === 'WIND' && c.derived.kind === 'magnitude',
    `derived: ${JSON.stringify(c.derived)}`);
  assert(c.derived.from[0] === '10m_u_component_of_wind'
    && c.derived.from[1] === '10m_v_component_of_wind',
    `store names, in order: ${JSON.stringify(c.derived.from)}`);
  /* `variable` stays a single real array name so every existing reader of it
     keeps working; the adapter prefers `derived` when it is present. */
  assert(c.variable === '10m_u_component_of_wind',
    `variable must still name one real array: ${c.variable}`);
});

await test('a candidate for a stored variable carries no components', () => {
  const cands = candidatesFor({ variable: 'TMP',
    bbox: [-90.14, 29.87, -89.63, 30.2],
    time: { start: '2018-01-01', end: '2018-01-31' } });
  assert(cands.every((c) => !c.derived),
    'an ordinary variable must not acquire a derived descriptor');
});

await test('every read of a derived variable carries its components', () => {
  /* The gap this closes, measured 2026-10-04: candidatesFor was taught about
     derived variables and the three OTHER places that build a read were not --
     readSegment and the fallback scan in stitch.mjs, and readOne in
     crosscheck.mjs. A wind-speed question planned correctly as WIND then
     reached the store through stitch and asked it for an array called "WIND":
     `array "WIND" is not in this store`, after the plan had promised an answer.
     readAs is the one helper they all spread, so `derived` cannot be dropped
     by taking `variable` without it. */
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  const wind = readAs(era5, 'WIND');
  assert(wind.variable === '10m_u_component_of_wind',
    `variable must name a real array: ${wind.variable}`);
  assert(wind.derived?.from?.length === 2,
    `and carry both components: ${JSON.stringify(wind.derived)}`);
  assert(wind.derived.id === 'WIND', `and its id: ${wind.derived.id}`);

  const tmp = readAs(era5, 'TMP');
  assert(tmp.variable === '2m_temperature', `a stored variable resolves: ${tmp.variable}`);
  assert(!('derived' in tmp), 'and acquires no components');
});

await test('a rung swap keeps a derived variable derived', () => {
  /* The fifth place that builds a read, and the last one found. A rung swap
     builds a whole new query AND a new candidate for the coarser store, so it
     re-resolves the variable -- and resolving it with variableIn passed WIND
     through unchanged. Reported 2026-10-04 with a screenshot:
     `array "WIND" is not in this store`, naming the SIX-HOURLY ERA5 store,
     after the rung had been chosen on the card. */
  const q = { source: 'era5', variable: 'WIND',
    bbox: [-90.14, 29.87, -89.63, 30.2],
    time: { start: '2017-01-01', end: '2021-12-31' },
    reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } };
  const swapped = useVariant('era5', q, '6h');
  assert(swapped, 'the 6-hourly rung must be able to answer this');
  assert(swapped.variable === 'WIND',
    `the query keeps the catalog's name for the measurement: ${swapped.variable}`);
  assert(swapped.derived?.from?.length === 2,
    `and carries both components: ${JSON.stringify(swapped.derived)}`);
  const c = swapped.candidates[0];
  assert(c.variable === '10m_u_component_of_wind' && c.derived?.from?.length === 2,
    `the rung's candidate must carry them too: ${JSON.stringify(c)}`);
  assert(c.derived.from.every((n) => /component_of_wind/.test(n)),
    `in the coarser store's own spelling: ${JSON.stringify(c.derived.from)}`);
});

await test('a rung refuses uncomputable measurements and keeps usable recipes', () => {
  const query = { source: 'era5', variable: 'RH', bbox: [2.2, 48.8, 2.5, 49.0],
    time: { start: '2019-07-01', end: '2019-07-02' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  for (const variable of ['RH', 'DPT', 'SPFH', 'HINDEX']) {
    const q = { ...query, variable };
    assert(useVariant('era5', q, '6h') === null,
      `${variable}: the six-hourly store cannot answer this measurement`);
    const offer = variantsFor('era5', q).find((v) => v.id === '6h');
    assert(offer && !offer.canAnswer && offer.why?.includes(`cannot compute ${variable}`),
      `${variable}: the rung must explain its refusal: ${JSON.stringify(offer)}`);
  }
  for (const [variable, inputs] of [
    ['WIND', '10m_u_component_of_wind,10m_v_component_of_wind'],
    ['WCHILL', '2m_temperature,10m_u_component_of_wind,10m_v_component_of_wind'],
  ]) {
    const swapped = useVariant('era5', { ...query, variable }, '6h');
    const read = swapped?.candidates[0];
    assert(read?.derived?.recipe === 0,
      `${variable}: the rung must use its available recipe: ${JSON.stringify(read)}`);
    assert(read.variable === inputs.split(',')[0] && read.derived.from.join() === inputs,
      `${variable}: the rung must use its own array names: ${JSON.stringify(read)}`);
  }
});

await test('resolving a derived variable to one array name is refused', () => {
  /* The root cause of five separate bugs on 2026-10-04, closed at the source.
     variableIn returned anything it did not recognise UNCHANGED, so every
     place that built a read and resolved the variable got `WIND` back as
     though it were an array name -- and the failure surfaced far away, as
     `array "WIND" is not in this store`, with nothing naming the hop that
     dropped the components.

     This is the assertion that makes the SIXTH such site fail where it is
     written rather than where it is read. */
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  let threw = null;
  try { variableIn(era5, 'WIND'); } catch (e) { threw = e; }
  assert(threw, 'a derived variable has no single array; resolving one must throw');
  assert(/readAs/.test(threw.message),
    `and must name the function to use instead: ${threw.message}`);
  assert(/UGRD/.test(threw.message) && /VGRD/.test(threw.message),
    `and what it is made of: ${threw.message}`);

  /* And the ordinary names still resolve, including the components. */
  assert(variableIn(era5, 'UGRD') === '10m_u_component_of_wind', 'a component resolves');
  assert(variableIn(era5, 'TMP') === '2m_temperature', 'a mapped name resolves');
  const hrrr = SOURCE_FAMILIES.find((f) => f.id === 'hrrr');
  assert(variableIn(hrrr, 'TMP') === 'TMP',
    'a family with no map returns the GRIB name unchanged');
});

await test('a rung swap changes the store, not the name of the measurement', () => {
  /* Reported 2026-10-04: a cost card that built fine and then refused to run
     with "no archive here covers that question". The swap wrote the STORE's
     spelling onto the query -- `2m_temperature`, `10m_u_component_of_wind` --
     and every later step that resolves a family BY variable then matched
     nothing, because families list GRIB short names. planSegments found no
     family, and the run refused a question the card had just costed.

     It predates derived variables: TMP does it too, which is why both are
     asserted here. discover() overrides `variable` from the candidate before
     the adapter sees it, so the store spelling never needed to be on the
     query. */
  const base = { source: 'era5', bbox: [-90.14, 29.87, -89.63, 30.2],
    time: { start: '2017-01-01', end: '2021-12-31' },
    reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } };
  for (const [v, store] of [['WIND', '10m_u_component_of_wind'],
    ['TMP', '2m_temperature']]) {
    const swapped = useVariant('era5', { ...base, variable: v }, '6h');
    assert(swapped.variable === v,
      `${v}: the query must keep the measurement's name, got ${swapped.variable}`);
    assert(swapped.candidates[0].variable === store,
      `${v}: the candidate must carry the store's spelling, got ${swapped.candidates[0].variable}`);
    const fams = familiesFor({ bbox: base.bbox, variable: swapped.variable,
      time: base.time });
    assert(fams.some((f) => f.id === 'era5'),
      `${v}: a swapped query must still resolve to a family, got ${
        fams.map((f) => f.id).join(',') || 'none'}`);
  }
});

await test('NO rung swap renames the measurement, for any family or variable', () => {
  /* The invariant, stated once over everything rather than for the two cases
     that happened to be reported. A rung swap changes WHICH STORE is read --
     coarser grid, wider interval -- and nothing about what is being measured.

     It used to write the store's own spelling onto the query, so a swapped
     query could no longer be matched to a family: families list GRIB short
     names, and `2m_temperature` is not one. The card costed fine and the run
     then refused with "no archive here covers that question". 66 family/rung/
     measurement combinations are considered here; the bug was present in every
     answerable swap that had a variableMap. */
  let checked = 0, absent = 0;
  for (const f of SOURCE_FAMILIES) {
    if (!Array.isArray(f.variants) || !f.variants.length) continue;
    for (const v of f.variants) {
      for (const variable of answerable(f)) {
        const q = { source: f.id, variable,
          bbox: [-90.14, 29.87, -89.63, 30.2],
          time: { start: '2019-01-01', end: '2019-12-31' },
          reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
        const swapped = useVariant(f.id, q, v.id);
        if (!swapped) {
          /* A rung is correctly refused when its store lacks an array or
             cannot compute the requested measurement from its arrays. Other
             refusals do not count toward exercising this invariant. */
          const offer = variantsFor(f.id, q).find((r) => r.id === v.id);
          if (offer && /is not in this store|cannot compute/.test(offer.why ?? '')) absent++;
          continue;
        }
        checked++;
        assert(swapped.variable === variable,
          `${f.id}/${v.id}: ${variable} was renamed to ${swapped.variable}`);
        /* And the swapped query must still resolve to a family, which is the
           thing the rename actually broke. */
        const fams = familiesFor({ bbox: q.bbox, variable: swapped.variable,
          time: q.time });
        assert(fams.length > 0,
          `${f.id}/${v.id}: ${swapped.variable} resolves to no family at all`);
        /* The store's spelling belongs on the candidate, which is what the
           reader is handed. */
        const c = swapped.candidates?.[0];
        assert(c && typeof c.variable === 'string' && c.variable.length,
          `${f.id}/${v.id}: the candidate must name an array to open`);
      }
    }
  }
  assert(checked + absent >= 30,
    `expected to exercise every rung; only ${checked} ran and ${absent} were refused for a missing array or uncomputable measurement`);
});

console.log('\n[NLDAS-3: a day filed under its month]');

await test('{YYYYMM} fills the month folder alongside {YYYYMMDD}', () => {
  const f = SOURCE_FAMILIES.find((x) => x.id === 'nldas3');
  const u = fillTemplate(f, { date: '2015-01-31' });
  assert(u === 'https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/hourly/201501/NLDAS_FOR0010_H.A20150131.030.beta.nc', u);
});

await test("dateOfUrl is fillTemplate's inverse, and null for a URL that does not fit", () => {
  const f = SOURCE_FAMILIES.find((x) => x.id === 'nldas3');
  assert(dateOfUrl(f, fillTemplate(f, { date: '2015-01-31' })) === '2015-01-31', 'round trip');
  assert(dateOfUrl(f, fillTemplate(f, { date: '2023-12-01' })) === '2023-12-01', 'another month');
  assert(dateOfUrl(f, 'https://example.com/other.nc') === null, 'foreign url');
  const hrrr = SOURCE_FAMILIES.find((x) => x.id === 'hrrr');
  assert(dateOfUrl(hrrr, fillTemplate(hrrr, { date: '2024-01-01', hour: 6, forecastHour: 3 })) === '2024-01-01',
    'a template with hours and forecast hours');
  const aorc = SOURCE_FAMILIES.find((x) => x.id === 'aorc');
  assert(dateOfUrl(aorc, fillTemplate(aorc, { date: '2020-05-05' })) === null,
    'a per-year store names no day');
});

await test('a window crossing a month boundary is one file per day across both folders', () => {
  const f = SOURCE_FAMILIES.find((x) => x.id === 'nldas3');
  const q = { variable: 'TMP', time: { start: '2015-01-30', end: '2015-02-02' } };
  const urls = seriesFor(f, q);
  assert(urls.length === 4, String(urls.length));
  assert(urls[0].includes('/201501/') && urls[0].includes('A20150130'), urls[0]);
  assert(urls[1].includes('/201501/') && urls[1].includes('A20150131'), urls[1]);
  assert(urls[2].includes('/201502/') && urls[2].includes('A20150201'), urls[2]);
  assert(urls[3].includes('/201502/') && urls[3].includes('A20150202'), urls[3]);
  assert(seriesLengthFor(f, q) === 4, 'and the length agrees');
});

await test('nldas3 is offered for CONUS 2001-2023, between AORC and HRRR, and maps its variables', () => {
  const q = { bbox: [-91.6, 41.6, -91.5, 41.7], variable: 'TMP',
    time: { start: '2015-01-01', end: '2015-01-02' } };
  const ids = familiesFor(q).map((x) => x.id);
  assert(ids.includes('nldas3'), ids.join(','));
  assert(ids.indexOf('aorc') < ids.indexOf('nldas3'), 'AORC (0.00833) ranks ahead: ' + ids.join(','));
  if (ids.includes('hrrr'))
    assert(ids.indexOf('nldas3') < ids.indexOf('hrrr'), 'and HRRR (0.027) behind: ' + ids.join(','));
  const f = SOURCE_FAMILIES.find((x) => x.id === 'nldas3');
  assert(variableIn(f, 'TMP') === 'Tair' && variableIn(f, 'APCP') === 'Rainf', 'TMP/APCP');
  const w = readAs(f, 'WIND');
  assert(w.derived && w.derived.from.join() === 'Wind_E,Wind_N', JSON.stringify(w));
  const late = familiesFor({ ...q, time: { start: '2024-06-01', end: '2024-06-02' } }).map((x) => x.id);
  assert(!late.includes('nldas3'), 'it ends 2023-12-31');
});

await test('a month filter narrows a file-per-cycle series to those months', async () => {
  /* NAM answered "Phoenix, summer 2023" from 856 files -- every cycle from June
     to December -- because the file list ignored the month filter; the Zarr
     readers apply it inside the store, so only file-per-cycle archives read
     the other months, and the summer came out 20 K too cold. */
  const nam = SOURCE_FAMILIES.find((f) => f.id === 'nam');
  const q = { variable: 'TMP', months: [6, 7, 8],
    time: { start: '2023-06-01', end: '2023-12-31' } };
  const urls = seriesFor(nam, q);
  assert(urls.length === 92 * 4, `June to August is 92 days of four cycles, got ${urls.length}`);
  assert(urls.every((u) => /\/nam\.2023(06|07|08)\d\d\//.test(u)), urls.find((u) => !/2023(06|07|08)/.test(u)));
  assert(seriesLengthFor(nam, q) === 92 * 4, `the count the ceiling sees must agree: ${seriesLengthFor(nam, q)}`);
  /* A per-year store holds every month; its reader picks them, so it is still one store. */
  const aorc = SOURCE_FAMILIES.find((f) => f.id === 'aorc');
  assert(seriesLengthFor(aorc, q) === 1, `AORC is one store a year: ${seriesLengthFor(aorc, q)}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
