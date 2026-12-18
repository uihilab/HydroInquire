#!/usr/bin/env node
// tools/test-card.mjs - the plan card's own renderers, against real bodies.
import { readFile } from 'node:fs/promises';
import { ModisJobs } from '../lib/modis-run.mjs';
import { makeModisFold } from '../lib/modis-analysis.mjs';
/* The page imports these; its script runs here with imports stripped. */
const datasetsModule = await import('../public/datasets.js');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
async function testAsync(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('card renderer tests\n');

/* The page is one module script. Run it with a stub DOM and take the
   renderers out, so these tests exercise the shipped code rather than a copy
   of it. */
const html = await readFile('public/index.html', 'utf8');
const chartValues = Object.fromEntries([...html.matchAll(/(--chart-[\w-]+):\s*(#[0-9a-fA-F]{6});/g)]
  .map((m) => [m[1], m[2]]));
globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => chartValues[name] ?? '' });
const src = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1]).join('\n').replace(/^import .*;\s*$/gm, '');
const absorb = () => new Proxy(function () {}, {
  get: (t, k) => k === 'classList' ? { add() {}, remove() {}, toggle() {} }
    : k === 'value' ? '' : k === 'style' ? { setProperty() {} } : k === 'dataset' ? {}
    : typeof k === 'string' ? absorb() : undefined,
  set: () => true, apply: () => absorb(),
});
const elements = new Map();
let runButtons = [];
globalThis.document = { getElementById: (id) => elements.get(id) ?? absorb(),
  querySelector: () => absorb(), querySelectorAll: (selector) => selector === '.modis-run' ? runButtons : [],
  createElement: () => absorb(), addEventListener() {}, body: absorb() };
