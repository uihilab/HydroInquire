#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { openDatasets, memoryBackend, indexedDBBackend, defaultName, describe, identityOf } from '../public/datasets.js';

const fake = () => {
  const values = new Map();
  return { values, getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key) };
};
const query = (start = '1990-01-01') => ({ source: 'aorc', variable: 'precipitation',
  time: { start, end: '2020-12-31' }, bbox: [-90, 29, -89, 30] });
const snap = (q = query(), facts = { remaining: 5, cap: 5 }) =>
  ({ query: q, facts, readSources: ['aorc'] });
const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const stepState = { question: 'Storms near Phoenix?', steps: [
  { id: 'p', kind: 'place' },
  { id: 'e', kind: 'event', area: 'p', years: [2015, 2023], months: [5, 6, 7, 8, 9],
    parts: [{ measure: 'GUST' }, { measure: 'APCP' }] },
  { id: 'c', kind: 'compare', of: ['e', 'r'] }],
  places: { p: { label: 'Phoenix, Arizona', bbox: [-112, 33, -111, 34] } },
  eventSources: { e: { GUST: 'HRRR', APCP: 'AORC' } },
  results: { c: { perSeason: [{ label: '2015', eventDays: 2, eventHit: 1,
    reportDays: 4, reportDaysFlagged: 2, partOnly: {}, plusMinusOne: { eventHit: 2 } }],
    totals: { eventDays: 2, eventHit: 1, reportDays: 4, partOnly: {},
      plusMinusOne: { eventHit: 2 } } } }, index: 3, running: false };
const snapshotSource = page.slice(page.indexOf('const datasetSnapshot = () =>'),
  page.indexOf('\nfunction datasetIdentity('));
const descriptionSource = page.slice(page.indexOf('function describeStepsDataset('),
  page.indexOf('\nfunction renderDatasets('));
const stepSnapshot = runInNewContext(`${descriptionSource}\n${snapshotSource}\ndatasetSnapshot`, {
  fmtNum: String,
  stepsAnswerCurrent: true, stepsState: stepState, lastRanQuery: query(),
  lastFacts: null, lastReadSources: [] });
const finished = stepSnapshot();
assert.equal(finished.kind, 'steps');
assert.equal(finished.query, null);
assert.equal(finished.question, stepState.question);
assert.deepEqual(finished.final.result.totals.eventDays, 2);
assert.equal(JSON.stringify(finished.edgeParts), '[]', 'no edge cells dropped, nothing to note');
/* A saved storm answer keeps the event step's edge-cell counts: the saved copy
   holds only the final result, and the answer view repeats the note from them. */
stepState.results.e = { parts: [{ measure: 'GUST', edgeCellsDropped: 1, bytes: 9 }, { measure: 'APCP' }] };
assert.equal(JSON.stringify(stepSnapshot().edgeParts), '[{"measure":"GUST","edgeCellsDropped":1}]');
delete stepState.results.e;
{
  const backend = memoryBackend(), lastStorage = fake();
  const store = await openDatasets(backend, { lastStorage });
  const saved = await store.save(finished, 'Phoenix storms');
  assert.equal(saved.ok, true);
  assert.equal(store.list()[0].kind, 'steps');
  assert.match(store.list()[0].describe, /HRRR gust \+ AORC rain.*Phoenix.*2 storm days.*1 confirmed by NOAA/);
  assert.equal((await openDatasets(backend)).list()[0].final.result.totals.eventDays, 2);
  assert.equal(store.setLastUnsaved(finished), true);
  assert.equal(store.lastUnsaved().query, null);
  assert.equal((await store.save(finished, 'Same answer')).updated, true);
  assert.equal(store.lastUnsaved(), null);
  assert.equal((await store.save({ ...finished, question: 'Different question' }, 'Other')).updated, false);
  assert.equal((await store.save({ ...finished, place: { ...finished.place, bbox: [-113, 33, -111, 34] } }, 'Other place')).updated, false);
  const elements = Object.fromEntries(['datasetsBack', 'datasetsList', 'datasetsCount',
    'datasetsToggleCount'].map(id => [id, { innerHTML: '', textContent: '', replaceChildren() {} }]));
  const renderSource = page.slice(page.indexOf('function renderDatasets()'),
    page.indexOf('\nfunction renderDatasetBack('));
  const render = runInNewContext(`${renderSource}\nrenderDatasets`, {
    $: id => elements[id], datasetsStore: store, datasetsStorageUnavailable: false,
    selectedDatasetId: null, datasetReplayReason: () => null,
    describeStepsDataset: entry => entry.describe, describeDataset: describe,
    SUGGESTION_MEASURES: {}, esc: String, renderDatasetBack: () => {}, notice: () => '' });
  render();
  assert.match(elements.datasetsList.innerHTML, /HRRR gust \+ AORC rain/);
  assert.match(elements.datasetsList.innerHTML, /2 storm days, 1 confirmed by NOAA/);
  assert.doesNotMatch(elements.datasetsList.innerHTML, /needs its full rule|Download again/);
  assert.doesNotMatch(elements.datasetsList.innerHTML, /data-action="run-again"/);
}
assert.match(page, /if \(entry\.kind === 'steps'\) return null;/);
assert.match(page, /data-action="ask-again"/);

