#!/usr/bin/env node
// tools/test-agent-api.mjs - the caller's AI drafts; HydroInquire checks with code.

import { createServer } from 'node:http';
import { deepStrictEqual } from 'node:assert/strict';

process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';
process.env.PORT = '0';

let passed = 0, failed = 0, skipped = 0;
async function test(name, fn) {
  if (process.env.TEST_ONLY && !name.includes(process.env.TEST_ONLY)) return;
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) {
    if (e?.skip) { skipped++; console.log(`SKIP (${e.message})`); return; }
    failed++; console.log('FAIL'); console.error('    ->', e.message);
  }
}
function assert(ok, message) { if (!ok) throw new Error(message); }
function skip(reason) { throw Object.assign(new Error(reason), { skip: true }); }
const api = () => import('../lib/agent-api.mjs');
const question = 'mean temperature in London in July 2020';
const julyPeriod = { start: { day: 1, month: 7, year: 2020 },
  end: { day: 31, month: 7, year: 2020 } };
const london = { source: 'era5', variable: 'TMP', region: 'London',
  op: 'mean', over: 'whole-area' };

await test('describe_has_schema_and_rules', async () => {
  const { describeForAgent } = await api();
  const body = describeForAgent();
  for (const key of ['source', 'variable', 'over'])
    assert(body.schema.required.includes(key), `schema lacks ${key}`);
  assert(body.point_schema.required.includes('source'), 'point schema lacks source');
  assert(typeof body.stages === 'string' && body.stages.length > 0, 'no stage rules');
  assert(typeof body.coverage === 'string' && body.coverage.length > 0, 'no coverage rules');
  assert(Array.isArray(body.families) && body.families.length > 0, 'no families');
});

await test('verify_rejects_bad_draft', async () => {
  const { verifyDraft } = await api();
  const body = await verifyDraft({ question, draft: 'x', period: julyPeriod });
  assert(body.ok === false && body.errors?.length > 0, JSON.stringify(body));
});

await test('verify_rejects_unknown_property', async () => {
  const { verifyDraft } = await api();
  const body = await verifyDraft({ question, draft: {
    source: 'era5', variable: 'TMP', over: 'whole-area', foo: 1,
  }, period: julyPeriod });
  assert(body.ok === false && body.errors?.some(e => e.includes('foo')), JSON.stringify(body));
});

await test('verify_never_calls_a_model', async () => {
  const { describeForAgent, verifyDraft } = await api();
  const before = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    throw new Error('network disabled for offline model check');
  };
  try {
    describeForAgent();
    await verifyDraft({ question, draft: 'x', period: julyPeriod });
    await verifyDraft({ question, draft: {
      source: 'era5', variable: 'TMP', over: 'whole-area', foo: 1,
    }, period: julyPeriod });
    const valid = await verifyDraft({ question, draft: {
      source: 'era5', variable: 'TMP', bbox: [-0.5, 51, 0.5, 52],
      op: 'mean', over: 'whole-area',
    }, period: julyPeriod });
    assert(valid.ok === true, JSON.stringify(valid));
  } finally { globalThis.fetch = before; }
  const modelHosts = [process.env.HYDROINQUIRE_INFER_URL,
    'api.anthropic.com', 'api.openai.com'].filter(Boolean);
  assert(!requested.some(url => modelHosts.some(host => url.includes(host))),
    `model request: ${requested.join(', ')}`);
});

await test('verify_era5_tmp_london', async () => {
  /* The geocoder reports a connection error as `unreachable`. Its own lookup
     observes the service's rate limit and caches London for verifyDraft. */
  const { geocodeDetailed } = await import('../lib/geocode.mjs');
  const lookup = await geocodeDetailed('London');
  if (lookup.unreachable) skip(`geocoder unavailable: ${lookup.reason}`);
  const { verifyDraft } = await api();
  const body = await verifyDraft({ question, draft: london, period: julyPeriod });
  assert(body.ok === true && body.query.source === 'era5', JSON.stringify(body));
  deepStrictEqual(body.askedWindow, { start: '2020-07-01', end: '2020-07-31' });
});

let liveServer;
async function withHttp(fn) {
  const probe = createServer((_req, res) => res.end());
  try { await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  }); }
  catch (e) {
    if (['EPERM', 'EACCES', 'ECONNREFUSED'].includes(e.code))
      skip(`localhost unavailable: ${e.code}`);
    throw e;
  } finally { if (probe.listening) probe.close(); }
  const { server } = await import('../server.mjs');
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  liveServer = server;
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  catch (e) {
    if (['EPERM', 'EACCES', 'ECONNREFUSED'].includes(e.cause?.code ?? e.code))
      skip(`localhost unavailable: ${e.cause?.code ?? e.code}`);
    throw e;
  }
}