globalThis.window = { addEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.location = { href: 'http://example.test/', origin: 'http://example.test' };
const saved = new Map(), initialCalls = [];
let checkStatus = 'accepted';
globalThis.localStorage = { getItem: (key) => saved.get(key) ?? null,
  setItem: (key, value) => saved.set(key, value) };
globalThis.fetch = async (input, init) => {
  initialCalls.push({ input, init });
  return { json: async () => ({ cds: checkStatus }) };
};
window.fetch = globalThis.fetch;
/* The answer renderer as it was before views existed, evaluated in the page's own
   scope so it shares every helper with the current one. */
const before = await readFile(new URL('./fixtures/render-answer-before.js.txt', import.meta.url), 'utf8')
  + await readFile(new URL('./fixtures/climatology-before.js.txt', import.meta.url), 'utf8');
const { renderFidelity, renderVerdict, renderPlan, renderVariants, costDiscoverable, runFamilyJob,
  renderAnswer, renderAnswerBefore, rankCells, fitLine, seriesChart, wireViews, setCurrent,
  climatologyBody, climatologyBodyBefore, wireCurveViews, annualCurve, nearestIndex, zoomRangeFromDrag,
  eventChart, monthBars, readoutParts, mapCellAt, mapZoomFromBox, subGrid, mapKeepAspect, northUp, zoomView, panView, rankMarks, bboxOutline,
  renderFollowupFigure, paintCells,
  drawMap, viewRanking, saveDataKey, eventRuleControls, eventAnswerHtml, eventCostTable, proposalReviewHtml,
  suggestionCardHtml, chooseSuggestionArchive, eventRunRequest, freeToRun, showSuggestionProposal } =
  await new AsyncFunction('offerSearch', 'openDatasets', 'indexedDBBackend', 'memoryBackend',
    'defaultName', 'describeDataset', 'identityOf', `${src}\n${before}\n;return { renderFidelity, renderVerdict, renderPlan, renderVariants, costDiscoverable, runFamilyJob, renderAnswer, renderAnswerBefore, rankCells, fitLine, seriesChart, wireViews, climatologyBody, climatologyBodyBefore, wireCurveViews, annualCurve, nearestIndex, zoomRangeFromDrag, eventChart, monthBars, readoutParts, mapCellAt, mapZoomFromBox, subGrid, mapKeepAspect, northUp, zoomView, panView, rankMarks, bboxOutline, renderFollowupFigure, paintCells, drawMap, viewRanking, saveDataKey, eventRuleControls, eventAnswerHtml, eventCostTable, proposalReviewHtml, suggestionCardHtml, chooseSuggestionArchive, eventRunRequest, freeToRun, showSuggestionProposal, setCurrent: (v) => { current = v; } };`)(() => false,
    datasetsModule.openDatasets, datasetsModule.indexedDBBackend, datasetsModule.memoryBackend,
    datasetsModule.defaultName, datasetsModule.describe, datasetsModule.identityOf);

const stormRule = { parts: [
  { measure: 'GUST', daily: 'max', above: 17.3 },
  { measure: 'APCP', daily: 'sum', above: 4.9 },
], where: { kind: 'share', share: 0.1 }, unit: 'day' };

test('event controls show the chosen scope, units and snapped thresholds', () => {
  const h = eventRuleControls(stormRule);
  assert(/option value="share" selected/.test(h), h);
  assert(/10/.test(h) && /m\/s/.test(h) && /mm\/day/.test(h), h);
  assert(/17\.0/.test(h) && /4\.5/.test(h), h);
});

test('event controls state a below-rain threshold for dry conditions', () => {
  const dry = { ...stormRule, parts: [stormRule.parts[0],
    { measure: 'APCP', daily: 'sum', below: 0.5 }] };
  const h = eventRuleControls(dry);
  assert(/Counts from &lt; <b>0\.5<\/b>\s+mm\/day/.test(h), h);
});

test('event cost card prices each archive and reuse', () => {
  const h = eventCostTable({ parts: [
    { measure: 'GUST', source: 'hrrr', format: 'grib2',
      estimate: { bytesCompressed: 2000000 }, reused: 1000000 },
    { measure: 'APCP', source: 'aorc', format: 'zarr',
      estimate: { bytesCompressed: 3000000 }, reused: 0 },
  ], total: { bytesCompressed: 5000000 } });
  assert(/HRRR|hrrr/.test(h) && /AORC|aorc/.test(h), h);
  assert(/reusing 1\.0 MB/.test(h) && /5\.0 MB/.test(h), h);
});

test('freeToRun accepts only a free map within the budget', () => {
  const map = { outcome: 'proposed', viz: 'map', autoRunIfFree: true };
  const cost = { ok: true, query: { source: 'era5' }, estimate: { bytesCompressed: 0 },
    budget: { ok: true, confirmable: false } };
  assert(freeToRun(map, cost) === true, 'fully cached map waits for a click');
  assert(freeToRun(map, { ...cost, estimate: { bytesCompressed: 100 } }) === false,
    'a proposal that fetches bytes auto-runs');
  assert(freeToRun(map, { ...cost, budget: { ok: false, confirmable: false } }) === false,
    'an over-ceiling free proposal auto-runs');
  assert(freeToRun(map, { ...cost, budget: { ok: true, confirmable: true } }) === false,
    'a confirmable free proposal auto-runs');
  assert(freeToRun({ ...map, viz: 'line' }, cost) === false, 'a non-map auto-runs');
  assert(freeToRun({ ...map, needsModel: true }, cost) === false, 'a model-dependent map auto-runs');
});

await testAsync('an autoRun proposal starts the run without a click', async () => {
  const previousFetch = globalThis.fetch;
  const cost = { ok: true, query: { source: 'era5' }, estimate: { bytesCompressed: 0 },
    budget: { ok: true, confirmable: false } };
  globalThis.fetch = async () => ({ json: async () => cost });
  const approve = { onclick: null, click() { this.onclick?.(); } }, change = {};
  const card = { querySelector: (selector) => ({ '.suggestion-run': approve,
    '.suggestion-change': change })[selector] ?? null };
  let runs = 0;
  try {
    await showSuggestionProposal(card,
      { outcome: 'proposed', viz: 'map', autoRunIfFree: true,
        query: { source: 'era5' }, suggestion: { fetch: [] } },
      'show it on a map', () => {}, (_proposal, priced) => {
        assert(priced === cost, 'run did not receive the priced query'); runs++;
      });
    assert(runs === 1, `started ${runs} runs`);
  } finally { globalThis.fetch = previousFetch; }
});

test('event answer shows episodes, days and solo counts for two parts', () => {
  const h = eventAnswerHtml({ sentence: 'One storm day.', result: {
    perSeason: [{ label: '2021', episodes: 1, eventDays: 1,
      partOnly: { GUST: 2, APCP: 3 }, notJudged: 0 }],
    days: [{ date: '2021-07-01', event: true,
      parts: { GUST: true, APCP: true } }],
  } }, stormRule);
  assert(/One storm day/.test(h) && /Episodes/.test(h) && /Event days/.test(h), h);
  assert(/GUST-only/.test(h) && /APCP-only/.test(h), h);
  assert(/2021-07-01/.test(h) && /<svg/.test(h), h);
});

test('one-part event controls and answer show Celsius and duration', () => {
  const rule = { parts: [{ measure: 'TMP', daily: 'max', above: 38 }],
    where: { kind: 'whole' }, unit: 'day', minDays: 3 };
  const controls = eventRuleControls(rule);
  const answer = eventAnswerHtml({ sentence: 'One heatwave.', result: {
    perSeason: [{ label: '2021', episodes: 1, eventDays: 3,
      partOnly: { TMP: 0 }, notJudged: 0 }],
    days: [{ date: '2021-07-01', event: true, parts: { TMP: true } }],
  } }, rule);
  assert(/°C/.test(controls) && /event-min-days/.test(controls) && /value="3"/.test(controls), controls);
  assert(/TMP/.test(answer) && /2021-07-01/.test(answer) && /3/.test(answer), answer);
});

test('snow-depth thresholds show the hundredth-metre band', () => {
  const h = eventRuleControls({ parts: [{ measure: 'SNOD', daily: 'max', above: 0.29 }],
    where: { kind: 'any' }, unit: 'day' });
  assert(/<b>0\.29<\/b>\s+m/.test(h), h);
});

test('three-part event renders every threshold and part column', () => {
  const rule = { ...stormRule, parts: [...stormRule.parts,
    { measure: 'RH', daily: 'mean', below: 30 }] };
  const controls = eventRuleControls(rule);
  const answer = eventAnswerHtml({ sentence: 'One event.', result: {
    perSeason: [{ label: '2021', episodes: 1, eventDays: 1,
      partOnly: { GUST: 0, APCP: 0, RH: 2 }, notJudged: 0 }],
    days: [{ date: '2021-07-01', event: true,
      parts: { GUST: true, APCP: true, RH: true } }],
  } }, rule);
  assert((controls.match(/class="event-threshold"/g) ?? []).length === 3, controls);
  assert(/RH-only/.test(answer) && /<th>RH<\/th>/.test(answer), answer);
});

test('proposal review line names models and any disagreement', () => {
  const common = { drafter: 'gemma4:e4b', reviewer: 'qwen3.6:27b' };
  assert(/Drafted by gemma4:e4b.*checked by qwen3.6:27b/.test(
    proposalReviewHtml({ ...common, reviewed: true })));
  assert(/Reviewer disagrees: use gusts/.test(proposalReviewHtml({ ...common,
    reviewed: true, disputed: true, review: { problem: 'use gusts' } })));
  assert(/Not reviewed \(the checker did not answer in time\)/.test(
    proposalReviewHtml({ ...common, reviewed: false })));
});

test('suggestion card shows needs, rule, fetch sizes and archive controls', () => {
  const proposal = { kind: 'event', reviewed: null, event: stormRule,
    suggestion: { needs: 'To answer this, HydroInquire needs wind gust and precipitation.',
      rule: 'Met all of daily gust and rain.', fetch: [
        { measure: 'GUST', source: 'hrrr', title: 'NOAA HRRR', format: 'grib2',
          reason: 'AORC does not store GUST; HRRR does.',
          alternatives: [{ source: 'hrrr', title: 'NOAA HRRR', format: 'grib2' },
            { source: 'gfs', title: 'NOAA GFS', format: 'grib2' }] },
        { measure: 'APCP', source: 'aorc', title: 'NOAA AORC', format: 'zarr',
          alternatives: [{ source: 'aorc', title: 'NOAA AORC', format: 'zarr' },
            { source: 'era5', title: 'ERA5', format: 'zarr' }] },
      ] } };
  const cost = { ok: true, parts: [
    { measure: 'GUST', estimate: { bytesCompressed: 2000000 }, reused: 1000000 },
    { measure: 'APCP', estimate: { bytesCompressed: 3000000 }, reused: 0 },
  ] };
  const h = suggestionCardHtml(proposal, cost, true);
  assert(/HydroInquire needs wind gust and precipitation/.test(h) && /Met all of/.test(h), h);
  assert(/wind gust from NOAA HRRR \(GRIB2\)/.test(h) && /2\.0 MB to fetch/.test(h), h);
  assert(/reusing 1\.0 MB already downloaded/.test(h) && /value="era5"/.test(h), h);
  assert(/AORC does not store GUST/.test(h), h);
  assert(/Approve and run/.test(h) && /Tell HydroInquire what to change/.test(h), h);
  assert(!/checked by|Not reviewed|Reviewer/.test(h), h);
});

test('code-built event map proposal shows its rule, reason and cost without model names', () => {
  const proposal = { outcome: 'proposed', kind: 'event', map: true,
    rule: 'Days with gust and rain.', why: 'The saved cell days are unavailable.',
    parts: [{ measure: 'GUST', source: 'hrrr' }, { measure: 'APCP', source: 'aorc' }],
    event: stormRule };
  const cost = { ok: true, parts: [
    { measure: 'GUST', source: 'hrrr', format: 'grib2', estimate: { bytesCompressed: 2000000 } },
    { measure: 'APCP', source: 'aorc', format: 'zarr', estimate: { bytesCompressed: 3000000 } },
  ], total: { bytesCompressed: 5000000 } };
  const card = suggestionCardHtml(proposal, cost);
  assert(card.includes('Days with gust and rain.'), 'rule absent');
  assert(card.includes('The saved cell days are unavailable.'), 'reason absent');
  assert(card.includes('5.0 MB') && card.includes('hrrr'), 'cost absent');
  assert(!card.includes('Drafted by') && !card.includes('checked by'), 'empty model line shown');
});

await testAsync('an unpriceable follow-up offers a catalogue search; a priced one does not', async () => {
  /* The shared lift stubs offerSearch to false; this one uses the real
     decision, so the button's condition is what ships. */
  const { offerSearch } = await import('../public/search-offer.js');
  const { suggestionCardHtml: card } = await new AsyncFunction('offerSearch', 'openDatasets',
    'indexedDBBackend', 'memoryBackend', 'defaultName', 'describeDataset', 'identityOf',
    `${src}\n;return { suggestionCardHtml };`)(offerSearch, datasetsModule.openDatasets,
    datasetsModule.indexedDBBackend, datasetsModule.memoryBackend, datasetsModule.defaultName,
    datasetsModule.describe, datasetsModule.identityOf);
  const proposal = { kind: 'measurement', reviewed: null,
    query: { source: 'hrrr', variable: 'GUST' }, toSource: 'hrrr',
    suggestion: { needs: 'HydroInquire needs wind gust instead of temperature.',
      rule: 'read wind gust from NOAA HRRR', fetch: [{ measure: 'GUST', source: 'hrrr',
        title: 'NOAA HRRR', format: 'grib2', alternatives: [] }] } };
  const asked = 'What was the highest wind gust in Phoenix each monsoon?';
  const refused = { ok: false, reason: 'HRRR starts on 2014-07-30; nothing here covers Phoenix in 2000.' };
  const h = card(proposal, refused, false, asked);
  assert(/Could not price this read/.test(h) && /HRRR starts on 2014-07-30/.test(h), h);
  assert(/class="ghost suggestion-search">Search data catalogues/.test(h), h);
  assert(!card(proposal, { estimate: { bytesCompressed: 1e6 } }, false, asked)
    .includes('suggestion-search'), 'a priced read needs no search');
  assert(!card(proposal, { ok: false, unavailable: true, reason: 'down' }, false, asked)
    .includes('suggestion-search'), 'an outage is not a missing source');
});

test('approval body carries edited rule and selected archive', () => {
  const proposal = { kind: 'event', proposalId: 'proposal-1', parts: [
    { measure: 'GUST', source: 'hrrr', query: { source: 'hrrr' } },
    { measure: 'APCP', source: 'aorc', query: { source: 'aorc' } },
  ], suggestion: { fetch: [
    { measure: 'GUST', source: 'hrrr', alternatives: [{ source: 'hrrr' }] },
    { measure: 'APCP', source: 'aorc', alternatives: [
      { source: 'aorc' }, { source: 'era5', title: 'ERA5' }] },
  ] } };
  chooseSuggestionArchive(proposal, 1, 'era5');
  const edited = { ...stormRule, where: { kind: 'whole' }, minDays: 2 };
  const body = eventRunRequest(proposal, edited, 'Were these storms?');
  assert(body.event.where.kind === 'whole' && body.event.minDays === 2, JSON.stringify(body));
  assert(body.parts[1].source === 'era5' && body.parts[1].query.source === 'era5', JSON.stringify(body));
});

test('the storm run streams and carries each part\'s approved chunk count', () => {
  const proposal = { kind: 'event', proposalId: 'p-2', parts: [
    { measure: 'GUST', source: 'hrrr', query: { source: 'hrrr' } },
    { measure: 'APCP', source: 'aorc', query: { source: 'aorc' } },
  ] };
  const cost = { ok: true, parts: [
    { measure: 'GUST', estimate: { chunksTouched: 6624 } },
    { measure: 'APCP', estimate: { chunksTouched: 276 } },
  ] };
  const body = eventRunRequest(proposal, stormRule, 'Were these storms?', cost);
  assert(body.stream === true, 'the run must ask for progress');
  assert(body.parts[0].expectedChunks === 6624 && body.parts[1].expectedChunks === 276,
    JSON.stringify(body.parts));
  assert(proposal.parts[0].expectedChunks === undefined, 'the proposal itself is not edited');
  const unpriced = eventRunRequest(proposal, stormRule, 'Were these storms?');
  assert(unpriced.parts.every((p) => p.expectedChunks === null), JSON.stringify(unpriced.parts));
});

test('plain suggestion uses the same approve and change controls', () => {
  const proposal = { kind: 'measurement', reviewed: null,
    query: { source: 'aorc', variable: 'WIND' }, toSource: 'aorc',
    suggestion: { needs: 'HydroInquire needs wind speed.',
      rule: 'read wind speed from AORC', fetch: [{ measure: 'WIND', source: 'aorc',
        title: 'AORC', format: 'zarr', alternatives: [
          { source: 'aorc', title: 'AORC', format: 'zarr' },
          { source: 'era5', title: 'ERA5', format: 'zarr' }] }] } };
  const h = suggestionCardHtml(proposal, { estimate: { bytesCompressed: 1000000 } }, true);
  assert(/Approve and run/.test(h) && /Tell HydroInquire what to change/.test(h) &&
    /value="era5"/.test(h), h);
  chooseSuggestionArchive(proposal, 0, 'era5');
  assert(proposal.query.source === 'era5' && proposal.suggestion.rule.includes('ERA5'),
    JSON.stringify(proposal));
});

test('CDS key controls carry unique settings ids', () => {
  for (const id of ['cdsKey', 'cdsSave', 'cdsStatus']) {
    const hits = [...html.matchAll(new RegExp(`id="${id}"`, 'g'))];
    assert(hits.length === 1, `${id}: ${hits.length} ids`);
  }
  assert(/id="cdsKey"[^>]*type="password"|type="password"[^>]*id="cdsKey"/.test(html));
});

await testAsync('the API header carries a saved CDS key and disappears when cleared', async () => {
  await window.fetch('/api/sources');
  assert(!new Headers(initialCalls.at(-1).init?.headers).has('x-hydroinquire-data-keys'));
  const field = { value: 'SENTINEL-KEY-123' };
  const status = { textContent: '' };
  elements.set('cdsKey', field); elements.set('cdsStatus', status);
  await saveDataKey();
  assert(saved.has('hydroinquire.dataKeys'));
  assert(status.textContent === 'accepted', status.textContent);
  await window.fetch('/api/sources');
  const header = new Headers(initialCalls.at(-1).init?.headers).get('x-hydroinquire-data-keys');
  assert(JSON.parse(decodeURIComponent(header)).cds === field.value);
  field.value = '';
  await saveDataKey();
  await window.fetch('/api/sources');
  assert(!new Headers(initialCalls.at(-1).init?.headers).has('x-hydroinquire-data-keys'));
  checkStatus = 'rejected'; field.value = 'SENTINEL-KEY-123';
  await saveDataKey();
  assert(status.textContent === 'rejected');
  await window.fetch('/api/sources');
  assert(!new Headers(initialCalls.at(-1).init?.headers).has('x-hydroinquire-data-keys'));
  checkStatus = 'accepted';
});

test('a CDS answer names the source and snapped cell', () => {
  const h = renderAnswer({ ok: true, shape: [1], values: [289], lats: [50.75], lons: [4.25],
    units: 'K', summary: { min: 289, mean: 289, max: 289, count: 1 },
    stats: { chunksTouched: 0, requests: 1, bytesDecoded: 0, bytesCompressed: 0,
      readAmplification: 1 }, segments: [], gaps: [], notes: [],
    sourceLabel: 'ERA5 point time series (CDS)', cell: [50.75, 4.25] }, { variable: 'TMP' });
  assert(/ERA5 point time series \(CDS\), cell 50\.75 N 4\.25 E/.test(h), h.slice(0, 300));
});

test('a CDS cell south and west of zero reads without a minus sign', () => {
  /* The hemisphere letter carries the sign, so the number must not repeat it:
     "cell -33.75 S" was printed for a southern cell (found 2026-10-19). */
  const h = renderAnswer({ ok: true, shape: [1], values: [289], lats: [-33.75], lons: [-70.5],
    units: 'K', summary: { min: 289, mean: 289, max: 289, count: 1 },
    stats: { chunksTouched: 0, requests: 1, bytesDecoded: 0, bytesCompressed: 0,
      readAmplification: 1 }, segments: [], gaps: [], notes: [],
    sourceLabel: 'ERA5 point time series (CDS)', cell: [-33.75, -70.5] }, { variable: 'TMP' });
  assert(/cell 33\.75 S 70\.5 W/.test(h), h.slice(0, 300));
});

test('an unrecognised response renders as an error, not an empty table', () => {
  /* The bug this feature was reported for: renderPilot tested d.ok === false,
     so a 400 or 500 {error} fell through and painted "How precise do you need
     it?" above an empty table and "No bound here saves enough". */
  for (const body of [{ error: 'a costed query is required.' }, {}, null]) {
    const html = renderFidelity(body);
    assert(/notice err/.test(html), `must be an error notice: ${html}`);
    assert(!/How much accuracy|<table/.test(html),
      `must not render a table for ${JSON.stringify(body)}: ${html}`);
  }
});

test('a verdict with no trades says so without offering a button', () => {
  const html = renderVerdict({ fidelity: { chunkHours: 144, trades: [],
    why: 'This reads one chunk, the minimum this store serves.' } });
  assert(/minimum this store serves/.test(html), `the reason must show: ${html}`);
  assert(!/id="fidelityAsk"/.test(html), 'and no button may be offered');
});

test('a verdict with trades names them and offers the button', () => {
  const html = renderVerdict({ fidelity: { chunkHours: 144, why: null, trades: [
    { axis: 'time-stride', step: 336, label: 'every 14th day', savedFraction: 0.557 }] } });
  assert(/every 14th day/.test(html), `the trade must be named: ${html}`);
  assert(/56%|56 %/.test(html), `with what it saves: ${html}`);
  assert(/id="fidelityAsk"/.test(html), 'and the button offered');
});

test('an unmeasured row is rendered as runnable and labelled', () => {
  const html = renderFidelity({ ok: true,
    verdict: { chunkHours: 144, why: null, exact: { bytesCompressed: 767557632 } },
    probeBytes: 0,
    rows: [{ axis: 'time-stride', step: 168, label: 'every 7th day',
      bytes: 666900000, savedFraction: 0.131, kind: 'subset', note: '',
      why: 'not judged', error: null, measured: false, disagreed: false,
      unmeasuredWhy: 'Measuring this would cost 38 MB against a budget of 20 MB.' }] });
  assert(/unmeasured/i.test(html), `the row must say unmeasured: ${html}`);
  assert(/type="radio"/.test(html), 'and still be selectable');
});

test('a window row is labelled a different question and carries no error', () => {
  const html = renderFidelity({ ok: true,
    verdict: { chunkHours: 144, why: null, exact: { bytesCompressed: 767557632 } },
    probeBytes: 0,
    rows: [{ axis: 'window', label: 'the later half of the window',
      bytes: 384000000, savedFraction: 0.5, kind: 'window',
      note: 'a different question', why: 'the dry half changes little',
      error: null, measured: false, disagreed: false }] });
  assert(/different question/.test(html), `the label must show: ${html}`);
});

test('the plan card carries the rung ladder', () => {
  /* It was rendered into the guided route's pane only, so a typed question --
     every deferred measurement among them -- had no way to choose a cheaper
     rung, and the only ladder on screen belonged to another question. */
  const html = renderPlan({
    ok: true, notes: [],
    query: { source: 'era5', variable: 'TMP', region: 'Paris',
      bbox: [2.2, 48.8, 2.4, 48.9], time: { start: '2015-01-01', end: '2019-12-31' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
    estimate: { chunksTouched: 10, bytesCompressed: 1e9, bytesDecoded: 2e9,
      readAmplification: 2, bytesCompressedIsEstimate: true },
    variants: [{ id: 'era5-6h', title: 'every 6th hour', cheaperBy: 6,
      canAnswer: true, kind: 'time', cadenceHours: 6 }],
  });
  assert(/every 6th hour/.test(html), `the rung must be offered: ${html.slice(0, 400)}`);
  assert(/class="ghost rung"/.test(html), 'and be a rung button the card wires');
  assert(/data-variant="era5-6h"/.test(html), 'carrying its id');
});

test('the cost card names partial reuse and the remaining fetch', () => {
  const h = renderPlan({ ok: true, notes: [],
    query: { source: 'hrrr', variable: 'GUST', region: 'Phoenix',
      bbox: [-112.2, 33.4, -111.9, 33.7],
      time: { start: '2021-07-01', end: '2021-09-30' },
      reduce: { op: 'max', over: ['time', 'lat', 'lon'] } },
    estimate: { chunksTouched: 10, bytesCompressed: 300000000, bytesDecoded: 600000000,
      requests: 10, readAmplification: 2, bytesCompressedIsEstimate: true,
      reused: { components: ['GUST'], bytes: 100000000, partial: ['GUST'] } } });
  assert(/Reusing 100\.0 MB of GUST already downloaded earlier in this session, so it isn't downloaded again/.test(h), h);
  assert(/The rest will be downloaded/.test(h), h);
});
test('a follow-up proposal names reused bytes on its own card', () => {
  const proposal = { suggestion: { needs: 'Read temperature again', rule: 'area mean',
    fetch: [{ measure: 'TMP', title: 'AORC', format: 'zarr', reason: 'same archive' }] } };
  const h = suggestionCardHtml(proposal, { estimate: {
    bytesCompressed: 207_000_000,
    reused: { components: ['TMP'], bytes: 511_000_000, partial: ['TMP'] } } });
  assert(/reusing 511\.0 MB already downloaded/i.test(h), h);
  assert(/207\.0 MB to fetch/.test(h), h);
});

test('the rung already being read is shown as taken, not offered again', () => {
  const html = renderPlan({
    ok: true, notes: [],
    query: { source: 'era5', variable: 'TMP', region: 'Paris',
      bbox: [2.2, 48.8, 2.4, 48.9], time: { start: '2015-01-01', end: '2019-12-31' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
    estimate: { chunksTouched: 10, bytesCompressed: 1e9, bytesDecoded: 2e9,
      readAmplification: 2, bytesCompressedIsEstimate: true },
    variants: [{ id: 'era5-6h', title: 'every 6th hour', cheaperBy: 6,
      canAnswer: true, kind: 'time', cadenceHours: 6 }],
    variant: { id: 'era5-6h', title: 'every 6th hour', kind: 'time', cadenceHours: 6 },
  });
  assert(/Already reading every 6th hour/.test(html),
    `an inherited rung must say it is in force: ${html.slice(0, 400)}`);
});

const plain = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&times;/g, 'x')
  .replace(/\s+/g, ' ').trim();

test('a grid rung is described as a grid, not as a cadence', () => {
  /* Reported 2026-10-04: choosing the 0.70 degree grid announced itself as
     reading it "instead of every hour". The banner hard-coded what a rung
     replaces, what it is cheaper than, and that a measured bias note exists --
     all true of a cadence rung, none of them true of a grid one. */
  const v = { id: '0p7deg', title: 'a 0.70 degree grid', kind: 'space',
    resolutionDeg: 0.7, cadenceHours: 6 };
  const out = plain(renderVariants({ variant: v,
    variants: [{ ...v, canAnswer: true, cheaperBy: 48 }] }));
  assert(!/instead of every hour/.test(out),
    `a grid is not a cadence: ${out}`);
  assert(/instead of the grid/.test(out), `it must say what it replaces: ${out}`);
  assert(!/than the hourly store/.test(out),
    `nor compare against the hourly store: ${out}`);
  /* And it must state the fidelity IT gives up, rather than the generic line
     that appears exactly when the card has nothing specific to say. */
  assert(/78 km/.test(out), `the cell size belongs here: ${out}`);
  assert(/single cell/.test(out),
    `and what that means for a smaller area: ${out}`);
  assert(!/Fidelity is reduced/.test(out), `the empty sentence must be gone: ${out}`);
});

test('a cadence rung keeps its measured bias note', () => {
  /* The other half: describing grid rungs properly must not cost the time
     rungs their measurement, which is the only honest thing a rung can say. */
  const v = { id: '6h', title: 'every 6th hour', kind: 'time', cadenceHours: 6,
    biasNote: 'a daily maximum from it runs 0.58 K low on average.' };
  const out = plain(renderVariants({ variant: v,
    variants: [{ ...v, canAnswer: true, cheaperBy: 6 }] }));
  assert(/instead of every hour/.test(out), `a cadence rung replaces hours: ${out}`);
  assert(/0\.58 K low/.test(out), `its measured bias must survive: ${out}`);
});

await testAsync('the MODIS cost card offers both thinned choices and escapes their tradeoffs', async () => {
  const oldFetch = globalThis.fetch;
  const listeners = new Map();
  const out = { innerHTML: '', querySelector: (selector) => ({
    addEventListener: (kind, handler) => listeners.set(selector, handler),
  }) };
  globalThis.fetch = async () => ({ json: async () => ({ ok: true, jobId: 'full',
    product: 'MOD11A2', platform: 'Terra', dateSpan: { start: '2020-01-01', end: '2020-12-31' },
    itemCount: 92, cost: { allowed: true, requestedBytes: 276000, requestedPixels: 1000,
      memoryBytes: 1000, memoryCapBytes: 1e9 }, options: [
      { stride: 1, jobId: 'full', tradeoff: null },
      { stride: 2, jobId: 'half', tradeoff: '46 of 92 items, about half the download and time <keep>' },
      { stride: 4, jobId: 'quarter', tradeoff: '24 of 92 items, about a quarter the download and time' },
    ] }) });
  try { await costDiscoverable('summer warming', out); }
  finally { globalThis.fetch = oldFetch; }
  assert(/Read every 2nd composite/.test(out.innerHTML));
  assert(/Read every 4th composite/.test(out.innerHTML));
  assert(/46 of 92 items, about half the download and time &lt;keep&gt;/.test(out.innerHTML),
    'the sentence is visible and escaped');
  assert(/24 of 92 items, about a quarter the download and time/.test(out.innerHTML));
  assert(!/seasonal boundaries/i.test(out.innerHTML),
    'the cost card must not describe the retired seasonal product');
  assert(listeners.has('#runModisBtn'), 'the full run is clickable');
  assert(listeners.has('[data-modis-stride="2"]') && listeners.has('[data-modis-stride="4"]'),
    'both cheaper runs are clickable');
});

await testAsync('a thinned answer leads with an approximation notice and restores run buttons', async () => {
  const oldFetch = globalThis.fetch;
  const panel = { classList: { remove() {} } }, meta = { textContent: '' }, body = { innerHTML: '' };
  elements.set('answerPanel', panel); elements.set('answerMeta', meta); elements.set('answerBody', body);
  elements.set('viewsRegion', { querySelectorAll: () => [] });
  runButtons = ['Download and answer', 'Read every 2nd composite', 'Read every 4th composite']
    .map((textContent) => ({ textContent, disabled: false }));
  let release;
  globalThis.fetch = () => new Promise((resolve) => { release = resolve; });
  const answer = { ok: true, thinned: { stride: 2, tradeoff: 'Read fewer <items>.' },
    shape: [2, 2], values: [300, null, 301, 302], lats: [40.25, 40.75], lons: [-105.25, -104.75],
    units: 'K', exact: true, summary: { min: 300, mean: 301, max: 302, count: 3 },
    views: [{ kind: 'map' }, { kind: 'ranking', order: 'high' }], stats: {
      chunksTouched: 0, requests: 0, bytesDecoded: 0, bytesCompressed: 0,
      valuesNeeded: 3, valuesDecoded: 3, readAmplification: 1,
    },
    provenance: { dateSpan: { start: '2020-01-01', end: '2020-12-31' },
      coverageGaps: { count: 0, knownTiles: 2 }, limitations: ['8-day composite timing.'] },
    read: { filesRead: 138 }, query: { source: 'MODIS', reduce: { op: 'mean', over: ['time'] } } };
  try {
    const pending = runFamilyJob('half', runButtons[1]);
    assert(runButtons.every((button) => button.disabled), 'all choices are disabled during the run');
    assert(runButtons[1].textContent === 'Running…', 'the chosen button shows progress');
    release({ json: async () => answer });
    await pending;
    assert(/^\s*<div class="notice warn"><b>This is an approximation\.<\/b>/.test(body.innerHTML),
      `the notice leads the answer: ${body.innerHTML.slice(0, 300)}`);
    assert(/Read fewer &lt;items&gt;\./.test(body.innerHTML), 'the tradeoff is escaped');
    assert(/id="map"/.test(body.innerHTML) && /class="rank"/.test(body.innerHTML),
      'the grid draws a map and ranking');
    assert(/class="viewswitch"/.test(body.innerHTML), 'the map has the view switch');
    assert(!/<th>Season<\/th>/.test(body.innerHTML), 'the old seasonal table is gone');
    assert(runButtons.every((button) => !button.disabled), 'all choices are restored');
    assert(runButtons[1].textContent === 'Read every 2nd composite', 'the chosen label is restored');
    globalThis.fetch = async () => ({ json: async () => ({ ...answer, thinned: undefined }) });
    await runFamilyJob('full', runButtons[0]);
    assert(!/This is an approximation\./.test(body.innerHTML), 'a full answer has no approximation notice');
  } finally {
    globalThis.fetch = oldFetch;
    runButtons = [];
    elements.clear();
  }
});

await testAsync('a MODIS yearly series draws a fitted line', async () => {
  const oldFetch = globalThis.fetch;
  const body = { innerHTML: '' };
  elements.set('answerPanel', { classList: { remove() {} } });
  elements.set('answerMeta', { textContent: '' });
  elements.set('answerBody', body);
  elements.set('viewsRegion', { querySelectorAll: () => [] });
  globalThis.fetch = async () => ({ json: async () => ({ ok: true,
    series: [
      { label: '2020', start: '2020-01-01', end: '2020-12-31', value: 300, units: 'K', source: 'MODIS' },
      { label: '2021', start: '2021-01-01', end: '2021-12-31', value: 302, units: 'K', source: 'MODIS' },
      { label: '2022', start: '2022-01-01', end: '2022-12-31', value: 304, units: 'K', source: 'MODIS' },
    ], units: 'K', zeroBaseline: false, views: [{ kind: 'line', fit: true }],
    provenance: { dateSpan: { start: '2020-01-01', end: '2021-12-31' },
      coverageGaps: { count: 0, knownTiles: 1 }, limitations: ['8-day composite timing.'] },
    read: { filesRead: 6 }, query: { source: 'MODIS', reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
  }) });
  try {
    await runFamilyJob('yearly', null);
    assert(/class="curve"/.test(body.innerHTML), `the chosen line connects the periods: ${body.innerHTML.slice(0, 300)}`);
    assert(/fitted to the points shown/i.test(body.innerHTML), 'the line includes its fit');
    assert(!/<th>Season<\/th>/.test(body.innerHTML), 'no seasonal table');
  } finally { globalThis.fetch = oldFetch; elements.clear(); }
});

await testAsync('a planned MODIS series renders line and table from the run answer', async () => {
  const plan = {
    family: 'MODIS', product: 'MOD11A2.061', collection: 'modis-11A2-061', platform: 'Terra',
    variable: 'LST_Day_1km', place: 'Spain', bbox: [0, 0, 1, 1],
    time: { start: '2020-01-01', end: '2021-12-31' },
    windows: [
      { label: '2020', start: '2020-01-01', end: '2020-12-31' },
      { label: '2021', start: '2021-01-01', end: '2021-12-31' },
    ],
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
    views: [{ kind: 'line', fit: true }, { kind: 'table' }],
  };
  const item = { id: 'MOD11A2.A2020001.h10v04', properties: { 'proj:shape': [2, 2] },
    assets: Object.fromEntries(['LST_Day_1km', 'QC_Day', 'Clear_sky_days']
      .map((key) => [key, { 'file:size': 100 }])) };
  const jobs = new ModisJobs({ memoryCapBytes: 1e9,
    readImpl: async () => {
      const fold = makeModisFold(plan);
      const cell = { lat: 0.25, lon: 0.25, itemIds: [item.id] };
      fold.fold(cell, '2020-06-01', 300, 1);
      fold.fold(cell, '2021-06-01', 302, 1);
      return { cells: new Map([['cell', cell]]), stats: { filesRead: 3, filesFailed: 0 } };
    },
  });
  const cost = await jobs.cost(plan, [item]);
  const answer = await jobs.run(cost.jobId);
  const html = renderAnswer(answer, answer.query);
  assert(/class="curve"/.test(html), 'the yearly values draw a fitted line');
  assert(/<th>Cells<\/th>/.test(html), 'the table shows contributing cells');
  assert(/<td>1<\/td>/.test(html), 'the cell count is formatted');
});

console.log('\n[the model chooses how an answer is shown]');

const STATS = { chunksTouched: 4, requests: 4, bytesDecoded: 1000, bytesCompressed: 500,
  bytesCompressedIsEstimate: false, valuesNeeded: 10, valuesDecoded: 12, readAmplification: 1.2 };
const yearly = (vals, units, zero) => ({ ok: true, units, zeroBaseline: zero, facts: null,
  series: vals.map((v, i) => v === 'fail'
    ? { label: String(2000 + i), start: `${2000 + i}-01-01`, end: `${2000 + i}-12-31`,
        failed: true, why: 'no archive' }
    : { label: String(2000 + i), start: `${2000 + i}-01-01`, end: `${2000 + i}-12-31`,
        value: v, cells: 4, source: 'era5' }) });
const gridAnswer = (extra = {}) => ({ ok: true, shape: [3, 4], units: 'K', effort: 'normal',
  values: [1, 2, null, 4, 9, 6, 7, Number.NaN, 5, 12, 3, 8], lats: [30, 31, 32], lons: [-100, -99, -98, -97],
  summary: { min: 1, mean: 5.6, max: 12, count: 10 }, exact: true, method: 'mean', stats: STATS,
  segments: [{ title: 'ERA5', time: { start: '2000-01-01', end: '2000-12-31' }, cells: 12 }],
  gaps: [], notes: ['a note'], facts: null, ...extra });
const numberAnswer = (extra = {}) => ({ ok: true, shape: [1], units: 'K', effort: 'normal',
  values: [290.5], lats: [41], lons: [-87], summary: { min: 290.5, mean: 290.5, max: 290.5, count: 1 },
  exact: true, method: 'mean', stats: STATS, segments: [], gaps: [], notes: [], facts: null, ...extra });
const RAN = { variable: 'TMP', region: 'Texas' };
/* The card reads the plan it answers from the page's `current`. */
setCurrent({ source: { url: 'https://example.test/x.zarr', format: 'zarr' }, bboxSource: 'gazetteer' });

/* What the default views add on top of the old page: a wrapper around the part
   the views draw, and the "Show as:" switch. Take those away and what is left
   must be the old page, byte for byte. */
const withoutViewChrome = (h) => h
  .replace('<div id="viewsRegion" style="display:contents">', '')
  .replace('</div><!--/viewsRegion-->', '')
  .replace(/<p class="viewswitch">[\s\S]*?<\/p>/, '');
/* The before fixture fixes answer data and wording. Ignore the chart restyle
   and approved map controls while comparing the answer's older content. */
const withoutFigureRestyle = (h) => h
  .replaceAll(' style="font-family:var(--chart-font)"', '')
  .replace(/    <line class="ax" x1="(\d+)" x2="\1" y1="[^"]+" y2="[^"]+"\/>\n    /g, '    ')
  .replaceAll('<div class="ramp" id="mapRamp">', '<div class="ramp">')
  .replace('       <div id="mapLegendTitle" class="maplegend-title"></div>\n', '')
  .replace('       <div id="mapLegendDetail"></div>\n', '')
  .replace(/           <label class="smooth">Ramp <select id="mapRampChoice"[\s\S]*?<\/select><\/label>\n/, '')
  .replace('           <label class="smooth"><input type="checkbox" id="mapRampReverse"> Reverse</label>\n', '');

/* The interaction layer (2026-11-01): native <title> tooltips became a readout,
   so marks carry data-* readout attributes, the chart carries its zoom domain
   and a tabindex, and a hidden layer sits over the plot. Declared here, and
   removed from both sides, so every other byte is still compared. Whitespace
   is collapsed because removing a <title> leaves its indentation behind. */
const withoutInteraction = (h) => h
  .replace(/<title>[\s\S]*?<\/title>/g, '')
  .replace(/<rect class="zsel"[\s\S]*?<rect class="hit"[^>]*\/>/g, '')
  .replace(/ data-(?:tip|val|x|y|ring|chart|mode|fit|from|to|min|max|least)="[^"]*"/g, '')
  .replace(/ tabindex="0"/g, '')
  .replace(/\s+/g, ' ').replace(/> </g, '><').replace(/ (\/?>)/g, '$1').trim();

const OLD_CASES = {
  'a series of temperatures (dot plot)': [yearly([14.2, 14.9, 15.1, 15.8], '°C', false),
    [{ kind: 'line', plain: true }, { kind: 'table' }]],
  'a series of rainfall (bars)': [yearly([3.1, 4.2, 2.2], 'mm', true),
    [{ kind: 'bars' }, { kind: 'table' }]],
  'a two-period comparison with a gap': [yearly([5, 'fail'], 'mm', true),
    [{ kind: 'bars' }, { kind: 'table' }]],
  'a two-period comparison with a delta': [{ ...yearly([5, 7.5], 'mm', true), sourceWarning: 'two archives' },
    [{ kind: 'bars' }, { kind: 'table' }]],
  'a map answer': [gridAnswer(), [{ kind: 'summary' }, { kind: 'map' }]],
  'an approximate, thinned map answer with missing files': [gridAnswer({ exact: false,
    trade: { label: 'every 2nd composite', error: { low: 1, high: 3 } },
    fileGaps: { missing: 2, filled: [], unfilled: [{ day: '2000-01-02', why: 'absent' }] },
    crosscheck: { status: 'differ', why: 'x' } }), [{ kind: 'summary' }, { kind: 'map' }]],
  'one number': [numberAnswer(), [{ kind: 'number' }]],
};

for (const [name, [d, defaults]] of Object.entries(OLD_CASES)) {
  test(`no views renders ${name} exactly as before`, () => {
    const was = withoutInteraction(renderAnswerBefore(d, RAN));
    const now = renderAnswer({ ...d }, RAN);
    assert(was.length > 300, `the old markup is implausibly short: ${was.length}`);
    assert(withoutInteraction(withoutFigureRestyle(now)) === was,
      `markup changed:\n--- before\n${was.slice(0, 400)}\n--- now\n${now.slice(0, 400)}`);
  });
  test(`the default views render ${name} as before, plus the switch`, () => {
    const was = withoutInteraction(renderAnswerBefore(d, RAN));
    const now = renderAnswer({ ...d, views: defaults }, RAN);
    assert(now !== was, 'the views region and switch should be there to strip');
    assert(withoutInteraction(withoutFigureRestyle(withoutViewChrome(now))) === was,
      `markup changed:\n--- before\n${was.slice(0, 400)}\n--- now\n${withoutViewChrome(now).slice(0, 400)}`);
  });
}

test('a response whose views the page cannot draw falls back to the default look', () => {
  /* The server filters, and the page does not trust it: a line cannot draw a grid. */
  const d = gridAnswer();
  const was = renderAnswerBefore(d, RAN);
  assert(withoutFigureRestyle(withoutViewChrome(renderAnswer({ ...d,
    views: [{ kind: 'line' }, { kind: 'heatmap' }] }, RAN))) === was);
  assert(withoutFigureRestyle(withoutViewChrome(renderAnswer({ ...d,
    views: [] }, RAN))) === was);
});

test('a number shows its yearly line and decade fit only with three complete points', () => {
  const byYear = [2000, 2001, 2002].map((year, i) => ({
    label: String(year), start: `${year}-01-01`, end: `${year}-12-31`,
    value: 290 + i * 2, count: 12 }));
  const three = renderAnswer(numberAnswer({ byYear }), RAN);
  assert(/class="answer-big"/.test(three) && /Each year/.test(three), three.slice(0, 800));
  assert(/<svg class="chart"[^>]*[\s\S]*?data-chart="series"/.test(three), 'no yearly series chart');
  assert((three.match(/<circle class="dot"/g) ?? []).length === 3, 'yearly marks missing');
  /* Shown in °C, as a Kelvin series now is; a slope is the same in both. */
  assert(/\+20\.00 °C per decade/.test(three), 'the fitted slope is not stated per decade');
  const two = renderAnswer(numberAnswer({ byYear: byYear.slice(0, 2) }), RAN);
  assert(/class="answer-big"/.test(two) && !/data-chart="series"/.test(two), 'two years drew a line');
});

console.log('\n[ranking]');

test('the highest cells come first, each with its centre and value', () => {
  const r = rankCells(gridAnswer(), { order: 'high', top: 3 });
  assert(r.length === 3, `${r.length} rows`);
  assert(r.map((c) => c.value).join() === '12,9,8', r.map((c) => c.value).join());
  /* 12 is index 9: row 2, column 1. */
  assert(r[0].lat === 32 && r[0].lon === -99, JSON.stringify(r[0]));
  assert(r[1].lat === 31 && r[1].lon === -100, JSON.stringify(r[1]));
});
test('the lowest cells come first when asked for low', () => {
  const r = rankCells(gridAnswer(), { order: 'low', top: 2 });
  assert(r.map((c) => c.value).join() === '1,2', r.map((c) => c.value).join());
  assert(r[0].lat === 30 && r[0].lon === -100, JSON.stringify(r[0]));
});
test('missing cells never rank, however low or high they would read', () => {
  const d = gridAnswer();
  const all = rankCells(d, { order: 'low', top: 25 });
  assert(all.length === 10, `${all.length} cells ranked of 10 with a value`);
  assert(all.every((c) => Number.isFinite(c.value)), 'a missing cell ranked');
  /* null would sort as 0 and NaN would poison the sort; neither may lead. */
  assert(rankCells(d, { order: 'low', top: 1 })[0].value === 1, 'a null led the ranking');
});
test('equal values keep their grid order, so a ranking is reproducible', () => {
  const d = gridAnswer({ values: [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5] });
  const r = rankCells(d, { order: 'high', top: 3 });
  assert(r.map((c) => `${c.lat},${c.lon}`).join(' ') === '30,-100 30,-99 30,-98', JSON.stringify(r));
});
test('asking for more cells than there are gives all of them', () => {
  assert(rankCells(gridAnswer(), { order: 'high', top: 25 }).length === 10);
});
test('the ranking view is a table of the cells with their position', () => {
  const h = renderAnswer(gridAnswer({ views: [{ kind: 'ranking', order: 'high', top: 3 }, { kind: 'map' }] }), RAN);
  assert(/Highest 3 cells/.test(h), 'it must say what it ranks');
  const rows = [...h.matchAll(/<tr class="rank">([\s\S]*?)<\/tr>/g)].map((m) => m[1]);
  assert(rows.length === 3, `${rows.length} ranked rows`);
  assert(/32\.00/.test(rows[0]) && /-99\.00/.test(rows[0]) && /12\.00/.test(rows[0]), rows[0]);
  assert(h.indexOf('class="rank"') < h.indexOf('id="map"'), 'ranking was chosen first, so it draws first');
});
test('a lowest ranking says lowest', () => {
  const h = renderAnswer(gridAnswer({ views: [{ kind: 'ranking', order: 'low', top: 2 }] }), RAN);
  assert(/Lowest 2 cells/.test(h) && !/Highest/.test(h), h.slice(0, 300));
});
test('a ranking with nothing to rank says so rather than drawing an empty table', () => {
  const h = renderAnswer(gridAnswer({ values: new Array(12).fill(null),
    summary: null, views: [{ kind: 'ranking' }] }), RAN);
  assert(/No cell has a value/.test(h), h.slice(0, 300));
  assert(!/class="rank"/.test(h));
});

console.log('\n[line, fit, bars]');

test('the fit is the least-squares line through the points', () => {
  const f = fitLine([{ x: 0, y: 1 }, { x: 1, y: 3 }, { x: 2, y: 5 }]);
  assert(Math.abs(f.slope - 2) < 1e-12 && Math.abs(f.intercept - 1) < 1e-12, JSON.stringify(f));
  /* Noisy: the slope of y = [1,2,2,4] on x = 0..3 is 0.9 by the normal equations. */
  const g = fitLine([{ x: 0, y: 1 }, { x: 1, y: 2 }, { x: 2, y: 2 }, { x: 3, y: 4 }]);
  assert(Math.abs(g.slope - 0.9) < 1e-12, g.slope);
  assert(fitLine([{ x: 0, y: 1 }]) === null, 'one point has no slope');
  assert(fitLine([{ x: 2, y: 1 }, { x: 2, y: 5 }]) === null, 'one x has no slope');
});
test('a known yearly series reads back its slope per year, units stated', () => {
  const d = yearly([10, 12, 14, 16, 18, 20], '°C', false);
  const h = renderAnswer({ ...d, views: [{ kind: 'line', fit: true }] }, RAN);
  const m = h.match(/fitted to the points shown, ([+-][\d.]+) °C\/year/i);
  assert(m, `no slope sentence: ${h.slice(0, 600)}`);
  assert(Math.abs(Number(m[1]) - 2) < 0.01, `slope ${m[1]}`);
  assert(/not a new measurement/i.test(h), 'it must say it describes the plotted values');
  assert(/class="fitline"/.test(h), 'and the fitted line is drawn');
});
/* Days and months state their slope in their own step. Always per year, four
   days rising one kelvin a day read "+365 K/year" -- arithmetic nobody asked
   for, and live it showed "+425.10 K/year" on a run of daily windows. */
const stepped = (vals, startOf) => ({ ok: true, units: 'K', zeroBaseline: false, facts: null,
  series: vals.map((v, i) => { const [start, end] = startOf(i);
    return { label: start, start, end, value: v, cells: 4, source: 'era5' }; }) });
test('a daily series states its slope per day', () => {
  const day = (i) => { const s = new Date(Date.UTC(2020, 6, 1 + i)).toISOString().slice(0, 10); return [s, s]; };
  const h = renderAnswer({ ...stepped([300, 301, 302, 303], day), views: [{ kind: 'line', fit: true }] }, RAN);
  const m = h.match(/fitted to the points shown, ([+-][\d.]+) °C\/day/i);
  assert(m && Math.abs(Number(m[1]) - 1) < 0.01, `want +1.00 °C/day: ${h.match(/fitted[^<]*/i)}`);
});
test('a monthly series states its slope per month', () => {
  const month = (i) => [`2020-${String(i + 1).padStart(2, '0')}-01`,
    new Date(Date.UTC(2020, i + 1, 0)).toISOString().slice(0, 10)];
  const h = renderAnswer({ ...stepped([280, 282, 284, 286, 288, 290], month), views: [{ kind: 'line', fit: true }] }, RAN);
  const m = h.match(/fitted to the points shown, ([+-][\d.]+) °C\/month/i);
  assert(m && Math.abs(Number(m[1]) - 2) < 0.15, `want about +2 °C/month: ${h.match(/fitted[^<]*/i)}`);
});
test('a failed period is left out of the fit, and a decline reads negative', () => {
  const d = yearly([20, 'fail', 16, 14, 12, 10], '°C', false);
  const h = renderAnswer({ ...d, views: [{ kind: 'line', fit: true }] }, RAN);
  const m = h.match(/fitted to the points shown, ([+-][\d.]+) °C\/year/i);
  assert(m && Math.abs(Number(m[1]) + 2) < 0.02, `slope ${m && m[1]}`);
});
test('a line without fit carries no fitted line and no slope', () => {
  const h = renderAnswer({ ...yearly([10, 12, 14], 'K', false), views: [{ kind: 'line' }] }, RAN);
  assert(!/fitline|fitted/i.test(h), 'fit was not asked for');
  assert(/class="curve"/.test(h), 'but the points are joined');
});
test('the default look is not joined up: only a chosen line is', () => {
  const d = yearly([10, 12, 14], 'K', false);
  assert(!/class="curve"/.test(renderAnswer({ ...d, views: [{ kind: 'line', plain: true }, { kind: 'table' }] }, RAN)));
});
test('one point is not a line, and fit says nothing rather than inventing a slope', () => {
  const h = renderAnswer({ ...yearly([10], 'K', false), views: [{ kind: 'line', fit: true }] }, RAN);
  assert(/<svg class="chart"/.test(h), 'the point is still drawn');
  assert(!/fitted to the points shown/i.test(h), h.slice(0, 300));
});
test('bars can be chosen where the default would be dots, and the other way round', () => {
  const t = yearly([280, 281, 283], 'K', false);
  const bars = renderAnswer({ ...t, views: [{ kind: 'bars' }] }, RAN);
  assert(/class="bar"/.test(bars) && !/class="dot"/.test(bars), 'bars wanted');
  const r = yearly([3, 4, 2], 'mm', true);
  const line = renderAnswer({ ...r, views: [{ kind: 'line' }] }, RAN);
  assert(/class="dot"/.test(line) && !/class="bar"/.test(line), 'line wanted');
});
test('thirty-one years label every other year rather than overprinting', () => {
  const vals = Array.from({ length: 31 }, (_, i) => 284 + (i % 5) * 0.3);
  const h = seriesChart(yearly(vals, 'K', false).series, 'K', false, { mode: 'line', fit: true });
  const labels = [...h.matchAll(/<text class="xl"[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
  assert(labels.length > 1 && labels.length <= 16, `${labels.length} axis labels`);
  assert(labels[0] === '2000' && labels.at(-1) === '2030', `first/last: ${labels[0]} ${labels.at(-1)}`);
  assert((h.match(/<circle class="dot"/g) ?? []).length === 31, 'a point lost its mark with its label');
  const few = seriesChart(yearly([1, 2, 3], 'K', false).series, 'K', false, {});
  assert((few.match(/<text class="xl"/g) ?? []).length === 3, 'three periods lost a label');
});
test('bars chosen for values below zero still draw from the zero line', () => {
  const h = seriesChart(yearly([-2, 3, -1], 'K', false).series, 'K', false, { mode: 'bars' });
  const rects = [...h.matchAll(/<rect class="bar" x="[\d.]+" y="([\d.]+)"\s+width="[\d.]+" height="([\d.]+)"/g)];
  assert(rects.length === 3, `${rects.length} bars`);
  assert(rects.every((m) => Number(m[2]) > 0), 'a negative bar vanished');
});
test('the chart is still saveable as a PNG in every series view', () => {
  for (const views of [[{ kind: 'line', fit: true }], [{ kind: 'bars' }], [{ kind: 'line', plain: true }]])
    assert(/data-fig="chart"/.test(renderAnswer({ ...yearly([1, 2, 3], 'K', false), views }, RAN)),
      JSON.stringify(views));
});
test('a table-only choice draws no chart', () => {
  const h = renderAnswer({ ...yearly([1, 2, 3], 'K', false), views: [{ kind: 'table' }] }, RAN);
  assert(!/<svg class="chart"/.test(h) && /<table class="series"/.test(h));
});

console.log('\n[the switch]');

const switchOf = (h) => {
  const m = h.match(/<p class="viewswitch">([\s\S]*?)<\/p>/);
  return m ? [...m[1].matchAll(/data-view="(\w+)"/g)].map((x) => x[1]) : null;
};
test('a series offers line, bars and table, and nothing else', () => {
  const h = renderAnswer({ ...yearly([1, 2, 3], 'K', false), views: [{ kind: 'line' }, { kind: 'table' }] }, RAN);
  assert(switchOf(h).sort().join() === 'bars,line,table', String(switchOf(h)));
});
test('a grid offers map, ranking and summary, and nothing else', () => {
  const h = renderAnswer(gridAnswer({ views: [{ kind: 'summary' }, { kind: 'map' }] }), RAN);
  assert(switchOf(h).sort().join() === 'map,ranking,summary', String(switchOf(h)));
});
test('one number has nothing to switch to', () => {
  assert(switchOf(renderAnswer(numberAnswer({ views: [{ kind: 'number' }] }), RAN)) === null);
});
test('a view being shown is marked as pressed, the others are not', () => {
  const h = renderAnswer(gridAnswer({ views: [{ kind: 'ranking' }, { kind: 'map' }] }), RAN);
  const btn = (v) => h.match(new RegExp(`<button[^>]*data-view="${v}"[^>]*>`))[0];
  assert(/aria-pressed="true"/.test(btn('ranking')) && /aria-pressed="true"/.test(btn('map')));
  assert(/aria-pressed="false"/.test(btn('summary')));
});
test('clicking a view in the switch redraws the region from the same data, nothing re-read', () => {
  const d = yearly([10, 12, 14], 'K', false);
  d.views = [{ kind: 'line' }, { kind: 'table' }];
  let buttons = [];
  const region = { innerHTML: renderAnswer(d, RAN),
    querySelectorAll: (sel) => (sel === '.viewpick' ? buttons : []) };
  const press = (view) => buttons.find((b) => b.dataset.view === view).click();
  const wire = () => {
    buttons = ['line', 'bars', 'table'].map((view) => ({ dataset: { view },
      addEventListener(_, fn) { this.click = fn; } }));
  };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('a switch must not read anything'); };
  elements.set('viewsRegion', region);
  try {
    /* wireViews re-queries the region after each redraw, so re-arm the buttons
       each time the stub is asked for them. */
    const qsa = region.querySelectorAll;
    region.querySelectorAll = (sel) => { if (sel === '.viewpick') wire(); return qsa(sel); };
    wireViews(d, RAN, null);
    press('bars');
    assert(/class="bar"/.test(region.innerHTML) && /class="curve"/.test(region.innerHTML),
      'bars were added beside the line');
    assert(/data-view="bars"\s+aria-pressed="true"/.test(region.innerHTML), 'and marked pressed');
    press('line');
    assert(!/class="curve"/.test(region.innerHTML) && /class="bar"/.test(region.innerHTML),
      'pressing a shown view hides it');
    press('table'); press('bars');
    assert(/class="bar"/.test(region.innerHTML),
      'the last view cannot be hidden, or the card would be blank');
  } finally {
    globalThis.fetch = oldFetch;
    elements.delete('viewsRegion');
  }
});
test('the notices stay where they are whatever the views are', () => {
  const d = gridAnswer({ exact: false, trade: { label: 'every 2nd composite' },
    fileGaps: { missing: 1, filled: [], unfilled: [] }, views: [{ kind: 'ranking' }] });
  const h = renderAnswer(d, RAN);
  for (const needle of ['This is an approximation', 'Approximate', 'Incomplete', 'class="provenance"', 'a note'])
    assert(h.includes(needle), `${needle} went missing`);
  assert(h.indexOf('This is an approximation') < h.indexOf('class="rank"'), 'the trade notice leads');
});

console.log('\n[a climatology draws through views]');

const CURVE = { keys: [101, 102, 601, 1231], values: [1.5, 2.5, 18.25, 3.75], counts: [30, 30, 28, 3] };
const climate = (over = {}) => ({
  ok: true, units: 'K', fromCache: false, runMs: 1000,
  series: { values: [1, 2, 3, NaN] }, overall: null, climatology: CURVE,
  query: { reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' }, group: { by: 'monthday', op: 'percentile', q: 95 } },
  facts: null, ...over,
});
const switchOfCurve = (h) => { const m = [...h.matchAll(/data-view="(\w+)"/g)]; return m.length ? m.map((x) => x[1]) : null; };

test('a monthly threshold is drawn across the year, and counts days not years', () => {
  /* Paris 1991-2020 grouped by month (2026-10-30): twelve values whose keys
     are 1..12 were read as month 0, days 1..12, and the whole year landed in
     the first fortnight of January. Per month the count is days (30 years of
     31 days is 930), and the page called them years. */
  const keys = Array.from({ length: 12 }, (_, i) => i + 1);
  const monthly = { keys, values: keys.map((m) => 285 + m), counts: keys.map(() => 930), by: 'month' };
  const query = { reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' }, group: { by: 'month', op: 'percentile', q: 95 } };
  const h = climatologyBody(climate({ climatology: monthly, query,
    views: [{ kind: 'line' }, { kind: 'table' }] }));
  const xs = [...h.matchAll(/<circle class="cdot" cx="([\d.]+)"/g)].map((m) => +m[1]);
  assert(xs.length === 12, `${xs.length} points`);
  assert(xs.every((x, i) => i === 0 || x > xs[i - 1]), `not in order: ${xs}`);
  /* Mid-month: January near the left edge, December near the right. */
  assert(xs[0] > 70 && xs[0] < 110 && xs[11] > 640, `January at ${xs[0]}, December at ${xs[11]}`);
  assert(/data-tip="Jan · 286\.00 K · 930 days"/.test(h), h.match(/data-tip="[^"]*/)?.[0]);
  assert(!/930 years/.test(h), 'monthly counts are not years');
  assert(/<th>Month<\/th>[\s\S]*?<th>Days<\/th>/.test(h), 'the table counts days');
  /* By date, nothing changes: keys are month-days and counts are years. */
  const daily = climatologyBody(climate({ views: [{ kind: 'line' }, { kind: 'table' }] }));
  assert(/<th>Years<\/th>/.test(daily) && / years?"/.test(daily), 'a date curve still counts years');
});

/* The month labels along the bottom of a curve, as [text, x]. */
const monthTicks = (h) => [...h.matchAll(/<text class="xl" x="([^"]+)"[^>]*>(\w+(?: \d+)?)<\/text>/g)]
  .map((m) => [m[2], +m[1]]);

test('a monthly curve labels every month under its own point', () => {
  /* Paris 1991-2020 by month (2026-11-01): the dots were placed mid-month, but
     the labels were still placed as month-days (101, 301, ...), which a monthly
     curve reads as month 101 -- NaN -- and all six labels piled up at x = 0. */
  const keys = Array.from({ length: 12 }, (_, i) => i + 1);
  const monthly = { keys, values: keys.map((m) => 285 + m), counts: keys.map(() => 930), by: 'month' };
  const query = { reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' }, group: { by: 'month', op: 'percentile', q: 95 } };
  const h = annualCurve(monthly, query, 'K');
  const ticks = monthTicks(h);
  assert(ticks.map((t) => t[0]).join(' ') === 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec',
    `labels: ${ticks.map((t) => t[0])}`);
  const xs = [...h.matchAll(/<circle class="cdot" cx="([\d.]+)"/g)].map((m) => +m[1]);
  ticks.forEach(([m, x], i) => assert(Number.isFinite(x) && Math.abs(x - xs[i]) < 0.1,
    `${m} label at ${x}, its point at ${xs[i]}`));
});

test('a date curve labels the first of alternate months, spread across the year', () => {
  const ticks = monthTicks(annualCurve(CURVE, climate().query, 'K'));
  assert(ticks.map((t) => t[0]).join(' ') === 'Jan Mar May Jul Sep Nov', `labels: ${ticks.map((t) => t[0])}`);
  assert(ticks.every(([, x], i) => Number.isFinite(x) && (i === 0 || x > ticks[i - 1][1] + 80)),
    `positions: ${ticks.map((t) => t[1])}`);
});

test('a curve carries a hidden hover readout and one readout per point', () => {
  const h = annualCurve(CURVE, climate().query, 'K');
  assert(/<g class="hov" display="none">/.test(h), 'no hidden hover layer');
  assert(/<rect class="hit"/.test(h), 'no hover target over the plot');
  const tips = [...h.matchAll(/data-tip="([^"]*)"/g)].map((m) => m[1]);
  assert(tips.length === 4 && tips[2] === 'Jun 1 · 18.25 K · 28 years', `tips: ${tips}`);
  assert(!/<title>/.test(h), 'a native tooltip would show beside the readout');
});

/* A whole year of dates, 1 Jan to 31 Dec, as the month-day keys a curve uses. */
const YEAR_KEYS = (() => {
  const len = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31], keys = [];
  len.forEach((n, m) => { for (let d = 1; d <= n; d++) keys.push((m + 1) * 100 + d); });
  return keys;
})();
const cxs = (h) => [...h.matchAll(/<circle class="cdot" cx="([\d.]+)"/g)].map((m) => +m[1]);

test('a zoomed monthly curve draws only the months in range, rescaled', () => {
  const keys = Array.from({ length: 12 }, (_, i) => i + 1);
  const monthly = { keys, values: [285, 286, 290, 296, 298, 302, 303, 304, 300, 294, 289, 286],
    counts: keys.map(() => 930), by: 'month' };
  const query = { reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' }, group: { by: 'month', op: 'percentile', q: 95 } };
  const whole = annualCurve(monthly, query, 'K');
  assert(!/class="zreset"/.test(whole), 'an unzoomed curve offers no reset');
  /* 1 June (day 152) to 31 August (day 244). */
  const h = annualCurve(monthly, query, 'K', { from: 152, to: 244 });
  const tips = [...h.matchAll(/data-tip="(\w+) ·/g)].map((m) => m[1]);
  assert(tips.join(' ') === 'Jun Jul Aug', `points: ${tips}`);
  assert(monthTicks(h).map((t) => t[0]).join(' ') === 'Jun Jul Aug', `labels: ${monthTicks(h)}`);
  const xs = cxs(h);
  assert(xs[0] > 58 && xs[2] < 704 && xs[2] - xs[0] > 400, `Jun..Aug fill the plot: ${xs}`);
  /* The y axis follows the visible values, 302-304 K, not the year's 285-304. */
  const yTicks = [...h.matchAll(/<text class="tl"[^>]*>([\d.]+)<\/text>/g)].map((m) => +m[1]);
  assert(Math.min(...yTicks) >= 300, `y ticks: ${yTicks}`);
  assert(/class="zreset"/.test(h), 'a zoomed curve offers a reset');
});

test('a zoomed date curve labels days when a month is too wide a step', () => {
  const daily = { keys: YEAR_KEYS, values: YEAR_KEYS.map((k, i) => 280 + 20 * Math.sin(i / 58)),
    counts: YEAR_KEYS.map(() => 30) };
  /* July: 1 July is day 183 on a 366-day calendar, 31 July is day 213. */
  const h = annualCurve(daily, climate().query, 'K', { from: 183, to: 213 });
  assert(cxs(h).length === 31, `${cxs(h).length} points in July`);
  const labels = monthTicks(h).map((t) => t[0]);
  assert(labels.length >= 3 && labels.every((l) => /^Jul( \d+)?$/.test(l)), `labels: ${labels}`);
});

test('a drag across the plot becomes a range of days, and a tiny drag does nothing', () => {
  const geom = { L: 58, plotW: 646, from: 1, to: 366 };
  const r = zoomRangeFromDrag(geom, 58, 704, false);
  assert(Math.abs(r.from - 1) < 1e-9 && Math.abs(r.to - 366) < 1e-9, JSON.stringify(r));
  const half = zoomRangeFromDrag(geom, 381, 58, false);
  assert(Math.abs(half.from - 1) < 1e-9 && Math.abs(half.to - 183.5) < 0.5, JSON.stringify(half));
  assert(zoomRangeFromDrag(geom, 300, 304, false) === null, 'a click is not a zoom');
  /* Narrower than five days is widened, so the curve keeps a line to look at. */
  const z = zoomRangeFromDrag({ L: 58, plotW: 646, from: 180, to: 200 }, 300, 340, false);
  assert(z.to - z.from >= 5, JSON.stringify(z));
});

test('the hover picks the point nearest the pointer along the year', () => {
  assert(nearestIndex([100, 200, 300], 140) === 0);
  assert(nearestIndex([100, 200, 300], 160) === 1);
  assert(nearestIndex([100, 200, 300], 900) === 2);
  assert(nearestIndex([100, 200, 300], -5) === 0);
  assert(nearestIndex([], 50) === -1);
});

test('a climatology response without views renders byte-for-byte as it did', () => {
  for (const d of [climate(), climate({ fromCache: true, facts: { remaining: 3, cap: 5 } }),
    climate({ climatology: null, overall: { value: 4.2, days: 90 } }),
    climate({ climatology: null, overall: null }),
    climate({ views: [] }), climate({ views: [{ kind: 'bars' }, { kind: 'map' }] }),
    climate({ climatology: { ...CURVE, by: 'month' } })])
    assert(climatologyBody(d) === climatologyBodyBefore(d), 'markup differs from the frozen copy');
});
test('a CDS climatology names a southern cell without a minus sign', () => {
  const h = climatologyBody(climate({ sourceLabel: 'ERA5 point time series (CDS)', cell: [-33.75, -70.5] }));
  assert(/cell\s+33\.75 S 70\.5 W/.test(h), h.slice(0, 400));
});
test('a curve with views draws the line and offers the table, from the same data', () => {
  const h = climatologyBody(climate({ views: [{ kind: 'line' }, { kind: 'table' }] }));
  assert(/class="curve"/.test(h) && /<table class="series"/.test(h), 'both views drawn');
  assert(switchOfCurve(h).sort().join() === 'line,table', String(switchOfCurve(h)));
  assert(/id="curveRegion"/.test(h), 'wrapped so the switch can redraw it');
});
test('the table lists the calendar positions with value and years behind it', () => {
  const h = climatologyBody(climate({ views: [{ kind: 'table' }, { kind: 'line' }] }));
  assert(h.indexOf('<table class="series"') < h.indexOf('class="curve"'), 'the chosen order is kept');
  for (const needle of ['Jan 1', 'Jun 1', 'Dec 31', '18.25', '>28<', '>3<'])
    assert(h.includes(needle), `${needle} missing from the table`);
  assert(h.includes('Years'), 'the column header');
});
test('a month curve labels its rows by month', () => {
  const d = climate({ views: [{ kind: 'table' }],
    climatology: { keys: [1, 6, 12], values: [1, 2, 3], counts: [30, 30, 30] },
    query: { ...climate().query, group: { by: 'month', op: 'mean' } } });
  const h = climatologyBody(d);
  assert(h.includes('>Jun<') && h.includes('>Dec<') && h.includes('Month'), h.slice(0, 600));
});
test('only one view still offers the switch, since the kind has two', () => {
  const h = climatologyBody(climate({ views: [{ kind: 'table' }] }));
  assert(!/class="curve"/.test(h) && switchOfCurve(h).length === 2, String(switchOfCurve(h)));
});
test('one number has no switch', () => {
  const h = climatologyBody(climate({ climatology: null, overall: { value: 4.2, days: 90 },
    views: [{ kind: 'number' }] }));
  assert(switchOfCurve(h) === null && /answer-big/.test(h));
});
test('the day count, thin-dates warning, ask box and note are unchanged by views', () => {
  const d = climate({ facts: { remaining: 3, cap: 5 } });
  const plain = climatologyBody(d), chosen = climatologyBody({ ...d, views: [{ kind: 'line' }, { kind: 'table' }] });
  for (const needle of ['3 whole days read', '1 dates rest on fewer than five years', 'id="askq"',
    'costs nothing to ask', 'id="sciNarration"'])
    assert(plain.includes(needle) && chosen.includes(needle), `${needle} changed`);
});
test('the switch redraws a curve in place, nothing re-read', () => {
  const d = climate({ views: [{ kind: 'line' }, { kind: 'table' }] });
  let buttons = [];
  const region = { innerHTML: climatologyBody(d),
    querySelectorAll: (sel) => (sel === '.viewpick' ? buttons : []) };
  const wire = () => { buttons = ['line', 'table'].map((view) => ({ dataset: { view },
    addEventListener(_, fn) { this.click = fn; } })); };
  const qsa = region.querySelectorAll;
  region.querySelectorAll = (sel) => { if (sel === '.viewpick') wire(); return qsa(sel); };
  const press = (view) => buttons.find((b) => b.dataset.view === view).click();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('a switch must not read anything'); };
  elements.set('curveRegion', region);
  try {
    wireCurveViews(d, null);
    press('line');
    assert(!/class="curve"/.test(region.innerHTML) && /<table class="series"/.test(region.innerHTML), 'line hidden');
    press('table');
    assert(/<table class="series"/.test(region.innerHTML), 'the last view cannot be hidden');
    press('line');
    assert(/class="curve"/.test(region.innerHTML), 'line back');
  } finally {
    globalThis.fetch = oldFetch;
    elements.delete('curveRegion');
  }
});

test('publication chart tokens cover palette roles and every chart mark', () => {
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  for (const token of ['font', 'blue-main', 'blue-secondary', 'green-main', 'green-mid',
    'green-light', 'red-main', 'red-mid', 'red-light', 'neutral-dark', 'neutral-mid',
    'neutral-axis', 'neutral-light', 'zero',
    'axis-width', 'line-width', 'grid-width', 'map-low'])
    assert(new RegExp(`--chart-${token}\\s*:`).test(css), `missing --chart-${token}`);
  for (const selector of ['.gl', '.ax', '.stem', '.bar', '.dot', '.curve', '.fitline',
    '.cdot', '.tl', '.xl', '.vl', '.ay', '.nd', '.mapwrap svg path', '.ramp', '.hbox', '.htxt']) {
    const name = selector.startsWith('.mapwrap') || selector === '.ramp'
      ? selector : `svg.chart ${selector}`;
    const start = css.indexOf(`${name} {`);
    const rule = start < 0 ? '' : css.slice(start, css.indexOf('}', start));
    assert(/var\(--chart-/.test(rule), `${selector} lacks a chart token`);
    assert(!/#[0-9a-fA-F]{3,8}\b/.test(rule), `${selector} has a hard-coded colour`);
  }
  for (const [role, hex] of Object.entries({
    'blue-main': '#0F4D92', 'blue-secondary': '#3775BA',
    'green-main': '#8BCF8B', 'green-mid': '#AADCA9', 'green-light': '#DDF3DE',
    'red-main': '#B64342', 'red-mid': '#E9A6A1', 'red-light': '#F6CFCB',
    'neutral-dark': '#272727', 'neutral-mid': '#4D4D4D',
    'neutral-axis': '#767676', 'neutral-light': '#CFCECE',
  })) assert(chartValues[`--chart-${role}`] === hex, `wrong ${role} palette role`);
});
test('series and climatology SVGs use chart tokens without embedded hex colours', () => {
  const series = seriesChart(yearly([1, 2, 3], 'K', false).series, 'K', false,
    { mode: 'line', fit: true });
  const curve = climatologyBody(climate({ views: [{ kind: 'line' }] }));
  for (const svg of [series, curve]) {
    assert(/<svg class="chart"[^>]*var\(--chart-font\)/.test(svg), 'font token missing from chart SVG');
    assert(!/#[0-9a-fA-F]{3,8}\b/.test(svg), 'embedded colour in chart SVG');
    assert((svg.match(/class="ax"/g) ?? []).length === 2, 'left and bottom axes required');
  }
  assert(/const INLINE_PROPS = \[[^\]]*'stroke-dasharray'/.test(src),
    'PNG export drops the fitted line dash style');
});
test('map ramps use blue sequential and pink-white-blue signed colours', () => {
  const blues = [[220, 231, 245], [55, 117, 186], [15, 77, 146]];
  const diverging = [[182, 67, 66], [255, 255, 255], [15, 77, 146]];
  const a = paintCells([0, 5, 10], [1, 3], { lo: 0, hi: 10 }, blues, false).buf;
  const b = paintCells([-5, 0, 5], [1, 3], { lo: -5, hi: 5 }, diverging, true).buf;
  assert(String([...a.slice(0, 3)]) === '220,231,245', 'low map value is not pale blue');
  assert(String([...a.slice(8, 11)]) === '15,77,146', 'high map value is not dark blue');
  assert(String([...b.slice(0, 3)]) === '182,67,66', 'negative map value is not pink');
  assert(String([...b.slice(4, 7)]) === '255,255,255', 'zero map value is not white');
  assert(String([...b.slice(8, 11)]) === '15,77,146', 'positive map value is not blue');
});
test('a free follow-up grid uses the existing drawable map view', () => {
  const h = renderFollowupFigure({ grid: { shape: [1, 2], values: [2, 0],
    lats: [33], lons: [-112, -111], units: 'days' } });
  assert(/<canvas id="map"/.test(h) && /id="mapline"/.test(h) && /id="mapRamp"/.test(h), h);
});
test('a follow-up series draws 20 yearly points, a fit and the chart readout', () => {
  const series = Array.from({ length: 20 }, (_, i) => ({
    label: String(2000 + i), start: `${2000 + i}-07-01`,
    end: `${2000 + i}-07-31`, value: 300 + i, cells: 2,
    source: 'monthly-store' }));
  const h = renderFollowupFigure({ series, units: 'K', viz: 'line' });
  assert(/<svg class="chart"[^>]*data-chart="series"/.test(h), 'series chart missing');
  assert((h.match(/<circle class="dot"/g) ?? []).length === 20, 'wrong yearly point count');
  assert(/class="curve"/.test(h) && /class="fitline"/.test(h), 'line or fit missing');
  assert(/class="hov"/.test(h) && /class="hit"/.test(h), 'readout or zoom layer missing');
});
test('an event map proposal passes its map request to the run route', () => {
  const request = eventRunRequest({ parts: [{ measure: 'GUST', query: {} }], map: true },
    stormRule, 'map the storm days');
  assert(request.map === true, JSON.stringify(request));
});
test('a widened query draws its display outline over the unmasked map', () => {
  const geometry = { type: 'Polygon', coordinates: [[
    [0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
  const line = { innerHTML: '' };
  const canvas = { classList: { toggle() {} }, getContext: () => ({
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData() {},
  }) };
  const legend = { classList: { toggle() {} }, style: { setProperty() {} } };
  for (const [key, value] of [['map', canvas], ['mapRamp', legend], ['lo', {}],
    ['hi', {}], ['nodata', {}], ['mapline', line]]) elements.set(key, value);
  try {
    drawMap({ shape: [2, 2], values: [1, 2, 3, 4], lats: [1, 0], lons: [0, 1] },
      { outline: geometry });
    assert(/<path d=/.test(line.innerHTML), 'display outline was not drawn');
  } finally {
    for (const key of ['map', 'mapRamp', 'lo', 'hi', 'nodata', 'mapline']) elements.delete(key);
  }
});
test('a trend map still defaults to RdBu with zero neutral; a rain map defaults to Blues', () => {
  let pixels;
  const canvas = { classList: { toggle() {} }, getContext: () => ({
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img) => { pixels = img.data; },
  }) };
  const picker = { value: '', dataset: {} };
  for (const [key, value] of [['map', canvas], ['mapRamp', { classList: { toggle() {} }, style: {} }],
    ['lo', {}], ['hi', {}], ['nodata', {}], ['mapRampChoice', picker]]) elements.set(key, value);
  try {
    drawMap({ shape: [1, 3], values: [-1, 0, 9] }, { variable: 'TMP', reduce: { op: 'trend' } });
    assert(picker.value === 'RdBu', `signed map defaulted to ${picker.value}`);
    assert(String([...pixels.slice(4, 7)]) === '247,247,247', 'zero is not neutral by default');
    drawMap({ shape: [1, 3], values: [1, 2, 9] }, { variable: 'APCP' });
    assert(picker.value === 'Blues', `rain map defaulted to ${picker.value}`);
  } finally {
    for (const key of ['map', 'mapRamp', 'lo', 'hi', 'nodata', 'mapRampChoice']) elements.delete(key);
  }
});
test('an absolute temperature map crossing 0 °C keeps viridis', () => {
  const picker = { value: '', dataset: {} };
  const canvas = { classList: { toggle() {} }, getContext: () => ({ createImageData: (w,h) => ({ data: new Uint8ClampedArray(w*h*4) }), putImageData() {} }) };
  for (const [key, value] of [['map', canvas], ['mapRamp', { classList: { toggle() {} }, style: {} }],
    ['lo', {}], ['hi', {}], ['nodata', {}], ['mapRampChoice', picker]]) elements.set(key, value);
  try {
    drawMap({ shape: [1,2], values: [271.15, 288.15], units: 'K' }, { variable: 'TMP', reduce: { op: 'mean' } });
    assert(picker.value === 'viridis', `absolute temperature used ${picker.value}`);
    assert(elements.get('lo').textContent === '-2.0', 'bounds are not Celsius');
  } finally { for (const key of ['map','mapRamp','lo','hi','nodata','mapRampChoice']) elements.delete(key); }
});
test('the ranking table uses the map units', () => {
  const base = { shape: [1,1], lats: [30], lons: [-95], values: [280], mask: [1] };
  const rain = viewRanking({ ...base, units: 'kg/m^2' }, { top: 1 }, { variable: 'APCP' });
  const temp = viewRanking({ ...base, units: 'K' }, { top: 1 }, { variable: 'TMP' });
  assert(rain.includes('Value (mm)') && rain.includes('280.00'), rain);
  assert(temp.includes('Value (°C)') && temp.includes('6.85'), temp);
});
test('the selected RdBu ramp puts zero at its neutral colour and repaints on Reverse', () => {
  let pixels;
  const style = {};
  const canvas = { classList: { toggle() {} }, getContext: () => ({
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img) => { pixels = img.data; },
  }) };
  const legend = { classList: { toggle() {} }, style };
  const picker = { value: 'RdBu', dataset: { chosen: '1' } }, reverse = { checked: false };
  for (const [key, value] of [['map', canvas], ['mapRamp', legend], ['lo', {}],
    ['hi', {}], ['nodata', {}], ['mapRampChoice', picker], ['mapRampReverse', reverse]]) elements.set(key, value);
  try {
    drawMap({ shape: [1, 3], values: [-1, 0, 9] }, {});
    const first = String([...pixels.slice(0, 3)]);
    assert(String([...pixels.slice(4, 7)]) === '247,247,247', 'zero is not neutral');
    assert(style.background.includes('rgb(247,247,247)'), 'legend differs from pixels');
    reverse.checked = true;
    drawMap({ shape: [1, 3], values: [-1, 0, 9] }, {});
    assert(String([...pixels.slice(8, 11)]) === first, 'Reverse did not exchange endpoints');
  } finally {
    for (const key of ['map', 'mapRamp', 'lo', 'hi', 'nodata', 'mapRampChoice', 'mapRampReverse']) elements.delete(key);
  }
});
test('percentile clipping preserves the colour role of signed outliers', () => {
  let pixels;
  const classes = new Set();
  const canvas = { classList: { toggle() {} }, getContext: () => ({
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img) => { pixels = img.data; },
  }) };
  const legend = { classList: { toggle: (name, on) => on ? classes.add(name) : classes.delete(name) },
    style: { setProperty() {} } };
  for (const [key, value] of [['map', canvas], ['mapRamp', legend], ['lo', {}],
    ['hi', {}], ['nodata', {}]]) elements.set(key, value);
  try {
    drawMap({ shape: [10, 10], values: [-5, ...Array.from({ length: 99 }, (_, i) => i + 1)] }, {});
    assert(classes.has('negative-outlier'), 'negative clipped marker missing');
    assert(String([...pixels.slice(0, 3)]) === '182,67,66', 'clipped negative painted blue');
    drawMap({ shape: [10, 10], values: [...Array.from({ length: 99 }, (_, i) => i - 99), 5] }, {});
    assert(classes.has('positive-outlier'), 'positive clipped marker missing');
    assert(String([...pixels.slice(396, 399)]) === '15,77,146', 'clipped positive painted red');
    const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
    assert(/\.ramp\.negative-outlier::before\s*\{[^}]*var\(--chart-red-main\)/.test(css),
      'negative outlier swatch is absent');
    assert(/\.ramp\.positive-outlier::after\s*\{[^}]*var\(--chart-blue-main\)/.test(css),
      'positive outlier swatch is absent');
  } finally {
    for (const key of ['map', 'mapRamp', 'lo', 'hi', 'nodata']) elements.delete(key);
  }
});

console.log('\n[every chart answers the pointer and zooms]');

/* The interaction layer every chart shares: hidden readout, hit target, zoom box. */
const hasLayer = (h) => /<g class="hov" display="none">/.test(h) && /<rect class="hit"/.test(h)
  && /<rect class="zsel" display="none"/.test(h);
const tipsOf = (h) => [...h.matchAll(/data-tip="([^"]*)"/g)].map((m) => m[1]);

test('a period series carries one readout per period and no native tooltip', () => {
  const h = seriesChart(yearly([14.2, 14.9, 'fail', 15.8], '°C', false).series, '°C', false, { mode: 'line' });
  assert(hasLayer(h), 'no interaction layer');
  assert(!/<title>/.test(h), 'a native tooltip would show beside the readout');
  const tips = tipsOf(h);
  assert(tips.length === 4, `tips: ${tips}`);
  assert(tips[0] === '2000 · 14.20 °C · era5 · 4 cells', tips[0]);
  assert(tips[2] === '2002 · unavailable — no archive', tips[2]);
  assert(/data-val="14\.20 °C"/.test(h), 'the value is not marked for the readout');
  assert(/data-chart="series"/.test(h) && /data-from="0" data-to="4"/.test(h), 'no zoom domain');
});

test('a zoomed line shows only its periods and the fit fitted to all of them', () => {
  const vals = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
  const full = seriesChart(yearly(vals, 'K', false).series, 'K', false, { mode: 'line', fit: true });
  const h = seriesChart(yearly(vals, 'K', false).series, 'K', false,
    { mode: 'line', fit: true, view: { from: 3, to: 7 } });
  assert((h.match(/<circle class="dot"/g) ?? []).length === 4, 'periods 3..6 wanted');
  assert(tipsOf(h)[0].startsWith('2003 ·') && tipsOf(h)[3].startsWith('2006 ·'), `tips: ${tipsOf(h)}`);
  const fitPts = (x) => (x.match(/<polyline class="fitline" points="([^"]*)"/)?.[1] ?? '').split(' ').length;
  assert(fitPts(h) === 4 && fitPts(full) === 10, `fit points: ${fitPts(h)} of ${fitPts(full)}`);
  /* The same slope per year, because the fit is of the whole series. */
  const note = (x) => x.match(/Fitted to the points shown, ([^ ]+)/)?.[1];
  assert(note(h) === note(full), `${note(h)} against ${note(full)}`);
  assert(/class="zreset"/.test(h) && !/class="zreset"/.test(full), 'reset only when zoomed');
  assert(/data-from="3" data-to="7"/.test(h), 'the zoomed domain is not recorded');
});

test('zoomed bars keep their zero baseline', () => {
  const h = seriesChart(yearly([5, 6, 7, 8, 9, 10], 'mm', true).series, 'mm', true,
    { mode: 'bars', view: { from: 3, to: 6 } });
  assert((h.match(/<rect class="bar"/g) ?? []).length === 3, 'three bars wanted');
  const yTicks = [...h.matchAll(/<text class="tl"[^>]*>([-\d.]+)<\/text>/g)].map((m) => +m[1]);
  assert(yTicks.includes(0), `bars lost zero: ${yTicks}`);
});

test('event bars carry a readout per bar and zoom by season', () => {
  const seasons = ['2019', '2020', '2021', '2022'].map((label, i) => ({ label, episodes: i, eventDays: 2 * i }));
  const h = eventChart(seasons);
  assert(hasLayer(h), 'no interaction layer');
  assert(!/<title>/.test(h), 'native tooltips left on the bars');
  const tips = tipsOf(h);
  assert(tips.includes('2021 · 4 event days') && tips.includes('2021 · 2 episodes'), `tips: ${tips}`);
  const z = eventChart(seasons, { from: 2, to: 4 });
  assert(tipsOf(z).every((t) => /^202[12] ·/.test(t)) && tipsOf(z).length === 4, `zoomed: ${tipsOf(z)}`);
  assert(/class="zreset"/.test(z), 'no reset when zoomed');
  const answer = eventAnswerHtml({ sentence: 'x', result: { perSeason: seasons, days: [] } }, stormRule);
  assert(answer.includes(h), 'the answer does not draw the event chart');
});

test('follow-up months are bars in the house style with a readout each', () => {
  const months = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, value: 280 + i, count: 31 }));
  const h = renderFollowupFigure({ answer: { numbers: { units: 'K', months } } });
  assert(/<svg class="chart" style="font-family:var\(--chart-font\)"/.test(h), 'not a chart SVG');
  assert((h.match(/<rect class="bar"/g) ?? []).length === 12, 'twelve bars wanted');
  assert((h.match(/class="ax"/g) ?? []).length === 2, 'left and bottom axes required');
  assert(hasLayer(h), 'no interaction layer');
  assert(tipsOf(h)[0] === 'Jan · 280.00 K · 31 days', tipsOf(h)[0]);
  assert(/Bars start at\s+278\.9 K, not zero/.test(h), 'the printed baseline is gone');
  assert(!/monthbars|mb-bar/.test(h), 'the old HTML bars are still drawn');
  const z = monthBars(months, 'K', { from: 5, to: 8 });
  assert(tipsOf(z).map((t) => t.split(' ')[0]).join(' ') === 'Jun Jul Aug', `zoomed: ${tipsOf(z)}`);
});

test('the readout bolds the value and nothing else', () => {
  assert(JSON.stringify(readoutParts('Jan · 280.00 K · 31 days', '280.00 K'))
    === JSON.stringify([['Jan · ', false], ['280.00 K', true], [' · 31 days', false]]));
  assert(JSON.stringify(readoutParts('2002 · unavailable', '')) === JSON.stringify([['2002 · unavailable', false]]));
});

test('a map cell under the pointer reads back its row, column, place and value', () => {
  const d = gridAnswer();
  const at = mapCellAt(d, 0.6, 0.2);
  assert(at.row === 0 && at.col === 2 && at.lat === 30 && at.lon === -98 && at.value === null,
    JSON.stringify(at));
  const b = mapCellAt(d, 0.99, 0.99);
  assert(b.row === 2 && b.col === 3 && b.value === 8, JSON.stringify(b));
  assert(mapCellAt(d, 1.2, 0.5) === null, 'outside the map is no cell');
});

test('a box dragged on a map becomes a block of cells, at least two by two', () => {
  const d = gridAnswer();
  assert(JSON.stringify(mapZoomFromBox(d.shape, 0.3, 0.1, 0.9, 0.7)) === '{"r0":0,"r1":2,"c0":1,"c1":3}',
    JSON.stringify(mapZoomFromBox(d.shape, 0.3, 0.1, 0.9, 0.7)));
  assert(mapZoomFromBox(d.shape, 0.5, 0.5, 0.51, 0.51) === null, 'a click is not a zoom');
  const small = mapZoomFromBox([10, 10], 0.41, 0.41, 0.46, 0.46);
  assert(small.r1 - small.r0 >= 1 && small.c1 - small.c0 >= 1, JSON.stringify(small));
  const sub = subGrid(d, { r0: 1, r1: 2, c0: 2, c1: 3 });
  assert(JSON.stringify(sub.shape) === '[2,2]' && JSON.stringify(sub.values) === '[7,null,3,8]'
    && JSON.stringify(sub.lats) === '[31,32]' && JSON.stringify(sub.lons) === '[-98,-97]', JSON.stringify(sub));
});

test('a map zoom keeps the shape of the whole map, so the page does not jump', () => {
  /* 40 rows by 60 columns: a 17 x 18 box is widened to 17 x 26 about its middle,
     so everything selected stays in view. */
  const z = mapKeepAspect({ r0: 12, r1: 28, c0: 30, c1: 47 }, [40, 60], 40 / 60);
  assert(z.r0 === 12 && z.r1 === 28 && z.c1 - z.c0 + 1 === 26 && z.c0 <= 30 && z.c1 >= 47, JSON.stringify(z));
  /* A tall thin box widens instead, and stops at the grid's edge. */
  const w = mapKeepAspect({ r0: 0, r1: 19, c0: 55, c1: 59 }, [40, 60], 40 / 60);
  assert(w.r0 === 0 && w.r1 === 19 && w.c1 === 59 && w.c1 - w.c0 + 1 === 30, JSON.stringify(w));
});

test('a grid stored south to north is drawn north up, and read back the same way', () => {
  /* AORC's latitudes ascend, so row 0 is the south; the canvas paints row 0 at
     the top. Drawn as stored, Phoenix and the Texas coast were upside down
     under their own north-up outline (2026-11-01). */
  const d = { shape: [3, 2], values: [1, 2, 3, 4, 5, 6], lats: [30, 31, 32], lons: [-100, -99], units: 'K' };
  const up = northUp(d);
  assert(JSON.stringify(up.lats) === '[32,31,30]' && JSON.stringify(up.values) === '[5,6,3,4,1,2]',
    JSON.stringify(up));
  assert(mapCellAt(up, 0.1, 0.1).lat === 32 && mapCellAt(up, 0.1, 0.1).value === 5,
    'the top-left cell is not the north-west one');
  const already = { ...d, lats: [32, 31, 30] };
  assert(northUp(already) === already, 'a north-first grid should pass through untouched');
  assert(northUp({ shape: [1, 3], values: [1, 2, 3], lats: [30], lons: [0, 1, 2] }).values.join() === '1,2,3',
    'a single row has nothing to flip');
});

test('a map zooms about a point, keeps its shape, and never leaves the grid', () => {
  const full = { r0: 0, r1: 39, c0: 0, c1: 59 };
  /* Twice as close about the middle: half the rows and columns, centred. */
  const z = zoomView(full, [40, 60], 2, 0.5, 0.5);
  assert(z.r1 - z.r0 + 1 === 20 && z.c1 - z.c0 + 1 === 30 && z.r0 === 10 && z.c0 === 15, JSON.stringify(z));
  /* About the top-left corner the corner stays put. */
  const tl = zoomView(full, [40, 60], 2, 0, 0);
  assert(tl.r0 === 0 && tl.c0 === 0 && tl.r1 === 19 && tl.c1 === 29, JSON.stringify(tl));
  /* Out from a zoom returns to the whole grid, not past it. */
  const out = zoomView(z, [40, 60], 0.25, 0.5, 0.5);
  assert(JSON.stringify(out) === JSON.stringify(full), JSON.stringify(out));
  /* Never closer than two cells. */
  const close = zoomView(full, [40, 60], 1000, 0.5, 0.5);
  assert(close.r1 - close.r0 >= 1 && close.c1 - close.c0 >= 1, JSON.stringify(close));
});

test('a zoomed map pans by whole cells and stops at the edge', () => {
  const v = { r0: 10, r1: 19, c0: 10, c1: 19 };
  assert(JSON.stringify(panView(v, [40, 60], 5, -3)) === '{"r0":15,"r1":24,"c0":7,"c1":16}');
  assert(JSON.stringify(panView(v, [40, 60], 100, 100)) === '{"r0":30,"r1":39,"c0":50,"c1":59}');
  assert(JSON.stringify(panView(v, [40, 60], -100, -100)) === '{"r0":0,"r1":9,"c0":0,"c1":9}');
});

test('ranked cells are marked where they are drawn, numbered as the list', () => {
  /* South-first, as AORC stores it: the highest value is in the southern row,
     which north-up is the bottom row. */
  const d = { shape: [2, 3], values: [9, 1, 2, 3, 4, 8], lats: [30, 31], lons: [0, 1, 2] };
  const marks = rankMarks(d, { order: 'high', top: 2 });
  assert(JSON.stringify(marks) === '[{"n":1,"row":1,"col":0},{"n":2,"row":0,"col":2}]', JSON.stringify(marks));
});

test('a box with no outline is highlighted as a rectangle', () => {
  const ring = bboxOutline([-98, 26, -96, 28]);
  assert(ring.type === 'Polygon' && ring.coordinates[0].length === 5
    && JSON.stringify(ring.coordinates[0][0]) === '[-98,26]', JSON.stringify(ring));
  assert(bboxOutline(null) === null && bboxOutline([1, 2, 3]) === null);
});

test('chart controls are grey: blue stays the data colour', () => {
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  for (const sel of ['svg.chart .zreset', 'svg.chart .zsel', '.maptip', '.mapsel'])
    { const at = css.indexOf(`${sel} {`); const rule = at < 0 ? '' : css.slice(at, css.indexOf('}', at));
      assert(rule && /var\(--chart-neutral/.test(rule) && !/blue/.test(rule), `${sel}: ${rule || 'missing'}`); }
  assert(/svg\.chart\.kbd:focus \{[^}]*--chart-neutral-dark/.test(css), 'focus ring not neutral');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
