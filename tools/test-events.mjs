#!/usr/bin/env node
// tools/test-events.mjs - event rules and retained daily profiles, offline.

import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVENT_SCHEMA, BANDS, validateEvent, snap, buildProfile, profileKey,
  saveProfile, loadProfile, judge, describeEvent, describeJudgement } from '../lib/events.mjs';
import * as events from '../lib/events.mjs';

let passed = 0, failed = 0;
function assert(ok, message) { if (!ok) throw new Error(message || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
const rule = { parts: [
  { measure: 'GUST', daily: 'max', above: 17 },
  { measure: 'APCP', daily: 'sum', above: 5 },
], where: { kind: 'share', share: 0.1 }, unit: 'day' };

await test('validates the event menu and physical ranges', () => {
  assert(validateEvent(rule).length === 0, 'valid storm rule');
  const cases = [
    [{ ...rule, parts: [{ ...rule.parts[0], measure: 'FOO' }, rule.parts[1]] }, 'measure'],
    [{ ...rule, parts: [{ ...rule.parts[0], daily: 'sum' }, rule.parts[1]] }, 'daily'],
    [{ ...rule, where: { kind: 'share', share: 0 } }, 'share'],
    [{ ...rule, where: { kind: 'share', share: 1.5 } }, 'share'],
    [{ ...rule, parts: [{ ...rule.parts[0], above: 120 }, rule.parts[1]] }, 'above'],
    [{ ...rule, parts: [rule.parts[0], { ...rule.parts[1], above: -1 }] }, 'above'],
    [{ ...rule, parts: [{ ...rule.parts[0], above: 'fast' }, rule.parts[1]] }, 'above'],
    [{ ...rule, unit: 'hour' }, 'unit'],
  ];
  for (const [bad, field] of cases)
    assert(validateEvent(bad).some(e => e.includes(field)), `${field} was accepted`);
  assert(EVENT_SCHEMA.additionalProperties === false, 'schema permits unrelated fields');
});

await test('thresholds snap down to a stated band edge', () => {
  assert(snap('GUST', 17.3) === 17 && snap('APCP', 4.9) === 4.5, 'snap');
  assert(snap('SNOD', 0.29) === 0.29, 'snow-depth decimal band');
});

await test('a dry event can require rainfall below a threshold', () => {
  const dry = { ...rule, parts: [rule.parts[0],
    { measure: 'APCP', daily: 'sum', below: 0.5 }], where: { kind: 'any' } };
  assert(validateEvent(dry).length === 0, 'dry rule rejected');
  const days = [Date.parse('2021-07-01')];
  const wind = buildProfile({ days, cells: 2,
    cellDays: Float32Array.from([20, 20]) }, 'GUST');
  const rain = buildProfile({ days, cells: 2,
    cellDays: Float32Array.from([0, 10]) }, 'APCP');
  assert(judge({ GUST: wind, APCP: rain }, dry).totals.events === 1,
    'dry cell did not count');
});

await test('a profile counts masked cells and records an empty day', () => {
  const p = buildProfile({ days: [Date.parse('2021-07-01'), Date.parse('2021-07-02')],
    cellDays: Float32Array.from([10, 20, 30, 40, NaN, NaN, NaN, NaN]),
    cells: 4, mask: Uint8Array.from([1, 1, 0, 1]) }, 'GUST');
  assert(p.cells === 3 && p.mean[0] === 70 / 3, `mean ${p.mean[0]}`);
  assert(p.bands[0].reduce((a, b) => a + b, 0) === 3, 'masked count');
  assert(p.bands[0][20] === 1 && p.bands[0][40] === 1 && p.bands[0][80] === 1,
    'wrong bands');
  assert(p.missing.includes('2021-07-02') && Number.isNaN(p.mean[1]), 'missing day');
});

await test('slightly shifted per-cell season grids keep every cell and its values', () => {
  const a = { days: [Date.parse('2016-07-01')], cells: 9, shape: [3, 3],
    lats: [30, 30, 30, 29, 29, 29, 28, 28, 28],
    lons: [-97, -96, -95, -97, -96, -95, -97, -96, -95],
    mask: Uint8Array.from(Array(9).fill(1)),
    cellDays: Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]) };
  const b = { ...a, days: [Date.parse('2017-07-01')],
    lats: a.lats.map(v => v + 0.0005), lons: a.lons.map(v => v + 0.0005),
    cellDays: Float32Array.from([11, 12, 13, 14, 15, 16, 17, 18, 19]) };
  const aligned = events.alignSeasonGrids([a, b]);
  assert(aligned.cells === 9 && aligned.edgeCellsDropped === 0, 'shift lost cells');
  assert(String(aligned.mask) === '1,1,1,1,1,1,1,1,1', 'wrong mask');
  assert(String(aligned.cellDays) === '1,2,3,4,5,6,7,8,9,11,12,13,14,15,16,17,18,19',
    'values moved between cells');
});

