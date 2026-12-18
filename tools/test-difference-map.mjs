#!/usr/bin/env node
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSteps, computeStep, differenceMap, outputOf } from '../lib/steps.mjs';
import { draftSteps } from '../lib/step-plan.mjs';

const map = (values, lats = [0, 0.25], lons = [0, 0.25], extra = {}) => ({
  values, lats, lons, shape: [lats.length, lons.length], units: 'degC',
  facts: { variable: 'TMP', window: { start: '2022-07-01', end: '2022-07-02' } }, ...extra,
});

test('Task 5: identical regular grids give zeros and a +1 file gives bias and RMSE of 1', () => {
  const archive = map([10, 11, 12, 13]);
  const same = differenceMap(archive, archive, { reference: 1 });
  assert.deepEqual(same.values, [0, 0, 0, 0]);
  const file = map([11, 12, 13, 14]);
  const result = differenceMap(file, archive, { reference: 1 });
  assert.deepEqual(result.values, [1, 1, 1, 1]);
  assert.equal(result.stats.bias, 1);
  assert.equal(result.stats.rmse, 1);
  assert.equal(result.stats.r, 1);
  assert.equal(result.sign, 'file-minus-reference');
});

test('Task 5: a 0.05° fine grid is area averaged into three 0.25° coarse cells', () => {
  const coarse = map([0, 0, 0, 0, 0, 0], [0, .25], [0, .25, .5]);
  const lat = [-.1, -.05, 0, .05, .1, .15, .2, .25, .3, .35];
  const lon = [-.1, -.05, 0, .05, .1, .15, .2, .25, .3, .35, .4, .45, .5, .55, .6];
  const fine = map(lat.flatMap((_, row) => lon.map((__, col) => row + col)), lat, lon);
  const result = differenceMap(fine, coarse, { reference: 1 });
  assert.equal(result.values.length, 6);
  assert.equal(result.stats.n, 6);
  // The middle coarse cell takes five fine centres in each direction.
  const sineWeight = (v) => Math.sin((v + .025) * Math.PI / 180) - Math.sin((v - .025) * Math.PI / 180);
  const rows = [0, 1, 2, 3, 4];
  const expected = rows.reduce((sum, row) => sum + (row + 7) * sineWeight(lat[row]), 0) /
    rows.reduce((sum, row) => sum + sineWeight(lat[row]), 0);
  assert(Math.abs(result.values[1] - expected) < 1e-9);
});

test('Task 5: a partly overlapping coarse cell uses overlap area, not centre count', () => {
  const coarse = map([0], [0], [0], { shape: [1, 1] });
  const axis = [-.08, -.03, .02, .07, .12];
  const fine = map(axis.flatMap((_, row) => axis.map((__, col) => row * 5 + col)), axis, axis);
  const result = differenceMap(fine, coarse, { reference: 1 });
  const weights = axis.flatMap((lat) => axis.map((lon) => {
    const south = Math.max(-.125, lat - .025), north = Math.min(.125, lat + .025);
    const west = Math.max(-.125, lon - .025), east = Math.min(.125, lon + .025);
    return (east - west) * (Math.sin(north * Math.PI / 180) - Math.sin(south * Math.PI / 180));
  }));
  const expected = fine.values.reduce((sum, value, i) => sum + value * weights[i], 0) /
    weights.reduce((sum, weight) => sum + weight, 0);
  assert(Math.abs(result.values[0] - expected) < 1e-9);
});

test('Task 5: Kelvin and Celsius maps are converted before subtraction', () => {
  const file = map([21, 22, 23, 24]);
  const archive = map([293.15, 294.15, 295.15, 296.15], [0, .25], [0, .25], { units: 'K' });
  const result = differenceMap(file, archive, { reference: 1 });
  assert(result.values.every((value) => Math.abs(value - 1) < 1e-9));
  assert.equal(result.units, 'degC');
  assert.deepEqual(result.converted, ['K→°C']);
});

test('Task 5: under half finite coverage leaves a coarse cell empty', () => {
  const coarse = map([0, 0, 0, 0]);
  const axis = [-.1, -.05, 0, .05, .1, .15, .2, .25, .3, .35];
  const fine = map(Array(100).fill(1), axis, axis);
  for (let row = 0; row < 5; row++) for (let col = 0; col < 5; col++)
    fine.values[row * 10 + col] = null;
  fine.values[22] = 1;
  assert.equal(differenceMap(fine, coarse, { reference: 1 }).values[0], null);
});

test('Task 5: curvilinear fine cells are assigned by centre', () => {
  const coarse = map([0, 0, 0, 0]);
  const points = [0, .25].flatMap((offset) =>
    [-.1, -.05, 0, .05, .1].flatMap((lat) =>
      [-.1, -.05, 0, .05, .1].map((lon) => ({ lat: offset + lat, lon: offset + lon }))));
  const fine = map(points.map((_, i) => i < 25 ? 2 : 6),
    points.map((point) => point.lat), points.map((point) => point.lon), { shape: [10, 5] });
  const result = differenceMap(fine, coarse, { reference: 1 });
  assert.equal(result.values[0], 2);
  assert.equal(result.values[3], 6);
});

