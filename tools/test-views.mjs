#!/usr/bin/env node
// tools/test-views.mjs - how an answer may be shown: the kind of result a query
// will produce, and the filter between what the model asked for and the menu.
//
// Pure functions, no I/O. The query shapes are the ones lib/planner.mjs's
// verify() builds (see tools/test-planner.mjs).

import { resultKind, chooseViews, resolveViews, askViews, VIEWS, DEFAULT_TOP } from '../lib/views.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
const same = (a, b, msg) =>
  assert(JSON.stringify(a) === JSON.stringify(b),
    `${msg ?? 'mismatch'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);

const WHOLE = ['time', 'lat', 'lon'];
const TEXAS = { reduce: { op: 'trend', over: ['time'] } };
const CHICAGO = { reduce: { op: 'mean', over: WHOLE } };
const MONTHLY = { reduce: { op: 'mean', over: WHOLE },
  windows: [{ label: 'Jan 2020' }, { label: 'Feb 2020' }] };
const STAGED = { reduce: { op: 'percentile', q: 95, over: WHOLE },
  stages: [{ kind: 'resample', every: 'day', op: 'max' },
    { kind: 'group', by: 'monthday', op: 'percentile', q: 95 }] };

console.log('views tests\n');
console.log('[the kind of a result]');

test('one whole-area figure over one window is a number', () => {
  assert(resultKind(CHICAGO) === 'number', resultKind(CHICAGO));
});
test('a per-cell question is a grid', () => {
  assert(resultKind(TEXAS) === 'grid', resultKind(TEXAS));
});
test('several windows are a series', () => {
  assert(resultKind(MONTHLY) === 'series', resultKind(MONTHLY));
});
test('a stage list ending in a group is a calendar curve', () => {
  assert(resultKind(STAGED) === 'curve', resultKind(STAGED));
});
test('a form climatology (legacy resample + group) is a curve', () => {
  assert(resultKind({ reduce: { op: 'mean', over: WHOLE },
    resample: { every: 'day', op: 'max' }, group: { by: 'monthday', op: 'mean' } }) === 'curve');
});
test('a resample with no group, reduced over the window, is one number', () => {
  assert(resultKind({ reduce: { op: 'mean', over: WHOLE },
    resample: { every: 'day', op: 'max' } }) === 'number');
  assert(resultKind({ reduce: { op: 'mean', over: WHOLE },
    stages: [{ kind: 'resample', every: 'day', op: 'max' }] }) === 'number');
});
test('several windows win over a group: still a series', () => {
  assert(resultKind({ ...STAGED, windows: [{ label: 'a' }, { label: 'b' }] }) === 'series');
});
test('one window and an empty stage list is still a number', () => {
  assert(resultKind({ ...CHICAGO, windows: [{ label: 'x' }], stages: [] }) === 'number');
});
test('a per-cell query keeps its cells even if stages were asked of it', () => {
  /* The live shape of "where did it warm most": the model drafted stages, and
     the runner refuses them per-cell, but the view it asked for is a map's. */
  assert(resultKind({ ...STAGED, reduce: { op: 'max', over: ['time'] } }) === 'grid');
  assert(resultKind({ ...MONTHLY, reduce: { op: 'mean', over: ['time'] } }) === 'grid');
});
test('a query with nothing to go on is a grid, as the page treats it today', () => {
  assert(resultKind({}) === 'grid' && resultKind(null) === 'grid');
});

console.log('\n[defaults: the look the page has today]');


test('number defaults to number', () => {
  same(chooseViews('number', null), [{ kind: 'number' }]);
});
test('a series defaults to line then table, or bars then table on a zero baseline', () => {
  same(chooseViews('series', null, { zeroBaseline: false }),
    [{ kind: 'line', plain: true }, { kind: 'table' }]);
  same(chooseViews('series', null, { zeroBaseline: true }),
    [{ kind: 'bars' }, { kind: 'table' }]);
  same(chooseViews('series', undefined), [{ kind: 'line', auto: true }, { kind: 'table' }],
    'an unknown baseline is left for the response to settle');
});
test('a grid defaults to summary then map', () => {
  same(chooseViews('grid', null), [{ kind: 'summary' }, { kind: 'map' }]);
});
test('an empty, garbage or non-array draft gives the default', () => {
  for (const bad of [[], {}, 'map', 7, [null, 3, 'x', {}, { kind: 42 }]])
    same(chooseViews('grid', bad), [{ kind: 'summary' }, { kind: 'map' }],
      JSON.stringify(bad));
});
test('an unknown kind gives nothing to draw rather than guessing', () => {
  same(chooseViews('cube', [{ kind: 'map' }]), []);
});

console.log('\n[the filter]');

test('a view off the menu is dropped, the rest kept', () => {
  same(chooseViews('grid', [{ kind: 'heatmap' }, { kind: 'ranking' }]),
    [{ kind: 'ranking', order: 'high', top: DEFAULT_TOP }]);
});
test('a view from another kind is dropped', () => {
  same(chooseViews('grid', [{ kind: 'line' }, { kind: 'map' }]), [{ kind: 'map' }]);
  same(chooseViews('series', [{ kind: 'map' }, { kind: 'bars' }]), [{ kind: 'bars' }]);
});
test('if only off-kind views were asked, the default stands', () => {
  same(chooseViews('number', [{ kind: 'map' }, { kind: 'line' }]), [{ kind: 'number' }]);
});
test('duplicates are dropped, first one wins', () => {
  same(chooseViews('grid', [{ kind: 'map' }, { kind: 'ranking', top: 3 },
    { kind: 'map' }, { kind: 'ranking', top: 9 }]),
    [{ kind: 'map' }, { kind: 'ranking', order: 'high', top: 3 }]);
});
test('the model\'s order is preserved', () => {
  same(chooseViews('grid', [{ kind: 'ranking' }, { kind: 'map' }, { kind: 'summary' }])
    .map((v) => v.kind), ['ranking', 'map', 'summary']);
  same(chooseViews('series', [{ kind: 'table' }, { kind: 'line' }]).map((v) => v.kind),
    ['table', 'line']);
});
test('fit survives only on a line, and only as true', () => {
  same(chooseViews('series', [{ kind: 'line', fit: true }]), [{ kind: 'line', fit: true }]);
  same(chooseViews('series', [{ kind: 'line', fit: 'yes' }]), [{ kind: 'line' }]);
  same(chooseViews('series', [{ kind: 'bars', fit: true }]), [{ kind: 'bars' }]);
});
test('ranking order is high or low, default high', () => {
  same(chooseViews('grid', [{ kind: 'ranking', order: 'low' }]),
    [{ kind: 'ranking', order: 'low', top: DEFAULT_TOP }]);
  same(chooseViews('grid', [{ kind: 'ranking', order: 'sideways' }]),
    [{ kind: 'ranking', order: 'high', top: DEFAULT_TOP }]);
});
test('top is clamped to 1..25 and rounded; garbage becomes the default', () => {
  const top = (t) => chooseViews('grid', [{ kind: 'ranking', top: t }])[0].top;
  assert(top(100) === 25, top(100));
  assert(top(0) === 1 && top(-4) === 1, `${top(0)} ${top(-4)}`);
  assert(top(7.6) === 8, top(7.6));
  assert(top('5') === 5, top('5'));
  assert(top('lots') === DEFAULT_TOP && top(NaN) === DEFAULT_TOP && top(undefined) === DEFAULT_TOP);
});
test('options foreign to a view are not carried', () => {
  same(chooseViews('grid', [{ kind: 'map', top: 3, order: 'low', fit: true }]),
    [{ kind: 'map' }]);
});
test('a bare string names a view too', () => {
  same(chooseViews('grid', ['ranking', 'map']).map((v) => v.kind), ['ranking', 'map']);
});
test('a draft cannot claim the plain default look for itself', () => {
  same(chooseViews('series', [{ kind: 'line', plain: true }]), [{ kind: 'line' }]);
});
test('a chosen line is not an unsettled default', () => {
  const chosen = chooseViews('series', [{ kind: 'line' }]);
  same(chosen, [{ kind: 'line' }], 'a chosen line carries no auto mark');
});

console.log('\n[settling the views on a response]');

test('an unchosen series default becomes bars on a zero baseline, line otherwise', () => {
  const q = { ...MONTHLY, views: chooseViews('series', null) };
  same(resolveViews(q, { zeroBaseline: true }), [{ kind: 'bars' }, { kind: 'table' }]);
  same(resolveViews(q, { zeroBaseline: false }), [{ kind: 'line', plain: true }, { kind: 'table' }]);
});
test('a chosen line stays a line even where the default would be bars', () => {
  const q = { ...MONTHLY, views: chooseViews('series', [{ kind: 'line', fit: true }]) };
  same(resolveViews(q, { zeroBaseline: true }), [{ kind: 'line', fit: true }]);
});
test('a query with no views (the form) gets the default for its kind', () => {
  same(resolveViews(TEXAS), [{ kind: 'summary' }, { kind: 'map' }]);
  same(resolveViews(CHICAGO), [{ kind: 'number' }]);
});
test('a posted query is filtered again: off-kind views never reach the response', () => {
  same(resolveViews({ ...CHICAGO, views: [{ kind: 'map' }] }), [{ kind: 'number' }]);
  same(resolveViews({ ...TEXAS, views: 'ranking' }), [{ kind: 'summary' }, { kind: 'map' }]);
});

console.log('\n[a curve]');

test('a curve offers line and table, no bars and no fit', () => {
  same(VIEWS.curve, ['line', 'table']);
  same(chooseViews('curve', [{ kind: 'bars' }, { kind: 'table' }]), [{ kind: 'table' }]);
  same(chooseViews('curve', [{ kind: 'line', fit: true }, { kind: 'table' }]),
    [{ kind: 'line' }, { kind: 'table' }]);
});
test('a curve defaults to line then table', () => {
  same(chooseViews('curve', null), [{ kind: 'line' }, { kind: 'table' }]);
  same(chooseViews('curve', [{ kind: 'map' }]), [{ kind: 'line' }, { kind: 'table' }]);
});
test('a curve query resolves to its own views, whatever was posted', () => {
  same(resolveViews(STAGED), [{ kind: 'line' }, { kind: 'table' }]);
  same(resolveViews({ ...STAGED, views: [{ kind: 'table' }, { kind: 'line', fit: true }] }),
    [{ kind: 'table' }, { kind: 'line' }]);
  same(resolveViews({ ...STAGED, views: [{ kind: 'bars' }] }), [{ kind: 'line' }, { kind: 'table' }]);
});

console.log('\n[the menu]');

test('the menu is what the plan says', () => {
  same(VIEWS.number, ['number']);
  same(VIEWS.series, ['line', 'bars', 'table']);
  same(VIEWS.grid, ['map', 'ranking', 'summary']);
});
test('the input is not mutated', () => {
  const draft = [{ kind: 'ranking', top: 99 }];
  const copy = JSON.stringify(draft);
  chooseViews('grid', draft);
  assert(JSON.stringify(draft) === copy);
});

test('one chart of a series at a time: the first of line and bars wins', () => {
  same(chooseViews('series', [{ kind: 'line', fit: true }, { kind: 'bars' }, { kind: 'table' }]),
    [{ kind: 'line', fit: true }, { kind: 'table' }]);
  same(chooseViews('series', [{ kind: 'bars' }, { kind: 'line' }]), [{ kind: 'bars' }]);
});

console.log('\n[the views call, separate from the planner]');

/* Awaited, unlike test(): a synchronous helper counts a rejected promise as a
   pass, which once let nine failing async tests through this repo. */
async function atest(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
const stub = (reply, seen = {}) => async (prompt, opts) => {
  seen.calls = (seen.calls ?? 0) + 1; seen.prompt = prompt; seen.opts = opts;
  if (reply instanceof Error) throw reply;
  return reply;
};
const Q = 'Where did summer temperature in Texas warm most since 2000?';

await atest('the view prompt names its chart menu without NaN', async () => {
  const seen = {};
  await askViews('Map the rain', TEXAS, { inferImpl: stub({ views: [] }, seen) });
  assert(typeof seen.prompt === 'string' && seen.prompt.length > 0,
    'the view model was not asked');
  assert(seen.prompt.includes('It can be shown as:'), seen.prompt);
  assert(!seen.prompt.includes('NaN'), seen.prompt);
});

await atest('a grid question gets the views the model chose, in order', async () => {
  const seen = {};
  const v = await askViews(Q, TEXAS, { inferImpl: stub({ views: [{ kind: 'map' }, { kind: 'ranking', order: 'high' }] }, seen) });
  same(v, [{ kind: 'map' }, { kind: 'ranking', order: 'high', top: DEFAULT_TOP }]);
  assert(seen.calls === 1, 'one call');
});
await atest('the prompt offers only what this answer can be drawn as', async () => {
  const seen = {};
  await askViews(Q, TEXAS, { inferImpl: stub({ views: [] }, seen) });
  assert(/\bmap\b/.test(seen.prompt) && /\branking\b/.test(seen.prompt), 'grid views are offered');
  assert(!/\bbars\b|\bline\b/.test(seen.prompt), `series views must not be offered to a grid: ${seen.prompt}`);
  assert(seen.prompt.includes(Q), 'the question is in the prompt');
});
await atest('one number has nothing to choose, so no call is made', async () => {
  const seen = {};
  same(await askViews('Average temperature in Chicago in July 2020', CHICAGO, { inferImpl: stub({ views: [{ kind: 'map' }] }, seen) }),
    [{ kind: 'number' }]);
  assert(!seen.calls, 'the model was asked about a one-number answer');
});
await atest('an off-menu reply is filtered; nothing valid falls back to the default', async () => {
  same(await askViews(Q, TEXAS, { inferImpl: stub({ views: [{ kind: 'bars' }, { kind: 'pie' }] }) }),
    [{ kind: 'summary' }, { kind: 'map' }]);
  same(await askViews(Q, TEXAS, { inferImpl: stub({ nonsense: true }) }), [{ kind: 'summary' }, { kind: 'map' }]);
});
await atest('a failed or slow call costs nothing but the default', async () => {
  same(await askViews(Q, TEXAS, { inferImpl: stub(new Error('lab down')) }), [{ kind: 'summary' }, { kind: 'map' }]);
  const seen = {};
  await askViews(Q, TEXAS, { inferImpl: stub({ views: [] }, seen) });
  assert(seen.opts && Number.isFinite(seen.opts.timeoutMs) && seen.opts.timeoutMs <= 30000,
    `the call must be bounded, got ${seen.opts?.timeoutMs}`);
});
await atest('a curve is described as a value for each date of the calendar year, without fit or bars', async () => {
  const seen = {};
  const v = await askViews('95th percentile of daily maximum in Paris for each day of the year', STAGED,
    { inferImpl: stub({ views: [{ kind: 'table' }, { kind: 'bars' }, { kind: 'line', fit: true }] }, seen) });
  assert(/a value for each date \(or month\) of the calendar year/.test(seen.prompt), seen.prompt);
  assert(!/\bbars\b|fit/.test(seen.prompt), `bars and fit must not be offered: ${seen.prompt}`);
  same(v, [{ kind: 'table' }, { kind: 'line' }]);
});
await atest('a series left unchosen stays unsettled, for the response to settle', async () => {
  const v = await askViews('Monthly mean wind speed over Kansas in 2019', MONTHLY, { inferImpl: stub({ views: [] }) });
  same(v, [{ kind: 'line', auto: true }, { kind: 'table' }]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