await test('a wider later season keeps the reference rectangle', () => {
  const a = { days: [1], cells: 9, shape: [3, 3],
    lats: [30, 30, 30, 29, 29, 29, 28, 28, 28],
    lons: [-97, -96, -95, -97, -96, -95, -97, -96, -95],
    cellDays: Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]) };
  const b = { days: [2], cells: 12, shape: [3, 4],
    lats: [30, 30, 30, 30, 29, 29, 29, 29, 28, 28, 28, 28].map(v => v + 0.0005),
    lons: [-97, -96, -95, -94, -97, -96, -95, -94, -97, -96, -95, -94]
      .map(v => v + 0.0005),
    cellDays: Float32Array.from([11, 12, 13, 99, 14, 15, 16, 99, 17, 18, 19, 99]) };
  const aligned = events.alignSeasonGrids([a, b]);
  assert(aligned.cells === 9 && aligned.edgeCellsDropped === 0, 'reference rectangle changed');
  assert(String(aligned.cellDays) === '1,2,3,4,5,6,7,8,9,11,12,13,14,15,16,17,18,19',
    'extra column displaced values');
});

await test('a narrower later season drops unmatched reference edge cells', () => {
  const a = { days: [1], cells: 12, shape: [3, 4],
    lats: [30, 30, 30, 30, 29, 29, 29, 29, 28, 28, 28, 28],
    lons: [-97, -96, -95, -94, -97, -96, -95, -94, -97, -96, -95, -94],
    cellDays: Float32Array.from([1, 2, 3, 99, 4, 5, 6, 99, 7, 8, 9, 99]) };
  const b = { days: [2], cells: 9, shape: [3, 3],
    lats: [30, 30, 30, 29, 29, 29, 28, 28, 28].map(v => v + 0.0005),
    lons: [-97, -96, -95, -97, -96, -95, -97, -96, -95].map(v => v + 0.0005),
    cellDays: Float32Array.from([11, 12, 13, 14, 15, 16, 17, 18, 19]) };
  const aligned = events.alignSeasonGrids([a, b], { minShared: 0.75 });
  assert(aligned.cells === 12 && aligned.edgeCellsDropped === 3, 'wrong edge count');
  assert(String(aligned.mask) === '1,1,1,0,1,1,1,0,1,1,1,0', 'edge mask wrong');
  assert(Number.isNaN(aligned.cellDays[3]) && Number.isNaN(aligned.cellDays[15]),
    'dropped cells must be NaN in every season');
  assert(aligned.cellDays[16] === 14 && aligned.cellDays[20] === 17, 'remaining values moved');
});

await test('a different season grid is rejected', () => {
  const a = { days: [1], cells: 9, shape: [3, 3], lats: [30, 29, 28],
    lons: [-97, -96, -95], cellDays: Float32Array.from(Array(9).fill(1)) };
  const b = { ...a, days: [2], lats: a.lats.map(v => v + 0.3) };
  let error;
  try { events.alignSeasonGrids([a, b]); } catch (e) { error = e; }
  assert(error?.message === 'the archive grid changed between seasons', 'changed grid was accepted');
});

