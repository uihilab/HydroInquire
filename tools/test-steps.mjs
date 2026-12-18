#!/usr/bin/env node
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { checkSteps, outputOf, elevationFrom, relate, anomaly, compare, computeStep, fallbackSteps } from '../lib/steps.mjs';
import { boxAround, insideGeometry, widenBbox, widenGeometry } from '../lib/geometry.mjs';

const [west, south, east, north] = boxAround([-112, 33.45], 25);
assert(Math.abs((north - south) - 0.4492) < 1e-3);
assert(Math.abs((east - west) - 0.5386) < 1e-3);

const alps = [
  { id: 's1', kind: 'place', title: 'Find the Alps', name: 'Alps', widenKm: 100 },
  { id: 's2', kind: 'fetch', title: 'Mean temperature in each cell',
    ask: '1991–2020 mean 2 m temperature per grid cell', area: 's1' },
  { id: 's3', kind: 'elevation', title: 'Find cell elevations', of: 's2' },
  { id: 's4', kind: 'relate', title: 'Fit temperature against elevation', x: 's3', y: 's2' },
];
assert.equal(checkSteps(alps).ok, true);
assert(checkSteps([{ ...alps[0], aroundKm: 25, widenKm: 10 }, alps[1]])
  .errors.some((error) => error.includes('s1') && /aroundKm.*widenKm/.test(error)));
assert(checkSteps([{ ...alps[0], aroundKm: -1, widenKm: 0 }, alps[1]])
  .errors.some((error) => error.includes('s1') && /aroundKm.*positive/.test(error)));
assert.equal(outputOf(alps[1]), 'pending');
assert.equal(outputOf(alps[1], { reduce: { over: ['time'] } }), 'map');
assert.equal(outputOf(alps[1], { reduce: { over: ['time', 'lat', 'lon'] } }), 'number');
assert.equal(outputOf(alps[1], { windows: [{}], reduce: { over: ['time'] } }), 'series');
const stationAlps = [alps[0],
  { id: 's2', kind: 'points', title: 'Find stations', area: 's1', measure: 'temperature', years: [1991, 2020], minYears: .8 },
  { id: 's3', kind: 'station-fetch', title: 'Read station temperatures', of: 's2' },
  { id: 's4', kind: 'elevation', title: 'Read station elevations', of: 's3' },
  { id: 's5', kind: 'relate', title: 'Fit temperatures against elevation', x: 's4', y: 's3' }];
assert(stationAlps.length > 0, 'station steps must be non-empty');
assert.equal(checkSteps(stationAlps).ok, true);
assert.equal(outputOf(stationAlps[1]), 'points');
assert.equal(outputOf(stationAlps[2]), 'map');
assert.equal(outputOf({ ...stationAlps[2], per: 'year', months: [6, 7, 8] }), 'series');
const wrongParent = stationAlps.map((s) => ({ ...s }));
wrongParent[2].of = 's1';
assert.equal(checkSteps(wrongParent).ok, false);
const wrongStationSource = stationAlps.map((s) => ({ ...s }));
wrongStationSource[1].source = 'era5';
assert.equal(checkSteps(wrongStationSource).ok, false);
const fallback = fallbackSteps(stationAlps, 's2', 'only 6 usable stations span 420–780 m', { found: 14, usable: 6, area: 'within 100 km of the Alps' });
assert(fallback.steps.length > 0, 'fallback steps must be non-empty');
assert.equal(fallback.steps.length, 4);
assert.deepEqual(fallback.steps.map((s) => s.id), ['s1', 's2', 's4', 's5']);
assert.equal(fallback.steps[1].kind, 'fetch');
assert.equal(fallback.steps[2].of, 's2');
assert.equal(fallback.steps[3].y, 's2');
assert.equal(checkSteps(fallback.steps).ok, true);
assert.match(fallback.notice, /only 6 usable stations span 420–780 m/);
assert.match(fallback.notice, /We found 14 GHCN stations within 100 km of the Alps, but only 6/);
const noStations = fallbackSteps(stationAlps, 's2',
  'only 0 stations have usable 1991–2020 records',
  { found: 0, area: 'within 50 km of Tibesti Mountains' });
assert.match(noStations.notice,
  /We found no GHCN stations with 1991–2020 temperature records within 50 km of Tibesti Mountains\./);
assert.doesNotMatch(noStations.notice, /only 0 stations/);
// The fallback grid is chosen later, by the read card, so the notice names no cell size.
assert.doesNotMatch(noStations.notice, /\d+ km each/);

const invalid = [
  [[{ ...alps[0], kind: 'guess' }, ...alps.slice(1)], 's1'],
  [[alps[0], { ...alps[1], id: 's1' }, ...alps.slice(2)], 's1'],
  [[alps[0], { ...alps[1], id: 's9' }, ...alps.slice(2)], 's9'],
  [[alps[0], { ...alps[1], ask: '' }, ...alps.slice(2)], 's2'],
  [[alps[0], { ...alps[1], area: 's3' }, ...alps.slice(2)], 's2'],
  [[alps[0], { ...alps[1], bogus: 'era5' }, ...alps.slice(2)], 's2'],
  [[...alps.slice(0, 3), { ...alps[3], x: 's5' }], 's4'],
  [[...alps.slice(0, 3), { ...alps[3], x: 's1' }], 's4'],
  [[...alps, { id: 's5', kind: 'anomaly', title: 'Anomaly', of: 's2', baseline: [2000, 1990] }], 's5'],
  [[...alps, { id: 's5', kind: 'compare', title: 'Compare', of: ['s2'] }], 's5'],
  [[alps[0]], 's1'],
];
for (const [steps, id] of invalid) {
  const result = checkSteps(steps);
  assert.equal(result.ok, false, JSON.stringify(steps));
  assert(result.errors.length > 0, 'selection of errors must be non-empty');
  assert(result.errors.some((e) => e.includes(id)), `${id}: ${result.errors.join('; ')}`);
}
assert.equal(checkSteps([]).ok, false);
const storm = [
  { id: 's1', kind: 'place', title: 'Find Phoenix', name: 'Phoenix' },
  { id: 's2', kind: 'event', title: 'Count storm days', area: 's1',
    parts: [{ measure: 'GUST', daily: 'max', above: 15 }, { measure: 'APCP', daily: 'sum', above: 20 }],
    where: { kind: 'any' }, years: [2021, 2023], months: [7, 8, 9] },
  { id: 's3', kind: 'reports', title: 'Read NOAA reports', of: 's2' },
  { id: 's4', kind: 'compare', title: 'Compare days', of: ['s2', 's3'] },
];
assert.equal(checkSteps(storm).ok, true);
assert.match(checkSteps(storm.map((s) => s.id === 's2' ? { ...s, source: 'hrrr' } : s)).errors.join(' '), /unknown field "source"/);
assert.match(checkSteps(storm.map((s) => s.id === 's2' ? { ...s, parts: [{ measure: 'GUST', daily: 'sum', above: 15 }] } : s)).errors.join(' '), /s2:.*daily/);
assert.equal(checkSteps(storm.map((s) => s.id === 's2' ? { ...s, years: [2023, 2021] } : s)).ok, false);
assert.equal(checkSteps(storm.map((s) => s.id === 's2' ? { ...s, months: [13] } : s)).ok, false);
assert.match(checkSteps(storm.map((s) => s.id === 's3' ? { ...s, of: 's1' } : s)).errors.join(' '), /needs days/);
assert.match(checkSteps(storm.map((s) => s.id === 's3' ? { ...s, types: ['Blizzard Party'] } : s)).errors.join(' '), /Blizzard Party/);
assert.equal(checkSteps([storm[0], storm[1], { id: 's3', kind: 'fetch', title: 'Read', area: 's1', ask: 'Rain per year' },
  { ...storm[3], of: ['s2', 's3'] }]).ok, false);