await test('describe_route_matches_function', async () => withHttp(async base => {
  const { describeForAgent } = await api();
  const res = await fetch(`${base}/api/describe`);
  assert(res.status === 200, `HTTP ${res.status}`);
  deepStrictEqual(await res.json(), describeForAgent());
}));

await test('verify_route_matches_function', async () => withHttp(async base => {
  const { verifyDraft } = await api();
  const body = { question, draft: 'x', period: julyPeriod };
  const res = await fetch(`${base}/api/verify`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert(res.status === 200, `HTTP ${res.status}`);
  deepStrictEqual(await res.json(), await verifyDraft(body));
}));

/* ── review fixes (2026-11-25) ─────────────────────────────────────────── */

const bbox = { source: 'era5', variable: 'TMP', bbox: [-0.5, 51, 0.5, 52],
  op: 'mean', over: 'whole-area' };
const julyQuestion = 'mean temperature in July 2020';

/* The planner validates a model's draft against SCHEMA before verify() sees it;
   the caller's AI gets the same contract, or a bad value would come back as a
   confident, different query. */
for (const [name, draft, needle] of [
  ['verify_rejects_bad_enum', { ...bbox, over: 'banana' }, '"over" must be one of'],
  ['verify_rejects_null_required', { ...bbox, variable: null }, '"variable" is required'],
  ['verify_rejects_stages_not_array', { ...bbox, stages: 'x' }, '"stages" must be an array'],
  ['verify_rejects_short_bbox', { ...bbox, bbox: [1, 2, 3] }, '"bbox" needs at least 4'],
  ['verify_rejects_region_not_string', { ...bbox, region: {} }, '"region" must be a string'],
  ['verify_rejects_inherited_name', { ...bbox, constructor: 1 }, '"constructor" is not a field'],
]) {
  await test(name, async () => {
    const { verifyDraft } = await api();
    const r = await verifyDraft({ question: julyQuestion, draft, period: julyPeriod });
    assert(r.ok === false, `accepted: ${JSON.stringify(r.query?.reduce ?? r)}`);
    assert(r.errors.some((e) => e.includes(needle)), `errors were ${JSON.stringify(r.errors)}`);
  });
}

await test('verify_null_input_is_errors', async () => {
  const { verifyDraft } = await api();
  for (const input of [null, 5, 'x', []]) {
    const r = await verifyDraft(input);
    assert(r.ok === false && r.errors.length, `input ${JSON.stringify(input)} gave ${JSON.stringify(r)}`);
  }
});

await test('verify_requires_period', async () => {
  const { verifyDraft } = await api();
  const r = await verifyDraft({ question: 'mean temperature in London', draft: bbox });
  assert(r.ok === false && r.errors?.[0]?.startsWith('period is required:'),
    `errors were ${JSON.stringify(r.errors)}`);
});

await test('verify_period_replaces_question_dates', async () => {
  const { verifyDraft } = await api();
  const period = { start: { day: 1, month: 1, year: 2020 },
    end: { day: 31, month: 12, year: 2020 } };
  const r = await verifyDraft({ question: 'mean temperature in London in 1990',
    draft: bbox, period });
  assert(r.ok === true, JSON.stringify(r));
  deepStrictEqual(r.askedWindow, { start: '2020-01-01', end: '2020-12-31' });
  assert(r.notes.some(note => note ===
    'dates in the question were ignored; period was used: 2020-01-01 to 2020-12-31'),
    JSON.stringify(r.notes));
  deepStrictEqual(r.hints.years, [2020, 2020]);
  assert(r.hints.months === null && r.hints.season === null && !r.hints.relativeDate,
    JSON.stringify(r.hints));
});

await test('verify_period_window_reaches_query', async () => {
  const { geocodeDetailed } = await import('../lib/geocode.mjs');
  const lookup = await geocodeDetailed('London');
  if (lookup.unreachable) skip(`geocoder unavailable: ${lookup.reason}`);
  const { verifyDraft } = await api();
  const period = { start: { day: 1, month: 7, year: 2020 },
    end: { day: 3, month: 7, year: 2020 } };
  const r = await verifyDraft({ question, draft: london, period });
  assert(r.ok === true, JSON.stringify(r));
  deepStrictEqual(r.askedWindow, { start: '2020-07-01', end: '2020-07-03' });
});

await test('describe_documents_period', async () => {
  const { describeForAgent } = await api();
  const { schema, rules } = describeForAgent().period;
  assert(schema.type === 'object' && schema.additionalProperties === false,
    JSON.stringify(schema));
  deepStrictEqual(schema.required, ['start', 'end']);
  for (const end of ['start', 'end']) {
    deepStrictEqual(schema.properties[end].required, ['day', 'month', 'year']);
    assert(schema.properties[end].properties.day.type === 'integer', JSON.stringify(schema));
  }
  assert(schema.properties.months.items.minimum === 1 &&
    schema.properties.months.items.maximum === 12, JSON.stringify(schema));
  assert(Array.isArray(rules) && rules.length === 14, JSON.stringify(rules));
});

await test('describe_returns_copies', async () => {
  const { describeForAgent } = await api();
  describeForAgent().schema.required.push('mutated');
  assert(!describeForAgent().schema.required.includes('mutated'), 'the planner schema was mutated');
});

await test('verify_route_bad_json_is_200_errors', async () => withHttp(async base => {
  for (const body of ['{not json', 'null']) {
    const res = await fetch(`${base}/api/verify`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body });
    assert(res.status === 200, `HTTP ${res.status} for ${body}`);
    const j = await res.json();
    assert(j.ok === false && j.errors.length, `${body} gave ${JSON.stringify(j)}`);
  }
}));