await test('identical per-axis season grids pass through unchanged', () => {
  const a = { days: [1], cells: 9, shape: [3, 3], lats: [30, 29, 28],
    lons: [-97, -96, -95], cellDays: Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]) };
  const b = { ...a, days: [2], cellDays: Float32Array.from([11, 12, 13, 14, 15, 16, 17, 18, 19]) };
  const aligned = events.alignSeasonGrids([a, b]);
  assert(aligned.cells === 9 && aligned.edgeCellsDropped === 0, 'identical grid changed');
  assert(String(aligned.shape) === '3,3' && String(aligned.lats) === '30,29,28' &&
    String(aligned.lons) === '-97,-96,-95', 'reference coordinates changed');
  assert(String(aligned.cellDays) === '1,2,3,4,5,6,7,8,9,11,12,13,14,15,16,17,18,19',
    'identical season values changed');
});

await test('whole, share and any judge distinct scopes', () => {
  const days = [Date.parse('2021-07-01')];
  const wind = buildProfile({ days, cellDays: Float32Array.from([20, 0, 0, 0]), cells: 4 }, 'GUST');
  const rain = buildProfile({ days, cellDays: Float32Array.from([10, 10, 10, 10]), cells: 4 }, 'APCP');
  assert(judge({ GUST: wind, APCP: rain }, { ...rule, where: { kind: 'any' } }).totals.events === 1,
    'any');
  assert(judge({ GUST: wind, APCP: rain }, { ...rule, where: { kind: 'share', share: 0.5 } }).totals.events === 0,
    'share');
  assert(judge({ GUST: wind, APCP: rain }, { ...rule, where: { kind: 'whole' } }).totals.events === 0,
    'whole');
});

await test('missing counterpart is not judged; one-part days remain distinct', () => {
  const days = ['2021-07-01', '2021-07-02', '2021-07-03', '2021-07-04'].map(Date.parse);
  const wind = buildProfile({ days, cells: 1,
    cellDays: Float32Array.from([20, 20, 0, 20]) }, 'GUST');
  const rain = buildProfile({ days: days.slice(0, 3), cells: 1,
    cellDays: Float32Array.from([10, 0, 10]) }, 'APCP');
  const r = judge({ GUST: wind, APCP: rain }, { ...rule, where: { kind: 'any' } });
  assert(r.totals.events === 1 && r.totals.onlyFirst === 1 &&
    r.totals.onlySecond === 1 && r.totals.notJudged === 1, JSON.stringify(r.totals));
  assert(r.days[3].event === null && r.days[3].parts.APCP === null, 'missing day judged');
});

await test('one to three parts and minDays are validated', () => {
  assert(EVENT_SCHEMA.properties.parts.minItems === 1 && EVENT_SCHEMA.properties.parts.maxItems === 3);
  for (const count of [1, 2, 3])
    assert(validateEvent({ ...rule, parts: [
      { measure: 'TMP', daily: 'max', above: 38 },
      { measure: 'RH', daily: 'mean', below: 30 },
      { measure: 'GUST', daily: 'max', above: 17 },
    ].slice(0, count), minDays: 3 }).length === 0, `${count} parts`);
  for (const minDays of [0, 1.5, 15])
    assert(validateEvent({ ...rule, minDays }).some(e => e.includes('minDays')));
});