const stormCompared = computeStep(storm[3], { s2: { days: [
  { date: '2021-07-10', event: true, parts: { GUST: true, APCP: true } }], perSeason: [{ label: '2021' }] },
  s3: { reports: [{ date: '2021-07-10', type: 'Thunderstorm Wind' }] } });
assert.equal(stormCompared.perSeason[0].eventDays, 1);
assert.equal(stormCompared.perSeason[0].eventHit, 1);
assert.equal(checkSteps(Array.from({ length: 13 }, (_, i) => ({ ...alps[1], id: `s${i + 1}`, area: 'globe' }))).ok, false);

const box = [5, 44, 16, 48];
const widened = widenBbox(box, 100);
assert(widened.length > 0, 'widened bbox must be non-empty');
assert(Math.abs(widened[1] - (44 - 100 / 111.32)) < 0.01);
assert(Math.abs(widened[2] - (16 + 100 / (111.32 * Math.cos(48 * Math.PI / 180)))) < 0.01);
const square = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
assert.equal(insideGeometry(widenGeometry(square, [0, 0, 1, 1], 100), 1.5, 0.5), true);
assert.equal(insideGeometry(widenGeometry(square, [0, 0, 1, 1], 30), 1.5, 0.5), false);
assert.equal(insideGeometry(widenGeometry(square, [0, 0, 1, 1], 0), 0.5, 0.5), true);
assert.equal(insideGeometry(widenGeometry(null, [0, 0, 1, 1], 100), 1.5, 0.5), true);
console.log('step checks and widened areas OK');

const x = { values: [0, 500, 1000, 1500], lats: [0, 0, 1, 1], lons: [0, 1, 0, 1], units: 'm' };
const y = { ...x, values: x.values.map((v) => 15 - 0.0065 * v), units: 'K' };
const fit = relate(x, y);
assert(fit.points.length > 0, 'fit points must be non-empty');
assert(Math.abs(fit.slope + 0.0065) < 1e-9);
assert(Math.abs(fit.perKm + 6.5) < 1e-9);
assert(Math.abs(fit.r + 1) < 1e-9);
assert.equal(fit.n, 4);
const pairedX = { values: [0, 1000, 2000], lats: [46, 46.001, 46.002],
  lons: [9, 9.001, 9.002], ids: ['a', 'b', 'c'], units: 'm' };
const pairedY = { ...pairedX, values: [15, 8.5, 2], units: 'degC' };
const pairedFit = relate(pairedX, pairedY);
assert(pairedFit.points.length > 0, 'paired fit points must be non-empty');
assert.equal(pairedFit.n, 3);
assert.deepEqual(pairedFit.points.map((p) => p.x), [0, 1000, 2000]);
assert.equal(pairedFit.basis, 'stations');
const stationMap = { ...pairedY, stations: [
  { id: 'a', lat: 46, lon: 9, elevation: 0 },
  { id: 'b', lat: 46.001, lon: 9.001, elevation: -999.9 },
  { id: 'c', lat: 46.002, lon: 9.002, elevation: 2000 }] };
const stationElevation = computeStep(stationAlps[3], { s3: stationMap });
assert(stationElevation.values.length > 0, 'station elevation values must be non-empty');
assert.deepEqual(stationElevation.values, [0, 2000]);
assert.deepEqual(stationElevation.ids, ['a', 'c']);
assert.equal(relate(stationElevation, stationMap).n, 2);
assert.equal(relate({ ...x, values: [0, 500, NaN, 1500] }, y).n, 3);
// A fit over grid cells needs at least 10 cells, as the station route needs 10 stations:
// a line through two cells reports r = -1 and says nothing (Ahaggar, 2026-11-04).
const fitStep = { id: 's4', kind: 'relate', x: 's3', y: 's2' };
assert.throws(() => computeStep(fitStep, { s3: x, s2: y }),
  /only 4 grid cells.*at least 10/);
const ten = { values: [], lats: [], lons: [], units: 'm' };
for (let i = 0; i < 10; i++) { ten.values.push(i * 150); ten.lats.push(Math.floor(i / 5)); ten.lons.push(i % 5); }
const tenFit = computeStep(fitStep, { s3: ten, s2: { ...ten, values: ten.values.map((v) => 15 - 0.0065 * v), units: 'K' } });
assert.equal(tenFit.n, 10);
assert(Math.abs(tenFit.perKm + 6.5) < 1e-9);
// Stations are counted by their own rule before the fit, so a small station fit still runs.
assert.equal(computeStep(fitStep, { s3: pairedX, s2: pairedY }).n, 3);

const fine = { values: [], lats: [], lons: [], units: 'm' };
for (const lat of [0.125, 0.375, 0.625, 0.875, 1.125, 1.375])
  for (const lon of [0.125, 0.375, 0.625, 0.875, 1.125, 1.375]) {
    fine.lats.push(lat); fine.lons.push(lon);
    fine.values.push(100 * lat + 50 * lon + 100 * lat ** 3);
  }
const blockMeans = [66.2109375, 103.7109375, 287.6953125, 325.1953125];
const coarse = { values: blockMeans.map((v) => 15 - .0065 * v),
  lats: [.375, .375, 1.125, 1.125], lons: [.375, 1.125, .375, 1.125], units: 'K' };