await test('describe_families_match_sources_route', async () => withHttp(async base => {
  const { describeForAgent } = await api();
  const res = await fetch(`${base}/api/sources`);
  deepStrictEqual(describeForAgent().families, (await res.json()).families);
}));

/* ── the ignored-dates note: when the question's days differ, and only then ─ */

const NOTE = /dates in the question were ignored/;
const P = (s, e, months) => ({ start: { day: s[0], month: s[1], year: s[2] }, end: { day: e[0], month: e[1], year: e[2] }, ...(months ? { months } : {}) });
for (const [name, question, period, expectNote] of [
  // silently dropped before (I1)
  ['note_month_only_dropped', 'mean temperature in London in July', P([1, 1, 2020], [31, 12, 2020]), true],
  ['note_season_only_dropped', 'mean temperature in London in summer', P([1, 1, 2020], [31, 12, 2020]), true],
  ['no_note_month_only_matches', 'mean temperature in London in July', P([1, 7, 2020], [31, 7, 2020]), false],
  // false alarms before (I2)
  ['no_note_summer_2020', 'mean temperature in London in summer 2020', P([1, 1, 2020], [31, 12, 2020], [6, 7, 8]), false],
  ['no_note_may_2010_2020', 'mean temperature in London 2010-2020 in may', P([1, 1, 2010], [31, 12, 2020], [5]), false],
  ['no_note_since_2010', 'mean temperature in London since 2010', P([1, 1, 2010], [25, 11, 2026]), false],
  ['no_note_before_1999', 'mean temperature in London before 1999', P([1, 1, 1850], [31, 12, 1999]), false],
  ['no_note_winter_2019_20', 'mean temperature in London in winter 2019-20', P([1, 12, 2019], [29, 2, 2020], [12, 1, 2]), false],
  // agreement and plain disagreement
  ['no_note_same_year', 'mean temperature in London in 2020', P([1, 1, 2020], [31, 12, 2020]), false],
  ['note_narrower_than_the_year', 'mean temperature in London in 2020', P([1, 7, 2020], [10, 7, 2020]), true],
  ['no_note_without_dates', 'mean temperature in London', P([1, 7, 2020], [10, 7, 2020]), false],
  ['note_relative_date', 'mean temperature in London last summer', P([1, 6, 2015], [31, 8, 2015]), true],
]) {
  await test(name, async () => {
    const { verifyDraft } = await api();
    const r = await verifyDraft({ question, draft: bbox, period }, { now: new Date('2026-11-25T12:00:00Z') });
    assert(r.ok === true, JSON.stringify(r.errors ?? r));
    const has = (r.notes ?? []).some((n) => NOTE.test(n));
    assert(has === expectNote, `note ${has ? 'present' : 'absent'}: ${JSON.stringify(r.notes)}`);
  });
}

await test('period_months_reach_hints', async () => {
  const { verifyDraft } = await api();
  const r = await verifyDraft({ question: 'mean temperature in London', draft: bbox,
    period: P([1, 1, 2020], [31, 12, 2020], [6, 7, 8]) }, { now: new Date('2026-11-25T12:00:00Z') });
  deepStrictEqual(r.hints.months, [6, 7, 8]);
  assert(!r.hints.windows && !r.hints.relativeDate && r.hints.day === null, JSON.stringify(r.hints));
});

await test('describe_period_limits', async () => {
  const { describeForAgent } = await api();
  const s = describeForAgent().period.schema.properties.start.properties;
  deepStrictEqual([s.day.minimum, s.day.maximum, s.month.minimum, s.month.maximum, s.year.minimum, s.year.maximum], [1, 31, 1, 12, 1850, 2100]);
});

if (liveServer) liveServer.close();
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