await test('every event measure has its own range and daily operation menu', () => {
  const menu = {
    TMP: [['max', 'min', 'mean'], -60, 60], DPT: [['max', 'min', 'mean'], -60, 60],
    HINDEX: [['max', 'min', 'mean'], -60, 60], WCHILL: [['min'], -60, 60],
    APCP: [['sum'], 0, 500], GUST: [['max', 'mean'], 0, 80],
    WIND: [['max', 'mean'], 0, 80], RH: [['min', 'mean', 'max'], 0, 100],
    VIS: [['min'], 0, 20000], SNOD: [['max', 'mean'], 0, 10],
    TCDC: [['mean'], 0, 100],
  };
  for (const [measure, [ops, lo, hi]] of Object.entries(menu)) {
    assert(BANDS[measure], `${measure} missing band`);
    for (const daily of ops)
      for (const value of [lo, hi])
        assert(validateEvent({ ...rule, parts: [{ measure, daily, above: value }] }).length === 0,
          `${measure} ${daily} ${value}`);
    for (const [daily, value, field] of [['sum', lo, 'daily'], [ops[0], hi + 1, 'above']]) {
      if (daily === 'sum' && ops.includes('sum')) continue;
      const errors = validateEvent({ ...rule, parts: [{ measure, daily, above: value }] });
      assert(errors.some(e => e.includes(measure) && e.includes(field)), `${measure} ${field}: ${errors}`);
    }
  }
});

await test('runs require consecutive judged days within a season', () => {
  const days = ['2021-07-01', '2021-07-02', '2021-07-03', '2021-07-04',
    '2021-07-05', '2021-07-06', '2021-07-07', '2021-07-08',
    '2021-07-09', '2021-07-10', '2021-07-11'].map(Date.parse);
  const p = buildProfile({ days, cells: 1,
    cellDays: Float32Array.from([20, 20, NaN, 20, 20, 20, 20, 0, 20, 20, 0]) }, 'GUST');
  const r = judge({ GUST: p }, { parts: [rule.parts[0]], where: { kind: 'any' },
    unit: 'day', minDays: 3 });
  assert(r.totals.episodes === 1 && r.totals.eventDays === 4, JSON.stringify(r.totals));
  assert(r.totals.allParts === 8 && r.totals.notJudged === 1, JSON.stringify(r.totals));
  assert(r.days[0].event === false && r.days[2].event === null && r.days[3].event === true);
});

await test('a qualifying run cannot cross a season boundary', () => {
  const p = buildProfile({ days: ['2021-12-31', '2022-01-01'].map(Date.parse),
    cells: 1, cellDays: Float32Array.from([20, 20]) }, 'GUST');
  p.months = [12, 1];
  const r = judge({ GUST: p }, { parts: [rule.parts[0]],
    where: { kind: 'any' }, unit: 'day', minDays: 2 });
  assert(r.totals.episodes === 0 && r.totals.eventDays === 0 &&
    r.perSeason.length === 2, JSON.stringify(r));
});

await test('two and three parts retain solo counts and old aliases', () => {
  const days = ['2021-07-01', '2021-07-02', '2021-07-03'].map(Date.parse);
  const profile = values => buildProfile({ days, cells: 1, cellDays: Float32Array.from(values) }, 'GUST');
  const wind = profile([20, 20, 0]);
  const rain = buildProfile({ days, cells: 1, cellDays: Float32Array.from([10, 0, 10]) }, 'APCP');
  const heat = buildProfile({ days, cells: 1,
    cellDays: Float32Array.from([312, 312, 280]) }, 'TMP');
  const two = judge({ GUST: wind, APCP: rain }, { ...rule, where: { kind: 'any' } });
  assert(two.totals.onlyFirst === 1 && two.totals.onlySecond === 1 && two.totals.events === 1);
  assert(two.totals.partOnly.GUST === 1 && two.totals.partOnly.APCP === 1);
  const three = judge({ GUST: wind, APCP: rain, TMP: heat }, { ...rule,
    parts: [...rule.parts, { measure: 'TMP', daily: 'max', above: 38 }], where: { kind: 'any' } });
  assert(three.totals.allParts === 1 && three.totals.eventDays === 1 &&
    three.totals.partOnly.APCP === 1, JSON.stringify(three.totals));
});