const blockFit = relate(fine, coarse);
assert(blockFit.points.length > 0, 'block fit points must be non-empty');
assert.equal(blockFit.n, coarse.values.length);
const firstBlock = [0, 1, 2].flatMap((row) => [0, 1, 2].map((col) => fine.values[row * 6 + col]));
assert.equal(firstBlock.length, 9);
const firstMean = firstBlock.reduce((sum, v) => sum + v, 0) / firstBlock.length;
assert(Math.abs(firstMean - blockMeans[0]) < 1e-9);
const firstPoint = blockFit.points.find((p) => p.lat === .375 && p.lon === .375);
assert(firstPoint, 'first coarse cell must produce a point');
assert(Math.abs(firstPoint.x - firstMean) < 1e-9);
assert(Math.abs(firstPoint.x - fine.values[7]) > 1);
assert(Math.abs(blockFit.slope + .0065) < 1e-9);
const elevated = elevationFrom({ ...x, values: [9806.65] });
assert(elevated.values.length > 0, 'elevation values must be non-empty');
assert(Math.abs(elevated.values[0] - 1000) < 1e-9);
assert.equal(elevated.units, 'm');
assert.equal(computeStep(alps[2], { s3: { ...x, values: [9806.65] } }).values[0], 1000);

const years = { series: [1850, 1851, 1852, 1853].map((year, i) => ({
  start: `${year}-01-01`, end: `${year}-12-31`, value: i + 10 })), units: 'K' };
const anomalies = anomaly(years, [1850, 1852]);
assert(anomalies.series.length > 0, 'anomaly series must be non-empty');
assert(Math.abs(anomalies.series.slice(0, 3).reduce((a, p) => a + p.value, 0)) < 1e-9);
assert.throws(() => anomaly(years, [1900, 1910]), /baseline/i);
assert.equal(computeStep(alps[3], { s2: { ...ten, values: ten.values.map((v) => 15 - 0.0065 * v), units: 'K' }, s3: ten }).n, 10);
assert.throws(() => computeStep(alps[3], { s2: y }), /s4.*s3/);
const comparison = compare([years, years]);
assert(comparison.series.length > 0, 'comparison series must be non-empty');
assert.equal(comparison.table.length, 0, 'partial windows must not be compared');
console.log('calculation steps OK');

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const rendered = { steps: [] };
const viewSource = html.slice(html.indexOf('function stepsResultHtml('), html.indexOf('function stepsError('));
const stepView = runInNewContext(`${viewSource}\nstepsResultHtml`, { esc: String, fmtNum: String, stepsState: rendered });
const heatStep = { id: 's2', kind: 'event', parts: [{ measure: 'TMP' }] };
assert.doesNotMatch(stepView(heatStep, { result: { perSeason: [{ label: '2021', eventDays: 1, partOnly: { TMP: 0 } }] } }), /Other only/);
const threeStep = { id: 's2', kind: 'event', parts: [{ measure: 'GUST' }, { measure: 'APCP' }, { measure: 'HINDEX' }] };
assert.match(stepView(threeStep, { result: { perSeason: [{ label: '2021', eventDays: 1,
  partOnly: { GUST: 2, APCP: 3, HINDEX: 4 } }] } }), /Heat index only/);
const droppedEdge = stepView(threeStep, { parts: [{ measure: 'GUST', edgeCellsDropped: 3 }],
  result: { perSeason: [] } });
assert.match(droppedEdge, /3 edge cells of the GUST grid were left out because older files place them about 50 m differently\./);
assert.doesNotMatch(stepView(threeStep, { parts: [{ measure: 'GUST' }],
  result: { perSeason: [] } }), /edge cells/);
rendered.steps = [threeStep, { id: 's3', kind: 'reports', of: 's2' }];
const comparedThree = stepView({ kind: 'compare', of: ['s2', 's3'] }, { totals: { partOnly: {} },
  perSeason: [{ label: '2021', eventDays: 1, eventHit: 1, reportDaysFlagged: 1,
    partOnly: { GUST: { hit: 2 }, APCP: { hit: 3 }, HINDEX: { hit: 4 } },
    plusMinusOne: { eventDays: 1, eventHit: 1, reportDaysFlagged: 1,
      partOnly: { GUST: { hit: 2 }, APCP: { hit: 3 }, HINDEX: { hit: 4 } } } }] });
assert.match(comparedThree, /Heat index only confirmed/);
rendered.steps = [
  { id: 'p', kind: 'place', result: { label: 'Phoenix, Arizona' } },
  { id: 'e', kind: 'event', area: 'p', years: [2015, 2023], months: [5, 6, 7, 8, 9],
    parts: [{ measure: 'GUST' }, { measure: 'APCP' }] },
  { id: 'r', kind: 'reports', of: 'e' },
];
rendered.places = { p: { label: 'Phoenix, Arizona', bbox: [-112, 33, -111, 34] } };
const compareSeasons = [
  { label: '2015', eventDays: 2, eventHit: 1, reportDays: 4, reportDaysFlagged: 2,
    partOnly: { GUST: { days: 3, hit: 1 }, APCP: { days: 2, hit: 1 } },
    plusMinusOne: { eventHit: 2, reportDaysFlagged: 3, partOnly: { GUST: { hit: 2 }, APCP: { hit: 2 } } } },
  { label: '2016', eventDays: 3, eventHit: 2, reportDays: 5, reportDaysFlagged: 3,
    partOnly: { GUST: { days: 4, hit: 2 }, APCP: { days: 1, hit: 1 } },
    plusMinusOne: { eventHit: 3, reportDaysFlagged: 4, partOnly: { GUST: { hit: 3 }, APCP: { hit: 1 } } } },
];
const seasonHtml = stepView({ kind: 'compare', of: ['e', 'r'] }, { perSeason: compareSeasons });
assert.match(seasonHtml, /class="answer-lead"[^>]*>Phoenix had <b>5<\/b> storm days/);
assert.match(seasonHtml, /NOAA reported <b>3<\/b>/);
assert.match(seasonHtml, /May–September 2015–2023/);
assert.equal((seasonHtml.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0].match(/<tr>/g) ?? []).length, 2);
assert.equal((seasonHtml.match(/<tfoot>[\s\S]*?<\/tfoot>/)?.[0].match(/<tr>/g) ?? []).length, 1);
/* The final answer repeats the event step's edge-cell note: a person reading
   only the answer must still learn that part of the grid was left out. */
assert.doesNotMatch(seasonHtml, /edge cell/);
rendered.results = { e: { parts: [{ measure: 'GUST', edgeCellsDropped: 1 }, { measure: 'APCP' }] } };
assert.match(stepView({ kind: 'compare', of: ['e', 'r'] }, { perSeason: compareSeasons }),
  /1 edge cell of the GUST grid was left out because older files place it about 50 m differently\./);
