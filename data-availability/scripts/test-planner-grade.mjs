import assert from 'node:assert/strict';
import { grade } from './planner-grade.mjs';
import { readFileSync } from 'node:fs';

const questions = JSON.parse(readFileSync(new URL('./planner-questions.json', import.meta.url))).questions;
const simple = questions.find((q) => q.id === 'S1');
const complex = questions.find((q) => q.id === 'C1');
const query = {
  source: 'era5', variable: 'TMP', region: 'Greater Paris',
  time: { start: '2015-07-01T00:00:00Z', end: '2015-07-31T23:59:59Z' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
};
const draft = { source: 'era5', variable: 'TMP', region: 'Paris', op: 'mean', over: 'whole-area' };
const stages = [
  { kind: 'resample', every: 'day', op: 'max' },
  { kind: 'group', by: 'monthday', op: 'percentile', q: 95 },
];
const complexQuery = {
  ...query, time: { start: '2010-01-01', end: '2020-12-31' },
  reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] }, stages,
};
const complexDraft = { ...draft, op: 'percentile', q: 95, stages };

assert.deepEqual(grade(query, draft, simple), {
  final: { source: true, variable: true, place: true, time: true, scope: true, stat: true, stages: true, all: true },
  draft: { source: true, variable: true, place: true, scope: true, stat: true, stages: true, all: true },
});
assert.deepEqual(grade(complexQuery, complexDraft, complex), {
  final: { source: true, variable: true, place: true, time: true, scope: true, stages: true, all: true },
  draft: { source: true, variable: true, place: true, scope: true, stages: true, all: true },
});
assert.equal(grade({ ...query, source: 'aorc' }, draft, simple).final.source, false);
assert.equal(grade({ ...query, reduce: { op: 'mean', over: ['time'] } }, draft, simple).final.scope, false);
assert.equal(grade({ ...complexQuery, stages: undefined }, complexDraft, complex).final.stages, false);
assert.equal(grade({ ...query, stages }, draft, simple).final.stages, false);
assert.deepEqual(grade(null, undefined, simple), {
  final: { source: false, variable: false, place: false, time: false, scope: false, stat: false, stages: false, all: false },
  draft: { source: false, variable: false, place: false, scope: false, stat: false, stages: false, all: false },
});
assert.equal(grade(query, { ...draft, over: 'per-cell' }, simple).draft.scope, false);
assert.equal(grade(query, { ...draft, stages }, simple).draft.stages, false);
assert.equal(grade({ ...query, time: { start: '2015-07-02', end: '2015-07-31' } }, draft, simple).final.time, false);
assert.equal(grade(complexQuery, { ...complexDraft, stages: [...stages, stages[0]] }, complex).draft.stages, false);

console.log('planner-grade tests passed');

/* A place name is not a place: "London" can resolve to London, Ontario.
   A label with a placeBox is graded on where the plan's box is. */
{
  const s8 = questions.find((q) => q.id === 'S8');
  assert.ok(s8.placeBox && s8.placeCountry, 'S8 says where London is');
  const london = { source: 'era5', variable: 'TMP', time: { start: '2018-01-01', end: '2018-12-31' },
    reduce: { op: 'std', over: ['time', 'lat', 'lon'] } };
  const uk = grade({ ...london, region: 'Greater London, England, United Kingdom',
    bbox: [-0.5103751, 51.2867601, 0.3340155, 51.6918741] }, null, s8);
  const ontario = grade({ ...london, region: 'London, Southwestern Ontario, Ontario, Canada',
    bbox: [-81.3906556, 42.8245667, -81.1070784, 43.0730461] }, null, s8);
  assert.equal(uk.final.place, true, 'Greater London is London');
  assert.equal(ontario.final.place, false, 'London, Ontario is not');
  assert.equal(ontario.final.all, false);
  const draftOntario = grade(null, { source: 'era5', variable: 'TMP', region: 'London',
    bbox: [-81.39, 42.82, -81.1, 43.07], op: 'std', over: 'whole-area' }, s8);
  assert.equal(draftOntario.draft.place, false, 'a draft box in Ontario is not London either');
  /* Stored planner records keep the region name but drop the box. */
  const stored = grade({ ...london, region: 'Greater London, England, United Kingdom' }, null, s8);
  assert.equal(stored.final.place, true, 'a stored Greater London record still grades as London');
  const storedOntario = grade({ ...london, region: 'London, Southwestern Ontario, Ontario, Canada' }, null, s8);
  assert.equal(storedOntario.final.place, false, 'a stored Ontario record does not');
}
console.log('placeBox cases passed');
