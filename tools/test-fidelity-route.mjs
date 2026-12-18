#!/usr/bin/env node
// tools/test-fidelity-route.mjs - the route that prices and measures trades.
//
// The inference URL points at a dead port on purpose. This route DOES call a
// model, unlike the form routes, and what is asserted here is that it degrades
// to "not judged" instead of failing: the feature's whole bar is that no card
// is ever a dead end, so a model outage may not empty the table.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.HYDROINQUIRE_CACHE_DIR = mkdtempSync(join(tmpdir(), 'hydroinquire-fidelity-route-'));
process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';
if (process.env.PORT === undefined) process.env.PORT = '0';

const mod = await import('../server.mjs');
if (!mod.server.listening) await new Promise((r) => mod.server.once('listening', r));
const port = mod.server.address().port;

let passed = 0, failed = 0, skipped = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) {
    if (e && e.skip) { skipped++; console.log(`SKIP (${e.message})`); return; }
    failed++; console.log('FAIL'); console.error('    ->', e.message);
  }
}
const online = process.env.HYDROINQUIRE_OFFLINE !== '1';
const needNet = () => { if (!online) { const e = new Error('offline'); e.skip = true; throw e; } };
const post = async (path, body) => (await fetch(`http://127.0.0.1:${port}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})).json();

console.log('fidelity route tests\n');

const MIAMI_QUERY = { source: 'aorc', variable: 'APCP',
  bbox: [-80.8736, 25.13735, -80.042754, 25.9791962],
  time: { start: '2022-01-01', end: '2023-12-31' },
  reduce: { op: 'percentile', q: 96, over: ['time', 'lat', 'lon'] } };

await test('a query with no time window gets a verdict, not a 400', async () => {
  /* Multi-window plans exist (test-planner.mjs asserts 12 windows), and
     /api/plan was seen returning "Cannot read properties of null (reading
     'start')". A 400 {error} here is rendered by the client as an empty
     table, which is the symptom this whole feature was reported for. */
  const d = await post('/api/fidelity',
    { query: { variable: 'APCP', time: null, reduce: { op: 'mean', over: ['time'] } },
      question: 'anything' });
  assert(d.ok === false, 'it must answer, with ok false');
  assert(typeof d.why === 'string' && d.why.length > 0,
    `and say why: ${JSON.stringify(d)}`);
  assert(!('error' in d), 'never a bare error field the client cannot render');
});

await test('a percentile gets rows rather than a refusal', async () => {
  /* The reported question. Sampling is still refused for it -- that stays
     true -- but the route must answer with priced trades and not with the
     op gate alone. */
  needNet();
  const d = await post('/api/fidelity',
    { question: 'p96 over Miami-Dade', query: MIAMI_QUERY });
  assert(d.ok, `the route must answer: ${d.why}`);
  assert(d.verdict, 'with a verdict');
  assert(Array.isArray(d.rows), 'and rows');
  assert(d.rows.length > 0, 'and at least one trade for a two-year window');
});

await test('a dead inference service leaves the rows standing', async () => {
  /* HYDROINQUIRE_INFER_URL is a closed port for this whole file. Every row must
     still be priced, and every reason must read "not judged". */
  needNet();
  const d = await post('/api/fidelity',
    { question: 'p96 over Miami-Dade', query: MIAMI_QUERY });
  assert(d.ok && d.rows.length > 0, `rows must survive the outage: ${d.why}`);
  assert(d.rows.every((r) => r.why === 'not judged'),
    `every reason must say so: ${JSON.stringify(d.rows.map((r) => r.why))}`);
  assert(d.rows.every((r) => r.bytes > 0),
    'and every row must still carry its price');
});

await test('the probe writes nothing to the series store', async () => {
  /* df22816: a strided pilot wrote partial-day values into the series store,
     where a later full read found those days present and skipped them. The
     probe reads through the reader directly for exactly this reason, and this
     is the assertion that keeps it that way. */
  needNet();
  const { readdirSync, existsSync } = await import('node:fs');
  const dir = join(process.env.HYDROINQUIRE_CACHE_DIR, 'series');
  const before = existsSync(dir) ? readdirSync(dir).sort() : [];
  await post('/api/fidelity', { question: 'p96 over Miami-Dade', query: MIAMI_QUERY });
  const after = existsSync(dir) ? readdirSync(dir).sort() : [];
  assert(after.length === before.length,
    `the probe added ${after.length - before.length} series file(s): ` +
    `${after.filter((f) => !before.includes(f)).join(', ')}`);
});

await test('a run reads the store the card priced, not the family default', async () => {
  /* Reported 2026-10-04 as "run forever". The cost card priced the 0.70 degree
     rung at 1,462 chunks and 4 GB; the run then read 43,824 chunks of the
     HOURLY store -- 242 GB, about forty-five minutes -- because runWindow asks
     planSegments to rebuild the read from the FAMILY's own template rather
     than from the candidates the rung produced. The rung was priced and then
     discarded at the moment it mattered.

     A two-day window on the coarsest rung, so this costs two chunks and runs
     in under a second. */
  needNet();
  const query = { source: 'era5', variable: 'TMP', level: '2 m above ground',
    bbox: [-90.14, 29.87, -89.63, 30.2],
    time: { start: '2020-01-01', end: '2020-01-02' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };

  const costed = await post('/api/cost', { query, variant: '1p5deg' });
  assert(costed.ok, `costing the rung failed: ${costed.error}`);
  const priced = costed.query.candidates[0].url;
  assert(/240x121/.test(priced), `the card must price the coarse store: ${priced}`);

  const ran = await post('/api/run', { query: costed.query, confirmed: true });
  assert(!ran.error, `the run failed: ${ran.error}`);
  assert(ran.source === priced,
    `the run must read what was priced.\n  priced: ${priced}\n  read:   ${ran.source}`);
  assert(Number.isFinite((ran.values ?? [])[0]),
    `and produce a value: ${JSON.stringify(ran.values)}`);
});

await test('a long run streams its headers and ends with the answer', async () => {
  /* The other half of the same report. The reply used to begin only when the
     read finished, so anything past undici's 300-second default died with
     UND_ERR_HEADERS_TIMEOUT -- no result, and nothing the page could explain.
     Headers now go out at once and the answer is the last line. */
  needNet();
  const query = { source: 'era5', variable: 'TMP', level: '2 m above ground',
    bbox: [-90.14, 29.87, -89.63, 30.2],
    time: { start: '2020-01-01', end: '2020-01-02' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const costed = await post('/api/cost', { query, variant: '1p5deg' });

  const res = await fetch(`http://127.0.0.1:${port}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: costed.query, confirmed: true, stream: true }) });
  assert(/ndjson/.test(res.headers.get('content-type') ?? ''),
    `a streamed run must say so: ${res.headers.get('content-type')}`);

  const text = await res.text();
  const lines = text.split('\n').filter((l) => l.trim());
  assert(lines.length >= 1, 'a streamed run must write at least the answer');
  for (const l of lines) JSON.parse(l);        // every line is one whole object
  const last = JSON.parse(lines[lines.length - 1]);
  assert(Number.isFinite((last.values ?? [])[0]),
    `the last line is the answer: ${lines[lines.length - 1].slice(0, 120)}`);
});

await test('a run that is not streamed is unchanged', async () => {
  /* Opt-in: every existing caller, and every other test here, still gets one
     JSON object with a content-length. */
  needNet();
  const query = { source: 'era5', variable: 'TMP', level: '2 m above ground',
    bbox: [-90.14, 29.87, -89.63, 30.2],
    time: { start: '2020-01-01', end: '2020-01-02' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const costed = await post('/api/cost', { query, variant: '1p5deg' });
  const res = await fetch(`http://127.0.0.1:${port}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: costed.query, confirmed: true }) });
  assert(/application\/json/.test(res.headers.get('content-type') ?? ''),
    `unstreamed stays JSON: ${res.headers.get('content-type')}`);
  const d = await res.json();
  assert(Number.isFinite((d.values ?? [])[0]), 'and answers in one object');
});

mod.server.close();
console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
process.exitCode = failed ? 1 : 0;
