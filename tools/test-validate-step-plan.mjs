#!/usr/bin/env node
import assert from 'node:assert/strict';
import { draftSteps } from '../lib/step-plan.mjs';
import { needsSteps } from '../lib/steps-gate.mjs';
import { checkSteps } from '../lib/steps.mjs';

const upload = { id: 'upload-x', title: 'Your file: tmp.nc',
  fileVariables: [{ name: 'temperature', measurement: 'TMP', units: 'K' }],
  coverage: { start: '2022-07-01', end: '2022-07-31' } };
const fileFetch = { id: 's2', kind: 'fetch', title: 'Read file',
  ask: 'daily mean temperature in my file, one value per day', area: 's1' };
const archiveFetch = { id: 's3', kind: 'fetch', title: 'Read ERA5',
  ask: 'daily mean temperature from ERA5, one value per day', area: 's1' };
const place = { id: 's1', kind: 'place', title: 'Find Phoenix', name: 'Phoenix' };
const comparison = { id: 's4', kind: 'compare', title: 'Compare', of: ['s2', 's3'] };
const draft = (steps, opts = {}) => draftSteps(
  "check my file's temperature against ERA5 for Phoenix in July 2022",
  { uploads: [upload], inferImpl: async (prompt) => {
    assert.match(prompt, /The person uploaded Your file: tmp\.nc: temperature \(= TMP, K\)/);
    assert.match(prompt, /2022-07-01/);
    return JSON.stringify({ steps, choices: [] });
  }, ...opts });

assert.deepEqual(needsSteps("check my file's temperature against ERA5 for Phoenix in July 2022"),
  { steps: true, cue: 'validate' }, 'a validation question trips the gate');
assert.equal(needsSteps('how warm was Phoenix in July 2022').steps, false);

const ordered = await draft([place, fileFetch, archiveFetch, comparison]);
assert.equal(ordered.ok, true, 'the file is pinned to the fetch that reads it');
assert.equal(ordered.steps[1].source, upload.id);
/* The archive the read names is pinned by code: unpinned, a series read may tile
   to a finer archive (AORC) while the answer still says ERA5. */
assert.equal(ordered.steps[2].source, 'era5');
assert.equal(ordered.steps[3].reference, 1);
assert.equal(checkSteps(ordered.steps).ok, true);

const swapped = await draft([place, { ...archiveFetch, id: 's2' },
  { ...fileFetch, id: 's3' }, comparison]);
assert.equal(swapped.ok, true, 'the archive can be drafted first');
assert.equal(swapped.steps[1].source, 'era5');
assert.equal(swapped.steps[2].source, upload.id);
assert.equal(swapped.steps[3].reference, 0);

const forged = await draft([place, { ...fileFetch, source: 'era5' },
  { ...archiveFetch, source: upload.id }, { ...comparison, reference: 0 }]);
assert.equal(forged.ok, true, 'the model cannot set source or reference');
assert.equal(forged.steps[1].source, upload.id);
assert.equal(forged.steps[2].source, 'era5', 'code pins the archive the read names');
assert.equal(forged.steps[3].reference, 1);

const unnamed = await draft([place, fileFetch, { ...archiveFetch, ask: 'daily mean temperature from a reanalysis, one value per day' }, comparison]);
assert.equal(unnamed.ok, true);
assert.equal(unnamed.steps[2].source, undefined, 'an archive read that names no archive is left to the planner');

const picked = await draft([place, fileFetch, archiveFetch, comparison],
  { pinned: ['era5', upload.id] });
assert.equal(picked.ok, true, 'a picked archive pins the archive read');
assert.equal(picked.steps[1].source, upload.id);
assert.equal(picked.steps[2].source, 'era5');
assert.equal(picked.steps[3].reference, 1);

const unreadable = await draft([place, { id: 's2', kind: 'observations',
  title: 'Read HadCRUT5', dataset: 'hadcrut5' }, { id: 's3', kind: 'anomaly',
  title: 'Anomaly', of: 's2', baseline: [1991, 2020] }]);
assert.equal(unreadable.ok, false, 'an upload with no fetch step is refused');
assert.match(unreadable.error, /uploaded file.*fetch/i);

console.log('validation step drafting: OK');
