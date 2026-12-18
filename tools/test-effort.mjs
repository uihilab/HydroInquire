#!/usr/bin/env node
// tools/test-effort.mjs - effort modes: accumulator merging, window tiling,
// and the cross-check.
//
// Offline and deterministic by default. The claim these tests exist to defend
// is that a segmented answer equals an unsegmented one exactly -- which is why
// the merge tests below compare against a single fold over the concatenated
// values rather than against a pinned constant. A pinned constant would still
// pass if both paths drifted together.

import '../lib/env.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeAcc, fold, finish, mergeAcc, RETAINED_MERGE_FACTOR } from '../lib/fold.mjs';
import { memoryCapBytes } from '../lib/limits.mjs';
import { reduceWithStore } from '../lib/reduce.mjs';
import { EFFORT, EFFORTS, DEFAULT_EFFORT, profileFor } from '../lib/effort.mjs';
import { plan } from '../lib/planner.mjs';
import { planSegments, runSegments } from '../lib/stitch.mjs';
import { SOURCE_FAMILIES, coverageEnd, seriesLengthFor } from '../lib/source-templates.mjs';
import { crosscheck, AGREE_TOLERANCE, explainDisagreement } from '../lib/crosscheck.mjs';
import { critique } from '../lib/critic.mjs';
import { FAST_MODEL, STRONG_MODEL } from '../lib/infer.mjs';

process.env.HYDROINQUIRE_CACHE_DIR = mkdtempSync(join(tmpdir(), 'hydroinquire-effort-'));

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

const close = (a, b, what) =>
  assert(Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b)),
    `${what}: got ${a}, expected ${b}`);

console.log('effort modes\n');

console.log('[merging accumulators]');

/* Fold a flat list into a fresh accumulator over n cells, round-robin by cell.
   Used to build both halves of a merge and the unsegmented reference. */
function foldAll(op, n, values) {
  const acc = makeAcc(op, n);
  values.forEach((v, i) => fold(acc, i % n, v));
  return acc;
}

const OPS = ['mean', 'min', 'max', 'sum', 'count', 'std', 'percentile'];
const LEFT = [1, 5, 3, 9, 2, 7];
const RIGHT = [4, 8, 6, 0, 11, 3];

for (const op of OPS) {
  await test(`${op}: a merge of two segments equals one unsegmented fold`, () => {
    const n = 2;
    const merged = mergeAcc(foldAll(op, n, LEFT), foldAll(op, n, RIGHT));
    const whole = foldAll(op, n, [...LEFT, ...RIGHT]);
    const a = finish(merged, 95), b = finish(whole, 95);
    for (let i = 0; i < n; i++) close(a[i], b[i], `${op} cell ${i}`);
  });
}

await test('a merge of two different ops is a bug, not a degraded answer', () => {
  let threw = null;
  try { mergeAcc(makeAcc('mean', 2), makeAcc('sum', 2)); } catch (e) { threw = e; }
  assert(threw, 'expected a throw');
  assert(/op/.test(threw.message), `message should name the op: ${threw.message}`);
});

await test('a merge of two different cell counts is a bug', () => {
  let threw = null;
  try { mergeAcc(makeAcc('mean', 2), makeAcc('mean', 3)); } catch (e) { threw = e; }
  assert(threw, 'expected a throw');
});

await test('a merged percentile meets the same ceiling an unsegmented one would', () => {
  /* Neither half reaches the ceiling; their union passes it. Derived from the
     cap rather than written down, so this still tests the union rule after the
     cap moves -- it was a hardcoded count, and a hardcoded count beside a cap
     in another unit is the exact pair of numbers this ceiling stopped being.

     Building that many real values would allocate gigabytes, so the counters
     are set directly: mergeAcc must decide from the lengths it is about to
     join, before anything is concatenated. */
  const overCap = Math.ceil(memoryCapBytes() / (8 * RETAINED_MERGE_FACTOR)) + 2;
  const a = makeAcc('percentile', 1), b = makeAcc('percentile', 1);
  a.kept[0] = { length: Math.ceil(overCap / 2) };
  b.kept[0] = { length: Math.ceil(overCap / 2) };
  let threw = null;
  try { mergeAcc(a, b); } catch (e) { threw = e; }
  assert(threw, 'expected a throw about memory');
  assert(/memory|retain/i.test(threw.message), `message: ${threw.message}`);
});

console.log('\n[readers hand back an unfinished accumulator]');

/* A fake Zarr store: three timesteps over a 1x2 grid, no network, no fixtures.
   The reader only ever asks a store for meta, coord and chunk. */