rendered.results = {};
/* A saved dataset keeps only the final result, so it carries the note's counts
   itself. */
assert.match(stepView({ kind: 'compare', of: ['e', 'r'] }, { perSeason: compareSeasons },
  { ...rendered, edgeParts: [{ measure: 'GUST', edgeCellsDropped: 2 }] }),
  /2 edge cells of the GUST grid were left out because older files place them about 50 m differently\./);
assert.match(seasonHtml, /<tfoot><tr><th[^>]*>Total<\/th><td class="num">5<\/td>/);
assert.doesNotMatch(seasonHtml, /<td>[^<]*±1 day/);
const seasonWithTotals = stepView({ kind: 'compare', of: ['e', 'r'] },
  { perSeason: compareSeasons, totals: { eventDays: 6, eventHit: 4, reportDays: 10,
    partOnly: {}, plusMinusOne: { eventHit: 5 } } });
assert.match(seasonWithTotals, /Phoenix had <b>6<\/b> storm days/);
assert.match(seasonWithTotals, /<tfoot><tr><th[^>]*>Total<\/th><td class="num">5<\/td>/);
assert.match(html, /#sciAsk,\s*#stepsEdit\s*\{/);
const renderSource = html.match(/function stepsRender\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
assert(renderSource.length > 0, 'stepsRender selection must be non-empty');
assert(!renderSource.includes('${index + 1}.'), 'ordered list must provide step numbers');
/* A finished list cannot be changed or rerun, so its modify box goes away; a list
   stopped partway keeps it, since a change still applies before Continue. */
assert(renderSource.includes("$('stepsModify').classList.toggle('hidden', !stepsState.steps.length || (done && !stepsState.running))"),
  'a finished step list hides the modify prompt, box and buttons');
assert(html.includes('#planBody:empty { display: none; }'), 'an empty card area leaves no gap');
/* One planner: the step list is shown by the plan routes, inside the plan panel. */
const showStepsSource = html.match(/function showSteps\(d, question\) \{[\s\S]*?\n\}/)?.[0] ?? '';
assert(showStepsSource.length > 0, 'showSteps selection must be non-empty');
assert(showStepsSource.includes("$('planSteps').classList.remove('hidden')"));
const planSteps = html.match(/<div class="panel-body hidden" id="planSteps">[\s\S]*?\n  <\/div>/)?.[0] ?? '';
assert(planSteps.length > 0, 'plan-panel step block selection must be non-empty');
assert(planSteps.includes('Do you want to modify this step list?'));
assert(html.includes("if (d.state === 'steps') { showSteps(d, currentQuestion); return; }"), 'typed route shows steps');
assert(html.includes("if (d.state === 'steps') { $('sciOut').innerHTML = ''; showSteps(d, question); return; }"), 'guided route shows steps');
/* The standard run tells the step runner once, on success and on failure. */
const runReadSource = html.match(/async function runRead\([\s\S]*?\n\}/)?.[0] ?? '';
assert(runReadSource.length > 0, 'runRead selection must be non-empty');
assert((runReadSource.match(/takeStepHook\(\)\?\.done\(/g) ?? []).length >= 1);
assert((runReadSource.match(/takeStepHook\(\)\?\.failed\(/g) ?? []).length >= 2);
assert(runReadSource.includes("effort: stepRunHook ? 'scientist' : effort()"),
  'a step run is read at the profile its card was priced at');
const resultSource = html.match(/function stepsResultHtml\(step, result(?:, [^)]*)?\) \{[\s\S]*?\n\}/)?.[0] ?? '';
assert(resultSource.length > 0);
const resultHtml = new Function('esc', 'fmtNum', 'stepsScatter', 'seriesChart', 'stepsLines', `const stepsState = { steps: [], places: {} };\n${resultSource}\nreturn stepsResultHtml;`)(
  String, (n) => n.toLocaleString('en-US'), () => '', () => '', () => '[chart]');
const kelvin = { values: [272.923, 282.687, 290.014], units: 'K' };
assert.equal(resultHtml({ kind: 'fetch' }, kelvin), '<p>3 cells; min -0.2, mean 8.7, max 16.9 °C</p>');
assert.deepEqual(kelvin.values, [272.923, 282.687, 290.014]);
assert.equal(resultHtml({ kind: 'fetch' }, { values: [2, 4], units: 'mm' }),
  '<p>2 cells; min 2, mean 3, max 4 mm</p>');
const foundHtml = resultHtml({ kind: 'points' }, { points: [{ id: 'a' }, { id: 'b' }] });
assert.match(foundHtml, /2 stations found/);
const stationHtml = resultHtml({ kind: 'station-fetch' }, { values: [10, 20], found: 3, units: 'degC' });
assert.match(stationHtml, /2 stations kept of 3/);
assert.match(stationHtml, /min 10\.0, mean 15\.0, max 20\.0 °C/);
const stationYearHtml = resultHtml({ kind: 'station-fetch', per: 'year' },
  { series: [{ label: '2023', start: '2023-06-01', end: '2023-08-31', value: 30, n: 2 }],
    stations: [{ id: 'a' }, { id: 'b' }], found: 3, units: 'degC' });
assert.match(stationYearHtml, /2 stations kept of 3/);
assert.match(stationYearHtml, /\[chart\]/);
assert.equal(resultHtml({ kind: 'elevation' }, { values: [2, 619.165, 3106], units: 'm', ids: ['a', 'b', 'c'] }),
  '<p>3 stations; min 2, mean 1,242, max 3,106 m</p>');
const stationCaption = resultHtml({ kind: 'relate' }, { ...pairedFit, xRange: [0, 2000] });
assert.match(stationCaption, /3 stations, elevation/);
assert.match(stationCaption, /°C per km/);
const fallbackSource = html.match(/function stepsApplyFallback\([\s\S]*?\n\}/)?.[0] ?? '';
assert(fallbackSource.length > 0, 'fallback handler selection must be non-empty');
assert(fallbackSource.includes("notice('warn', 'Using ERA5 grid cells instead of stations.'"));
const fallbackState = { fallbacks: {}, results: {}, queries: {}, steps: stationAlps, index: 1 };
const applyFallback = new Function('stepsState', 'notice', 'esc', 'stepsRender',
  `${fallbackSource}\nreturn stepsApplyFallback;`)(fallbackState,
  (_kind, title, body) => `${title}|${body}`, String, () => {});
applyFallback(stationAlps[1], noStations);
assert.equal(fallbackState.fallbacks.s2.match(/Using ERA5 grid cells instead of stations\./g)?.length, 1);
const durationSource = html.match(/function stepsDuration\(seconds\) \{[\s\S]*?\n\}/)?.[0] ?? '';
assert(durationSource.length > 0, 'stepsDuration must exist');
const cardSource = html.match(/function stepsCodeCard\(step, priced\) \{[\s\S]*?\n\}/)?.[0] ?? '';
assert(cardSource.length > 0, 'code-read card selection must be non-empty');
const codeCard = new Function('fmtNum', 'fmtBytes', 'esc', 'stepsSourceLine', 'renderGate', 'stepsState',
  `${durationSource}\n${cardSource}\nreturn stepsCodeCard;`)((n) => n.toLocaleString('en-US'),
  (n) => `${n} B`, String, () => 'CMIP6 historical models',
  () => '<button class="primary" id="run">Run it</button><div id="runProgress"></div>',
  { steps: [{ id: 's2', kind: 'points', source: 'ghcn' }] });
const stationCard = codeCard({ id: 's3', kind: 'station-fetch', of: 's2' },
  { stationCount: 106, estimate: { chunksTouched: 106, bytesCompressed: 374572944, seconds: 19 } });
assert.match(stationCard, /<dt>From<\/dt><dd>CMIP6 historical models<\/dd>/, 'From is filled from the points step (stubbed line)');
const cached = codeCard({ id: 's2', kind: 'points' }, { estimate: { chunksTouched: 0, bytesCompressed: 0 } });
assert.match(cached, /The station lists are already on this machine; nothing to download\./);
assert.doesNotMatch(cached, /0 files|0 bytes/);
const modelCard = codeCard({ id: 's1', kind: 'model-runs' }, { models: ['A', 'B'],
  excluded: [{ model: 'E3SM-1-1-ECA', reason: 'zero months' }],
  estimate: { chunksTouched: 9, bytesCompressed: 900, seconds: 30 } });
assert.match(modelCard, /Not used: E3SM-1-1-ECA, zero months/);
assert.match(modelCard, /data-choice="quick"/);
assert.equal((modelCard.match(/id="run"/g) ?? []).length, 1, 'a code-read card has the one standard Run button');
assert(!cardSource.includes('id="run"'), 'the Run button comes from renderGate, not a second copy');
/* One progress display during a step run, and no "undefineds" (2026-11-03). */
const progressSource = html.match(/function showProgress\([\s\S]*?\n\}/)?.[0] ?? '';
assert(progressSource.length > 0, 'showProgress selection must be non-empty');
assert(progressSource.includes('if (stepsState.running) return;'), 'a step read shows progress only on its card');
assert(progressSource.includes('Number.isFinite(p.seconds)'), 'no elapsed time prints nothing');
assert(cardSource.includes("step.kind === 'station-fetch'"), 'a station read names where its stations came from');
const duration = new Function('fmtNum', `${durationSource}\nreturn stepsDuration;`)((n) => n.toLocaleString('en-US'));
assert.equal(duration(654), 'about 11 minutes');
assert.equal(duration(30), 'about 30 seconds');
assert(!/data-route="steps"/.test(html), 'the separate steps route is gone');
for (const gone of ['sciStepsRoute', 'stepsAsk', 'stepsDraft'])
  assert(!html.includes(`id="${gone}"`), `${gone} is gone`);
for (const id of ['planSteps', 'stepsEdit', 'stepsRevise', 'stepsStart', 'stepsOut', 'stepsList']) {
  const hits = [...html.matchAll(new RegExp(`id="${id}"`, 'g'))];
  assert(hits.length > 0, `${id} selection must be non-empty`);
  assert.equal(hits.length, 1);
}
const scatter = html.match(/function stepsScatter\([\s\S]*?\n\}/)?.[0] ?? '';
assert(scatter.length > 0, 'scatter function selection must be non-empty');
assert(scatter.includes('--chart-blue') && scatter.includes('--chart-green'));
assert(!/#[0-9a-f]{3,8}\b/i.test(scatter));
const scatterTicksSource = html.match(/function stepsScatterTicks\([\s\S]*?\n\}/)?.[0] ?? '';
assert(scatterTicksSource.length > 0, 'scatter tick helper selection must be non-empty');
const scatterTicks = new Function(`${scatterTicksSource}\nreturn stepsScatterTicks;`)();
const elevationTicks = scatterTicks(2, 3106);
assert(elevationTicks.length > 0, 'elevation ticks must be non-empty');
assert(elevationTicks.at(-1) <= 3500 && elevationTicks.at(-1) >= 3106);
const temperatureTicks = scatterTicks(-4.5, 16.3);
assert(temperatureTicks.length > 0, 'temperature ticks must be non-empty');
assert(temperatureTicks[0] <= -4.5 && temperatureTicks.some((v) => v < 0));
const drawScatter = new Function('esc', `${scatterTicksSource}\n${scatter}\nreturn stepsScatter;`)(String);
const plot = drawScatter({ points: [{ x: 0, y: 273.15 }, { x: 500, y: 278.15 },
  { x: 1000, y: 283.15 }], slope: .01, intercept: 273.15,
  xUnits: 'm', yUnits: 'K', perKm: 10 });
assert(plot.includes('Temperature (°C)'), 'scatter must label the displayed y units');
assert.match(plot, /<text[^>]*>5<\/text>/, 'scatter must show a Celsius tick value');
assert.match(plot, /<text[^>]*>500<\/text>/, 'scatter must show an elevation tick value');
assert([4, 5].includes((plot.match(/ v 4"/g) ?? []).length), 'scatter must mark four or five x ticks');
assert([4, 5].includes((plot.match(/ h 4"/g) ?? []).length), 'scatter must mark four or five y ticks');
assert.match(plot, /aria-label="[^"]*10\.0 °C per km/, 'scatter must include its slope sentence');
const otherUnits = drawScatter({ points: [{ x: 0, y: 2 }, { x: 100, y: 4 }],
  slope: .02, intercept: 2, xUnits: 'm', yUnits: 'mm' });
assert.match(otherUnits, />mm<\/text>/, 'scatter must show other y units directly');
console.log('step page assertions OK');

const cmipSteps = [
  {id:'s1',kind:'model-runs',title:'Read CMIP6 models',experiment:'historical',variable:'tas',years:[1850,2014]},
  {id:'s2',kind:'anomaly',title:'Put models on a common baseline',of:'s1',baseline:[1850,1900]},
  {id:'s3',kind:'ensemble',title:'Combine models',of:'s2',spread:[5,95]},
  {id:'s4',kind:'observations',title:'Read HadCRUT5',dataset:'hadcrut5'},
  {id:'s5',kind:'anomaly',title:'Put observations on the same baseline',of:'s4',baseline:[1850,1900]},
  {id:'s6',kind:'compare',title:'Compare models and observations',of:['s3','s5']},
];
assert(cmipSteps.length > 0,'CMIP6 step selection must be non-empty');
assert.equal(outputOf(cmipSteps[1],undefined,'runs'),'runs');
assert.equal(checkSteps(cmipSteps).ok,true);
assert.equal(checkSteps(cmipSteps.map((s)=>s.id==='s3'?{...s,of:'s4'}:s)).ok,false);
const yearly = (values) => values.map((value,i)=>({start:`${1850+i}-01-01`,end:`${1850+i}-12-31`,value}));
const runs = {runs:[{model:'A',series:yearly([1,2])},{model:'B',series:yearly([2,4])},{model:'C',series:yearly([3,6])}],excluded:[]};
const anomalous = computeStep({id:'s2',kind:'anomaly',of:'s1',baseline:[1850,1851]},{s1:runs});
assert(anomalous.runs.length > 0,'anomalous run selection must be non-empty');
for(const run of anomalous.runs) assert(Math.abs(run.series.reduce((sum,p)=>sum+p.value,0))<1e-9);
const ensemble = computeStep({id:'s3',kind:'ensemble',of:'s1',spread:[5,95]},{s1:runs});
assert(ensemble.series.length > 0,'ensemble selection must be non-empty');
assert.throws(()=>computeStep({id:'s3',kind:'ensemble',of:'s1',spread:[5,95]},
  {s1:{runs:[]}}),/No usable model runs/);
assert.deepEqual(ensemble.series.map((p)=>p.value),[2,4]);
assert(Math.abs(ensemble.band[0].lo-1.1)<1e-9);
assert(Math.abs(ensemble.band[0].hi-2.9)<1e-9);
const cmipComparison = compare([{series:yearly([1,2]),baseline:[1850,1900]},
  {series:yearly([2,3]),baseline:[1850,1900]}]);
assert(cmipComparison.reference.length > 0,'AR6 reference selection must be non-empty');
assert.equal(cmipComparison.reference[0].ar6,.85);
assert.equal(compare([{series:yearly([1,2])},{series:yearly([2,3])}]).reference.length,0);
const gridYears = [2001, 2002, 2003].map((year, i) => ({ label: String(year),
  start: `${year}-06-01`, end: `${year}-08-31`, value: [300.15, 301.15, NaN][i] }));
const stationYears = [2001, 2002, 2003].map((year, i) => ({ label: String(year),
  start: `${year}-06-01`, end: `${year}-08-31`, value: [26.5, 28.5, 29][i] }));
const pairedYears = compare([{ series: gridYears, units: 'K' }, { series: stationYears, units: 'degC' }]);
assert.equal(pairedYears.difference.years.length, 2);
assert.deepEqual(pairedYears.difference.years.map((row) => row.diff), [-0.5, 0.5]);
assert.equal(pairedYears.difference.mean, 0);
assert.deepEqual(pairedYears.difference.missing, ['2003']);
assert.equal(pairedYears.difference.units, 'degC');
assert.deepEqual(pairedYears.converted, ['K→°C']);
assert.equal(pairedYears.series[0].series[0].value, 27);
const fullGrid = Array.from({ length: 20 }, (_, i) => ({ label: String(1995 + i),
  start: `${1995 + i}-01-01`, end: `${1995 + i}-12-31`, value: 300.15 }));
const fullStation = fullGrid.map((row) => ({ ...row, value: 26 }));
const fullComparison = compare([{ series: fullGrid, units: 'K' }, { series: fullStation, units: 'degC' }]);
assert.equal(fullComparison.table.length, 1);
assert.deepEqual(fullComparison.table[0].values, [27, 26]);
const compareHtml = resultHtml({ kind: 'compare' }, pairedYears);
assert.match(compareHtml, /2001/);
assert.match(compareHtml, /-0\.50/);
assert.match(compareHtml, /Series 2 − Series 1/);
assert.match(compareHtml, /Missing years: 2003/);
const historical = Array.from({length:165},(_,i)=>({start:`${1850+i}-01-01`,
  end:`${1850+i}-12-31`,value:1850+i>=1995?.85:0}));
const withPartial = [...historical,{start:'2026-01-01',end:'2026-12-31',value:100}];
const windows = compare([{series:withPartial,baseline:[1850,1900]},
  {series:historical,baseline:[1850,1900]}]).table;
assert(windows.length > 0,'comparison window selection must be non-empty');
const warming = windows.find((row)=>row.window==='1995–2014')?.values ?? [];
assert(warming.length > 0,'warming window values must be non-empty');
assert(warming.every((value)=>Math.abs(value-.85)<1e-12));
const sparseWindow = compare([{series:[historical[0],historical[50]]},
  {series:[historical[0],historical[50]]}]).table;
assert.equal(sparseWindow.length,0,'a window with missing annual values must not be reported');
const linesSource = html.match(/function stepsLines\([\s\S]*?\n\}/)?.[0] ?? '';
assert(linesSource.length > 0,'line chart function selection must be non-empty');
const drawLines = new Function('stepsScatterTicks','esc',`${linesSource}\nreturn stepsLines;`)(scatterTicks,String);
const lines = drawLines([{series:yearly([0,1]),color:'--chart-blue-main'},
  {series:yearly([.1,.9]),color:'--chart-green-main'}],{band:[{start:'1850-01-01',lo:-.2,hi:.2},{start:'1851-01-01',lo:.8,hi:1.2}]});
assert.match(lines,/--chart-blue-main/);
assert.match(lines,/--chart-green-main/);
assert.match(lines,/<polygon/);
assert.match(lines,/1850/);
assert(!/#[0-9a-f]{3,8}\b/i.test(lines));
/* A 1850–2014 series labels no year past its data (it used to run to 2050). */
const longRun = drawLines([{series:Array.from({length:165},(_,i)=>({start:`${1850+i}-01-01`,value:i/100}))}]);
const yearTicks = [...longRun.matchAll(/text-anchor="middle"[^>]*>(\d{4})</g)].map((m)=>+m[1]);
assert(yearTicks.length > 0, 'year tick selection must be non-empty');
assert(Math.max(...yearTicks) <= 2014 && Math.min(...yearTicks) >= 1850, `year ticks ${yearTicks}`);
const cmipResultSource = html.match(/function stepsResultHtml\([\s\S]*?\n\}/)?.[0] ?? '';
assert(cmipResultSource.length > 0,'result renderer selection must be non-empty');
const drawResult = new Function('stepsLines','fmtNum','esc',`const stepsState = { steps: [], places: {} };\n${cmipResultSource}\nreturn stepsResultHtml;`)(drawLines,String,String);
const runAnomaliesHtml = drawResult({kind:'anomaly'},anomalous);
assert.match(runAnomaliesHtml,/3 model anomalies/);
assert.match(runAnomaliesHtml,/<svg/);
assert.match(html,/A quick look: 12 models/);
assert.match(html,/Models give surface air temperature/);

/* A pick of only a step archive (GHCN) must not throw in the tile note (2026-11-03). */
{
  const pickedSource = html.match(/function refreshPicked\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert(pickedSource.length > 0, 'refreshPicked selection must be non-empty');
  const note = { innerHTML: '' };
  const refresh = new Function('sci', '$', 'esc', `${pickedSource}\nreturn refreshPicked;`)(
    { route: 'guided', picked: ['ghcn'], families: [{ id: 'era5', title: 'ERA5', resolutionDeg: 0.25, tiled: false }],
      stepFamilies: [{ id: 'ghcn', title: 'GHCN-Daily stations', usedBy: 'the step that finds and reads weather stations' }] },
    () => note, String);
  refresh();
  assert.match(note.innerHTML, /GHCN-Daily stations/);
  assert.match(note.innerHTML, /finds and reads weather stations/);
  const runWiring = html.match(/async function stepsCodeRead\([\s\S]*?\n\}/)?.[0] ?? '';
  assert(runWiring.includes("$('run').disabled = true"), 'the code-read Run button disables once pressed');
}
console.log('tile note and run button OK');


/* UI audit fixes, 2026-11-03. */
{
  const linesSrc = html.match(/function stepsLines\([\s\S]*?\n\}/)?.[0] ?? '';
  const resSrc = html.match(/function stepsResultHtml\(step, result(?:, [^)]*)?\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  const tickSrc = html.match(/function stepsScatterTicks\([\s\S]*?\n\}/)?.[0] ?? '';
  const draw = new Function('esc', 'fmtNum', 'stepsScatter', 'seriesChart',
    `const stepsState = { steps: [], places: {} };\n${tickSrc}\n${linesSrc}\n${resSrc}\nreturn stepsResultHtml;`)(String, (n) => n.toLocaleString('en-US'), () => '', () => '');
  const boxDraw = new Function('esc', 'fmtNum', 'stepsState', `${resSrc}\nreturn stepsResultHtml;`)(
    String, String, { steps: [{ id: 's2', kind: 'event', area: 's1' }],
      places: { s1: { areas: [{ state: 'New York', county: 'Kings County' },
        { state: 'New Jersey', county: 'Hudson County' }] } } });
  const summarySrc = html.match(/function stepsSummary\(step, result\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  const boxSummary = new Function('fmtNum', 'stepsStormEvent', 'stepsState',
    `${summarySrc}\nreturn stepsSummary;`)(String, () => false, { steps: [] });
  assert.doesNotMatch(boxSummary({ kind: 'place', aroundKm: 25 }, {
    label: 'New York; 25 km around its centre', bbox: [-74.3, 40.5, -73.7, 40.9] }), /widened box/);
  assert.match(boxDraw({ kind: 'place', aroundKm: 25 }, { label: 'New York; 25 km around its centre',
    bbox: [-74.3, 40.5, -73.7, 40.9] }), /25 km around its centre/);
  const reportBox = boxDraw({ kind: 'reports', of: 's2' }, { countiesUsed: ['HUDSON', 'KINGS'],
    countyAreasUsed: [{ state: 'NEW JERSEY', county: 'HUDSON' }, { state: 'NEW YORK', county: 'KINGS' }],
    zonesUsed: [], types: ['Heavy Rain'], perYear: { 2021: 2 } });
  assert.match(reportBox, /HUDSON \(NEW JERSEY\)/);
  assert.match(reportBox, /KINGS \(NEW YORK\)/);
  const yr = (y, v) => ({ start: `${y}-01-01`, end: `${y}-12-31`, value: v });
  const cmp = draw({ kind: 'compare' }, { series: [
    { series: [yr(1850, -0.004), yr(1851, 0.1)], band: [{ start: '1850-01-01', lo: -0.2, hi: 0.2 }, { start: '1851-01-01', lo: -0.1, hi: 0.3 }] },
    { title: 'HadCRUT5 global annual', series: [yr(1850, 0), yr(1851, 0.05)] }],
    table: [{ window: '1850–1900', values: [-0.004, 0] }], reference: [] });
  assert.match(cmp, /class="steps-legend"/, 'a two-series chart has a legend');
  assert.match(cmp, /Models, ensemble mean/);
  assert.match(cmp, /HadCRUT5 global annual/);
  assert.doesNotMatch(cmp, /-0\.00/, 'no signed zero in the table');
  assert.match(cmp, /°C, relative to the baseline/, 'the y axis is labelled');
  const showSrc = html.match(/function showPlan\(d\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert((showSrc.match(/if \(!stepsState\.running\) \$\('planMeta'\)/g) ?? []).length === 2,
    'a step card never overwrites the step list line');
  const readSrc = html.match(/async function stepsCodeRead\([\s\S]*?\n\}/)?.[0] ?? '';
  assert(readSrc.includes("b.setAttribute('aria-pressed'"), 'the active model choice is marked');
  assert(readSrc.includes("if ($('run')) $('run').disabled = true;"), 'Run waits while a choice loads');
  assert(html.includes("d.bboxSource === 'step-place'"), 'a step area names the place step');
  assert(html.includes("$('stepsEdit').value = '';"), 'the change box clears after a change');
  assert(html.includes('#stepsModify .row button { padding: 9px 16px; }'), 'one button size in the step row');
}
console.log('UI audit fixes OK');

/* Phase 2, Task 1: synthetic series comparison cases. */
const dailySeries = (values, units = 'degC', variable = 'TMP', first = 1) => ({
  units, facts: { variable }, series: values.map((value, i) => {
    const start = `2022-07-${String(first + i).padStart(2, '0')}`;
    return { start, end: start, value };
  }),
});
const hourlySeries = (values, units = 'degC', variable = 'TMP') => ({
  units, facts: { variable }, series: values.map((value, i) => ({
    start: new Date(Date.UTC(2022, 6, 1, i)).toISOString(), value,
  })),
});

test('compare matches two daily series by start and reports bias, rmse and r', () => {
  const file = dailySeries([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const archive = dailySeries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const { difference } = compare([file, archive], { reference: 1 });
  assert.equal(difference.bias, 1);
  assert.equal(difference.rmse, 1);
  assert.equal(difference.r, 1);
  assert.equal(difference.n, 10);
  assert.equal(difference.sign, 'file-minus-reference');
  assert.equal(difference.rows[0].start, '2022-07-01');
  assert.equal(difference.rows[0].diff, 1);
  assert.equal(computeStep({ id: 's3', kind: 'compare', of: ['s1', 's2'], reference: 0 },
    { s1: archive, s2: file }).difference.bias, 1);
});

test('an hourly series is averaged to days before matching a daily one', () => {
  const file = hourlySeries([...Array(24).fill(10), ...Array(24).fill(20)]);
  const { difference } = compare([file, dailySeries([9, 19])], { reference: 1 });
  assert.equal(difference.method, 'hourly values averaged to days');
  assert.equal(difference.n, 2);
  assert.deepEqual(difference.rows.map((row) => row.diff), [1, 1]);
});

test('an accumulated measurement is summed, not averaged', () => {
  const file = hourlySeries([...Array(24).fill(1), ...Array(24).fill(2)], 'mm', 'APCP');
  const { difference } = compare([file, dailySeries([24, 48], 'kg m-2', 'APCP')], { reference: 1 });
  assert.equal(difference.method, 'hourly totals summed to days');
  assert.deepEqual(difference.rows.map((row) => row.a), [24, 48]);
  assert.equal(difference.bias, 0);
  assert.equal(difference.units, 'mm');
});

test('precipitation depth in metres converts to millimetres before summing', () => {
  const file = hourlySeries(Array(48).fill(0.001), 'm', 'APCP');
  const { difference, converted } = compare([file, dailySeries([24, 24], 'mm', 'APCP')],
    { reference: 1 });
  assert.equal(difference.bias, 0);
  assert.deepEqual(converted, ['m→mm']);
});

test('a day with a missing hour is left out and listed in missing', () => {
  const values = [...Array(48).fill(10)];
  values[26] = null;
  const { difference } = compare([hourlySeries(values), dailySeries([10, 10])], { reference: 1 });
  assert.equal(difference.n, 1);
  assert.deepEqual(difference.missing, ['2022-07-02']);
});

test('a day with an absent hourly timestamp is left out', () => {
  const file = hourlySeries(Array(48).fill(10));
  file.series.splice(26, 1);
  const { difference } = compare([file, dailySeries([10, 10])], { reference: 1 });
  assert.equal(difference.n, 1);
  assert.deepEqual(difference.missing, ['2022-07-02']);
});

test('a day missing its first hour is listed as missing', () => {
  const file = hourlySeries(Array(48).fill(10));
  file.series.shift();
  const { difference } = compare([file, dailySeries([10, 10])], { reference: 1 });
  assert.equal(difference.n, 1);
  assert.deepEqual(difference.missing, ['2022-07-01']);
});

test('°C against K converts and says so', () => {
  const { difference, converted } = compare([
    dailySeries([21, 22]), dailySeries([293.15, 294.15], 'K'),
  ], { reference: 1 });
  assert.equal(difference.bias, 1);
  assert.equal(difference.units, 'degC');
  assert.deepEqual(converted, ['K→°C']);
});

test('different measurements are refused', () => {
  assert.throws(() => compare([dailySeries([21, 22]), dailySeries([18, 19], 'degC', 'DPT')],
    { reference: 1 }), /temperature.*dew point/i);
});

test('no shared periods is refused in words', () => {
  assert.throws(() => compare([dailySeries([21, 22]), dailySeries([19, 20], 'degC', 'TMP', 5)],
    { reference: 1 }), /share no days/i);
});

test('only shared days are compared when coverage differs', () => {
  const { difference } = compare([dailySeries([1, 2, 3]), dailySeries([1, 2, 3], 'degC', 'TMP', 2)],
    { reference: 1 });
  assert.equal(difference.n, 2);
  assert.deepEqual(difference.rows.map((row) => row.start), ['2022-07-02', '2022-07-03']);
  assert.deepEqual(difference.missing, []);
});

test('fewer than 3 matched periods reports r as null', () => {
  const { difference } = compare([dailySeries([21, 22]), dailySeries([20, 21])], { reference: 1 });
  assert.equal(difference.n, 2);
  assert.equal(difference.r, null);
});

test('without an upload the sign stays second minus first', () => {
  const { difference } = compare([dailySeries([1, 2, 3]), dailySeries([2, 3, 4])]);
  assert.equal(difference.bias, 1);
  assert.equal(difference.sign, 'second-minus-first');
});

test('yearly comparisons are unchanged', () => {
  const annual = (values, units) => ({ units, series: values.map((value, i) => ({
    label: String(2001 + i), start: `${2001 + i}-01-01`, end: `${2001 + i}-12-31`, value,
  })) });
  const { difference } = compare([annual([300.15, 301.15], 'K'), annual([26, 29], 'degC')]);
  assert.deepEqual(difference.years.map((row) => row.diff), [-1, 1]);
  assert.equal(difference.mean, 0);
  assert.equal(difference.sign, 'second-minus-first');
});

test('yearly precipitation uses the shared unit conversion', () => {
  const annual = (values, units) => ({ units, facts: { variable: 'APCP' },
    series: values.map((value, i) => ({
      label: String(2001 + i), start: `${2001 + i}-01-01`, end: `${2001 + i}-12-31`, value,
    })) });
  const { difference, converted } = compare([annual([0.001, 0.002], 'm'),
    annual([1, 2], 'mm')], { reference: 1 });
  assert.equal(difference.units, 'mm');
  assert.equal(difference.bias, 0);
  assert.equal(difference.years.length, 2);
  assert.deepEqual(converted, ['m→mm']);
});

test('a file in °C (written with the degree sign) compares against K', () => {
  for (const units of ['°C', 'deg_C', 'Celsius', 'C']) {
    const { difference } = compare([dailySeries([21, 22, 23], units), dailySeries([293.15, 294.15, 295.15], 'K')],
      { reference: 1 });
    assert.equal(Math.round(difference.bias * 1e6) / 1e6, 1, units);
  }
});

test('two reads in the same unit compare even when the unit table does not know it', () => {
  const { difference } = compare([dailySeries([40, 50, 60], '%', 'RH'), dailySeries([42, 49, 63], '%', 'RH')],
    { reference: 1 });
  assert.equal(difference.n, 3);
  assert.equal(difference.units, '%');
});

test('without an upload, a compare in a unit the table does not know still works', () => {
  const yearly = (values) => ({ units: '%', series: values.map((value, i) => ({
    start: `${2000 + i}-01-01`, end: `${2000 + i}-12-31`, value })) });
  const { difference } = compare([yearly([40, 50, 60]), yearly([41, 52, 63])]);
  assert.equal(difference.n, 3);
  assert.equal(difference.sign, 'second-minus-first');
});