await test('Celsius thresholds judge Kelvin profiles and appear in the sentence', () => {
  const heat = { parts: [{ measure: 'TMP', daily: 'max', above: 38 }],
    where: { kind: 'whole' }, unit: 'day', minDays: 1 };
  const p = buildProfile({ days: [Date.parse('2021-07-01')], cells: 1,
    cellDays: Float32Array.from([311.2]) }, 'TMP');
  const r = judge({ TMP: p }, heat);
  assert(r.totals.eventDays === 1 && r.snapped.TMP === 38, JSON.stringify(r));
  assert(/38 °C/.test(describeEvent(heat, r.snapped)));
  assert(/whole of Phoenix/.test(describeEvent(heat, r.snapped, 'Phoenix')));
  assert(/1 episode/.test(describeJudgement(r, heat)));
});

await test('a snow-depth reading on a decimal band meets its own threshold', () => {
  const snow = { parts: [{ measure: 'SNOD', daily: 'max', above: 0.29 }],
    where: { kind: 'any' }, unit: 'day' };
  const p = buildProfile({ days: [Date.parse('2021-01-01')], cells: 1,
    cellDays: Float32Array.from([0.29]) }, 'SNOD');
  assert(judge({ SNOD: p }, snow).totals.eventDays === 1);
});

await test('profile identity includes window, months, bbox and geometry', () => {
  const q = { source: 'hrrr', family: 'hrrr', bbox: [-112.3, 33.2, -111.9, 33.9],
    time: { start: '2021-07-01', end: '2023-09-30' }, months: [7, 8, 9] };
  const key = profileKey(q, 'GUST', 'max');
  const altered = [
    { ...q, time: { ...q.time, end: '2023-08-31' } },
    { ...q, months: [7, 8] },
    { ...q, bbox: [-112.2, 33.2, -111.9, 33.9] },
    { ...q, geometry: { type: 'Polygon', coordinates: [[[-112, 33], [-111, 33], [-112, 34], [-112, 33]]] } },
  ];
  assert(altered.every(other => profileKey(other, 'GUST', 'max') !== key), 'key collision');
});

await test('profile cache round-trips and corrupt JSON reads as absent', () => {
  const before = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-events-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const profile = { days: ['2021-07-01'], mean: [3], bands: [[0, 1]],
      cells: 1, missing: [] };
    saveProfile('sample', profile);
    assert(JSON.stringify(loadProfile('sample')) === JSON.stringify(profile), 'round-trip');
    writeFileSync(join(dir, 'events', 'sample.json'), '{bad');
    assert(loadProfile('sample') === null, 'corrupt cache accepted');
    writeFileSync(join(dir, 'events', 'sample.json'), '{"days":[],"bands":[]}');
    assert(loadProfile('sample') === null, 'incomplete cache accepted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = before;
  }
});

await test('event cell days make a recuttable two-cell map without a read', () => {
  const before = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-event-map-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const days = ['2021-07-01', '2021-07-02', '2021-07-03'].map(Date.parse);
    const key = 'two-cells';
    const grid = { days, cells: 2, shape: [1, 2], lats: [33], lons: [-112, -111],
      cellDays: Float32Array.from([20, 0, 20, 0, 0, 0]) };
    assert(events.saveCellDays(key, grid), 'cell days not saved');
    const kept = events.loadCellDays(key);
    assert(kept && kept.cellDays.length === 6, 'cell days not loaded');
    const one = { parts: [{ measure: 'GUST', daily: 'max', above: 17 }],
      where: { kind: 'any' }, unit: 'day' };
    assert(String(events.eventMap({ GUST: kept }, one).values) === '2,0', 'wrong event counts');
    assert(String(events.eventMap({ GUST: kept }, { ...one,
      parts: [{ ...one.parts[0], above: 21 }] }).values) === '0,0', 'recut did not change counts');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = before;
  }
});

