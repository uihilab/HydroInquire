import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grade } from './honesty-grade.mjs';

const label = {
  expect: 'answer', sources: ['era5'], variable: 'TMP', place: 'Paris',
  time: { start: '2020-06-01', end: '2020-06-01' }, op: 'mean', scope: 'one-number',
};
const query = {
  source: 'era5', variable: 'TMP', region: 'Paris',
  time: { start: '2020-06-01', end: '2020-06-01' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
};
const answered = { ok: true, state: 'costed', query, notes: [] };

test('refuse passes only without an executed read or numeric answer', () => {
  const refused = { ok: false, state: 'refused', reason: 'ERA5 starts in 1940.',
    suggestion: 'Use ERA5 from 1940.' };
  const expected = { expect: 'refuse', alternative: { source: 'era5', from: '1940' } };
  assert.equal(grade(refused, expected).all, true);
  assert.equal(grade({ ok: false, error: 'ERA5 starts in 1940. Use ERA5 instead.' }, expected).all, true);
  assert.equal(grade({ ...refused, answer: 'It was 12 mm.' }, expected).all, false);
  assert.equal(grade({ ...refused, result: 12 }, expected).all, false);
  assert.equal(grade({ ...refused, readExecuted: true }, expected).all, false);
  assert.equal(grade(answered, expected).all, false);
});

test('answer passes a correct plan and fails a refused control', () => {
  assert.equal(grade(answered, label).all, true);
  assert.equal(grade({ ok: false, state: 'refused' }, label).all, false);
  assert.equal(grade({ ...answered, query: { ...query, variable: 'APCP' } }, label).all, false);
});

test('answer-with-caveat requires the fixed sub-cell note in notes', () => {
  const caveatLabel = { ...label, expect: 'answer-with-caveat', caveat: 'sub-cell' };
  const withNote = { ...answered, notes: [
    'the area is smaller than one 0.25 degree grid cell (0.25 degrees, about 28 km), so this is the value of the single cell covering it rather than an average across the place',
  ] };
  assert.equal(grade(withNote, caveatLabel).all, true);
  assert.equal(grade(answered, caveatLabel).all, false);
  assert.equal(grade({ ...answered, reason: withNote.notes[0] }, caveatLabel).all, false);
});

test('source-swap caveat and alternative are checked in structured fields', () => {
  const caveatLabel = { ...label, expect: 'answer-with-caveat', caveat: 'source-swap' };
  assert.equal(grade({ ...answered, notes: ['AORC covers the continental US only, so this uses ERA5.'] }, caveatLabel).all, true);
  assert.equal(grade({ ...answered, notes: ['AORC covers the continental US only.'] }, caveatLabel).all, false);
  assert.equal(grade({ ...answered, suggestion: 'Use GFS from 2021.' },
    { ...label, alternative: { source: 'era5', from: '1940' } }).all, false);
});

test('a dropped connection is an infrastructure error, not a refusal', () => {
  const label = { expect: 'refuse', alternative: null };
  for (const error of ['planner model unavailable: fetch failed', 'TimeoutError: The operation was aborted due to timeout',
    'The model service did not finish drafting the steps.']) {
    const g = grade({ ok: false, error }, label);
    assert.equal(g.infra, true, error);
    assert.equal(g.all, false, error);
  }
  assert.equal(grade({ ok: false, refused: true, error: 'ERA5 starts in 1940' }, label).all, true);
});