function fakeStore(values) {
  return {
    kind: 'fake',
    async meta() {
      return {
        shape: [values.length, 1, 2], chunks: [values.length, 1, 2],
        dtype: '<f4', dimension_separator: '.', fillValue: null,
        attrs: { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'], units: 'mm' },
      };
    },
    async coord(d) {
      if (d === 'time')
        return { values: values.map((_, i) => i), attrs: { units: 'days since 2020-01-01' } };
      if (d === 'lat') return { values: [30], attrs: {} };
      return { values: [-90, -89], attrs: {} };
    },
    async chunk() {
      const flat = [];
      for (const row of values) flat.push(row[0], row[1]);
      return { values: Float32Array.from(flat), compressedLength: 8 };
    },
  };
}

const RAW_OPTS = {
  variable: 'APCP', bbox: [-91, 29, -88, 31],
  time: { start: '2020-01-01', end: '2020-01-03' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
};

await test('raw returns an unfinished accumulator and skips finish', async () => {
  const store = fakeStore([[1, 2], [3, 4], [5, 6]]);
  const r = await reduceWithStore(store, { ...RAW_OPTS, raw: true });
  assert(r.acc, 'expected an acc');
  assert(r.acc.op === 'mean', `op ${r.acc.op}`);
  assert(r.values === null, 'raw must not pay for finish()');
});

await test('without raw, the reader is byte-for-byte what it was', async () => {
  const store = fakeStore([[1, 2], [3, 4], [5, 6]]);
  const r = await reduceWithStore(store, RAW_OPTS);
  assert(r.acc === undefined, 'acc must not leak into the normal path');
  close(r.values[0], 3.5, 'mean of 1..6');
});

await test('a raw fold finished by the caller equals the normal path', async () => {
  const a = await reduceWithStore(fakeStore([[1, 2], [3, 4], [5, 6]]), { ...RAW_OPTS, raw: true });
  const b = await reduceWithStore(fakeStore([[1, 2], [3, 4], [5, 6]]), RAW_OPTS);
  close(finish(a.acc, undefined)[0], b.values[0], 'raw-then-finish vs finish-inside');
});

console.log('\n[the effort profile]');

await test('normal reproduces the planner behaviour it replaces', () => {
  const p = profileFor('normal');
  /* planner.mjs hardcoded three rounds with the strong model on the last, and
     normal reproduced that exactly while it was a refactor. It no longer does,
     deliberately: drafting is lookup, lookup belongs to the small model, and
     only extra hard may spend the reasoning model on a draft. strongFrom ===
     rounds is how "never escalates" is spelled. */
  assert(p.rounds === 3, `rounds ${p.rounds}`);
  assert(p.strongFrom === 3, `strongFrom ${p.strongFrom}`);
  assert(p.strongFrom >= p.rounds, 'normal must never reach the strong model');
  assert(p.segment === false && p.crosscheck === false, 'normal reads one source');
  assert(p.sourceOverview === false, 'normal does not show the sources it ruled out');
});

await test('extra hard spends more model and more archives', () => {
  const p = profileFor('extra-hard');
  assert(p.rounds > EFFORT.normal.rounds, 'more rounds than normal');
  assert(p.strongFrom === 0, 'the strong model from the first draft');
  /* 0 means "no deadline", which is the longest deadline there is -- so the
     comparison is on patience, not on the raw number. Extra hard may never be
     LESS patient than normal. */
  const patience = (ms) => (ms === 0 ? Infinity : ms);
  assert(patience(p.inferTimeoutMs) >= patience(EFFORT.normal.inferTimeoutMs),
    `extra hard must not be less patient than normal: ${p.inferTimeoutMs} vs ${EFFORT.normal.inferTimeoutMs}`);
  assert(p.segment === true && p.crosscheck === true, 'tiles and verifies');
  assert(p.sourceOverview === true, 'extra hard shows the sources it ruled out');
});

await test('an unknown effort falls back rather than throwing', () => {
  /* This string arrives from an HTTP body. A bad one is a bad request, not a
     500, and the safest reading of a name we do not know is the cheap mode --
     the alternative is spending five strong-model rounds on a typo. */
  assert(profileFor('turbo').name === DEFAULT_EFFORT, 'unknown -> default');
  assert(profileFor(undefined).name === DEFAULT_EFFORT, 'absent -> default');
  assert(profileFor(null).name === DEFAULT_EFFORT, 'null -> default');
  /* Four since the guided route landed: normal, scientist, scientist-guided,
     extra-hard. The count is pinned so that adding a mode stays a deliberate
     act -- a new effort changes what the UI offers and what a typo falls back
     to, and neither should happen as a side effect. */
  assert(EFFORTS.length === 4, `four modes, got ${EFFORTS.length}`);
});

console.log('\n[effort drives the planner]');

/* The planner is exercised against a stub inference service rather than the
   lab's, so the assertions are about which model was asked and how often --
   which is the whole of what effort changes at this stage. The real service
   also answers 403 from outside the lab, so a test that needed it would be
   testing the network. */
/* Which prompt this is, by how it OPENS rather than by a word anywhere in it.
   The loose `/reviewer|expected_statistic/` test used to be enough, and stopped
   being: the planner's retry now quotes the rejected draft back, and in the
   disputing stub below that draft IS the critic's own object -- so the retry
   prompt contained "expected_statistic" and every round after the first was
   handed a review where it expected a draft. Both prompts have fixed first
   lines (planner.mjs:351, critic.mjs:75); those cannot collide with content. */
const isCriticPrompt = (p) => p.startsWith("Read a person's question");

function stubInfer() {
  const calls = [];
  /* Which call indexes were the critic, so a test can assert on drafts alone.
     The critic is SUPPOSED to use the reasoning model; a draft is not. */
  const criticAt = [];
  return {
    calls, criticAt,
    async fn(prompt, { model } = {}) {
      calls.push(model);
      if (isCriticPrompt(prompt)) {
        criticAt.push(calls.length - 1);
        return { expected_statistic: 'mean', expected_scope: 'one-number', reason: 'stub' };
      }
      return {
        source: 'aorc', variable: 'APCP', region: 'Louisiana',
        bbox: [-94, 28.9, -88.8, 33], start: '2020-01-01', end: '2020-01-31',
        op: 'mean', over: 'whole-area', units_out: 'mm',
      };
    },
  };
}

const QUESTION = 'average rain over Louisiana in January 2020';

await test('normal asks the lookup model, and only the lookup model', async () => {
  const stub = stubInfer();
  await plan(QUESTION, { effort: 'normal', inferImpl: stub.fn });
  assert(stub.calls[0] === FAST_MODEL, `first call used ${stub.calls[0]}`);
  /* The critic is a separate, deliberate use of the strong model. What must
     never appear is the strong model DRAFTING. */
  const drafts = stub.calls.filter((m, i) => !stub.criticAt.includes(i));
  assert(drafts.every((m) => m === FAST_MODEL),
    `a draft used the reasoning model: ${drafts.join(', ')}`);
});

await test('extra hard asks the strong model from the first draft', async () => {
  const stub = stubInfer();
  await plan(QUESTION, { effort: 'extra-hard', inferImpl: stub.fn });
  assert(stub.calls[0] === STRONG_MODEL, `first call used ${stub.calls[0]}`);
});

await test('plan reports the effort it ran at, defaulting to normal', async () => {
  const stub = stubInfer();
  const p = await plan(QUESTION, { inferImpl: stub.fn });
  assert(p.effort === 'normal', `effort ${p.effort}`);
});

await test('an unresolvable relative date fails before any model call', async () => {
  /* "last summer" is fixed from the question -- retrying the model up to
     effort.rounds times cannot change what preParse already could not
     resolve. Extra hard would have paid for 5 slow-model rounds to reach
     the same refusal verify() already gives on round one. */
  const stub = stubInfer();
  const p = await plan('average rain over Louisiana last summer', {
    effort: 'extra-hard', inferImpl: stub.fn,
  });
  assert(p.ok === false, 'a genuinely vague date must still be refused');
  assert(/last summer/.test(p.error), `error should name the phrase: ${p.error}`);
  assert(stub.calls.length === 0, `expected no model calls, got ${stub.calls.length}`);
});

/* A stub whose reviewer always objects, so the round budget is exhausted with
   the critic still dissenting -- the case the two modes handle differently. */
function disputingInfer() {
  return async (prompt) => {
    if (isCriticPrompt(prompt))
      /* The plan below computes a mean; the reviewer insists on a max. */
      return { expected_statistic: 'max', expected_scope: 'one-number', reason: 'stub dissent' };
    return {
      source: 'aorc', variable: 'APCP', region: 'Louisiana',
      bbox: [-94, 28.9, -88.8, 33], start: '2020-01-01', end: '2020-01-31',
      op: 'mean', over: 'whole-area', units_out: 'mm',
    };
  };
}

await test('normal returns a disputed plan, flagged', async () => {
  const p = await plan(QUESTION, { effort: 'normal', inferImpl: disputingInfer() });
  assert(p.ok === true, 'normal still answers');
  assert(p.disputed === true, 'and says the reviewer objected');
});

await test('extra hard refuses a plan the reviewer still disputes', async () => {
  /* At extra effort the person has explicitly paid for certainty. Handing them
     a plan the reviewer rejected would sell them the wrong thing. */
  const p = await plan(QUESTION, { effort: 'extra-hard', inferImpl: disputingInfer() });
  assert(p.ok === false, 'extra hard refuses rather than warning');
  assert(p.disputed === true, 'and says why');
  assert(/reviewer/i.test(p.error), `error should name the reviewer: ${p.error}`);
});

console.log("\n[the critic's own prose is not load-bearing]");

await test('a reply with no reason is still a real review, not a discarded one', async () => {
  /* qwen3:32b returned both enums correctly and omitted the free-text reason
     on three runs out of three, and reason used to be required -- so a
     complete, correct review was thrown away every time and every plan
     silently reported itself unreviewed. */
  const dataset = { variables: [{ name: 'APCP', long_name: 'precipitation', units: 'mm' }] };
  const query = {
    variable: 'APCP', region: 'Louisiana',
    time: { start: '2020-01-01', end: '2020-01-31' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const r = await critique('average rain over Louisiana in January 2020', query, dataset, {
    inferImpl: async () => ({ expected_statistic: 'mean', expected_scope: 'one-number' }),
  });
  assert(r.available === true, `expected a real review, got: ${JSON.stringify(r)}`);
  assert(r.verdict === 'ok', `expected ok, got ${r.verdict}`);
});

console.log('\n[the reviewer says how the year should be grouped, when it can]');

/* Paris 1991-2020 (2026-10-30): "plot how the threshold changes throughout the
   year" was planned per month, twelve values, where the question wants one per
   calendar date. The reviewer checked statistic, scope and quantity, so it had
   no way to object. The reviewer model states the grouping it reads; code
   compares, as for the other fields. Optional, so a model that leaves it out
   is not penalised. */
const parisSet = { variables: [{ name: 'TMP', long_name: 'temperature', units: 'K' }] };
const parisPlan = (by) => ({ variable: 'TMP', region: 'Paris',
  time: { start: '1991-01-01', end: '2020-12-31' },
  reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
  resample: { every: 'day', op: 'max' },
  ...(by ? { group: { by, op: 'percentile', q: 95 },
    stages: [{ kind: 'resample', every: 'day', op: 'max' }, { kind: 'group', by, op: 'percentile', q: 95 }] } : {}) });
const parisQ = 'the 95th percentile of daily maximum temperature in Paris 1991-2020, and how it changes throughout the year';
const reviewer = (grouping) => async (prompt) => ({ expected_statistic: 'percentile',
  expected_scope: 'one-number', ...(grouping ? { expected_grouping: grouping } : {}) });

await test('the reviewer is asked how the year is grouped', async () => {
  let asked = '';
  await critique(parisQ, parisPlan('month'), parisSet, {
    inferImpl: async (prompt) => { asked = prompt; return reviewer(null)(prompt); } });
  assert(/expected_grouping/.test(asked) && /monthday/.test(asked) && /month/.test(asked),
    'the prompt must offer the grouping field');
});

await test('a plan grouped per month is sent back when the reviewer reads per date', async () => {
  const r = await critique(parisQ, parisPlan('month'), parisSet, { inferImpl: reviewer('monthday') });
  assert(r.verdict === 'revise' && r.wrong_field === 'grouping', JSON.stringify(r));
  assert(/each calendar date/.test(r.reason) && /each month/.test(r.reason), r.reason);
});

await test('a matching grouping, or none stated, passes', async () => {
  for (const [by, said] of [['monthday', 'monthday'], ['month', 'month'], [null, 'none'],
    ['month', null], [null, null]]) {
    const r = await critique(parisQ, parisPlan(by), parisSet, { inferImpl: reviewer(said) });
    assert(r.verdict === 'ok', `${by} vs ${said}: ${JSON.stringify(r)}`);
  }
});

await test('a cycle read where the plan gives one number is sent back too', async () => {
  const r = await critique(parisQ, parisPlan(null), parisSet, { inferImpl: reviewer('monthday') });
  assert(r.verdict === 'revise' && r.wrong_field === 'grouping', JSON.stringify(r));
});

await test('a malformed reply and an unreachable service are told apart', async () => {
  const dataset = { variables: [{ name: 'APCP', long_name: 'precipitation', units: 'mm' }] };
  const query = {
    variable: 'APCP', region: 'Louisiana',
    time: { start: '2020-01-01', end: '2020-01-31' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const malformed = await critique('x', query, dataset, {
    inferImpl: async () => { throw Object.assign(new Error('no JSON object in: nope'), { validation: undefined }); },
  });
  assert(malformed.available === false && malformed.unavailableBecause === 'malformed',
    JSON.stringify(malformed));

  const unreachable = await critique('x', query, dataset, {
    inferImpl: async () => { throw new Error('fetch failed'); },
  });
  assert(unreachable.available === false && unreachable.unavailableBecause === 'unreachable',
    JSON.stringify(unreachable));
});

console.log('\n[source overview and override]');

await test('extra hard attaches a source overview to a successful plan', async () => {
  const stub = stubInfer();
  const p = await plan(QUESTION, { effort: 'extra-hard', inferImpl: stub.fn });
  assert(p.ok === true, p.error);
  assert(Array.isArray(p.sourceOverview), 'expected a sourceOverview array');
  const served = p.sourceOverview.find((o) => o.id === p.query.source);
  assert(served && served.selected === true, 'the served source must be marked selected');
});

await test('normal effort does not attach a source overview', async () => {
  const stub = stubInfer();
  const p = await plan(QUESTION, { effort: 'normal', inferImpl: stub.fn });
  assert(p.ok === true, p.error);
  assert(p.sourceOverview === undefined, 'normal effort must not carry the overview');
});

await test('a caller-supplied source overrides the model pick', async () => {
  const stub = stubInfer(); // proposes aorc naturally
  const p = await plan(QUESTION, { effort: 'normal', inferImpl: stub.fn, source: 'era5' });
  assert(p.ok === true, p.error);
  assert(p.query.source === 'era5', `expected the forced source, got ${p.query.source}`);
});

await test('a pinned source is what discovery and segmenting actually use, not just the label', async () => {
  /* query.source naming era5 used to mean nothing downstream: candidatesFor
     ranks by resolution and ignored it, so discover() (and, separately,
     planSegments in server.mjs) read whichever candidate ranked first --
     usually aorc, finer-grained than era5. A pin choosing era5 must survive
     into query.candidates, or "use this source" only ever labels the query. */
  const stub = stubInfer(); // proposes aorc naturally
  const p = await plan(QUESTION, { effort: 'normal', inferImpl: stub.fn, source: 'era5' });
  assert(p.ok === true, p.error);
  assert(p.query.candidates.length === 1,
    `expected exactly the pinned family, got ${JSON.stringify(p.query.candidates.map((c) => c.family))}`);
  assert(p.query.candidates[0].family === 'era5', `expected era5, got ${p.query.candidates[0].family}`);
  assert(p.pinnedSource === 'era5', `expected pinnedSource to be set, got ${p.pinnedSource}`);
});

await test('an unpinned plan still ranks candidates across every eligible family', async () => {
  /* The fix must not turn the model's own natural pick into a pin too --
     candidates stays the full ranked list unless the caller explicitly
     forced a source. */
  const stub = stubInfer();
  const p = await plan(QUESTION, { effort: 'normal', inferImpl: stub.fn });
  assert(p.ok === true, p.error);
  assert(p.query.candidates.length > 1,
    `expected multiple ranked candidates, got ${p.query.candidates.length}`);
  assert(p.pinnedSource === null, `expected no pin, got ${p.pinnedSource}`);
});

await test('extra hard shows what the model would have picked, next to a forced source', async () => {
  const stub = stubInfer(); // proposes aorc naturally
  const p = await plan(QUESTION, { effort: 'extra-hard', inferImpl: stub.fn, source: 'era5' });
  assert(p.ok === true, p.error);
  assert(p.query.source === 'era5', 'the forced source is what was served');
  assert(p.modelPreferredSource, 'expected a comparison field');
  assert(p.modelPreferredSource.source === 'aorc', `expected aorc, got ${p.modelPreferredSource.source}`);
  assert(p.modelPreferredSource.query && p.modelPreferredSource.query.source === 'aorc',
    'the comparison must include its own resolved query');
});

await test('a forced source that cannot answer the question is refused, not silently swapped', async () => {
  const stub = stubInfer();
  /* GFS starts 2021-02-26; QUESTION asks about January 2020. */
  const p = await plan(QUESTION, { effort: 'normal', inferImpl: stub.fn, source: 'gfs' });
  assert(p.ok === false, 'gfs does not reach January 2020');
  assert(/2021/.test(p.error), `error should explain why: ${p.error}`);
});

await test("askedWindow lets extra hard tile past a single archive's own clamp", async () => {
  /* No existing test took plan()'s output into planSegments() -- every
     planSegments test built its query by hand, already unclamped. This is
     the actual production path: a window wider than any one archive once
     silently narrowed to whichever single family verify() validated
     against, because planSegments was tiling against the already-clamped
     query.time instead of the window as actually asked. */
  const stub = stubInfer(); // always proposes aorc / Louisiana / mean / whole-area
  const p = await plan('average rain over Louisiana since 2010', {
    effort: 'extra-hard', inferImpl: stub.fn,
  });
  assert(p.ok === true, p.error);

  /* Correct for costing aorc alone: aorc has nothing past 2023. */
  assert(p.query.time.end === '2023-12-31',
    `query.time should stay clamped to aorc's own coverage: ${JSON.stringify(p.query.time)}`);
  /* But the window actually asked reaches the real present, not aorc's end. */
  assert(p.askedWindow.start === '2010-01-01', `askedWindow: ${JSON.stringify(p.askedWindow)}`);
  assert(p.askedWindow.end !== '2023-12-31',
    `askedWindow must not be clamped to aorc: ${JSON.stringify(p.askedWindow)}`);

  const segmentPlan = planSegments({ ...p.query, time: p.askedWindow }, { effort: 'extra-hard' });
  assert(segmentPlan.segments.length >= 2,
    `expected tiling past aorc's 2023 cutoff, got: ${JSON.stringify(segmentPlan.segments.map((s) => s.family))}`);
  assert(segmentPlan.segments[0].family === 'aorc', 'aorc should still lead for the years it has');
  assert(segmentPlan.segments.some((s) => s.family !== 'aorc'), 'a second archive must cover 2024 onward');
});

/* The cost card prices query.time and the run reads askedWindow, so the two must
   name the same dates when the question names a day or a month. askedWindow used
   to take the whole calendar years of hints.years and ignore hints.day and
   hints.months: "January 1, 2015" was priced as one day and read as a year. */
await test('askedWindow follows a named day', async () => {
  const stub = stubInfer();
  const p = await plan('total rain over Louisiana on January 1, 2015', {
    effort: 'normal', inferImpl: stub.fn,
  });
  assert(p.ok === true, p.error);
  const day = { start: '2015-01-01', end: '2015-01-01' };
  assert(JSON.stringify(p.askedWindow) === JSON.stringify(day),
    `askedWindow: ${JSON.stringify(p.askedWindow)}`);
  assert(JSON.stringify(p.query.time) === JSON.stringify(day),
    `query.time: ${JSON.stringify(p.query.time)}`);
  const sp = planSegments({ ...p.query, time: p.askedWindow }, { effort: 'normal' });
  for (const s of sp.segments) {
    const w = s.time;
    assert(w.start === '2015-01-01' && w.end === '2015-01-01',
      `segment should cover only 2015-01-01: ${JSON.stringify(s)}`);
  }
});

await test('askedWindow follows a named month', async () => {
  const stub = stubInfer();
  const p = await plan('rain over Louisiana in July 2018', {
    effort: 'normal', inferImpl: stub.fn,
  });
  assert(p.ok === true, p.error);
  const m = { start: '2018-07-01', end: '2018-07-31' };
  assert(JSON.stringify(p.askedWindow) === JSON.stringify(m),
    `askedWindow: ${JSON.stringify(p.askedWindow)}`);
  assert(JSON.stringify(p.askedWindow) === JSON.stringify(p.query.time),
    `askedWindow should equal query.time: ${JSON.stringify(p.query.time)}`);
});

await test('askedWindow stays the whole year for a year question', async () => {
  const stub = stubInfer();
  const p = await plan('rain over Louisiana in 2019', {
    effort: 'normal', inferImpl: stub.fn,
  });
  assert(p.ok === true, p.error);
  assert(p.askedWindow.start === '2019-01-01' && p.askedWindow.end === '2019-12-31',
    `askedWindow: ${JSON.stringify(p.askedWindow)}`);
});

await test('askedWindow follows a month across several years', async () => {
  const stub = stubInfer();
  const p = await plan('rain over Louisiana every July from 2016 to 2020', {
    effort: 'normal', inferImpl: stub.fn,
  });
  assert(p.ok === true, p.error);
  assert(JSON.stringify(p.askedWindow) === JSON.stringify(p.query.time),
    `askedWindow ${JSON.stringify(p.askedWindow)} vs query.time ${JSON.stringify(p.query.time)}`);
  assert(p.askedWindow.start === '2016-07-01' && p.askedWindow.end === '2020-07-31',
    `askedWindow: ${JSON.stringify(p.askedWindow)}`);
  assert(JSON.stringify(p.query.months) === '[7]', `months: ${JSON.stringify(p.query.months)}`);
});

console.log('\n[tiling a window across archives]');

/* Synthetic families, so coverage windows are asserted rather than inherited
   from whatever NOAA is publishing this month. FINE is the better resolution
   and stops early; COARSE is worse and runs on. Deliberately the shape of the
   real AORC/HRRR overlap. */
const FINE = {
  id: 'fine', title: 'Fine 1 km', grid: { nx: 10, ny: 10, itemsize: 4 },
  url: 'https://example.invalid/fine/{YYYY}.zarr', cadenceHours: 1,
  coverage: { bbox: [-130, 20, -60, 55], resolutionDeg: 0.01,
    start: '1990-01-01', end: '2020-12-31' },
  variables: ['APCP'], levels: ['surface'],
};
const COARSE = {
  id: 'coarse', title: 'Coarse 12 km', grid: { nx: 5, ny: 5, itemsize: 4 },
  url: 'https://example.invalid/coarse/{YYYYMMDD}.grib2', cadenceHours: 6,
  coverage: { bbox: [-130, 20, -60, 55], resolutionDeg: 0.1,
    start: '2015-01-01', end: null },
  variables: ['APCP'], levels: ['surface'],
};
const FAMILIES = [FINE, COARSE];

const WIDE = {
  variable: 'APCP', bbox: [-94, 28.9, -88.8, 33],
  time: { start: '1995-01-01', end: '2022-12-31' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
};

await test('extra hard tiles the window and prefers the finer archive', () => {
  const p = planSegments(WIDE, { effort: 'extra-hard', families: FAMILIES });
  assert(p.segments.length === 2, `expected 2 segments, got ${p.segments.length}`);
  assert(p.segments[0].family === 'fine', `first segment ${p.segments[0].family}`);
  assert(p.segments[0].time.start === '1995-01-01', p.segments[0].time.start);
  assert(p.segments[0].time.end === '2020-12-31', p.segments[0].time.end);
  assert(p.segments[1].family === 'coarse', `second segment ${p.segments[1].family}`);
  /* The coarse segment must begin where the fine one ended, not where the
     coarse archive began -- 2015 to 2020 is already covered, and better. */
  assert(p.segments[1].time.start === '2021-01-01', p.segments[1].time.start);
  assert(p.segments[1].time.end === '2022-12-31', p.segments[1].time.end);
  assert(p.gaps.length === 0, `unexpected gaps: ${JSON.stringify(p.gaps)}`);
  assert(p.clamped === null, 'extra hard returns the range as asked');
});

await test('normal clamps to the archive covering the most of the window', () => {
  const p = planSegments(WIDE, { effort: 'normal', families: FAMILIES });
  assert(p.segments.length === 1, `normal reads one source, got ${p.segments.length}`);
  /* Fine covers 1995..2020 of the window, coarse only 2015..2022. Largest
     covered fraction wins -- picking the finest outright would clamp a 28-year
     question to whichever archive happens to be sharpest. */
  assert(p.segments[0].family === 'fine', `chose ${p.segments[0].family}`);
  assert(p.clamped && p.clamped.to === '2020-12-31', JSON.stringify(p.clamped));
  assert(p.notes.some((n) => /2020-12-31/.test(n)),
    `a clamp must say what it dropped: ${JSON.stringify(p.notes)}`);
});

await test('a coarse archive that covers the window beats a fine one the ceiling cuts', async () => {
  /* The reported bug: Iowa rainfall from January to mid-September picked HRRR,
     needed 6,168 hourly cycles, got the 4,000-file ceiling, and the segment
     still claimed all 257 days while holding about 166 -- 30.5 GB of decode for
     an answer short by three months and labelled as whole. verify() already
     refused that trade; planSegments made it independently and did not.
     Synthetic families so the assertion does not move when NOAA does. */
  const { MAX_SERIES } = await import('../lib/source-templates.mjs');
  const HOURLY = {
    id: 'hourly', title: 'Hourly fine', grid: { nx: 8, ny: 8, itemsize: 4 },
    url: 'https://example.invalid/h/{YYYYMMDD}/t{HH}z.grib2', cadenceHours: 1,
    coverage: { bbox: [-130, 20, -60, 55], resolutionDeg: 0.01,
      start: '2000-01-01', end: null },
    variables: ['APCP'], levels: ['surface'],
  };
  const SIXHOURLY = {
    id: 'sixhourly', title: 'Six-hourly coarse', grid: { nx: 4, ny: 4, itemsize: 4 },
    url: 'https://example.invalid/s/{YYYYMMDD}/t{HH}z.grib2', cadenceHours: 6,
    coverage: { bbox: [-130, 20, -60, 55], resolutionDeg: 0.1,
      start: '2000-01-01', end: null },
    variables: ['APCP'], levels: ['surface'],
  };
  /* Long enough that the hourly archive needs more than the ceiling and the
     six-hourly one does not. */
  const days = Math.ceil(MAX_SERIES / 24) + 60;
  const start = '2024-01-01';
  const end = new Date(Date.parse(`${start}T00:00:00Z`) + (days - 1) * 86400000)
    .toISOString().slice(0, 10);
  const q = { variable: 'APCP', bbox: [-96.6, 40.4, -90.1, 43.5],
    time: { start, end }, reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };

  for (const effort of ['normal', 'extra-hard']) {
    const p = planSegments(q, { effort, families: [HOURLY, SIXHOURLY] });
    assert(p.segments.length >= 1, `${effort}: expected a segment`);
    for (const s of p.segments) {
      assert(s.family !== 'hourly',
        `${effort}: the ceiling would cut the hourly archive, so it must not be chosen`);
      const fam = [HOURLY, SIXHOURLY].find((f) => f.id === s.family);
      const wanted = seriesLengthFor(fam, { ...q, time: s.time });
      assert(s.urls.length >= wanted,
        `${effort}: ${s.family} claims ${s.time.start}..${s.time.end} with ` +
        `${s.urls.length} of ${wanted} files`);
    }
  }
});

await test('when nothing covers the window, the claim shrinks to what was read', async () => {
  /* Only the hourly archive exists and the ceiling cuts it. Answering is still
     better than refusing, but the window must stop claiming days it never
     read -- and the note has to say so. */
  const { MAX_SERIES } = await import('../lib/source-templates.mjs');
  const HOURLY = {
    id: 'hourly', title: 'Hourly fine', grid: { nx: 8, ny: 8, itemsize: 4 },
    url: 'https://example.invalid/h/{YYYYMMDD}/t{HH}z.grib2', cadenceHours: 1,
    coverage: { bbox: [-130, 20, -60, 55], resolutionDeg: 0.01,
      start: '2000-01-01', end: null },
    variables: ['APCP'], levels: ['surface'],
  };
  const days = Math.ceil(MAX_SERIES / 24) + 60;
  const start = '2024-01-01';
  const end = new Date(Date.parse(`${start}T00:00:00Z`) + (days - 1) * 86400000)
    .toISOString().slice(0, 10);
  const q = { variable: 'APCP', bbox: [-96.6, 40.4, -90.1, 43.5],
    time: { start, end }, reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const p = planSegments(q, { effort: 'normal', families: [HOURLY] });
  assert(p.segments.length === 1, 'the only archive still answers');
  assert(p.segments[0].time.end < end,
    `the window must shrink to what was read, got ${p.segments[0].time.end} of ${end}`);
  assert(p.notes.some((n) => /will not read more than|first \d+ days/.test(n)),
    `the shortfall must be stated: ${JSON.stringify(p.notes)}`);
});

await test('a window no archive reaches is reported as a gap, not dropped', () => {
  const q = { ...WIDE, time: { start: '1985-01-01', end: '2022-12-31' } };
  const p = planSegments(q, { effort: 'extra-hard', families: FAMILIES });
  assert(p.gaps.length === 1, `expected 1 gap, got ${JSON.stringify(p.gaps)}`);
  assert(p.gaps[0].start === '1985-01-01', p.gaps[0].start);
  assert(p.gaps[0].end === '1989-12-31', p.gaps[0].end);
});

await test('adjacent runs of the same family are one segment', () => {
  const q = { ...WIDE, time: { start: '1995-01-01', end: '2000-12-31' } };
  const p = planSegments(q, { effort: 'extra-hard', families: [FINE] });
  assert(p.segments.length === 1, `expected 1 segment, got ${p.segments.length}`);
});

await test('no family covering the question is an empty plan, not a throw', () => {
  const q = { ...WIDE, variable: 'GUST' };
  const p = planSegments(q, { effort: 'extra-hard', families: FAMILIES });
  assert(p.segments.length === 0, 'no segments');
  assert(p.gaps.length === 1, 'the whole window is a gap');
});

console.log('\n[executing and merging segments]');

/* A stub for the read half: each segment yields a fixed set of values folded
   into a real accumulator, so the merge under test is the production one. */
function stubReducer(perFamily, { grid = [1, 2] } = {}) {
  return async (segment, q) => {
    const vals = perFamily[segment.family] ?? [];
    const n = (q.reduce.over ?? []).includes('lat') ? 1 : grid[0] * grid[1];
    const acc = makeAcc(q.reduce.op, n);
    vals.forEach((v, i) => fold(acc, i % n, v));
    return {
      acc, values: null, shape: n === 1 ? [1] : grid,
      lats: [30], lons: [-90, -89], units: 'mm',
      method: 'exact', exact: true, timeStepSeconds: null,
      stats: {
        chunksTouched: 1, requests: 1, bytesDecoded: 8, valuesNeeded: vals.length,
        valuesDecoded: vals.length, readAmplification: 1, bytesCompressed: 4,
        bytesCompressedIsEstimate: false,
      },
      cells: n,
    };
  };
}

await test('a segmented answer equals the same values read in one go', async () => {
  const p = planSegments(WIDE, { effort: 'extra-hard', families: FAMILIES });
  const r = await runSegments(p, WIDE, {
    reduceImpl: stubReducer({ fine: [1, 5, 3, 9], coarse: [4, 8, 6, 0] }),
  });
  /* mean over all eight values, folded into one cell. */
  close(r.values[0], 4.5, 'segmented mean');
  assert(r.segments.length === 2, `segments reported: ${r.segments.length}`);
});

await test('stats add up across segments', async () => {
  const p = planSegments(WIDE, { effort: 'extra-hard', families: FAMILIES });
  const r = await runSegments(p, WIDE, {
    reduceImpl: stubReducer({ fine: [1, 2], coarse: [3, 4] }),
  });
  assert(r.stats.requests === 2, `requests ${r.stats.requests}`);
  assert(r.stats.chunksTouched === 2, `chunks ${r.stats.chunksTouched}`);
});

await test('a per-cell map across mismatched grids is refused by name', async () => {
  const perCell = { ...WIDE, reduce: { op: 'mean', over: ['time'] } };
  const p = planSegments(perCell, { effort: 'extra-hard', families: FAMILIES });
  /* The two families declare different grids, so the cells do not correspond
     and merging them element-wise would invent data. */
  let threw = null;
  try {
    await runSegments(p, perCell, {
      reduceImpl: async (segment, q) => {
        const g = segment.family === 'fine' ? [2, 2] : [1, 2];
        return stubReducer({ [segment.family]: [1, 2, 3, 4] }, { grid: g })(segment, q);
      },
    });
  } catch (e) { threw = e; }
  assert(threw, 'expected a refusal');
  assert(/grid/i.test(threw.message), `message should name the grid: ${threw.message}`);
});

await test('an area answer across grids is allowed, with the disparity shown', async () => {
  const p = planSegments(WIDE, { effort: 'extra-hard', families: FAMILIES });
  const r = await runSegments(p, WIDE, {
    reduceImpl: stubReducer({ fine: [1, 2], coarse: [3, 4] }),
  });
  assert(r.segments.every((s) => typeof s.cells === 'number'),
    'each segment must report the cells it resolved');
});

await test('a segment that fails does not lose the segments that worked', async () => {
  const p = planSegments(WIDE, { effort: 'extra-hard', families: FAMILIES });
  const r = await runSegments(p, WIDE, {
    /* `families` bounds what a failed segment may fall back to. The coarse
       segment covers 2021..2022, which fine's archive stops before, so there
       is no substitute for it and the failure stands. */
    families: FAMILIES,
    reduceImpl: async (segment, q) => {
      if (segment.family === 'coarse') throw new Error('archive unreachable');
      return stubReducer({ fine: [2, 4] })(segment, q);
    },
  });
  close(r.values[0], 3, 'the surviving segment still answers');
  assert(r.segments.some((s) => s.failed), 'the failure must be reported');
});

await test('every segment failing is an error, not a silent NaN', async () => {
  const p = planSegments(WIDE, { effort: 'extra-hard', families: FAMILIES });
  let threw = null;
  try {
    await runSegments(p, WIDE, {
      families: FAMILIES,
      reduceImpl: async () => { throw new Error('archive unreachable'); },
    });
  } catch (e) { threw = e; }
  assert(threw, 'expected a throw');
});

console.log('\n[a source that cannot be read falls back to the next one]');

/* A window both synthetic families reach, so there is a real second choice.
   This is the shape of the reported bug: "Vietnam highest temperature
   yesterday" picked GFS, which declares global coverage, and when GFS's files
   could not be read the whole answer was lost -- while ERA5, equally eligible
   and on the same grid, went unread. */
const BOTH = {
  variable: 'APCP', bbox: [-94, 28.9, -88.8, 33],
  time: { start: '2016-01-01', end: '2016-12-31' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
};

await test('declared coverage is not availability: the next archive answers', async () => {
  const p = planSegments(BOTH, { effort: 'normal', families: FAMILIES });
  assert(p.segments.length === 1 && p.segments[0].family === 'fine',
    `expected fine to be planned, got ${JSON.stringify(p.segments.map((s) => s.family))}`);

  const r = await runSegments(p, BOTH, {
    families: FAMILIES,
    reduceImpl: async (segment, q) => {
      if (segment.family === 'fine')
        throw new Error('nothing could be read: 1460 of 1460 files were missing');
      return stubReducer({ coarse: [2, 4] })(segment, q);
    },
  });
  close(r.values[0], 3, 'the substitute archive answers');
  assert(r.segments[0].family === 'coarse', `answered from ${r.segments[0].family}`);
  assert(r.segments[0].fellBackFrom === 'fine',
    `the card must say what it replaced: ${JSON.stringify(r.segments[0])}`);
  assert(r.notes.some((n) => /fine/.test(n) && /Coarse/.test(n)),
    `a note must name both archives: ${JSON.stringify(r.notes)}`);
});

await test('a pinned source is refused rather than quietly substituted', async () => {
  /* The whole point of pinning is that this one source is what was read. A
     fallback that ignored the pin would make "use this source" a suggestion. */
  const p = planSegments(BOTH, { effort: 'normal', families: [FINE] });
  let threw = null;
  try {
    await runSegments(p, BOTH, {
      families: [FINE],
      reduceImpl: async (segment, q) => {
        if (segment.family === 'fine') throw new Error('archive unreachable');
        return stubReducer({ coarse: [2, 4] })(segment, q);
      },
    });
  } catch (e) { threw = e; }
  assert(threw, 'a pinned source that cannot be read is an error, not a swap');
  assert(/fine/.test(threw.message), `the refusal must name the pin: ${threw.message}`);
});

await test('a substitute on an unstitchable grid is dropped, not thrown over', async () => {
  /* A per-cell map cannot mix grids. Before the fallback existed, one failed
     segment left the others answering; a substitute that breaks the merge must
     not turn that partial answer into a total failure. */
  const perCell = { ...WIDE, reduce: { op: 'mean', over: ['time'] } };
  const p = planSegments(perCell, { effort: 'extra-hard', families: FAMILIES });
  assert(p.segments.length === 2, `expected two segments, got ${p.segments.length}`);

  const r = await runSegments(p, perCell, {
    families: FAMILIES,
    reduceImpl: async (segment, q) => {
      /* coarse (2021..2022) fails; nothing else reaches those years, so the
         fine segment is what must survive. */
      if (segment.family === 'coarse') throw new Error('archive unreachable');
      return stubReducer({ fine: [1, 2, 3, 4] }, { grid: [2, 2] })(segment, q);
    },
  });
  assert(r.values.length === 4, `the map from the archive that worked: ${r.values.length}`);
  assert(r.segments.some((s) => s.failed), 'the unread segment is still reported');
});

await test('a read that folds no values falls back instead of answering NaN', async () => {
  /* Measured 2026-09-13: ERA5 claims coverage to "now" but its data stops
     weeks back, so a recent window read fill values, folded nothing and
     finished as NaN -- with no missing file and no error, so the fallback
     never engaged. An empty accumulator must be a read failure. */
  const p = planSegments(BOTH, { effort: 'normal', families: FAMILIES });
  assert(p.segments[0].family === 'fine', `expected fine planned, got ${p.segments[0].family}`);

  const r = await runSegments(p, BOTH, {
    families: FAMILIES,
    reduceImpl: async (segment, q) => {
      /* fine reads "successfully" but folds nothing, exactly as a fill-value
         read does; coarse holds real data. */
      if (segment.family === 'fine') return stubReducer({ fine: [] })(segment, q);
      return stubReducer({ coarse: [2, 4] })(segment, q);
    },
  });
  close(r.values[0], 3, 'the archive with real data answers');
  assert(r.segments[0].family === 'coarse', `answered from ${r.segments[0].family}`);
  assert(/no values/i.test(r.segments[0].why ?? ''),
    `the reason must say the read was empty: ${JSON.stringify(r.segments[0])}`);
});

console.log('\n[an accumulation is reported as a rate, however many sources]');

/* Keyed by family (or the literal string 'null' for a free-form segment,
   since object keys cannot be null), each entry the values a single cell
   folds and the units the source reports them in. */
function rateStub(byFamily) {
  return async (segment, q) => {
    const { values = [], units } = byFamily[segment.family ?? 'null'] ?? {};
    const acc = makeAcc(q.reduce.op, 1);
    values.forEach((v) => fold(acc, 0, v));
    return {
      acc, values: null, shape: [1],
      lats: [30], lons: [-90], units,
      method: 'exact', exact: true, timeStepSeconds: null,
      stats: {
        chunksTouched: 1, requests: 1, bytesDecoded: 8, valuesNeeded: values.length,
        valuesDecoded: values.length, readAmplification: 1, bytesCompressed: 4,
        bytesCompressedIsEstimate: false,
      },
      cells: 1,
    };
  };
}
const segFor = (family) => ({
  family, title: family ?? 'free-form', time: { start: '2024-09-01', end: '2024-09-30' },
  urls: ['A'],
});

await test('one hourly source still answers in mm/day', async () => {
  /* Measured: "mean rainfall in New Orleans September 2024" answered
     0.17 kg m-2 -- the mean hourly accumulation, correct and unreadable.
     Times 24 it is 4.08 mm/day, which is what was asked for. HRRR declares
     a 1-hour accumulation for APCP. */
  const query = {
    variable: 'APCP', bbox: [-90.14, 29.87, -89.62, 30.20],
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const segmentPlan = { effort: 'normal', segments: [segFor('hrrr')], gaps: [], clamped: null, notes: [] };
  const r = await runSegments(segmentPlan, query,
    { reduceImpl: rateStub({ hrrr: { values: [0.17, 0.17, 0.17], units: 'kg m-2' } }) });
  assert(r.units === 'mm/day', `a rainfall mean is a rate: ${r.units}`);
  assert(Math.abs(r.values[0] - 4.08) < 1e-2, `expected 4.08 mm/day, got ${r.values[0]}`);
});

await test('a temperature is left in the units it was measured in', async () => {
  const query = {
    variable: 'TMP', bbox: [0, 0, 1, 1],
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const segmentPlan = { effort: 'normal', segments: [segFor('hrrr')], gaps: [], clamped: null, notes: [] };
  const r = await runSegments(segmentPlan, query,
    { reduceImpl: rateStub({ hrrr: { values: [300, 300], units: 'K' } }) });
  assert(r.units === 'K', `temperature is not an accumulation: ${r.units}`);
  assert(Math.abs(r.values[0] - 300) < 1e-6, `${r.values[0]}`);
});

await test('one source that declares no interval keeps its own units rather than failing', async () => {
  /* A free-form URL (family: null) says nothing about how often it reports.
     Nothing is being merged against it, so its native units are honest,
     just less readable -- refusing would throw away a good answer over a
     presentation problem. */
  const query = {
    variable: 'APCP', bbox: [0, 0, 1, 1],
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const segmentPlan = { effort: 'normal', segments: [segFor(null)], gaps: [], clamped: null, notes: [] };
  const r = await runSegments(segmentPlan, query,
    { reduceImpl: rateStub({ null: { values: [1, 1], units: 'kg m-2' } }) });
  assert(r.units === 'kg m-2', `left alone: ${r.units}`);
  assert(r.rateUnavailable, 'and the card must be able to say why it is not a rate');
});

await test('merging a source with no declared interval is refused, not guessed', async () => {
  /* Different families this time: nothing is being merged in the test
     above, but here HRRR (a real interval) is merged against a free-form
     segment (none) -- and unlike the single-source case, refusing is the
     correct outcome, because averaging an unconverted accumulation into
     the mean is exactly the silent-bias bug this mechanism exists to
     prevent. */
  const query = {
    variable: 'APCP', bbox: [0, 0, 1, 1],
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const segmentPlan = {
    effort: 'extra-hard', segments: [segFor('hrrr'), segFor(null)],
    gaps: [], clamped: null, notes: [],
  };
  let threw = null;
  try {
    await runSegments(segmentPlan, query, { reduceImpl: rateStub({
      hrrr: { values: [0.17], units: 'kg m-2' }, null: { values: [1], units: 'kg m-2' },
    }) });
  } catch (e) { threw = e; }
  assert(threw, 'a source with no declared interval cannot be merged silently');
  assert(/interval/i.test(threw.message), threw.message);
});

console.log('\n[gaps: what was missed, and what can honestly be filled]');

await test('a day is fillable only when every one of its cycles is missing', async () => {
  const { fullyMissingDays } = await import('../lib/gapfill.mjs');
  const all = [];
  for (const d of ['20161130', '20161201', '20161202'])
    for (let h = 0; h < 24; h++)
      all.push(`https://x/hrrr.${d}/conus/hrrr.t${String(h).padStart(2, '0')}z.grib2`);

  /* All of Dec 1 absent, plus two stray hours on Dec 2. */
  const missing = all.filter((u) => u.includes('hrrr.20161201/'))
    .concat(all.filter((u) => u.includes('hrrr.20161202/') && /t0[34]z/.test(u)));

  const days = fullyMissingDays(all, missing);
  assert(days.length === 1, `expected 1 fillable day, got ${JSON.stringify(days)}`);
  assert(days[0] === '2016-12-01', days[0]);
});

await test('a partly missing day is never filled, because the rest is already counted', async () => {
  const { fullyMissingDays } = await import('../lib/gapfill.mjs');
  const all = Array.from({ length: 24 }, (_, h) =>
    `https://x/hrrr.20161202/conus/hrrr.t${String(h).padStart(2, '0')}z.grib2`);
  /* Filling a day already 22 hours read would count those 22 twice. */
  assert(fullyMissingDays(all, all.slice(0, 2)).length === 0, 'partial day must not be filled');
  assert(fullyMissingDays(all, all).length === 1, 'a wholly absent day is fillable');
});

await test('nothing missing means nothing to fill', async () => {
  const { fullyMissingDays } = await import('../lib/gapfill.mjs');
  const all = ['https://x/hrrr.20161202/conus/hrrr.t00z.grib2'];
  assert(fullyMissingDays(all, []).length === 0, 'no gap, no fill');
});

await test('a store with no day in its path yields no fillable day', async () => {
  const { fullyMissingDays } = await import('../lib/gapfill.mjs');
  /* AORC is one store per YEAR. A missing one is a missing year, not a day,
     and pretending otherwise would fill 365 days from a forecast model. */
  const all = ['https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/2016.zarr'];
  assert(fullyMissingDays(all, all).length === 0, 'a yearly store is not a day');
});

console.log('\n[filling a gap, only where a gap biases]');

/* A segment read whose HRRR stub drops every cycle of one day; a fill stub
   whose only entry is the same day, from a different family. Values are 1
   per cycle, so a sum is just a cycle count. */
function gappySegmentRead(missingDayCompact) {
  return async (segment, q) => {
    const urls = segment.urls;
    const missing = missingDayCompact ? urls.filter((u) => u.includes(missingDayCompact)) : [];
    const acc = makeAcc(q.reduce.op, 1);
    for (const u of urls) if (!missing.includes(u)) fold(acc, 0, 1);
    return {
      acc, values: null, shape: [1], lats: [0], lons: [0], units: 'kg m-2',
      method: 'exact', exact: true, timeStepSeconds: null,
      stats: {
        chunksTouched: 1, requests: 1, bytesDecoded: 0, valuesNeeded: 1,
        valuesDecoded: 1, readAmplification: 1, bytesCompressed: 0,
        bytesCompressedIsEstimate: false,
        filesRead: urls.length - missing.length, filesMissing: missing.length, missing,
      },
      cells: 1,
    };
  };
}
function fillStub(byDay) {
  return async (day, q) => {
    const hit = byDay[day];
    if (!hit) return null;
    const acc = makeAcc(q.reduce.op, 1);
    for (let i = 0; i < hit.count; i++) fold(acc, 0, 1);
    return {
      acc, family: hit.family, source: `fake://${hit.family}/${day}`,
      stats: {
        chunksTouched: 1, requests: 1, bytesDecoded: 0, valuesNeeded: 1,
        valuesDecoded: 1, readAmplification: 1, bytesCompressed: 0,
        bytesCompressedIsEstimate: false,
      },
    };
  };
}
const gapDec1 = Array.from({ length: 24 }, (_, h) => `https://x/hrrr.20161201/c/t${String(h).padStart(2, '0')}z`);
const gapDec2 = Array.from({ length: 24 }, (_, h) => `https://x/hrrr.20161202/c/t${String(h).padStart(2, '0')}z`);
const gapSegment = {
  family: 'hrrr', title: 'HRRR', time: { start: '2016-12-01', end: '2016-12-02' },
  urls: [...gapDec1, ...gapDec2],
};
const gapPlan = { effort: 'normal', segments: [gapSegment], gaps: [], clamped: null, notes: [] };
const gapQuery = (op) => ({
  variable: 'APCP', bbox: [-96.6, 40.4, -90.1, 43.5],
  reduce: { op, over: ['time', 'lat', 'lon'] },
});

await test('a sum is filled from another source, and says so', async () => {
  const r = await runSegments(gapPlan, gapQuery('sum'), {
    reduceImpl: gappySegmentRead('hrrr.20161201'),
    fillImpl: fillStub({ '2016-12-01': { family: 'gfs', count: 4 } }),
  });
  assert(r.fileGaps, 'a run with absent cycles must report them');
  assert(r.fileGaps.filled.length === 1, JSON.stringify(r.fileGaps));
  assert(r.fileGaps.filled[0].day === '2016-12-01', JSON.stringify(r.fileGaps.filled[0]));
  assert(r.fileGaps.filled[0].family === 'gfs', 'the fill must come from a different archive');
});

await test('a mean reports the gap and is not filled', async () => {
  const r = await runSegments(gapPlan, gapQuery('mean'), {
    reduceImpl: gappySegmentRead('hrrr.20161201'),
    fillImpl: fillStub({ '2016-12-01': { family: 'gfs', count: 4 } }),
  });
  assert(r.fileGaps, 'the gap must still be reported');
  assert(r.fileGaps.missing === 24, `expected 24 absent cycles, got ${r.fileGaps.missing}`);
  assert(r.fileGaps.filled.length === 0,
    'a mean over the cycles that exist is unbiased; filling it mixes instruments');
});

await test('a run with no gaps reports none', async () => {
  const r = await runSegments(gapPlan, gapQuery('sum'), { reduceImpl: gappySegmentRead(null) });
  assert(!r.fileGaps || r.fileGaps.missing === 0, JSON.stringify(r.fileGaps));
});

console.log('\n[checking the number against a second archive]');

/* A read stub keyed by family, returning a single area figure and a cell count
   -- the two things a verdict is computed from. */
const twoArchives = (byFamily) => async (segment) => {
  const hit = byFamily[segment.family];
  if (hit instanceof Error) throw hit;
  if (!hit) throw new Error(`no stub for ${segment.family}`);
  return { value: hit.value, cells: hit.cells };
};

await test('two archives that agree are reported as agreeing', async () => {
  const r = await crosscheck(WIDE, 'fine', {
    families: FAMILIES,
    reduceImpl: twoArchives({ fine: { value: 100, cells: 12 }, coarse: { value: 105, cells: 10 } }),
  });
  assert(r.status === 'agree', `status ${r.status} (${r.why})`);
  assert(r.relDiff <= AGREE_TOLERANCE, `relDiff ${r.relDiff}`);
  assert(r.family === 'coarse', `checked against ${r.family}`);
});

await test('a real disagreement is reported with both cell counts', async () => {
  /* The New Orleans case: NAM sees the city in 12 cells and GFS in 2, they
     differ by 76%, and they are not disagreeing about the weather. The cell
     counts are what let a reader see that. */
  const r = await crosscheck(WIDE, 'fine', {
    families: FAMILIES,
    reduceImpl: twoArchives({ fine: { value: 100, cells: 12 }, coarse: { value: 24, cells: 2 } }),
  });
  assert(r.status === 'differ', `status ${r.status}`);
  assert(r.cellsA === 12 && r.cellsB === 2, `cells ${r.cellsA}/${r.cellsB}`);
});

await test('no second archive is unverified, not a failure', async () => {
  const r = await crosscheck(WIDE, 'fine', {
    families: [FINE],
    reduceImpl: twoArchives({ fine: { value: 100, cells: 12 } }),
  });
  assert(r.status === 'unverified', `status ${r.status}`);
  assert(/no other archive/i.test(r.why), `why: ${r.why}`);
});

await test('a second archive that cannot be reached is unverified', async () => {
  const r = await crosscheck(WIDE, 'fine', {
    families: FAMILIES,
    reduceImpl: twoArchives({
      fine: { value: 100, cells: 12 }, coarse: new Error('503 from the archive'),
    }),
  });
  assert(r.status === 'unverified', `status ${r.status}`);
  assert(/503/.test(r.why), `the reason must survive: ${r.why}`);
});

await test('an archive that resolves the region in zero cells gets no vote', async () => {
  const r = await crosscheck(WIDE, 'fine', {
    families: FAMILIES,
    reduceImpl: twoArchives({ fine: { value: 100, cells: 12 }, coarse: { value: 0, cells: 0 } }),
  });
  assert(r.status === 'unverified', `status ${r.status}`);
  assert(/cell/i.test(r.why), `why: ${r.why}`);
});

await test('two archives in different units are harmonised, not called disagreeing', async () => {
  /* ERA5 publishes precipitation in metres; GFS publishes kg/m2, which is
     millimetres. 0.037 mm and 0.000037 m are the same weather, and comparing
     the raw numbers reports a 99.9% disagreement -- a false alarm that would
     fire on every cross-check outside North America, since ERA5 is the default
     there and the only source using metres. */
  const r = await crosscheck(WIDE, 'fine', {
    families: FAMILIES,
    reduceImpl: async (segment) => segment.family === 'fine'
      ? { value: 0.000037, cells: 576, units: 'm' }
      : { value: 0.037, cells: 24, units: 'kg m-2' },
  });
  assert(r.status === 'agree',
    `same depth in different units must agree, got ${r.status}: ${r.why}`);
});

await test('units that cannot be reconciled are unverified, never a verdict', async () => {
  /* An amount and a rate need the accumulation interval, which the unit string
     does not carry. units.mjs refuses that conversion on purpose, so the
     cross-check must decline rather than invent a comparison. */
  const r = await crosscheck(WIDE, 'fine', {
    families: FAMILIES,
    reduceImpl: async (segment) => segment.family === 'fine'
      ? { value: 5, cells: 576, units: 'mm' }
      : { value: 5, cells: 24, units: 'mm/day' },
  });
  assert(r.status === 'unverified', `expected unverified, got ${r.status}`);
  assert(/unit|interval/i.test(r.why), `why should name the units problem: ${r.why}`);
});

await test('an archive that declares no units is compared as-is', async () => {
  /* Not every source declares a unit. Refusing to compare then would make the
     cross-check useless for the sources that do not, so a missing unit means
     "assume they match" -- and the existing behaviour is preserved. */
  const r = await crosscheck(WIDE, 'fine', {
    families: FAMILIES,
    reduceImpl: async (segment) => segment.family === 'fine'
      ? { value: 100, cells: 12 } : { value: 105, cells: 10 },
  });
  assert(r.status === 'agree', `status ${r.status}: ${r.why}`);
});

await test('a cross-check never throws, whatever the read does', async () => {
  const r = await crosscheck(WIDE, 'fine', {
    families: FAMILIES,
    reduceImpl: async () => { throw new Error('everything is on fire'); },
  });
  assert(r.status === 'unverified', `status ${r.status}`);
});

console.log('\n[explaining a disagreement]');

/* New Orleans is about 50 km across. NAM resolves it in twelve cells and
   GFS in two, which is the whole story behind a 76% delta -- but only if
   the numbers are on the card to be read. Shaped like crosscheck()'s own
   return value, not the reading-array form a differently-built stitch.mjs
   uses elsewhere in this history. */
const DIFFER_CHECK = {
  status: 'differ', a: 3.054, b: 5.362, bRaw: 5.362, relDiff: 0.756,
  units: 'mm/day', cellsA: 12, cellsB: 2, family: 'gfs',
  window: { start: '2024-09-01', end: '2024-09-30' },
  why: 'gfs differs by 75.6% over 2024-09-01..2024-09-30',
};

await test('an agreement needs no explaining', async () => {
  const r = await explainDisagreement('q', 'nam', { ...DIFFER_CHECK, status: 'agree' });
  assert(r === null, 'nothing to explain when the two agree');
});

await test('no check at all needs no explaining', async () => {
  const r = await explainDisagreement('q', 'nam', null);
  assert(r === null, JSON.stringify(r));
});

await test('the model is given what was measured, and its words come back', async () => {
  let prompt = '';
  const r = await explainDisagreement(
    'mean rainfall in New Orleans September 2024', 'nam', DIFFER_CHECK,
    { inferWith: async (p) => { prompt = p; return 'New Orleans is smaller than a GFS cell.'; } });
  assert(r.available === true, JSON.stringify(r));
  assert(/smaller than a GFS cell/.test(r.text), r.text);
  /* Evidence, not just the raw question: it is interpreting measurements. */
  for (const fact of ['3.054', '5.362', '12', '2', '2024-09-01'])
    assert(prompt.includes(fact), `the prompt must carry ${fact}: ${prompt}`);
});

await test('a silent model costs the explanation, never the verdict', async () => {
  const r = await explainDisagreement('q', 'nam', DIFFER_CHECK,
    { inferWith: async () => { throw new Error('socket hang up'); } });
  assert(r.available === false, 'it must not throw');
  assert(!r.text, 'and must not invent one');
  assert(/socket hang up/.test(r.why ?? ''), r.why);
});

console.log('\n[effort on the HTTP API]');

await test('both endpoints accept an effort and default it to normal', async () => {
  /* server.mjs listens on import, so the port is read off the listener -- but
     listen() is asynchronous and address() is null until it fires, so wait for
     it. HYDROINQUIRE_NO_WARMUP keeps the startup inference probe from holding the
     process open for its full timeout after the test closes the server. */
  process.env.HYDROINQUIRE_NO_WARMUP = '1';
  /* Port 0 asks the OS for a spare one. Set here rather than expected from the
     caller, so `npm test` cannot collide with a dev server on 5178. */
  if (process.env.PORT === undefined) process.env.PORT = '0';
  const mod = await import('../server.mjs');
  if (!mod.server.listening)
    await new Promise((r) => mod.server.once('listening', r));
  const port = mod.server.address().port;

  const post = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  };

  /* Pure, no network -- checked here rather than as its own test so
     server.mjs (which starts listening on import) is not imported a second
     time; a second import after this test's own mod.server.close() would
     return the same, now-closed module instance and hang forever waiting
     for a 'listening' event that cannot fire again. */
  const mapQuery = { reduce: { over: ['time'] } };
  const oneNumberQuery = { reduce: { over: ['time', 'lat', 'lon'] } };
  const twoGrids = { segments: [{ title: 'NOAA AORC v1.1' }, { title: 'NOAA NAM 12 km' }] };
  const oneGrid = { segments: [{ title: 'NOAA AORC v1.1' }, { title: 'NOAA AORC v1.1' }] };
  assert(mod.gridMismatchError(mapQuery, twoGrids), 'a map across two grids must be refused');
  assert(/AORC/.test(mod.gridMismatchError(mapQuery, twoGrids)), 'the reason must name the sources');
  assert(mod.gridMismatchError(mapQuery, oneGrid) === null, 'one grid, repeated, is not a mismatch');
  assert(mod.gridMismatchError(oneNumberQuery, twoGrids) === null,
    'a whole-area figure merges honestly across grids and must not be refused');

  /* Pure, checked here for the same reason gridMismatchError is: server.mjs
     starts listening on import and must not be imported twice. */
  const sameSource = [{ label: 'Jun 2026', source: 'era5' }, { label: 'Jul 2026', source: 'era5' }];
  const mixed = [{ label: 'Jun 2026', source: 'era5' }, { label: 'Jul 2026', source: 'gfs' }];
  assert(mod.seriesSourceWarning(sameSource) === null,
    'one archive across the series is not a warning');
  const warn = mod.seriesSourceWarning(mixed);
  assert(warn && /era5/.test(warn) && /gfs/.test(warn),
    `a mixed series must name both archives: ${warn}`);
  assert(/archive/i.test(warn),
    `and must say the difference is partly not weather: ${warn}`);
  assert(mod.seriesSourceWarning([{ label: 'Jun 2026', source: 'era5' }]) === null,
    'a one-entry series cannot disagree with itself');

  /* A series picks its archive from the whole span, not per period. Chosen per
     period, a monthly breakdown of Iowa rainfall picked HRRR eight times --
     one month is 744 hourly cycles, under the file ceiling, so nothing held it
     back and it won on resolution. The same question as one window is over the
     ceiling and resolves to NAM. Splitting it made it forty times more
     expensive, the gate refused six of eight periods, and the chart came back
     with two bars. */
  const iowa = { variable: 'APCP', bbox: [-96.6, 40.4, -90.1, 43.5],
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const months = [];
  for (let m = 0; m < 8; m++)
    months.push({ start: new Date(Date.UTC(2026, m, 1)).toISOString().slice(0, 10),
      end: new Date(Date.UTC(2026, m + 1, 0)).toISOString().slice(0, 10) });
  const perMonth = months.map((w) =>
    planSegments({ ...iowa, time: w }, { effort: 'normal' }).segments[0].family);
  const wholeSpan = planSegments(
    { ...iowa, time: { start: months[0].start, end: months[7].end } },
    { effort: 'normal' }).segments[0].family;
  assert(new Set(perMonth).size === 1,
    `per-month choice should be uniform here: ${perMonth.join(',')}`);
  assert(perMonth[0] !== wholeSpan,
    'this test is only meaningful while the two rules disagree; if the catalog ' +
    'changed so they agree, pick a window where they do not');
  /* Pinning the span's choice is what the endpoint does, and every period must
     then be servable by it. */
  for (const w of months) {
    const fam = SOURCE_FAMILIES.find((f) => f.id === wholeSpan);
    const p = planSegments({ ...iowa, time: w }, { effort: 'normal', families: [fam] });
    assert(p.segments.length === 1 && p.segments[0].family === wholeSpan,
      `${w.start}: expected ${wholeSpan}, got ${JSON.stringify(p.segments.map((s) => s.family))}`);
  }

  const d = await post('/api/plan', { question: '' });
  assert(d.error, 'an empty question is still a 400');

  /* An unknown effort must be a refusal, not a 500. */
  const r = await post('/api/run', { query: null, effort: 'turbo' });
  assert(r.ok === false, 'a bad run is refused, not crashed');
  assert(r.effort === 'normal', `unknown effort resolved to ${r.effort}`);

  /* Needs the real lab service, reachable only from the same network it is
     on -- gated like every other live assertion in this file. Reuses the
     server already open above rather than importing server.mjs again. */
  if (process.env.HYDROINQUIRE_LIVE === '1') {
    const live = await post('/api/plan', {
      question: 'average rain over Louisiana in January 2020',
      effort: 'extra-hard', source: 'era5',
    });
    assert(live.ok === true, live.error);
    assert(live.query.source === 'era5', `expected the forced source served, got ${live.query.source}`);
    assert(Array.isArray(live.sourceOverview), 'expected a source overview from extra-hard');
  }

  mod.server.close();
});

console.log('\n[an untiled global store must say so]');

await test('the budget gate warns that a global-chunked store amplifies', async () => {
  const { checkBudget } = await import('../lib/budget.mjs');
  const { SOURCE_FAMILIES } = await import('../lib/source-templates.mjs');
  const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
  assert(era5, 'era5 must be a source family');

  /* The shape server.mjs builds for a discovered source, with the family's own
     chunking rather than an assumed `tiled: true`. Hardcoding true suppressed
     this advice entirely, which is invisible until a store like ERA5 -- one
     global field per timestep -- becomes reachable. */
  const shim = {
    id: 'zarr-prefix', title: era5.title,
    chunking: era5.chunking, store: { local: false },
    variables: [], axes: null,
  };
  /* A month of hourly ERA5 over one region: 744 global fields decoded to
     answer a few hundred cells. Sized to actually trip the gate, because
     budget.mjs only spends effort on advice once a query is slow enough to
     refuse or offer -- a cheap query is allowed to stay cheap and quiet. */
  const estimate = {
    stores: 1,
    stats: {
      chunksTouched: 744, requests: 744,
      bytesDecoded: 744 * 721 * 1440 * 4,
      bytesCompressed: 744 * 4.15e6,
      valuesNeeded: 744 * 400, valuesDecoded: 744 * 721 * 1440,
      readAmplification: 2776, bytesCompressedIsEstimate: false,
    },
  };
  const query = {
    variable: 'total_precipitation', bbox: [102, 8, 110, 23],
    time: { start: '2024-06-01', end: '2024-06-30' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  };
  const gate = checkBudget(shim, query, estimate);
  const said = JSON.stringify(gate);
  assert(/whole grid|global field/i.test(said),
    `the amplification warning must reach the caller: ${said.slice(0, 300)}`);
  assert(/2776/.test(said), `and must quote the measured factor: ${said.slice(0, 300)}`);
});

/* Live tier. Off by default: these reach NOAA's open buckets, so a NOAA outage
   would otherwise look like a regression in this repo. The offline tests above
   prove the logic; these prove the logic meets a real archive. */
if (process.env.HYDROINQUIRE_LIVE === '1') {
  console.log('\n[live tier (HYDROINQUIRE_LIVE=1)]');

  await test('a window spanning the AORC/HRRR boundary reads from both', async () => {
    const q = {
      variable: 'APCP', bbox: [-93.9, 40.4, -90.1, 43.5],
      time: { start: '2023-12-30', end: '2024-01-02' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
      units_out: 'mm',
    };
    const p = planSegments(q, { effort: 'extra-hard' });
    assert(p.segments.length >= 2,
      `expected the window to cross an archive boundary, got ${p.segments.length} segment(s)`);
    const r = await runSegments(p, q);
    assert(Number.isFinite(r.values[0]), `no finite answer: ${r.values[0]}`);
    console.log(`\n      -> ${r.values[0].toFixed(3)} mm from ` +
      `${r.segments.map((s) => s.family).join(' + ')}`);
  });

  await test('era5 answers a question outside north america', async () => {
    /* One day over Hanoi. Before ERA5 was a source family, GFS was the only
       archive that covered anywhere outside North America. */
    const q = {
      variable: 'APCP', bbox: [105.5, 20.8, 106.0, 21.2],
      time: { start: '2024-06-01', end: '2024-06-01' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] }, units_out: 'mm',
    };
    const p = planSegments(q, { effort: 'extra-hard' });
    assert(p.segments[0].family === 'era5',
      `expected era5 to lead, got ${p.segments.map((s) => s.family).join(', ')}`);
    const r = await runSegments(p, q);
    assert(Number.isFinite(r.values[0]), `no finite answer: ${r.values[0]}`);
    assert(r.units === 'm', `ERA5 publishes precipitation in metres, got ${r.units}`);
    console.log(`\n      -> ${r.values[0].toExponential(3)} m, ` +
      `${(r.stats.bytesDecoded / 1e6).toFixed(0)} MB decoded, ` +
      `${r.stats.readAmplification.toFixed(0)}x amplification`);
  });

  await test('outside north america there is now something to cross-check against', async () => {
    /* The point of adding ERA5 is not only coverage. With one archive a
       cross-check has no counterparty and can only ever say "unverified". */
    const q = {
      variable: 'APCP', bbox: [105.5, 20.8, 106.0, 21.2],
      time: { start: '2024-06-01', end: '2024-06-01' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] }, units_out: 'mm',
    };
    const fams = planSegments(q, { effort: 'extra-hard' });
    assert(fams.segments.length >= 1, 'at least one archive');
    const v = await crosscheck(q, 'era5');
    assert(['agree', 'differ', 'unverified'].includes(v.status), `status ${v.status}`);
    console.log(`\n      -> ${v.status}: ${v.why}`);
  });

  await test('a threaded decode gives the same answer as a serial one', async () => {
    /* The whole claim of the worker pool is that it is the same answer, faster
       -- each thread folds its own accumulator and mergeAcc joins them, which
       is the mechanism segments already use. A drift here would be silent, so
       it is compared exactly rather than within a tolerance.
     *
       Per-cell, because that is the case with something to get wrong: 27,798
       cells, and every thread has to agree about which cells the bbox names
       before their accumulators can merge at all. */
    const hrrr = SOURCE_FAMILIES.find((f) => f.id === 'hrrr');
    const q = {
      variable: 'APCP', bbox: [-96.6, 40.4, -90.1, 43.5],
      time: { start: '2026-06-01', end: '2026-06-02' },
      reduce: { op: 'max', over: ['time'] },
    };
    const p = planSegments(q, { effort: 'normal', families: [hrrr] });
    assert(p.segments[0].urls.length >= 16,
      `the pool only starts above the file floor, got ${p.segments[0].urls.length}`);

    const run = async (threads) => {
      const prev = process.env.HYDROINQUIRE_DECODE_THREADS;
      process.env.HYDROINQUIRE_DECODE_THREADS = String(threads);
      try { return await runSegments(p, q, { families: [hrrr] }); }
      finally {
        if (prev === undefined) delete process.env.HYDROINQUIRE_DECODE_THREADS;
        else process.env.HYDROINQUIRE_DECODE_THREADS = prev;
      }
    };
    const t0 = Date.now();
    const serial = await run(0);
    const tSerial = Date.now() - t0;
    const t1 = Date.now();
    const threaded = await run(11);
    const tThreaded = Date.now() - t1;

    assert(serial.values.length === threaded.values.length,
      `cell counts differ: ${serial.values.length} vs ${threaded.values.length}`);
    for (let i = 0; i < serial.values.length; i++) {
      const a = serial.values[i], b = threaded.values[i];
      if (Number.isFinite(a) || Number.isFinite(b))
        assert(a === b, `cell ${i} differs: serial ${a}, threaded ${b}`);
    }
    assert(serial.stats.filesRead === threaded.stats.filesRead,
      `files read differ: ${serial.stats.filesRead} vs ${threaded.stats.filesRead}`);
    console.log(`\n      -> identical over ${serial.values.length} cells; ` +
      `${(tSerial / 1000).toFixed(1)}s serial vs ${(tThreaded / 1000).toFixed(1)}s threaded`);
  });

  await test('era5 has real data at the end it declares', async () => {
    /* lagDays is a measurement and measurements go stale. If this fails,
       re-probe the store and update era5.coverage.lagDays. */
    const era5 = SOURCE_FAMILIES.find((f) => f.id === 'era5');
    const end = coverageEnd(era5.coverage);
    const q = {
      variable: 'TMP', bbox: [105.5, 20.8, 106.0, 21.2],
      time: { start: end, end },
      reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
    };
    const p = planSegments(q, { effort: 'normal', families: [era5] });
    assert(p.segments.length === 1, 'era5 should cover its own declared end');
    const r = await runSegments(p, q, { families: [era5] });
    assert(Number.isFinite(r.values[0]),
      `era5 declares data through ${end} but read back ${r.values[0]}; re-probe lagDays`);
    console.log(`\n      -> era5 has data at ${end}: ${r.values[0].toFixed(2)} K`);
  });

  await test('a real cross-check returns a verdict, whatever it is', async () => {
    const q = {
      variable: 'APCP', bbox: [-90.2, 29.85, -89.85, 30.1],
      time: { start: '2024-06-01', end: '2024-06-02' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
      units_out: 'mm',
    };
    const p = planSegments(q, { effort: 'extra-hard' });
    const v = await crosscheck(q, p.segments[0].family);
    assert(['agree', 'differ', 'unverified'].includes(v.status), `status ${v.status}`);
    console.log(`\n      -> ${v.status}: ${v.why}`);
  });
} else {
  console.log('\n  live tier skipped (set HYDROINQUIRE_LIVE=1 to run it)');
}

console.log('\n[the scientist effort]');

await test('scientist is a profile that spends no model rounds', () => {
  const s = profileFor('scientist');
  assert(s.name === 'scientist', s.name);
  assert(s.rounds === 0, `rounds ${s.rounds}`);
  assert(s.form === true, 'the form is what distinguishes it');
  assert(EFFORTS.includes('scientist'), 'it must be offerable');
});

await test('an unknown effort still falls back to normal, not to scientist', () => {
  assert(profileFor('nonsense').name === 'normal', 'the cheap mode is the default');
  assert(profileFor(undefined).name === 'normal', 'and undefined too');
});

await test('a form-built query is validated by the same rules a draft is', async () => {
  const { validateQuery } = await import('../lib/planner.mjs');
  const good = await validateQuery({
    source: 'era5', variable: 'TMP',
    bbox: [2.2, 48.8, 2.5, 49.0],
    time: { start: '2020-06-01', end: '2020-06-30' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  });
  assert(good.ok, `rejected: ${good.errors}`);
  assert(good.query.candidates && good.query.candidates.length > 0,
    'a validated query carries the candidates a run needs');
  assert(good.query.source === 'era5', `source ${good.query.source}`);
  assert(String(good.query.reduce.over) === String(['time', 'lat', 'lon']),
    `over ${good.query.reduce.over}`);
});

await test('a source that cannot reach the region is refused, not silently swapped', async () => {
  const { validateQuery } = await import('../lib/planner.mjs');
  const bad = await validateQuery({
    source: 'aorc', variable: 'TMP',
    bbox: [2.2, 48.8, 2.5, 49.0],          /* Paris; AORC is CONUS only */
    time: { start: '2020-06-01', end: '2020-06-30' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  });
  assert(!bad.ok, 'a source that cannot cover the region must be refused');
  assert(/cannot answer|covers|no source/i.test(String(bad.errors)), `unhelpful: ${bad.errors}`);
});

await test('a measured box is labelled as measured, not as the model’s guess', async () => {
  /* The form's boxes come from data/places.json -- real urban footprints and
     country outlines. Labelling those "model" on the card would be a lie about
     where the number's area came from. */
  const { validateQuery } = await import('../lib/planner.mjs');
  const r = await validateQuery({
    source: 'era5', variable: 'TMP',
    bbox: [1.608, 48.497, 2.998, 49.189],
    bboxSource: 'urban-footprint',
    time: { start: '2020-06-01', end: '2020-06-30' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  });
  assert(r.ok, `rejected: ${r.errors}`);
  assert(r.query.bboxSource === 'urban-footprint', `labelled ${r.query.bboxSource}`);
});

await test('a per-cell form query keeps its shape through validation', async () => {
  const { validateQuery } = await import('../lib/planner.mjs');
  const r = await validateQuery({
    source: 'era5', variable: 'TMP',
    bbox: [2.2, 48.8, 2.5, 49.0],
    time: { start: '2020-06-01', end: '2020-06-30' },
    reduce: { op: 'mean', over: ['time'] },
  });
  assert(r.ok, `rejected: ${r.errors}`);
  assert(!r.query.reduce.over.includes('lat'), 'a map must stay a map');
});

console.log('\n[lookup and reasoning are different models]');

await test('extra hard is the ONLY mode whose drafts may use the reasoning model', () => {
  /* The rule, pinned so it cannot erode one profile at a time: drafting a
     query is lookup and belongs to the small model. Only extra hard, where
     somebody has explicitly paid for certainty, may spend the 27B on a draft.
     A new mode that wants to escalate has to change this test on purpose. */
  for (const [name, p] of Object.entries(EFFORT)) {
    if (name === 'extra-hard') { assert(p.strongFrom < p.rounds, 'extra hard must escalate'); continue; }
    assert(p.strongFrom >= p.rounds,
      `${name} would draft with the reasoning model (strongFrom ${p.strongFrom} < rounds ${p.rounds})`);
  }
});

await test('the two models are not the same model', () => {
  /* A critic sharing weights with the proposer endorses its mistakes
     (lib/critic.mjs:108). If someone points both env vars at one model, the
     second opinion silently stops being one. */
  assert(FAST_MODEL !== STRONG_MODEL,
    `lookup and reasoning are both ${FAST_MODEL}; the critic is no longer independent`);
});

console.log('\n[the guided scientist route]');

await test('scientist-guided spends rounds, because the model drafts the query', () => {
  const g = profileFor('scientist-guided');
  assert(g.name === 'scientist-guided', g.name);
  assert(g.rounds === 2, `expected 2 rounds, got ${g.rounds}`);
  /* Two, not three: the family is pinned, so the model never picks a source.
     It only translates the question into a staged query. */
  assert(g.strongFrom === 2, `expected strongFrom 2, got ${g.strongFrom}`);
  assert(g.strongFrom >= g.rounds, 'the guided route must never draft with qwen');
  assert(g.pinnedFamily === true, 'the route exists to pin the family');
  assert(g.form !== true, 'it is not the form');
  assert(EFFORTS.includes('scientist-guided'), 'it must be offerable');
});

await test('the guided route does not cross-check or segment', () => {
  const g = profileFor('scientist-guided');
  assert(g.crosscheck === false, 'one archive, as scientist does');
  assert(g.segment === false, 'no segmentation');
});

await test('scientist itself still spends no model rounds', () => {
  /* The zero-model form is a guarantee somebody may rely on. Adding a route
     beside it must not quietly change it. */
  const s = profileFor('scientist');
  assert(s.rounds === 0, `scientist must stay at 0 rounds, got ${s.rounds}`);
  assert(s.form === true, 'scientist is still the form');
});

await test('a form mode refuses a typed question instead of blaming the reviewer', async () => {
  /* Reported 2026-10-04. The deferred "Now precipitation" button submits the
     typed-question form, and the Scientist radio is remembered in
     localStorage, so a perfectly good question was planned at an effort whose
     `rounds: 0` means "this mode does not ask a model". The drafting loop ran
     zero times and the function fell through to
     `the reviewer kept rejecting the plan: null` -- in 1.2 ms, with no model
     call, naming a reviewer that never ran. */
  let asked = 0;
  const r = await plan('give me the 96th percentile of precipitation of New Orleans from 2018 to 2022',
    { effort: 'scientist', inferImpl: async () => { asked++; return '{}'; } });
  assert(!r.ok, 'a form mode cannot plan a typed question');
  assert(asked === 0, `and must not spend a model call doing it: asked ${asked}`);
  assert(!/reviewer/i.test(r.error), `must not blame the reviewer: ${r.error}`);
  assert(!/null|undefined/.test(r.error), `and must not print a missing reason: ${r.error}`);
  assert(/form/i.test(r.error) && /Normal/.test(r.error),
    `it must say what the mode does and what to do instead: ${r.error}`);
});

await test('every effort that is not a form mode can still draft', async () => {
  /* The guard keys on rounds, so a profile whose rounds drop to zero would be
     silently unable to answer a question. This is the assertion that would
     catch that. */
  for (const name of EFFORTS) {
    const p = profileFor(name);
    assert(p.form === true || p.rounds >= 1,
      `effort "${name}" neither builds from a form nor has a round to draft in`);
  }
});

await test('a wind speed question answered with a component is rejected', async () => {
  /* The hole this closes: the verdict was computed from the statistic and the
     scope only, so "the 96th percentile of wind speed" planned as UGRD came
     back "ok" -- the one safeguard built to catch "this answers a different
     question" was blind to the wrong quantity. */
  const r = await critique(
    'give me the 96th percentile of wind speed over New Orleans from 2018 to 2022',
    { variable: 'UGRD', reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } },
    { title: '10 m u component of wind', units: 'm s-1' },
    { inferImpl: async () => ({ expected_statistic: 'percentile',
      expected_scope: 'one-number', expected_quantity: 'WIND', reason: 'x' }),
    timeoutMs: 1000 });
  assert(r.verdict === 'revise', `must be rejected: ${r.verdict}`);
  assert(r.wrong_field === 'variable', `the wrong field is the variable: ${r.wrong_field}`);
  assert(/wind speed|magnitude|component/i.test(r.reason), `reason: ${r.reason}`);
});

await test('a wind speed question answered with WIND passes', async () => {
  /* The check must know WIND is made of UGRD and VGRD. A variable check that
     did not would reject the CORRECT plan, which is worse than the gap. */
  const r = await critique(
    'give me the 96th percentile of wind speed over New Orleans from 2018 to 2022',
    { variable: 'WIND', reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } },
    { title: 'wind speed', units: 'm s-1' },
    { inferImpl: async () => ({ expected_statistic: 'percentile',
      expected_scope: 'one-number', expected_quantity: 'WIND', reason: 'x' }),
    timeoutMs: 1000 });
  assert(r.verdict === 'ok', `the correct plan must pass: ${r.verdict} ${r.reason}`);
});

await test('a heat-index question requires HINDEX, not air temperature', async () => {
  const base = { reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const options = { inferImpl: async () => ({ expected_statistic: 'mean',
    expected_scope: 'one-number', expected_quantity: 'HINDEX' }), timeoutMs: 1000 };
  const dataset = { title: 'heat index', units: 'K' };
  const good = await critique('mean heat index in Houston', { ...base, variable: 'HINDEX' },
    dataset, options);
  assert(good.verdict === 'ok', good.reason);
  const bad = await critique('mean heat index in Houston', { ...base, variable: 'TMP' },
    dataset, options);
  assert(bad.wrong_field === 'variable' && /heat index.*TMP/i.test(bad.reason), bad.reason);
});

await test('a model that names no quantity does not veto the plan', async () => {
  /* Fails soft, like every other model judgement here: an absent field is not
     a rejection. */
  const r = await critique('mean rainfall in Iowa in 2022',
    { variable: 'APCP', reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
    { title: 'total precipitation', units: 'm' },
    { inferImpl: async () => ({ expected_statistic: 'mean',
      expected_scope: 'one-number', reason: 'x' }), timeoutMs: 1000 });
  assert(r.verdict === 'ok', `no quantity named must not reject: ${r.reason}`);
});

await test('the cross-check hands discovery the variable it reads', async () => {
  /* readOne built its candidate from `variable`, a name that did not exist,
     so every live cross-check came back "variable is not defined" -- tests
     replace the reader wholesale and never reached that line. Discovery is
     stopped here once it has seen the candidate. */
  const seen = [];
  const r = await crosscheck({
    variable: 'TMP', level: '2 m above ground',
    bbox: [-112.32, 33.29, -111.93, 33.92],
    time: { start: '2019-06-01', end: '2019-08-31' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  }, 'aorc', { discoverImpl: async (candidates) => { seen.push(candidates[0]); throw new Error('stopped'); } });
  assert(!/is not defined/.test(r.why), r.why);
  assert(/stopped/.test(r.why), `discovery should have been reached: ${r.why}`);
  assert(seen[0]?.family === 'aorc', JSON.stringify(seen[0]));
  assert(typeof seen[0]?.variable === 'string' && seen[0].variable.length > 0,
    `the candidate names the archive's variable: ${JSON.stringify(seen[0])}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
