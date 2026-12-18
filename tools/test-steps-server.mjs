#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, unlinkSync, utimesSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_CACHE_DIR = mkdtempSync(join(tmpdir(), 'hydroinquire-step-routes-'));
process.env.PORT = '0';
const { server, stepRouteDeps } = await import('../server.mjs');
const { draftSteps } = await import('../lib/step-plan.mjs');
const { checkSteps } = await import('../lib/steps.mjs');
const { boxAround } = await import('../lib/geometry.mjs');
const { UNREADABLE } = await import('../lib/cmip6.mjs');
if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
const port = server.address().port;
const post = async (path, body) => (await fetch(`http://127.0.0.1:${port}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})).json();
const steps = [{ id: 's1', kind: 'place', title: 'Find the Alps', name: 'Alps', widenKm: 100 },
  { id: 's2', kind: 'fetch', title: 'Mean temperature', ask: 'Mean 2 m temperature per cell in 2020', area: 's1' }];
const baseQuery = { source: 'era5', variable: '2m_temperature',
  bbox: [0, 0, 1, 1], geometry: { type: 'Point', coordinates: [0.5, 0.5] },
  time: { start: '2020-01-01', end: '2020-01-02' },
  reduce: { op: 'mean', over: ['time'] } };
stepRouteDeps.draftSteps = (question) => draftSteps(question, {
  inferImpl: async () => JSON.stringify({ steps, choices: [] }),
});
const planCalls = [];
stepRouteDeps.plan = async (question, opts) => { planCalls.push(opts); return { ok: true, query: baseQuery, attempts: [], notes: [] }; };
stepRouteDeps.planResult = async (p) => ({ ok: true, query: p.query, estimate: {
  chunksTouched: 2, bytesCompressed: 10, bytesDecoded: 20 }, variants: [] });
stepRouteDeps.validateQuery = async (query) => ({ ok: true, query });
stepRouteDeps.geocode = async () => ({ bbox: [5, 44, 16, 48], displayName: 'The Alps' });
try {
  const draft = await post('/api/steps/draft', { question: 'Alps temperature by elevation' });
  assert(draft.steps.length > 0, 'draft selection must be non-empty');
  assert.equal(draft.ok, true);
  assert.equal(draft.steps[1].id, 's2');
  const located = await post('/api/steps/place', { name: 'Alps', widenKm: 100 });
  assert(located.bbox?.length > 0, 'located bbox must be non-empty');
  assert(located.bbox[0] < 5 && located.bbox[3] > 48);
  const oldGeocode = stepRouteDeps.geocode, oldReverse = stepRouteDeps.reverseGeocode;
  stepRouteDeps.geocode = async () => ({ bbox: [-96, 29, -95, 30], displayName: 'Houston',
    geometry: { type: 'Polygon', coordinates: [[[-96, 29], [-95, 29], [-95, 30], [-96, 30], [-96, 29]]] },
    address: { county: 'Harris County', state: 'Texas', country_code: 'us' } });
  stepRouteDeps.reverseGeocode = async () => ({ county: 'Fort Bend County', state: 'Texas' });
  const houstonPlace = await post('/api/steps/place', { name: 'Houston' });
  assert.deepEqual(houstonPlace.counties, ['Harris County', 'Fort Bend County']);
  /* Only points inside the outline name counties. Phoenix's bbox corner lies in
     Yavapai County, which the city never touches (live run, 2026-12-03). */
  stepRouteDeps.geocode = async () => ({ bbox: [0, 0, 1, 1], displayName: 'Triangle City',
    geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [0, 1], [0, 0]]] },
    address: { county: 'Inside County', state: 'Texas', country_code: 'us' } });
  const looked = [];
  stepRouteDeps.reverseGeocode = async (lon, lat) => { looked.push([lon, lat]);
    return { county: lon + lat > 1 ? 'Corner County' : 'Inside County', state: 'Texas' }; };
  const triangle = await post('/api/steps/place', { name: 'Triangle City' });
  assert.deepEqual(triangle.counties, ['Inside County']);
  assert(looked.length > 0 && looked.every(([lon, lat]) => lon + lat < 1), 'every lookup is inside the outline');
  const center = [-74, 40.7];
  stepRouteDeps.geocode = async () => ({ bbox: [-74.1, 40.6, -73.9, 40.8], center,
    displayName: 'New York', address: { county: 'Kings County', state: 'New York', country_code: 'us' } });
  const boxLookups = [];
  stepRouteDeps.reverseGeocode = async (lon, lat) => { boxLookups.push([lon, lat]);
    return lon < center[0] ? { county: 'Hudson County', state: 'New Jersey' }
      : { county: 'Kings County', state: 'New York' }; };
  const box = await post('/api/steps/place', { name: 'New York', aroundKm: 25 });
  assert.deepEqual(box.bbox, boxAround(center, 25));
  assert.equal(box.geometry, null);
  assert.deepEqual(box.extent, box.bbox);
  assert.equal(box.label, 'New York; 25 km around its centre');
  assert.deepEqual(box.areas, [{ state: 'New York', county: 'Kings County' },
    { state: 'New Jersey', county: 'Hudson County' }]);
  assert.equal(boxLookups.length, 9);
  assert(checkSteps([{ id: 's1', kind: 'place', title: 'Find New York', name: 'New York',
    aroundKm: 25, widenKm: 10 }, { id: 's2', kind: 'fetch', title: 'Read',
    ask: 'Mean rainfall per cell', area: 's1' }]).errors.some((error) => /s1: aroundKm.*widenKm/.test(error)));
  assert(checkSteps([{ id: 's1', kind: 'place', title: 'Find New York', name: 'New York',
    aroundKm: -1 }, { id: 's2', kind: 'fetch', title: 'Read',
    ask: 'Mean rainfall per cell', area: 's1' }]).errors.some((error) => /s1: aroundKm.*positive/.test(error)));
  stepRouteDeps.geocode = async () => ({ bbox: [-74.1, 40.6, -73.9, 40.8], displayName: 'New York',
    address: { county: 'Kings County', state: 'New York', country_code: 'us' } });
  const noCenter = await post('/api/steps/place', { name: 'New York', aroundKm: 25 });
  assert.equal(noCenter.ok, false);
  assert.match(noCenter.reason, /no centre point/);
  stepRouteDeps.geocode = oldGeocode; stepRouteDeps.reverseGeocode = oldReverse;
  const place = { ok: true, bbox: [4, 43, 17, 49], geometry: null };
  const prepared = await post('/api/steps/prepare', { question: 'Alps', step: steps[1], place });
  assert(prepared.query?.bbox?.length > 0, 'planned bbox must be non-empty');
  assert.equal(prepared.state, 'costed');
  assert.deepEqual(prepared.query.bbox, place.bbox);
  const pricedNormally = stepRouteDeps.planResult;
  stepRouteDeps.planResult = async (p) => ({ ok: true, query: p.query,
    estimate: null, discoveryError: { message: 'store unavailable' } });
  const unavailable = await post('/api/steps/prepare', { question: 'Alps', step: steps[1], place });
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.reason, /store unavailable/);
  stepRouteDeps.planResult = pricedNormally;
  /* A full-resolution read past the ceiling starts on the finest grid that
     fits, instead of opening a card that can only refuse. */
  const planNormally = stepRouteDeps.plan;
  stepRouteDeps.plan = async () => ({ ok: true, attempts: [], notes: [],
    query: { ...baseQuery, variable: 'TMP', time: { start: '1991-01-01', end: '2020-12-31' } } });
  const tried = [];
  stepRouteDeps.planResult = async (p) => {
    tried.push(p.query.variant?.id ?? 'full');
    const fits = p.query.variant?.kind === 'space' && p.query.variant.resolutionDeg >= 1.5;
    return { ok: true, query: p.query, estimate: { chunksTouched: 2, bytesCompressed: 10, bytesDecoded: 20 },
      budget: fits ? { ok: true } : { ok: false, confirmable: false, reason: 'This would take about 5 hours.' } };
  };
  const tooBig = await post('/api/steps/prepare', { question: 'Tibesti', step: steps[1], place });
  assert.equal(tooBig.state, 'costed');
  assert.equal(tooBig.budget.ok, true, `took ${tried.join(' > ')}`);
  assert.equal(tooBig.variant?.kind, 'space');
  assert(tooBig.variants.some((v) => v.id === '6h'), 'the card still offers every rung');
  assert.equal(tried[0], 'full');
  assert(tooBig.notes.some((n) => /full-resolution read would take about 5 hours/.test(n)), tooBig.notes.join(' | '));
  tried.length = 0;
  const chosen = await post('/api/steps/prepare', { question: 'Tibesti', step: steps[1], place, variant: '6h' });
  assert.deepEqual(tried, ['6h'], 'a rung the person picked is never swapped');
  assert.equal(chosen.budget.ok, false);
  stepRouteDeps.plan = planNormally;
  stepRouteDeps.planResult = pricedNormally;
  const elevation = await post('/api/steps/prepare', { question: 'Alps',
    step: { id: 's3', kind: 'elevation', title: 'Elevation', of: 's2', ofQuery: baseQuery }, place });
  assert(elevation.query?.bbox?.length > 0, 'elevation bbox must be non-empty');
  assert.equal(elevation.query.variable, 'Z');
  assert.equal(elevation.query.source, 'era5');
  assert.equal(elevation.query.variant, undefined);
  assert.equal(elevation.variants.length, 0);
  assert.deepEqual(elevation.query.bbox, baseQuery.bbox);
  assert.deepEqual(elevation.query.geometry, baseQuery.geometry);
  assert.equal(Date.parse(elevation.query.time.end) - Date.parse(elevation.query.time.start), 3600_000);
  const coarseSource = 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/1959-2022-6h-512x256_equiangular_conservative.zarr';
  const coarse = await post('/api/steps/prepare', { question: 'Alps', step: {
    id: 's3', kind: 'elevation', title: 'Elevation', of: 's2',
    ofQuery: { ...baseQuery, source: coarseSource, variant: { id: '0p7deg', of: 'era5' } },
  }, place, variant: '0p7deg' });
  assert(coarse.query?.bbox?.length > 0, 'coarse elevation bbox must be non-empty');
  assert.equal(coarse.query.source, 'era5');
  assert.equal(coarse.query.variable, 'Z');
  assert.equal(coarse.query.variant, undefined);
  assert.equal(coarse.variants.length, 0);
  assert.deepEqual(coarse.query.bbox, baseQuery.bbox);
  assert.deepEqual(coarse.query.geometry, baseQuery.geometry);
  const x = { values: [], lats: [], lons: [], units: 'm' };
  for (let i = 0; i < 10; i++) { x.values.push(i * 100); x.lats.push(Math.floor(i / 5)); x.lons.push(i % 5); }
  const y = { ...x, values: x.values.map((v) => 15 - 0.0065 * v), units: 'K' };
  const fit = await post('/api/steps/compute', { step: { id: 's4', kind: 'relate', x: 's3', y: 's2' }, inputs: { s3: x, s2: y } });
  assert(fit.result?.points?.length > 0, 'fit selection must be non-empty');
  assert.equal(fit.result.n, 10);
  const two = { values: [0, 1000], lats: [0, 1], lons: [0, 1], units: 'm' };
  const tooFew = await post('/api/steps/compute', { step: { id: 's4', kind: 'relate', x: 's3', y: 's2' },
    inputs: { s3: two, s2: { ...two, values: [15, 8.5], units: 'K' } } });
  assert.equal(tooFew.ok, false);
  assert.match(tooFew.reason, /only 2 grid cells.*at least 10/);
  const missing = await post('/api/steps/compute', { step: { id: 's4', kind: 'relate', x: 's3', y: 's2' }, inputs: { s2: y } });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /s4.*s3/);
  const stationLine = (id, elevation, lon) =>
    `${id.padEnd(11)} ${'46.0000'.padStart(8)} ${lon.toFixed(4).padStart(9)} ${elevation.toFixed(1).padStart(6)}    ${id.padEnd(30)}`;
  const inventoryLine = (id, lon, element) =>
    `${id.padEnd(11)} ${'46.0000'.padStart(8)} ${lon.toFixed(4).padStart(9)} ${element} 2020 2020`;
  const ids = Array.from({ length: 10 }, (_, i) => `STATION${String(i).padStart(4, '0')}`);
  assert(ids.length > 0, 'fixture station ids must be non-empty');
  const stationsText = ids.map((id, i) => stationLine(id, i * 150, 9 + i * .01)).join('\n');
  const inventoryText = ids.flatMap((id, i) => ['TMAX', 'TMIN'].map((element) =>
    inventoryLine(id, 9 + i * .01, element))).join('\n');
  const days = Array.from({ length: 366 }, (_, i) =>
    new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10).replaceAll('-', ''));
  const csv = (id) => ['ID,DATE,ELEMENT,DATA_VALUE,M_FLAG,Q_FLAG,S_FLAG,OBS_TIME',
    ...days.flatMap((date) => [`${id},${date},TMAX,200,,,S,`, `${id},${date},TMIN,100,,,S,`])].join('\n');
  let failedCsv = null, failedHead = null;
  stepRouteDeps.ghcnFetch = async (url, init = {}) => {
    if (url.endsWith('ghcnd-stations.txt')) return new Response(stationsText);
    if (url.endsWith('ghcnd-inventory.txt')) return new Response(inventoryText);
    const id = /\/([^/]+)\.csv$/.exec(url)?.[1];
    if (id && init.method === 'HEAD') return id === failedHead
      ? new Response(null, { status: 503 })
      : new Response(null, { headers: { 'content-length': '20000' } });
    if (id === failedCsv) return new Response('unavailable', { status: 503 });
    if (id) return new Response(csv(id));
    throw new Error(`unexpected GHCN URL ${url}`);
  };
  const stationSteps = [steps[0],
    { id: 's2', kind: 'points', title: 'Find stations', area: 's1', measure: 'temperature', years: [2020, 2020] },
    { id: 's3', kind: 'station-fetch', title: 'Read stations', of: 's2' },
    { id: 's4', kind: 'elevation', title: 'Elevations', of: 's3' },
    { id: 's5', kind: 'relate', title: 'Fit', x: 's4', y: 's3' }];
  const stationPlace = { ok: true, bbox: [8, 45, 11, 47],
    geometry: { type: 'Polygon', coordinates: [[[8, 45], [11, 45], [11, 47], [8, 47], [8, 45]]] },
    label: 'Alps' };
  const pointCost = await post('/api/steps/prepare', { step: stationSteps[1], steps: stationSteps, place: stationPlace });
  assert.equal(pointCost.ok, true);
  assert.equal(pointCost.estimate.chunksTouched, 2);
  assert(pointCost.estimate.bytesCompressed > 0);
  const listed = await post('/api/steps/points', { step: stationSteps[1], place: stationPlace });
  assert(listed.points?.length > 0, 'listed stations must be non-empty');
  assert.equal(listed.points.length, 10);
  const stationCost = await post('/api/steps/prepare', { step: stationSteps[2],
    steps: stationSteps, points: listed, place: stationPlace });
  assert.equal(stationCost.ok, true);
  assert.equal(stationCost.estimate.chunksTouched, 10);
  assert.equal(stationCost.estimate.bytesCompressed, 200000);
  failedHead = ids[0];
  const unknownCost = await post('/api/steps/prepare', { step: stationSteps[2],
    steps: stationSteps, points: listed, place: stationPlace });
  assert.equal(unknownCost.ok, false);
  assert.match(unknownCost.reason, /size 1 station/);
  failedHead = null;
  const streamed = await fetch(`http://127.0.0.1:${port}/api/steps/stations`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ step: stationSteps[2], steps: stationSteps, points: listed,
      place: stationPlace, stream: true }),
  });
  const lines = (await streamed.text()).trim().split('\n').map(JSON.parse);
  assert(lines.length > 0, 'station stream lines must be non-empty');
  assert(lines.some((line) => line.progress?.done === 10));
  const finished = lines.at(-1);
  assert(finished.result?.values?.length > 0, 'streamed station values must be non-empty');
  assert.equal(finished.result.values.length, 10);
  assert.equal(finished.result.units, 'degC');
  // Stations that feed a compare, not an elevation fit: a fit needs 10 stations and
  // would fall back to grid cells with these 2.
  const yearlySteps = [stationSteps[0], stationSteps[1],
    { ...stationSteps[2], per: 'year', months: [6, 7, 8] },
    { id: 's4', kind: 'fetch', title: 'Read grid', ask: 'Summer temperature by year', area: 's1' },
    { id: 's5', kind: 'compare', title: 'Compare', of: ['s3', 's4'] }];
  const yearly = await post('/api/steps/stations', {
    step: yearlySteps[2],
    steps: yearlySteps, points: { ...listed, points: listed.points.slice(0, 2) }, place: stationPlace });
  assert.equal(yearly.ok, true);
  assert.equal(yearly.result.units, 'degC');
  assert.equal(yearly.result.series.length, 1);
  assert.equal(yearly.result.series[0].value, 15);
  assert.equal(yearly.result.series[0].n, 2);
  assert.equal(yearly.result.perStation.length, 2);
  const emptyYearlySteps = [stationSteps[0], stationSteps[1],
    { ...stationSteps[2], per: 'year', months: [6, 7, 8] },
    { id: 's4', kind: 'fetch', title: 'Read grid', ask: 'Summer temperature by year', area: 's1' },
    { id: 's5', kind: 'compare', title: 'Compare', of: ['s3', 's4'] }];
  const noYearlyStations = await post('/api/steps/prepare', { step: emptyYearlySteps[1],
    steps: emptyYearlySteps, place: { ...stationPlace, bbox: [-30, -60, -29, -59], geometry: null } });
  assert.equal(noYearlyStations.ok, false);
  assert.match(noYearlyStations.reason, /Widen the area/);
  failedCsv = ids[0];
  const incomplete = await post('/api/steps/stations', { step: stationSteps[2],
    steps: stationSteps, points: listed, place: stationPlace });
  assert.equal(incomplete.ok, true);
  assert.equal(incomplete.skipped, 1);
  assert(incomplete.fallback?.steps?.length > 0, 'completeness fallback steps must be non-empty');
  assert.equal(checkSteps(incomplete.fallback.steps).ok, true);
  const pinnedRead = await post('/api/steps/stations', { step: stationSteps[2],
    steps: stationSteps.map((s) => s.id === 's2' ? { ...s, source: 'ghcn' } : s),
    points: listed, place: stationPlace });
  assert.equal(pinnedRead.ok, false);
  assert.match(pinnedRead.reason, /stations/);
  failedCsv = null;
  const stationElevation = await post('/api/steps/compute', { step: stationSteps[3], inputs: { s3: finished.result } });
  assert(stationElevation.result?.values?.length > 0, 'station elevations must be non-empty');
  assert.equal(stationElevation.result.values.length, 10);
  const sparse = { ...stationPlace, bbox: [8.9, 45, 9.05, 47] };
  const fallback = await post('/api/steps/prepare', { step: stationSteps[1], steps: stationSteps, place: sparse });
  assert.equal(fallback.ok, true);
  assert(fallback.fallback?.steps?.length > 0, 'fallback steps must be non-empty');
  assert.equal(checkSteps(fallback.fallback.steps).ok, true);
  /* No fit downstream, so one station would be enough: use an area with none. */
  const empty = { ...stationPlace, bbox: [-30, -60, -29, -59], geometry: null };
  const emptyFallback = await post('/api/steps/prepare', { step: stationSteps[1],
    steps: stationSteps, place: empty });
  assert.equal(emptyFallback.ok, true);
  assert.match(emptyFallback.fallback.notice,
    /We found no GHCN stations with 2020–2020 temperature records within 100 km of Alps\./);
  const pointsOnly = await post('/api/steps/prepare', { step: stationSteps[1],
    steps: stationSteps.slice(0, 2), place: empty });
  assert.equal(pointsOnly.ok, false);
  assert.match(pointsOnly.reason, /stations/);
  const pinned = await post('/api/steps/prepare', { step: { ...stationSteps[1], source: 'ghcn' },
    steps: stationSteps, place: sparse });
  assert.equal(pinned.ok, false);
  assert.match(pinned.reason, /stations/);
  const catalogCsv = 'experiment_id,table_id,variable_id,source_id,member_id,grid_label,version,zstore\n' +
    Array.from({length:13},(_,i)=>`historical,Amon,tas,M${String(i).padStart(2,'0')},r1i1p1f1,gn,v1,s3://cmip6-pds/model${i}`).join('\n') +
    /* A model marked unreadable, sorted into the middle: a quick look must not spend a slot on it. */
    '\nhistorical,Amon,tas,BROKEN-MODEL,r1i1p1f1,gn,v1,s3://cmip6-pds/broken';
  UNREADABLE.set('BROKEN-MODEL', 'test: not readable');
  stepRouteDeps.cmipFetch = async (url) => {
    if (url.endsWith('pangeo-cmip6.csv')) return new Response(catalogCsv);
    if (url.includes('list-type=2')) return new Response('<ListBucketResult><Contents><Size>100</Size></Contents></ListBucketResult>');
    throw new Error(`unexpected CMIP6 URL ${url}`);
  };
  const modelStep = {id:'s1',kind:'model-runs',title:'Read models',experiment:'historical',variable:'tas',years:[1850,2014]};
  const quick = await post('/api/steps/prepare',{step:modelStep,choice:'quick'});
  assert(quick.models?.length > 0,'quick model selection must be non-empty');
  assert.equal(quick.models.length,12);
  assert(!quick.models.includes('BROKEN-MODEL'), 'quick look must pick only readable models');
  assert.equal(quick.estimate.bytesCompressed,quick.models.length*100+Buffer.byteLength(catalogCsv));
  const all = await post('/api/steps/prepare',{step:modelStep,choice:'all'});
  assert(all.models?.length > 0,'all model selection must be non-empty');
  assert.equal(all.models.length,14);
  assert.deepEqual(all.excluded.map((e)=>e.model),['BROKEN-MODEL']);
  UNREADABLE.delete('BROKEN-MODEL');
  stepRouteDeps.cmipReadRuns = async (entries) => ({runs:entries.map((e)=>({model:e.model,member:e.member,units:'K',series:[{start:'1850-01-01',end:'1850-12-31',value:280}]})),excluded:[]});
  const streamedModels = await fetch(`http://127.0.0.1:${port}/api/steps/models`,{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({step:{...modelStep,models:quick.models},stream:true})});
  const modelLines = (await streamedModels.text()).trim().split('\n').map(JSON.parse);
  assert(modelLines.length > 0,'model stream lines must be non-empty');
  assert(modelLines.some((line)=>line.progress?.unit==='models'));
  assert(modelLines.at(-1).result?.runs?.length > 0,'streamed model selection must be non-empty');
  assert.equal(modelLines.at(-1).result.runs.length,12);
  const obsStep = {id:'s4',kind:'observations',title:'Read observations',dataset:'hadcrut5'};
  stepRouteDeps.publishedFetch = async (_url,init={}) => init.method==='HEAD'
    ? new Response(null,{headers:{'content-length':'1234'}})
    : new Response('Time,Anomaly (deg C)\n1850,-0.4');
  const csvProbe = await post('/api/source-probe',{url:'https://example.org/data.csv',csv:true});
  assert.equal(csvProbe.ok,true);
  const obsCost = await post('/api/steps/prepare',{step:obsStep});
  /* Sized from the body actually read, not a HEAD header that may lie. */
  assert.equal(obsCost.estimate.bytesCompressed,Buffer.byteLength('Time,Anomaly (deg C)\n1850,-0.4'));
  const obsRead = await post('/api/steps/observations',{step:obsStep});
  assert(obsRead.result?.series?.length > 0,'observation selection must be non-empty');
  const streamedObs = await fetch(`http://127.0.0.1:${port}/api/steps/observations`,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({step:obsStep,stream:true})});
  const obsLines = (await streamedObs.text()).trim().split('\n').map(JSON.parse);
  assert(obsLines.length > 0,'observation stream lines must be non-empty');
  assert(obsLines.some((line)=>line.progress?.done===1));
  assert(obsLines.at(-1).result?.series?.length > 0,'streamed observation selection must be non-empty');

  /* One planner: a complex question gets a step list from either plan route. */
  {
    const realDraft = stepRouteDeps.draftSteps;
    const calls = [];
    const stationList = [
      { id: 's1', kind: 'place', title: 'Find the Alps', name: 'Alps', widenKm: 100 },
      { id: 's2', kind: 'points', title: 'Find stations', area: 's1', measure: 'temperature', years: [1991, 2020] },
      { id: 's3', kind: 'station-fetch', title: 'Read stations', of: 's2' },
      { id: 's4', kind: 'elevation', title: 'Elevation', of: 's3' },
      { id: 's5', kind: 'relate', title: 'Fit', x: 's4', y: 's3' }];
    stepRouteDeps.draftSteps = (question, opts) => { calls.push({ question, opts });
      return draftSteps(question, { ...opts, inferImpl: async () => JSON.stringify({ steps: stationList, choices: [] }) }); };
    const alps = 'Find all weather stations within 100 km of the Alps, calculate their 1991–2020 temperature climatology, and determine how the climatological temperature changes with elevation.';

    const typed = await post('/api/plan', { question: alps, effort: 'normal' });
    assert.equal(typed.state, 'steps');
    assert(typed.steps?.length > 0, 'typed step selection must be non-empty');
    assert.equal(typed.steps.length, 5);
    assert.equal(calls.length, 1, 'a gated typed question drafts once');

    const guided = await post('/api/prepare', { question: alps, families: ['ghcn'] });
    assert.equal(guided.state, 'steps');
    assert.deepEqual(calls.at(-1).opts?.pinned, ['ghcn'], 'the set archive reaches the drafter');
    assert.equal(guided.steps.find((s) => s.id === 's2').source, 'ghcn', 'the first read stays inside the set archive');

    /* ERA5 set, and only stations would do: refused in words, never swapped. */
    const refused = await post('/api/prepare', { question: alps, families: ['era5'] });
    assert.equal(refused.ok, false);
    assert.equal(refused.state, 'refused');
    assert.match(refused.reason, /archive you set cannot make the first read/);

    /* A simple question never drafts: no step-model call is spent on it. The
       guided route refuses it for having no archive before planning, which
       keeps this test off the real planner. */
    const before = calls.length;
    const simple = await post('/api/prepare', { question: 'Mean 2 m temperature in Paris in 2020' });
    assert.notEqual(simple.state, 'steps');
    assert.equal(calls.length, before, 'an un-gated question spends no draft');

    /* The bug a probe hit: an empty question must not reach the model. */
    const empty = await fetch(`http://127.0.0.1:${port}/api/steps/draft`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(empty.status, 400);
    assert.equal(calls.length, before, 'an empty question spends no draft');
    /* The lab killing the draft is said as an outage, not planned as one query. */
    stepRouteDeps.draftSteps = async () => ({ ok: false, unavailable: true, steps: [], choices: [],
      attempts: 1, error: 'infer service: failed - inference timed out after 600s' });
    const outage = await post('/api/prepare', { question: alps, families: ['ghcn'] });
    assert.equal(outage.ok, false);
    assert.equal(outage.unavailable, true);
    assert.match(outage.suggestion, /Nothing is wrong with your question/);
    const typedOutage = await post('/api/plan', { question: alps, effort: 'normal' });
    assert.equal(typedOutage.unavailable, true);
    assert.match(typedOutage.error, /did not finish drafting/);
    /* A rejected draft falls through to one query, with a note saying so. The
       guided route then refuses for want of a single-query archive here, so
       check the note on the route that plans: stub the planner's result. */
    stepRouteDeps.draftSteps = async () => ({ ok: false, steps: [], choices: [], attempts: 1,
      error: 's3: "of" refers to s9, which comes later' });
    const { stepsForTest } = await import('../server.mjs');
    const fell = await stepsForTest('Compare HRRR with ERA5 rainfall over Iowa in 2020');
    assert(!fell.reply, 'a rejected draft is not a step list');
    assert.match(fell.note, /looked like it needs several steps/);
    assert.match(fell.note, /refers to s9/);
    stepRouteDeps.draftSteps = realDraft;
  }
  /* A step's area is the place step's, named, and never "proposed by the model". */
  {
    stepRouteDeps.plan = async (question, opts) => { planCalls.push(opts);
      return { ok: true, query: { ...baseQuery, bboxSource: 'model' }, attempts: [], notes: ['the area was proposed by the model, not looked up', 'keep me'] }; };
    let captured = null;
    const realResult = stepRouteDeps.planResult;
    stepRouteDeps.planResult = async (p) => { captured = p; return realResult(p); };
    const placed = await post('/api/steps/prepare', { step: { id: 's2', kind: 'fetch', title: 'Read', ask: 'mean 2 m temperature 2020', area: 's1' },
      steps: [{ id: 's1', kind: 'place', title: 'Find the Alps', name: 'Alps', widenKm: 100 }, { id: 's2', kind: 'fetch', title: 'Read', ask: 'mean 2 m temperature 2020', area: 's1' }],
      place: { ok: true, bbox: [3.7, 42.5, 18, 49.3], geometry: null, label: 'Alps, Italy' } });
    assert(captured, 'prepare must reach planResult');
    assert.equal(captured.query.bboxSource, 'step-place');
    assert.equal(captured.query.region, 'Alps, Italy, widened by 100 km');
    assert.deepEqual(captured.notes, ['keep me']);
    assert.notEqual(placed.ok, undefined);
    stepRouteDeps.planResult = realResult;
  }
  /* A yearly step read past one archive's end switches archives, as the same
     question asked at Extra Hard does: Phoenix summers ran AORC to 2023 and
     HRRR for 2024, but the step was priced and run as one archive. */
  {
    const phoenix = (years) => ({ source: 'aorc', variable: 'TMP', level: '2 m above ground',
      bbox: [-112.87, 32.84, -111.38, 34.37], months: [6, 7, 8],
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
      time: { start: `${years[0]}-06-01`, end: `${years.at(-1)}-08-31` },
      windows: years.map((y) => ({ label: String(y), start: `${y}-01-01`, end: `${y}-12-31` })) });
    const realPlan = stepRouteDeps.plan, realResult = stepRouteDeps.planResult;
    let captured = null;
    stepRouteDeps.planResult = async (p) => { captured = p;
      return { ok: true, query: p.query, estimate: { chunksTouched: 2, bytesCompressed: 10, bytesDecoded: 20 } }; };
    const fetchStep = { id: 's2', kind: 'fetch', title: 'Read', ask: 'summer mean temperature per year', area: 's1' };
    const prepare = () => post('/api/steps/prepare', { step: fetchStep,
      steps: [{ id: 's1', kind: 'place', title: 'Find Phoenix', name: 'Phoenix' }, fetchStep],
      place: { ok: true, bbox: [-112.87, 32.84, -111.38, 34.37], geometry: null, label: 'Phoenix' } });
    stepRouteDeps.plan = async () => ({ ok: true, query: phoenix([2022, 2023, 2024]), attempts: [], notes: [] });
    await prepare();
    assert.deepEqual(captured?.query.families, ['aorc', 'hrrr'], `families ${JSON.stringify(captured?.query.families)}`);
    stepRouteDeps.plan = async () => ({ ok: true, query: phoenix([2021, 2022]), attempts: [], notes: [] });
    await prepare();
    assert.equal(captured.query.families, undefined, 'one archive covers it: nothing switches');
    stepRouteDeps.plan = realPlan; stepRouteDeps.planResult = realResult;
  }
  assert(planCalls.length > 0, 'step fetch planning selection must be non-empty');
  assert(planCalls.every((o) => o.rounds === 1), 'a step fetch is planned with one strong-model request');
  const eventStep = { id: 's2', kind: 'event', title: 'Count storms', area: 's1',
    parts: [{ measure: 'GUST', daily: 'max', above: 15 }, { measure: 'APCP', daily: 'sum', above: 20 }],
    where: { kind: 'any' }, years: [2021, 2022], months: [7, 8, 9] };
  const phoenixPlace = { ok: true, bbox: [-113, 33, -111, 34], geometry: null,
    label: 'Phoenix', city: 'Phoenix', state: 'Arizona', country_code: 'us', counties: ['Maricopa County'] };
  const eventPrepared = await post('/api/steps/prepare', { step: eventStep, place: phoenixPlace });
  assert.equal(eventPrepared.state, 'proposal');
  assert.equal(eventPrepared.proposal.parts.length, 2);
  assert.equal(eventPrepared.proposal.parts[0].query.windows.length, 2);
  assert.deepEqual(eventPrepared.proposal.parts[0].query.months, [7, 8, 9]);
  const nineSeasons = await post('/api/steps/prepare', { step: { ...eventStep,
    years: [2015, 2023], months: [5, 6, 7, 8, 9] }, place: phoenixPlace });
  assert.equal(nineSeasons.proposal.parts[0].query.windows.length, 9);
  const reportStep = { id: 's3', kind: 'reports', title: 'NOAA', of: 's2' };
  const fixture = gzipSync(readFileSync(new URL('./fixtures/storm-events-sample.csv', import.meta.url)));
  const names = [2021, 2022].map((year) => `StormEvents_details-ftp_v1.0_d${year}_c20230101.csv.gz`);
  let stormCalls = 0, dropOnce = true;
  stepRouteDeps.stormFetch = async (url, opts = {}) => {
    stormCalls++;
    if (url.endsWith('/csvfiles/')) return { ok: true, text: async () => names.join(' ') };
    /* NCEI dropped one of three downloads in the live Phoenix run (2026-12-03). */
    if (opts.method !== 'HEAD' && dropOnce) { dropOnce = false; throw new TypeError('fetch failed'); }
    if (opts.method === 'HEAD') return { ok: true, headers: new Headers({ 'content-length': String(fixture.length) }) };
    return { ok: true, arrayBuffer: async () => fixture };
  };
  const reportPrepared = await post('/api/steps/prepare', { step: reportStep, event: eventStep, place: phoenixPlace });
  assert.equal(reportPrepared.state, 'costed');
  assert.equal(reportPrepared.estimate.bytesCompressed, fixture.length * 2);
  const reported = await post('/api/steps/reports', { step: reportStep, event: eventStep, place: phoenixPlace });
  assert.equal(reported.ok, true);
  assert(reported.result.zonesUsed.includes('CENTRAL PHOENIX'));
  assert.equal(reported.result.perYear[2022], 0);
  const callsAfterRun = stormCalls;
  const repeated = await post('/api/steps/reports', { step: reportStep, event: eventStep, place: phoenixPlace });
  assert.equal(repeated.ok, true);
  assert.equal(stormCalls, callsAfterRun, 'second report run uses cached files and listing');
  const listingPath = join(process.env.HYDROINQUIRE_CACHE_DIR, 'storm-events', 'listing.html');
  utimesSync(listingPath, new Date(0), new Date(0));
  const revisedNames = names.map((name) => name.replace('c20230101', 'c20240101'));
  stepRouteDeps.stormFetch = async (url, opts = {}) => url.endsWith('/csvfiles/')
    ? { ok: true, text: async () => revisedNames.join(' ') }
    : { ok: true, headers: new Headers({ 'content-length': String(fixture.length) }) };
  const revisedFiles = await post('/api/steps/prepare', { step: reportStep, event: eventStep, place: phoenixPlace });
  assert(revisedFiles.files.every((file) => file.name.includes('c20240101')));
  for (const name of revisedNames.concat(names)) {
    const cached = join(process.env.HYDROINQUIRE_CACHE_DIR, 'storm-events', name);
    if (existsSync(cached)) unlinkSync(cached);
  }
  stepRouteDeps.stormFetch = async (url) => {
    if (url.endsWith('/csvfiles/')) return { ok: true, text: async () => revisedNames.join(' ') };
    throw new TypeError('fetch failed');
  };
  const dropped = await post('/api/steps/reports', { step: reportStep, event: eventStep, place: phoenixPlace });
  assert.equal(dropped.ok, false);
  assert.match(dropped.reason, /NOAA 2021 file could not be downloaded \(fetch failed\)/);
  unlinkSync(listingPath);
  stepRouteDeps.stormFetch = async () => ({ ok: true, text: async () => names[0] });
  const missingYear = await post('/api/steps/prepare', { step: reportStep, event: eventStep, place: phoenixPlace });
  assert.equal(missingYear.ok, false);
  assert.match(missingYear.reason, /2022/);
  console.log('step routes OK');
} finally { server.close(); }