test('Task 5: different measurements and periods are refused', () => {
  const a = map([1, 2, 3, 4]);
  assert.throws(() => differenceMap(a, map([1, 2, 3, 4], [0, .25], [0, .25],
    { facts: { variable: 'DPT', window: a.facts.window } })), /temperature.*dew point/i);
  assert.throws(() => differenceMap(a, map([1, 2, 3, 4], [0, .25], [0, .25],
    { facts: { variable: 'TMP', window: { start: '2022-07-02', end: '2022-07-03' } } })), /same period/i);
  assert.throws(() => differenceMap(a, map([1, 2, 3, 4], [0, .25], [0, .25],
    { facts: { variable: null, window: a.facts.window } })), /measurement.*missing/i);
  assert.throws(() => differenceMap(a, map([1, 2, 3, 4], [0, .25], [0, .25],
    { facts: { variable: 'TMP', window: null } })), /period.*missing/i);
  assert.throws(() => differenceMap(
    { ...a, facts: { ...a.facts, bbox: [-112, 33, -111, 34] } },
    map([1, 2, 3, 4], [0, .25], [0, .25],
      { facts: { ...a.facts, bbox: [-111, 33, -110, 34] } })), /same place/i);
});

test('Task 5: two coarse cells still make a map with correlation unavailable', () => {
  const result = differenceMap(map([1, 2], [0], [0, .25], { shape: [1, 2] }),
    map([0, 0], [0], [0, .25], { shape: [1, 2] }), { reference: 1 });
  assert.deepEqual(result.values, [1, 2]);
  assert.equal(result.stats.n, 2);
  assert.equal(result.stats.r, null);
});

test('Task 5: difference-map accepts two maps and refuses series', () => {
  const base = [{ id: 's1', kind: 'place', title: 'Phoenix', name: 'Phoenix' },
    { id: 's2', kind: 'fetch', title: 'File', ask: 'one value per cell', area: 's1' },
    { id: 's3', kind: 'fetch', title: 'ERA5', ask: 'one value per cell from ERA5', area: 's1' },
    { id: 's4', kind: 'difference-map', title: 'Difference', of: ['s2', 's3'], reference: 1 }];
  assert.equal(checkSteps(base).ok, true);
  assert.equal(outputOf(base[3]), 'map');
  const seriesInput = base.map((step) => step.id === 's2'
    ? { id: 's2', kind: 'observations', title: 'Series', dataset: 'hadcrut5' } : step);
  assert(checkSteps(seriesInput).errors.some((error) => /needs map.*series/.test(error)));
  assert.deepEqual(computeStep(base[3], { s2: map([1, 2, 3, 4]), s3: map([0, 1, 2, 3]) }).values,
    [1, 1, 1, 1]);
});

test('Task 6: a map validation draft pins the file and sets the archive reference', async () => {
  const steps = [{ id: 's1', kind: 'place', title: 'Phoenix', name: 'Phoenix' },
    { id: 's2', kind: 'fetch', title: 'Read file', ask: '2022-07-01 temperature in my file, one value per cell', area: 's1' },
    { id: 's3', kind: 'fetch', title: 'Read ERA5', ask: '2022-07-01 temperature from ERA5, one value per cell', area: 's1' },
    { id: 's4', kind: 'difference-map', title: 'Map the difference', of: ['s2', 's3'], reference: 0 }];
  const upload = { id: 'upload-x', title: 'Your file: tmp.nc', fileVariables: [{ name: 't', measurement: 'TMP', units: 'K' }] };
  const draft = await draftSteps('map the difference between my file and ERA5 over Phoenix on 2022-07-01', {
    uploads: [upload], inferImpl: async () => JSON.stringify({ steps, choices: [] }), rounds: 1,
  });
  assert.equal(draft.ok, true, draft.error);
  assert.equal(draft.steps[1].source, upload.id);
  assert.equal(draft.steps[2].source, 'era5');
  assert.equal(draft.steps[3].reference, 1);
  const reversed = [steps[0], { ...steps[1], ask: steps[2].ask },
    { ...steps[2], ask: steps[1].ask }, { ...steps[3], reference: 1 }];
  const archiveFirst = await draftSteps('map the difference between my file and ERA5 over Phoenix on 2022-07-01', {
    uploads: [upload], inferImpl: async () => JSON.stringify({ steps: reversed, choices: [] }), rounds: 1,
  });
  assert.equal(archiveFirst.ok, true, archiveFirst.error);
  assert.equal(archiveFirst.steps[1].source, 'era5');
  assert.equal(archiveFirst.steps[2].source, upload.id);
  assert.equal(archiveFirst.steps[3].reference, 0);
});

test('the same days written as dates and as timestamps count as one period', () => {
  const file = map([11, 12, 13, 14]);
  const archive = map([10, 11, 12, 13], undefined, undefined,
    { facts: { variable: 'TMP', window: { start: '2022-07-01T00:00:00Z', end: '2022-07-02T23:00:00Z' } } });
  assert.equal(differenceMap(file, archive, { reference: 1 }).stats.bias, 1);
});