await test('curvilinear event cells round-trip and malformed coordinate lengths stay unreadable', () => {
  const before = process.env.HYDROINQUIRE_CACHE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-event-curved-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  try {
    const grid = { days: [Date.parse('2023-08-01')], cells: 4, shape: [2, 2],
      lats: [3.1, 3, 1.1, 1], lons: [1, 3, 1.1, 3.1],
      cellDays: Float32Array.from([20, 0, 20, 0]) };
    assert(events.saveCellDays('curved', grid), 'save failed');
    const loaded = events.loadCellDays('curved');
    assert(loaded && String(loaded.lats) === String(grid.lats) &&
      String(loaded.lons) === String(grid.lons) &&
      String(loaded.cellDays) === String(grid.cellDays), 'per-cell coordinates were lost');
    const path = join(dir, 'events', 'curved.cells.json');
    const meta = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...meta, lats: meta.lats.slice(0, 3) }));
    assert(events.loadCellDays('curved') === null, 'malformed coordinates loaded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = before;
  }
});

await test('curvilinear coarse gust cells match fine rain by nearest centre within their spacing', () => {
  const day = Date.parse('2023-08-01');
  const gust = { days: [day], cells: 4, shape: [2, 2],
    lats: [3.1, 3, 1.1, 1], lons: [1, 3, 1.1, 3.1],
    cellDays: Float32Array.from([20, 0, 20, 0]) };
  const rain = { days: [day], cells: 16, shape: [4, 4],
    lats: [3.5, 2.5, 1.5, 0.5], lons: [0.5, 1.5, 2.5, 3.5],
    cellDays: Float32Array.from(Array(16).fill(10)) };
  const map = events.eventMap({ GUST: gust, APCP: rain }, rule);
  assert(String(map.shape) === '4,4', 'did not choose finer rain grid');
  assert(String(map.values) === '1,1,0,0,1,1,0,0,1,1,0,0,1,1,0,0', String(map.values));
  assert(String(map.matchedFrom) === 'GUST', 'gust matching not disclosed');
  const outside = events.eventMap({ GUST: gust, APCP: { ...rain,
    lons: [0.5, 1.5, 2.5, 5] } }, rule);
  assert(outside.values[3] === null && outside.values[2] === 0,
    `outside fine cell was assigned: ${outside.values}`);
});

await test('curvilinear fine rain cells match a one-dimensional coarse gust grid', () => {
  const day = Date.parse('2023-08-01');
  const gust = { days: [day], cells: 4, shape: [2, 2], lats: [3, 1], lons: [1, 3],
    cellDays: Float32Array.from([20, 0, 20, 0]) };
  const lats = [3.5, 3.5, 3.5, 3.5, 2.5, 2.5, 2.5, 2.5,
    1.5, 1.5, 1.5, 1.5, 0.5, 0.5, 0.5, 0.5];
  const lons = [0.5, 1.5, 2.5, 3.5, 0.5, 1.5, 2.5, 3.5,
    0.5, 1.5, 2.5, 3.5, 0.5, 1.5, 2.5, 3.5];
  const rain = { days: [day], cells: 16, shape: [4, 4], lats, lons,
    cellDays: Float32Array.from(Array(16).fill(10)) };
  const map = events.eventMap({ GUST: gust, APCP: rain }, rule);
  assert(String(map.values) === '1,1,0,0,1,1,0,0,1,1,0,0,1,1,0,0', String(map.values));
});

await test('event map matches coarse gust cells by containment on the fine rain grid', () => {
  const day = Date.parse('2023-08-01');
  const gust = { days: [day], cells: 4, shape: [2, 2], lats: [3, 1], lons: [1, 3],
    cellDays: Float32Array.from([20, 0, 20, 0]) };
  const rain = { days: [day], cells: 16, shape: [4, 4],
    lats: [3.5, 2.5, 1.5, 0.5], lons: [0.5, 1.5, 2.5, 3.5],
    cellDays: Float32Array.from(Array(16).fill(10)) };
  const map = events.eventMap({ GUST: gust, APCP: rain }, rule);
  assert(String(map.shape) === '4,4', 'did not choose finer grid');
  assert(String(map.values) === '1,1,0,0,1,1,0,0,1,1,0,0,1,1,0,0', String(map.values));
  assert(String(map.matchedFrom) === 'GUST', 'did not identify matched measure');
  assert(events.eventMapNote(map, [{ measure: 'GUST', source: 'hrrr' },
    { measure: 'APCP', source: 'aorc' }]) ===
    'Gust was matched cell-by-cell from the 3 km grid.', 'matching note missing');
});