{
  const backend = memoryBackend(), store = await openDatasets(backend, { now: () => 100 });
  const saved = await store.save(snap(), 'My rain');
  assert.equal(saved.ok, true);
  assert.equal(store.list()[0].name, 'My rain');
  assert.ok(store.list()[0].describe);
  assert.equal((await openDatasets(backend)).list()[0].name, 'My rain');
  const reordered = { bbox: query().bbox, time: { end: '2020-12-31', start: '1990-01-01' },
    variable: 'precipitation', source: 'aorc', candidates: [{ url: 'signed-one' }] };
  assert.equal(identityOf(query()), identityOf(reordered));
  const updated = await store.save(snap(reordered, { remaining: 2, cap: 5 }), 'New name');
  assert.equal(updated.updated, true);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].name, 'My rain');
  assert.equal(store.list()[0].facts.remaining, 2);
  assert.equal(await store.rename(saved.entry.id, 'Renamed'), true);
  assert.equal(store.list()[0].name, 'Renamed');
  assert.equal(await store.touch(saved.entry.id), true);
  assert.equal(await store.refresh(saved.entry.id, snap(query(), { remaining: 1, cap: 5 })), true);
  assert.equal(store.list()[0].facts.remaining, 1);
  assert.equal((await store.save(snap(query('1991-01-01')), 'Other')).ok, true);
  assert.equal(store.list().length, 2);
  assert.notEqual(identityOf(query()), identityOf(query('1991-01-01')));
  assert.equal(identityOf({ ...query(), url: 'https://example/a' }),
    identityOf({ ...query(), url: 'https://example/b' }));
  assert.equal(describe(query()), 'AORC · precipitation · 1990–2020');
  const labels = { GUST: 'wind gust' };
  const summer = { source: 'hrrr', variable: 'GUST_surface',
    time: { start: '2023-07-01', end: '2023-07-31' } };
  assert.equal(describe(summer, labels), 'HRRR · wind gust · 1 Jul – 31 Jul 2023');
  assert.equal(defaultName('  ', summer, labels), 'HRRR · wind gust · 1 Jul – 31 Jul 2023');
  assert.equal(describe({ ...summer, variable: 'UNKNOWN',
    time: { start: '2022-07-01', end: '2023-03-31' } }, labels),
  'HRRR · UNKNOWN · 1 Jul 2022 – 31 Mar 2023');
  assert.equal((await (await openDatasets(memoryBackend(), { labels })).save(snap(summer), '')).entry.describe,
    'HRRR · wind gust · 1 Jul – 31 Jul 2023');
}
{
  const savedQuery = { bbox: [-90, 29, -89, 30], level: 'surface',
    reduce: { op: 'mean', over: ['time'] }, source: 'era5',
    time: { start: '2023-07-01', end: '2023-07-02' }, variable: '2m_temperature' };
  const costedQuery = { ...savedQuery, bboxSource: 'model', candidates: ['file-url'],
    geometry: null, months: null, region: null, season: null, stages: [],
    estimate: { bytes: 123 }, variant: 'different', reduce: { op: 'max', over: ['time'] } };
  const id = identityOf(savedQuery);
  assert.equal(identityOf(costedQuery), id);
  assert.equal(identityOf({ ...savedQuery, months: [], windows: [], geometry: null }), id);
  assert.equal(identityOf({ ...savedQuery, reduce: { op: 'sum' } }), id);
  assert.equal(identityOf({ ...savedQuery, time: { ...savedQuery.time, step: 1 } }), id);
  assert.equal(identityOf({ ...savedQuery, bbox: [-90.00004, 29, -89, 30] }), id);
  assert.notEqual(identityOf({ ...savedQuery, time: { ...savedQuery.time, end: '2023-07-03' } }), id);
  assert.notEqual(identityOf({ ...savedQuery, bbox: [-90.01, 29, -89, 30] }), id);
  assert.notEqual(identityOf({ ...savedQuery, level: '850hPa' }), id);
  assert.notEqual(identityOf({ ...savedQuery, variable: '10m_wind_speed' }), id);
  assert.notEqual(identityOf({ ...savedQuery, months: [6, 7, 8] }), id);
  assert.notEqual(identityOf({ ...savedQuery, season: 'summer' }), id);
  assert.notEqual(identityOf({ ...savedQuery, family: 'era5-land' }), id);
  assert.notEqual(identityOf({ ...savedQuery, dataset: 'hourly' }), id);
  assert.notEqual(identityOf({ ...savedQuery, geometry: { type: 'Buffer', km: 20 } }), id);
  assert.equal(identityOf({ ...savedQuery, geometry: { type: 'Buffer', km: 20 } }),
    identityOf({ ...savedQuery, geometry: { km: 20, type: 'Buffer' } }));
  assert.notEqual(identityOf({ ...savedQuery, time: { ...savedQuery.time, step: 2 } }), id);
  assert.notEqual(identityOf({ ...savedQuery, windows: [{ start: '2023-07-01', end: '2023-07-02' }] }), id);
  const derived = { ...savedQuery, derived: { from: ['u', 'v'], levels: ['10m', '10m'] } };
  assert.equal(identityOf(derived), identityOf({ ...derived,
    derived: { from: ['v', 'u'], levels: ['10m', '10m'] } }));
  assert.notEqual(identityOf(derived), identityOf({ ...derived,
    derived: { from: ['u', 'v'], levels: ['surface', 'surface'] } }));

  const storage = fake(), backend = memoryBackend();
  const store = await openDatasets(backend, { lastStorage: storage });
  const urls = Array.from({ length: 10000 }, (_, i) => `https://example.com/${i}`);
  const bulkyQuery = { ...costedQuery, candidates: urls };
  const saved = await store.save(snap(bulkyQuery), 'Two days');
  assert.equal(saved.ok, true);
  assert.equal(identityOf(saved.entry.query), identityOf(bulkyQuery));
  assert.equal(Object.hasOwn(saved.entry.query, 'candidates'), false);
  assert.equal(Object.hasOwn(saved.entry.query, 'estimate'), false);
  assert.equal(Object.hasOwn((await backend.loadAll())[0].query,
    'candidates'), false);
  assert.equal(Object.hasOwn((await backend.loadAll())[0].query,
    'estimate'), false);
  assert.equal((await store.save(snap(savedQuery, { remaining: 1, cap: 5 }), 'Again')).updated, true);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].facts.remaining, 1);
  assert.equal(await store.refresh(saved.entry.id, snap(bulkyQuery)), true);
  assert.equal(Object.hasOwn(store.list()[0].query, 'candidates'), false);
  assert.equal(Object.hasOwn(store.list()[0].query, 'estimate'), false);
  assert.equal(store.setLastUnsaved(snap(bulkyQuery)), true);
  assert.equal(Object.hasOwn(JSON.parse(storage.getItem('hydroinquire.lastUnsaved')).query,
    'candidates'), false);
  assert.equal(Object.hasOwn(JSON.parse(storage.getItem('hydroinquire.lastUnsaved')).query,
    'estimate'), false);
  assert.equal(Object.hasOwn(store.lastUnsaved().query, 'estimate'), false);

  const legacyStorage = fake();
  legacyStorage.setItem('hydroinquire.datasets', JSON.stringify([{ id: 'old-hash',
    name: 'Before cost', query: savedQuery, facts: null, readSources: [],
    savedAt: 1, lastUsedAt: 1 }]));
  const legacyBackend = memoryBackend();
  const legacyStore = await openDatasets(legacyBackend, { legacy: legacyStorage });
  assert.equal(legacyStorage.getItem('hydroinquire.datasets'), null);
  assert.equal((await legacyStore.save(snap(costedQuery), 'After cost')).updated, true);
  assert.equal(legacyStore.list().length, 1);
  assert.equal(legacyStore.list()[0].id, 'old-hash');
  assert.equal((await openDatasets(legacyBackend, { legacy: legacyStorage })).list().length, 1);
}
{
  const existing = { id: 'new-hash', name: 'Already saved', query: query(),
    facts: null, readSources: [], savedAt: 1, lastUsedAt: 1 };
  const legacy = fake(), backend = memoryBackend([existing]);
  legacy.setItem('hydroinquire.datasets', JSON.stringify([{ ...existing, id: 'old-hash' }]));
  const store = await openDatasets(backend, { legacy });
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].id, 'new-hash');
  assert.equal(legacy.getItem('hydroinquire.datasets'), null);
}
{
  const legacy = fake(), backend = memoryBackend();
  legacy.setItem('hydroinquire.datasets', JSON.stringify([
    { id: 'one', name: 'One', query: query(), savedAt: 1, lastUsedAt: 1 },
    { id: 'two', name: 'Two', query: query('other'), savedAt: 1, lastUsedAt: 1 },
  ]));
  const put = backend.put;
  let calls = 0;
  backend.put = async entry => {
    if (++calls === 2) throw new Error('quota');
    await put(entry);
  };
  await assert.rejects(openDatasets(backend, { legacy }));
  assert.notEqual(legacy.getItem('hydroinquire.datasets'), null);
  backend.put = put;
  const store = await openDatasets(backend, { legacy });
  assert.equal(store.list().length, 2);
  assert.equal(legacy.getItem('hydroinquire.datasets'), null);
}
{
  await assert.rejects(indexedDBBackend({ open() { throw new Error('off'); } }).loadAll(),
    { code: 'storage' });
}
{
  const store = await openDatasets(memoryBackend());
  for (let i = 0; i < 300; i++)
    assert.equal((await store.save(snap(query(String(i))), `Dataset ${i}`)).ok, true);
  assert.equal(store.list().length, 300);
}
{
  const backend = memoryBackend(), store = await openDatasets(backend);
  await store.save(snap(), 'First');
  const before = store.list();
  backend.put = async () => { throw new Error('quota'); };
  assert.deepEqual(await store.save(snap(query('other')), 'Other'), { ok: false, reason: 'storage' });
  assert.equal(await store.rename(before[0].id, 'Changed'), false);
  backend.remove = async () => { throw new Error('quota'); };
  assert.equal(await store.remove(before[0].id), null);
  assert.deepEqual(store.list(), before);
}
for (const bad of ['{"x":1}', 'not json']) {
  const storage = fake();
  storage.setItem('hydroinquire.datasets', bad);
  const store = await openDatasets(memoryBackend(), { legacy: storage });
  assert.equal(store.legacyUnreadable, true);
  assert.equal(store.readable(), false);
  assert.deepEqual(await store.save(snap(), 'Rain'), { ok: false, reason: 'unreadable' });
  assert.equal(storage.getItem('hydroinquire.datasets'), bad);
}
{
  const day = 86_400_000, now = 500 * day;
  const recent = { id: 'recent', name: 'Recent', query: query(), lastUsedAt: now - 10 * day };
  const old = { id: 'old', name: 'Old', query: query('old'), lastUsedAt: now - 40 * day };
  const backend = memoryBackend([recent, old]);
  const store = await openDatasets(backend, { now: () => now, keepDays: 30 });
  assert.deepEqual(store.list().map(entry => entry.id), ['recent']);
  assert.equal(store.forgotten, 1);
  assert.deepEqual((await openDatasets(backend)).list().map(entry => entry.id), ['recent']);

  const noLimit = await openDatasets(memoryBackend([recent, old]), { now: () => now,
    keepDays: null });
  assert.equal(noLimit.forgotten, 0);
  assert.equal(noLimit.list().length, 2);
  assert.equal(noLimit.usage().count, noLimit.list().length);
  assert.ok(noLimit.usage().bytes > 0);
  assert.deepEqual(noLimit.usage(), { count: 2,
    bytes: [recent, old].reduce((total, entry) => total +
      new Blob([JSON.stringify(entry)]).size, 0) });
}
{
  const day = 86_400_000, now = 500 * day;
  const entries = [10, 100, 400].map(days => ({ id: String(days), name: String(days),
    query: query(String(days)), lastUsedAt: now - days * day }));
  const store = await openDatasets(memoryBackend(entries), { now: () => now });
  assert.equal(await store.forgetUnused(null), 0);
  assert.equal(await store.forgetUnused(0), 0);
  assert.equal(await store.forgetUnused(90), 2);
  assert.deepEqual(store.list().map(entry => entry.id), ['10']);

  const backend = memoryBackend([entries[2]]);
  backend.remove = async () => { throw new Error('storage'); };
  const failed = await openDatasets(backend, { now: () => now, keepDays: 30 });
  assert.equal(failed.forgotten, 0);
  assert.equal(await failed.forgetUnused(30), 0);
  assert.deepEqual(failed.list().map(entry => entry.id), ['400']);

  const legacy = fake();
  legacy.setItem('hydroinquire.datasets', 'unreadable');
  const unreadable = await openDatasets(memoryBackend([entries[2]]),
    { now: () => now, keepDays: 30, legacy });
  assert.equal(unreadable.forgotten, 0);
  assert.equal(await unreadable.forgetUnused(30), 0);
  assert.equal(unreadable.list().length, 1);
}
{
  const storage = fake(), store = await openDatasets(memoryBackend(), { lastStorage: storage });
  assert.equal((await store.save(snap(), '   ')).entry.name, defaultName('', query()));
  assert.equal((await store.save(snap(query('other')), '<b>Rain</b>')).entry.name, '<b>Rain</b>');
  const entry = store.list()[0], removed = await store.remove(entry.id);
  assert.equal(store.list().some(item => item.id === entry.id), false);
  assert.equal(await store.restore(removed), true);
  assert.equal(store.list().find(item => item.id === entry.id).name, entry.name);
  store.setLastUnsaved(snap(query('later'), null));
  assert.deepEqual(store.lastUnsaved(), snap(query('later'), null));
  store.clearLastUnsaved();
  assert.equal(store.lastUnsaved(), null);
  store.setLastUnsaved(snap(query('later'), null));
  assert.equal((await store.save(snap(query('later'), null), 'Later')).ok, true);
  assert.equal(store.lastUnsaved(), null);
  assert.equal(store.list().find(item => item.name === 'Later').facts, null);
  assert.ok(defaultName('A long question '.repeat(8), query()).length <= 60);
}
console.log('saved datasets store: OK');