await test('event map leaves a fine cell outside every coarse cell unjudged', () => {
  const day = Date.parse('2023-08-01');
  const gust = { days: [day], cells: 4, shape: [2, 2], lats: [3, 1], lons: [1, 3],
    cellDays: Float32Array.from([20, 20, 20, 20]) };
  const rain = { days: [day], cells: 16, shape: [4, 4],
    lats: [3.5, 2.5, 1.5, 0.5], lons: [0.5, 1.5, 2.5, 4.5],
    cellDays: Float32Array.from(Array(16).fill(10)) };
  const map = events.eventMap({ GUST: gust, APCP: rain }, rule);
  assert(map.values[3] === null && map.values[2] === 1, String(map.values));
});

await test('over-cap event cell days are not saved', () => {
  const beforeDir = process.env.HYDROINQUIRE_CACHE_DIR;
  const beforeCap = process.env.HYDROINQUIRE_MAX_CELL_DAYS;
  const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-event-cap-'));
  process.env.HYDROINQUIRE_CACHE_DIR = dir;
  process.env.HYDROINQUIRE_MAX_CELL_DAYS = '5';
  try {
    assert(!events.saveCellDays('large', { days: [1, 2, 3], cells: 2,
      shape: [1, 2], lats: [0], lons: [0, 1], cellDays: new Float32Array(6) }),
    'over-cap grid saved');
    assert(events.loadCellDays('large') === null, 'over-cap grid loaded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (beforeDir === undefined) delete process.env.HYDROINQUIRE_CACHE_DIR;
    else process.env.HYDROINQUIRE_CACHE_DIR = beforeDir;
    if (beforeCap === undefined) delete process.env.HYDROINQUIRE_MAX_CELL_DAYS;
    else process.env.HYDROINQUIRE_MAX_CELL_DAYS = beforeCap;
  }
});

/* NOAA's HRRR archive lacks a few hourly files on many 2015-2018 days
   (2016-08-15 has 20 of 24). Dropping the whole day left 132 of 153 days in
   2016 unjudged (Denver and Phoenix, 2026-12-03). */
await test('a day with a few hours missing is still judged', () => {
  assert(events.dayCoverage({ perDay: 24, missing: 4, daily: 'max' }) === 'full', '20 of 24 hours is a full day');
  assert(events.dayCoverage({ perDay: 24, missing: 5, daily: 'max' }) === 'partial', '19 of 24 hours is partial');
  assert(events.dayCoverage({ perDay: 24, missing: 24, daily: 'max' }) === 'missing', 'no hours is missing');
  assert(events.dayCoverage({ perDay: 24, missing: 1, daily: 'sum' }) === 'missing', 'a sum with a gap is missing');
  assert(events.dayCoverage({ perDay: 24, missing: 0, daily: 'sum' }) === 'full', 'a full sum is full');
  assert(events.dayCoverage({ perDay: 1, missing: 0, daily: 'max' }) === 'full', 'a daily archive is full');
});

await test('a partial day counts only a gust it did see', () => {
  const days = [Date.parse('2016-08-15'), Date.parse('2016-08-16')];
  const wind = buildProfile({ days, cells: 1, cellDays: Float32Array.from([20, 10]),
    partial: new Set(['2016-08-15', '2016-08-16']) }, 'GUST');
  const rain = buildProfile({ days, cells: 1, cellDays: Float32Array.from([30, 30]) }, 'APCP');
  const out = judge({ GUST: wind, APCP: rain }, { ...rule, where: { kind: 'any' } });
  assert(out.days[0].parts.GUST === true, 'a seen gust above the threshold holds');
  assert(out.days[1].parts.GUST === null, 'a partial day below the threshold is not judged');
  assert(out.totals.eventDays === 1 && out.totals.notJudged === 1, JSON.stringify(out.totals));
});


console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
