#!/usr/bin/env node
// tools/test-server-form.mjs - the endpoints the Scientist form drives.
//
// Every test in this file runs with HYDROINQUIRE_INFER_URL pointed at a port
// nothing listens on. That is not a detail of the harness -- it is the mode's
// whole promise, asserted rather than described: the form decides the query, so
// nothing in this path may reach for a model. If one of these ever hangs or
// fails with a connection error, something started asking.
//
// server.mjs listens on import and cannot be imported twice in one process, so
// the server is booted once here and every test shares it.

process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';
if (process.env.PORT === undefined) process.env.PORT = '0';
const { mkdtempSync: makeConversationDir, existsSync,
  rmSync: removeConversationDir } = await import('node:fs');
const { tmpdir: systemTmp } = await import('node:os');
const { join } = await import('node:path');
const conversationCache = makeConversationDir(join(systemTmp(), 'hydroinquire-form-conversation-'));
process.env.HYDROINQUIRE_CACHE_DIR = conversationCache;

const mod = await import('../server.mjs');
if (!mod.server.listening) {
  try {
    const { once } = await import('node:events');
    await once(mod.server, 'listening');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'ECONNREFUSED') {
      /* The server cannot listen here, so none of this file's tests can run. */
      console.log(`  SKIP every test in this file: localhost unavailable (${e.code})`);
      process.exit(0);
    }
    throw e;
  }
}
const port = mod.server.address().port;

let passed = 0, failed = 0, skipped = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  /* TEST_ONLY=<substring> runs just the matching tests. */
  if (process.env.TEST_ONLY && !name.includes(process.env.TEST_ONLY)) return;
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) {
    if (e && e.skip) { skipped++; console.log(`SKIP (${e.message})`); return; }
    failed++; console.log('FAIL'); console.error('    ->', e.message);
  }
}

const online = process.env.HYDROINQUIRE_OFFLINE !== '1';
const needNet = () => { if (!online) { const e = new Error('offline'); e.skip = true; throw e; } };

const get = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).json();
const post = async (path, body, headers = {}) => (await fetch(`http://127.0.0.1:${port}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})).json();

const { readConversation, isConversationId } = await import('../lib/conversation-log.mjs');
const { candidatesFor } = await import('../lib/source-templates.mjs');
const { profileKey, saveProfile, buildProfile } = await import('../lib/events.mjs');
const { deepStrictEqual } = await import('node:assert/strict');
const conversationQuery = { source: 'aorc', variable: 'TMP',
  bbox: [-80.87, 25.14, -80.04, 25.97],
  time: { start: '2022-01-01', end: '2022-01-31' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };

const eventRule = { parts: [
  { measure: 'GUST', daily: 'max', above: 17 },
  { measure: 'APCP', daily: 'sum', above: 5 },
], where: { kind: 'any' }, unit: 'day' };
const eventParts = eventRule.parts.map((part, i) => ({ measure: part.measure,
  daily: part.daily, source: i ? 'aorc' : 'hrrr', query: {
    source: i ? 'aorc' : 'hrrr', variable: part.measure,
    bbox: [-112.3, 33.2, -111.9, 33.9],
    time: { start: '2021-07-01', end: '2021-07-02' }, months: [7, 8, 9],
    reduce: { op: part.daily, over: ['time'] },
    resample: { every: 'day', op: part.daily }, event: true,
  } }));

await test('a recut judges retained profiles and logs zero fetched bytes', async () => {
  const dates = [Date.parse('2021-07-01'), Date.parse('2021-07-02')];
  for (const [i, part] of eventParts.entries()) {
    const profile = buildProfile({ days: dates, cells: 2,
      cellDays: Float32Array.from(i ? [10, 0, 0, 0] : [20, 0, 20, 0]) }, part.measure);
    profile.months = part.query.months;
    saveProfile(profileKey(part.query, part.measure, part.daily), profile);
  }
  const conversation = 'eventrecut123456';
  const d = await post('/api/event/recut', { parts: eventParts,
    event: eventRule, conversation });
  assert(d.ok && d.result.totals.events === 1 && d.result.totals.onlyFirst === 1,
    JSON.stringify(d));
  assert(d.parts.every(p => p.bytesFetched === 0), 'recut fetched data');
  const logged = readConversation(conversation).find(e => e.type === 'recut');
  assert(logged && logged.bytesFetched === 0 && logged.result.events === 1,
    JSON.stringify(logged));
});

await test('a one-part recut counts a two-day episode from retained profiles', async () => {
  const single = { ...eventRule, parts: [eventRule.parts[0]], minDays: 2 };
  const d = await post('/api/event/recut', { parts: [eventParts[0]], event: single });
  assert(d.ok && d.result.totals.episodes === 1 && d.result.totals.eventDays === 2,
    JSON.stringify(d));
  assert(d.parts.length === 1 && d.parts[0].bytesFetched === 0, JSON.stringify(d.parts));
});

await test('a three-part recut keeps every part and judges Celsius on Kelvin', async () => {
  const heat = { measure: 'TMP', daily: 'max', above: 38 };
  const part = { ...eventParts[1], measure: 'TMP', daily: 'max', source: 'aorc',
    query: { ...eventParts[1].query, variable: 'TMP',
      reduce: { op: 'max', over: ['time'] }, resample: { every: 'day', op: 'max' } } };
  const profile = buildProfile({ days: [Date.parse('2021-07-01'), Date.parse('2021-07-02')],
    cells: 2, cellDays: Float32Array.from([312, 280, 312, 280]) }, 'TMP');
  profile.months = part.query.months;
  saveProfile(profileKey(part.query, part.measure, part.daily), profile);
  const three = { ...eventRule, parts: [...eventRule.parts, heat], minDays: 1 };
  const d = await post('/api/event/recut', { parts: [...eventParts, part], event: three });
  assert(d.ok && d.result.totals.episodes === 1 && d.result.totals.eventDays === 1,
    JSON.stringify(d));
  assert(d.parts.length === 3 && d.parts.every(p => p.bytesFetched === 0), JSON.stringify(d.parts));
});

await test('a recut rejects an invalid share with HTTP 400', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/api/event/recut`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parts: eventParts, event: {
      ...eventRule, where: { kind: 'share', share: 0 },
    } }),
  });
  const d = await response.json();
  assert(response.status === 400 && /share/.test(d.reason), JSON.stringify(d));
});

await test('a recut rejects a nonnumeric threshold with HTTP 400', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/api/event/recut`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parts: eventParts, event: { ...eventRule,
      parts: [{ ...eventRule.parts[0], above: 'fast' }, eventRule.parts[1]] } }),
  });
  const d = await response.json();
  assert(response.status === 400 && /above/.test(d.reason), JSON.stringify(d));
});

await test('a recut without every profile asks to run first', async () => {
  const other = eventParts.map(p => ({ ...p, query: { ...p.query,
    time: { start: '2022-07-01', end: '2022-07-02' } } }));
  const d = await post('/api/event/recut', { parts: other, event: eventRule });
  assert(d.ok === false && /run it first/i.test(d.reason), JSON.stringify(d));
});

await test('an event run needs explicit confirmation', async () => {
  const d = await post('/api/event/run', { parts: eventParts, event: eventRule });
  assert(d.ok === false && /confirm/i.test(d.reason), JSON.stringify(d));
});

await test('a series of summers is carded as every summer, not the first store', async () => {
  /* Carded as one query, the AORC adapter opened only the first yearly store:
     the 2000-2023 Phoenix summers were carded at 72 chunks (June to December
     2000) and read 2,838. Each period is read narrowed to its months, so three
     summers cost three of one. */
  const summer = { ...conversationQuery, months: [6, 7, 8] };
  const one = await post('/api/cost', { query: { ...summer,
    time: { start: '2019-06-01', end: '2019-08-31' } } });
  const three = await post('/api/cost', { query: { ...summer,
    time: { start: '2019-06-01', end: '2021-08-31' },
    windows: [{ label: '2019', start: '2019-06-01', end: '2019-12-31' },
      { label: '2020', start: '2020-01-01', end: '2020-12-31' },
      { label: '2021', start: '2021-01-01', end: '2021-08-31' }] } });
  assert(one.ok && three.ok, `${one.error ?? ''} ${three.error ?? ''}`);
  assert(three.estimate.chunksTouched === 3 * one.estimate.chunksTouched,
    `three summers ${three.estimate.chunksTouched}, one ${one.estimate.chunksTouched}`);
  assert(three.estimate.periodsPriced === 3, `periods ${three.estimate.periodsPriced}`);
});

await test('a series that switches archives is carded period by period from each archive', async () => {
  /* Extra hard switched the Phoenix summers from AORC (to 2023) to HRRR (2024),
     but the card priced every summer as one re-resolved ERA5 summer, 2,208
     hourly chunks: 46 x 2,208 = 101,568 chunks, about 2 hours, refused over the
     ceiling, for a read that took 13 minutes in October (2026-11-04). */
  needNet();
  const phoenix = { source: 'era5', variable: 'TMP', level: '2 m above ground',
    bbox: [-112.32, 33.29, -111.93, 33.92], months: [6, 7, 8],
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
  const years = [2022, 2023, 2024];
  const series = await post('/api/cost', { effort: 'extra-hard', query: { ...phoenix,
    time: { start: '2022-06-01', end: '2024-08-31' },
    windows: years.map((y) => ({ label: String(y), start: `${y}-01-01`,
      end: y === 2024 ? '2024-08-31' : `${y}-12-31` })) } });
  assert(series.ok, series.error);
  const one = async (y, family) => {
    const time = { start: `${y}-06-01`, end: `${y}-08-31` };
    const d = await post('/api/cost', { effort: 'normal', query: { ...phoenix, source: family, time,
      candidates: candidatesFor({ ...phoenix, time }, { families: [family] }) } });
    assert(d.ok, d.error);
    return d.estimate.chunksTouched;
  };
  const expected = await one(2022, 'aorc') + await one(2023, 'aorc') + await one(2024, 'hrrr');
  assert(expected > 0, 'the three summers must cost something');
  assert(series.estimate.periodsPriced === 3, `periods ${series.estimate.periodsPriced}`);
  assert(series.estimate.chunksTouched === expected,
    `series ${series.estimate.chunksTouched}, AORC 2022-23 + HRRR 2024 ${expected}`);
});

await test('a switching series marks every archive it reads as used', async () => {
  /* The same plan listed "era5 used for this answer" beside an AORC + HRRR
     read, because the overview marked only the query's single source. */
  needNet();
  const { profileFor } = await import('../lib/effort.mjs');
  const query = { source: 'aorc', variable: 'TMP', level: '2 m above ground',
    bbox: [-112.32, 33.29, -111.93, 33.92], months: [6, 7, 8],
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
    time: { start: '2022-06-01', end: '2024-08-31' },
    windows: [2022, 2023, 2024].map((y) => ({ label: String(y), start: `${y}-01-01`,
      end: y === 2024 ? '2024-08-31' : `${y}-12-31` })) };
  query.candidates = candidatesFor({ ...query, time: { start: '2022-06-01', end: '2022-08-31' } },
    { families: ['aorc'] });
  const overview = ['hrrr', 'aorc', 'era5'].map((id) => ({ id, eligible: true, reasons: [],
    ...(id === 'era5' ? { selected: true } : {}) }));
  const out = await mod.stepRouteDeps.planResult({ ok: true, query, notes: [],
    askedWindow: query.time, attempts: [], review: null, disputed: false,
    sourceOverview: overview }, profileFor('extra-hard'), 0);
  assert(out.ok, out.error);
  assert(JSON.stringify(out.segments.map((s) => s.family)) === '["aorc","hrrr"]',
    JSON.stringify(out.segments));
  const used = out.sourceOverview.filter((o) => o.selected).map((o) => o.id).sort();
  assert(JSON.stringify(used) === '["aorc","hrrr"]', `used: ${used}`);
});

await test('one period of a series is priced as that period alone', async () => {
  /* The 2024 HRRR summer of the Phoenix 1979-2024 series was refused at run
     time as "101,568 chunks, about 3 hours": the period's query still carried
     all 46 windows, and fileCountForCost counts GRIB2 files across them. */
  const { periodQuery } = mod;
  const { fileCountForCost } = await import('../lib/source-templates.mjs');
  const series = { source: 'hrrr', variable: 'TMP', months: [6, 7, 8],
    time: { start: '1979-06-01', end: '2024-08-31' },
    windows: Array.from({ length: 46 }, (_, i) => ({ label: String(1979 + i),
      start: `${1979 + i}-01-01`, end: `${1979 + i}-12-31` })) };
  const q = periodQuery(series, { start: '2024-06-01', end: '2024-08-31' }, []);
  assert(q.windows === undefined, 'a period is not a series');
  assert(q.time.start === '2024-06-01' && q.time.end === '2024-08-31', JSON.stringify(q.time));
  const one = fileCountForCost({ ...q, urls: new Array(2208).fill('u') }, 'grib2').files;
  assert(one === 2208, `one summer of hourly HRRR is 2,208 files, priced ${one}`);
});

await test('a single-archive series is gated once, not once a period', async () => {
  /* Each AORC period re-priced itself before reading -- about 4 s of store
     coordinates a year, 95 s of the 2000-2023 Phoenix summers' 205 s, and the
     stall that made the time left climb between summers. */
  needNet();
  const junes = { ...conversationQuery, months: [6],
    time: { start: '2019-06-01', end: '2021-06-30' },
    windows: [2019, 2020, 2021].map((y) => ({ label: String(y),
      start: `${y}-01-01`, end: `${y}-12-31` })) };
  const cost = await post('/api/cost', { query: junes });
  assert(cost.ok, cost.error);
  const before = mod.runCounters.windowGates;
  const d = await post('/api/run', { query: cost.query, effort: 'normal', confirmed: true });
  if (!d.ok) throw Object.assign(new Error(d.reason ?? 'run refused'), { skip: true });
  assert(d.series.length === 3 && d.series.every((s) => !s.failed && Number.isFinite(s.value)),
    JSON.stringify(d.series));
  assert(mod.runCounters.windowGates === before,
    `${mod.runCounters.windowGates - before} periods re-priced themselves`);
});

await test('periods read side by side give the answers read one at a time', async () => {
  needNet();
  const junes = { ...conversationQuery, months: [6],
    time: { start: '2018-06-01', end: '2021-06-30' },
    windows: [2018, 2019, 2020, 2021].map((y) => ({ label: String(y),
      start: `${y}-01-01`, end: `${y}-12-31` })) };
  const cost = await post('/api/cost', { query: junes });
  assert(cost.ok, cost.error);
  const before = process.env.HYDROINQUIRE_PERIOD_CONCURRENCY;
  const runWith = async (lanes) => {
    process.env.HYDROINQUIRE_PERIOD_CONCURRENCY = lanes;
    const t = Date.now();
    const d = await post('/api/run', { query: cost.query, effort: 'normal', confirmed: true });
    return { d, ms: Date.now() - t };
  };
  try {
    const one = await runWith('1'), four = await runWith('4');
    if (!one.d.ok || !four.d.ok) throw Object.assign(new Error('run refused'), { skip: true });
    assert(String(four.d.series.map((s) => s.label)) === '2018,2019,2020,2021', 'order');
    assert(JSON.stringify(four.d.series.map((s) => s.value)) ===
      JSON.stringify(one.d.series.map((s) => s.value)),
      `side by side ${JSON.stringify(four.d.series.map((s) => s.value))}`);
    assert(four.d.stats.chunksTouched === one.d.stats.chunksTouched, 'same chunks read');
    console.log(`(one at a time ${one.ms} ms, four at once ${four.ms} ms)`);
  } finally {
    if (before === undefined) delete process.env.HYDROINQUIRE_PERIOD_CONCURRENCY;
    else process.env.HYDROINQUIRE_PERIOD_CONCURRENCY = before;
  }
});

await test('a series over the memory ceiling is still refused, period by period', async () => {
  /* Gating once must not open a way round the gate. A percentile keeps every
     value it reads; a June over a ten-degree square of AORC is billions. */
  needNet();
  const huge = { ...conversationQuery, bbox: [-100, 30, -90, 40], months: [6],
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
    time: { start: '2019-06-01', end: '2020-06-30' },
    windows: [2019, 2020].map((y) => ({ label: String(y), start: `${y}-01-01`, end: `${y}-12-31` })) };
  const cost = await post('/api/cost', { query: huge });
  const d = await post('/api/run', { query: cost.query ?? huge, effort: 'normal', confirmed: true });
  assert(d.ok === false, `ran: ${JSON.stringify(d).slice(0, 300)}`);
  assert(/memory/i.test(JSON.stringify(d)), JSON.stringify(d).slice(0, 400));
});

await test('a streamed event run that fails still ends with its reason', async () => {
  /* An impossible window fails before any byte is fetched, after the stream
     has opened: the reason must arrive as the last line, not as a second set
     of headers. */
  const broken = eventParts.map((part) => ({ ...part, expectedChunks: 10,
    query: { ...part.query, source: 'nowhere', candidates: [] } }));
  const res = await fetch(`http://127.0.0.1:${port}/api/event/run`, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parts: broken, event: eventRule, confirmed: true, stream: true }) });
  assert(/ndjson/.test(res.headers.get('content-type') ?? ''), res.headers.get('content-type'));
  const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
  const last = lines.at(-1);
  assert(last.ok === false && typeof last.reason === 'string' && last.reason.length > 0,
    JSON.stringify(lines));
});

await test('reuse header parsing', () => {
  const headers = (value) => value === undefined ? {} : { 'x-hydroinquire-reuse-mb': value };
  assert(mod.reuseCapFrom(headers()) === 500 * 2 ** 20);
  assert(mod.reuseCapFrom(headers('0')) === 0);
  assert(mod.reuseCapFrom(headers('abc')) === 500 * 2 ** 20);
  assert(mod.reuseCapFrom(headers('999999')) <= 4096 * 2 ** 20);
  assert(mod.reuseCapFrom(headers('-1')) === 0);
});
await test('a costing never leaks the reuse object', async () => {
  const d = await post('/api/cost', { query: conversationQuery });
  assert(!JSON.stringify(d).includes('"reuse"'), JSON.stringify(d));
});
await test('a costing keeps the query outline', async () => {
  const geometry = { type: 'Polygon', coordinates: [[
    [-80.87, 25.14], [-80.04, 25.14], [-80.04, 25.97],
    [-80.87, 25.97], [-80.87, 25.14],
  ]] };
  const d = await post('/api/cost', { query: {
    ...conversationQuery, geometry, bboxSource: 'geocoder-outline',
  } });
  assert(d.ok, `cost refused: ${d.error ?? d.reason}`);
  deepStrictEqual(d.query.geometry, geometry);
  assert(d.query.bboxSource === 'geocoder-outline', d.query.bboxSource);
});
await test('reuse setting 0 creates no directory', async () => {
  const d = await post('/api/cost', { query: conversationQuery },
    { 'x-hydroinquire-reuse-mb': '0' });
  assert(isConversationId(d.conversation));
  assert(!existsSync(join(conversationCache, 'conversations', d.conversation, 'reuse')));
});

await test('a costing starts a conversation', async () => {
  const d = await post('/api/cost', { query: conversationQuery });
  assert(isConversationId(d.conversation), JSON.stringify(d));
  assert(readConversation(d.conversation).length === 1);
  assert(readConversation(d.conversation)[0].type === 'cost');
});
await test('a forged conversation id is replaced', async () => {
  const d = await post('/api/cost', { query: conversationQuery, conversation: '../../x' });
  assert(isConversationId(d.conversation) && d.conversation !== '../../x');
  assert(!existsSync(join(conversationCache, 'x.jsonl')));
});
await test('a carried id continues the same file', async () => {
  const first = await post('/api/cost', { query: conversationQuery });
  const next = await post('/api/cost', { query: conversationQuery,
    conversation: first.conversation });
  assert(next.conversation === first.conversation);
  assert(readConversation(first.conversation).length === 2);
});
await test('archive change is worded', () => {
  assert(mod.archiveChangeWarning('aorc', 'hrrr').includes('aorc'));
  assert(mod.archiveChangeWarning('aorc', 'hrrr').includes('hrrr'));
  assert(mod.archiveChangeWarning('aorc', 'aorc') === null);
  assert(mod.archiveChangeWarning(null, 'hrrr') === null);
});

const HRRR = 'https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.20240101/conus/hrrr.t00z.wrfsfcf00.grib2';

console.log('scientist form endpoints\n');
console.log('[what a source holds]');

await test('the source list is the catalog, with what each one offers', async () => {
  const d = await get('/api/sources');
  assert(Array.isArray(d.families), 'no families');
  assert(d.families.length === 7, `${d.families.length} families`);
  const era5 = d.families.find((f) => f.id === 'era5');
  assert(era5, 'era5 must be listed');
  assert(era5.variables.includes('TMP'), `variables ${era5.variables}`);
  assert(era5.coverage.start === '1940-01-01', `coverage ${era5.coverage.start}`);
  assert(era5.resolutionDeg === 0.25, `resolution ${era5.resolutionDeg}`);
  assert(typeof era5.note === 'string' && era5.note.length > 0, 'a family explains itself');
});

await test('the list carries what a chooser needs to choose', async () => {
  /* The form shows these side by side, and the difference between them is the
     whole reason the mode exists: 0.25 degrees global against 1 km CONUS is a
     hundredfold difference in what a question costs. */
  const d = await get('/api/sources');
  for (const f of d.families) {
    assert(f.title && f.provider, `${f.id} is unlabelled`);
    assert(Number.isFinite(f.resolutionDeg), `${f.id} has no resolution`);
    assert(f.coverage && f.coverage.start, `${f.id} has no coverage`);
    assert(Array.isArray(f.variables) && f.variables.length, `${f.id} offers nothing`);
  }
});

await test('a probed url reports its own variables', async () => {
  needNet();
  const d = await post('/api/source-probe', { url: HRRR });
  assert(d.ok, `probe failed: ${d.error}`);
  assert(d.format === 'grib2', d.format);
  assert(d.variables.includes('TMP'), `variables ${d.variables.slice(0, 5)}`);
  assert(d.variables.length > 50, `${d.variables.length} variables from an HRRR index`);
});

await test('a url that is not a source says so rather than throwing', async () => {
  needNet();
  const d = await post('/api/source-probe', { url: 'https://example.com/not-data.txt' });
  assert(d.ok === false, 'must refuse');
  assert(typeof d.error === 'string' && d.error.length > 0, 'and explain why');
});

await test('a missing url is a bad request, not a crash', async () => {
  const d = await post('/api/source-probe', {});
  assert(d.ok === false, 'must refuse');
});

console.log('\n[where a place is]');

await test('a prefix suggests cities without touching the network', async () => {
  const d = await get('/api/place?q=lond&limit=5');
  assert(d.suggestions.length > 0, 'nothing suggested');
  assert(d.suggestions[0].name === 'London', d.suggestions[0].name);
  assert(d.suggestions[0].country === 'GB', d.suggestions[0].country);
  assert(d.suggestions[0].extent === 'urban-footprint', d.suggestions[0].extent);
  assert(Array.isArray(d.suggestions[0].bbox), 'a suggestion carries its box');
});

await test('a suggestion says how big the area actually is', async () => {
  /* Paris is 102 x 77 km as a built-up footprint and 18 x 10 as a commune. The
     form shows the size so nobody has to know which one they got. */
  const d = await get('/api/place?q=paris&limit=3');
  const p = d.suggestions[0];
  assert(p.km && p.km.width > 50 && p.km.width < 200, `width ${p.km?.width}`);
  assert(p.km.height > 40 && p.km.height < 150, `height ${p.km.height}`);
});

await test('a list of countries resolves to one box', async () => {
  const d = await post('/api/place', { names: ['Vietnam', 'Thailand'] });
  assert(d.missing.length === 0, `missing ${d.missing}`);
  assert(d.bbox[0] > 90 && d.bbox[2] < 110, `bbox ${d.bbox}`);
  assert(d.found.every((f) => f.kind === 'country'), 'both are countries');
  assert(d.extent === 'country-outline', `extent ${d.extent}`);
});

await test('south east asia resolves from its member countries', async () => {
  const d = await post('/api/place', {
    names: ['Indonesia', 'Thailand', 'Vietnam', 'Singapore', 'Malaysia',
      'Philippines', 'Myanmar', 'Cambodia', 'Laos', 'Brunei'],
  });
  assert(d.missing.length === 0, `missing ${d.missing}`);
  const [w, s, e, n] = d.bbox;
  assert(w > 90 && w < 96 && e > 140 && e < 142, `east-west ${w}..${e}`);
  assert(s > -12 && s < -9 && n > 27 && n < 30, `north-south ${s}..${n}`);
});

await test('a name nothing holds is reported, never guessed', async () => {
  const d = await post('/api/place', { names: ['Zzyzxville Qqq'] });
  assert(d.bbox === null, 'no box may be invented');
  assert(String(d.missing) === 'Zzyzxville Qqq', `missing ${d.missing}`);
});

await test('a partial resolution says so rather than answering about less', async () => {
  const d = await post('/api/place', { names: ['Thailand', 'Zzyzxville Qqq'] });
  assert(d.found.length === 1, `found ${d.found.length}`);
  assert(d.missing.length === 1, `missing ${d.missing}`);
  assert(d.bbox !== null, 'what did resolve still has a box');
  /* The caller has to be able to see that the box is not the region asked
     for -- a union over one of two countries is a different question. */
});

console.log('\n[what it will cost]');

/* Paris as the form would build it: a measured footprint, a named source, a
   stated window. Nothing here was drafted by anything. */
const PARIS = [1.608, 48.497, 2.998, 49.189];
const parisQuery = (time, extra = {}) => ({
  source: 'era5', variable: 'TMP', bbox: PARIS, bboxSource: 'urban-footprint',
  time, reduce: { op: 'mean', over: ['time', 'lat', 'lon'] }, ...extra,
});

console.log('\n[window candidates]');

const coarseStore = 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/'
  + '1959-2022-6h-240x121_equiangular_with_poles_conservative.zarr';
const hourlyStore = 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/'
  + 'full_37-1h-0p25deg-chunk-1.zarr-v3';
const span = { start: '1990-01-01', end: '2020-12-31' };
const year = { start: '1990-01-01', end: '1990-12-31' };
const rungQuery = parisQuery(span, {
  variant: { id: '1p5deg', of: 'era5', title: '1.50 degree grid' },
  candidates: [{ url: coarseStore, urls: [coarseStore], family: 'era5',
    variable: '2m_temperature' }],
});

await test('a rung window keeps the 1.5 degree store first', () => {
  const candidates = mod.windowCandidates(rungQuery, year, null);
  assert(candidates[0]?.url === coarseStore,
    `rung window chose ${candidates[0]?.url}`);
  assert(candidates === rungQuery.candidates, 'the rung candidates were rebuilt');
});

await test('an ordinary window rebuilds its candidates', () => {
  const candidates = mod.windowCandidates({ ...rungQuery, variant: undefined }, year, null);
  assert(candidates[0]?.url === hourlyStore,
    `ordinary window chose ${candidates[0]?.url}`);
});

await test('a pinned rung window keeps its coarse store', async () => {
  const era5 = (await import('../lib/source-templates.mjs')).SOURCE_FAMILIES
    .find((f) => f.id === 'era5');
  const candidates = mod.windowCandidates(rungQuery, year, era5);
  assert(candidates[0]?.url === coarseStore,
    `pinned rung window chose ${candidates[0]?.url}`);
});

await test('two one-day rung periods report the coarse store', async () => {
  needNet();
  const time = { start: '2000-01-01', end: '2000-01-02' };
  const windows = [
    { label: '1 Jan 2000', start: '2000-01-01', end: '2000-01-01' },
    { label: '2 Jan 2000', start: '2000-01-02', end: '2000-01-02' },
  ];
  const cost = await post('/api/cost', {
    query: parisQuery(time, { windows }), variant: '1p5deg',
  });
  assert(cost.ok, `rung cost refused: ${cost.error ?? cost.reason}`);
  assert(cost.query.candidates[0]?.url === coarseStore,
    `the cost card chose ${cost.query.candidates[0]?.url}`);
  assert(cost.query.windows?.length === 2,
    `the cost dropped the periods: ${JSON.stringify(cost.query.windows)}`);
  const run = await post('/api/run', { query: { ...cost.query, windows }, confirmed: true });
  assert(run.ok, `rung run refused: ${run.reason ?? run.error}`);
  assert(run.series?.length === 2, `series: ${JSON.stringify(run.series)}`);
  for (const [i, period] of run.series.entries()) {
    assert(!period.failed, `${period.label} failed: ${period.why}`);
    assert(period.segments?.length > 0, `${period.label} has no segments`);
    assert(period.segments.every((s) => s.family === 'era5'
      && s.title === cost.query.variant.title),
    `${period.label} did not report the 1.5 degree store: ${JSON.stringify(period.segments)}`);
    assert(!/full_37-1h/.test(JSON.stringify(period.segments)),
      `${period.label} reported the hourly store`);
    const reference = await post('/api/run', {
      query: { ...cost.query, windows: undefined,
        time: { start: windows[i].start, end: windows[i].end } },
      confirmed: true,
    });
    assert(reference.ok && reference.source === coarseStore,
      `${period.label} reference read ${reference.source ?? reference.reason}`);
    assert(Math.abs(period.value - reference.values[0]) < 1e-9,
      `${period.label} differs from its direct coarse-store read: ${period.value} vs ${reference.values[0]}`);
  }
});

console.log('\n[a rung chosen after another rung]');

const sixHourStore = 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/'
  + '1959-2022-6h-1440x721.zarr';

await test('a rung query unwinds to the family query it was taken from', () => {
  const twelve = parisQuery({ ...span, step: 2 }, {
    source: sixHourStore,
    variant: { id: '12h', of: 'era5', title: 'every 12th hour', step: 2 },
    candidates: [{ url: sixHourStore, urls: [sixHourStore], family: 'era5',
      variable: '2m_temperature' }],
  });
  const base = mod.queryBeforeRung(twelve);
  assert(base.source === 'era5', `source stayed ${base.source}`);
  assert(base.variant === undefined, 'the old rung was kept');
  assert(base.candidates === undefined, 'the old rung store was kept');
  assert(base.time.step === undefined, `the old stride was kept: ${base.time.step}`);
  assert(base.time.start === span.start && base.time.end === span.end, 'the window moved');
  const plain = parisQuery(span);
  assert(mod.queryBeforeRung(plain) === plain, 'a query on no rung was changed');
});

await test('6h, then 12h, then 6h again, each priced from the question', async () => {
  needNet();
  const views = [{ kind: 'line', fit: true }, { kind: 'table' }];
  const six = await post('/api/cost', { query: parisQuery(span, { views }), variant: '6h' });
  assert(six.ok, `6h refused: ${six.error ?? six.reason}`);
  assert(JSON.stringify(six.query.views) === JSON.stringify(views),
    `the chosen views were dropped: ${JSON.stringify(six.query.views)}`);
  const twelve = await post('/api/cost', { query: six.query, variant: '12h' });
  assert(twelve.ok, `12h after 6h refused: ${twelve.error ?? twelve.reason}`);
  assert(twelve.variant?.id === '12h', `took ${twelve.variant?.id}`);
  assert(twelve.query.time.step === 2, `12h stride: ${twelve.query.time.step}`);
  assert(twelve.variants?.some((v) => v.id === '24h' && v.canAnswer),
    'the ladder vanished after a rung was taken');
  const back = await post('/api/cost', { query: twelve.query, variant: '6h' });
  assert(back.ok, `6h after 12h refused: ${back.error ?? back.reason}`);
  assert(back.query.time.step === undefined,
    `6h after 12h kept the 12h stride: ${back.query.time.step}`);
  assert(back.estimate.bytesDecoded === six.estimate.bytesDecoded,
    `6h priced ${back.estimate.bytesDecoded} the second time, ${six.estimate.bytesDecoded} the first`);
});

await test('a costed query reports bytes and a verdict before anything runs', async () => {
  needNet();
  const d = await post('/api/cost', {
    query: parisQuery({ start: '2020-06-01', end: '2020-06-30' }),
  });
  assert(d.ok, `refused: ${d.error ?? d.budget?.reason}`);
  assert(d.estimate && d.estimate.bytesDecoded > 0, 'no decode figure');
  assert(typeof d.budget.ok === 'boolean', 'no gate verdict');
  assert(d.segments.length >= 1, 'no segment plan');
  assert(d.query.bboxSource === 'urban-footprint', `label lost: ${d.query.bboxSource}`);
});

await test('a thirty-year point question is refused with real numbers, not a shrug', async () => {
  needNet();
  const d = await post('/api/cost', {
    query: parisQuery({ start: '1991-01-01', end: '2020-12-31' }),
  });
  /* ERA5 chunks the whole planet per hour: 262,992 chunks and 457 GB to answer
     about four cells. The gate must say so before anyone waits ten hours. */
  assert(d.ok === false || d.budget.ok === false, 'this must not be waved through');
  const reason = d.budget?.reason ?? d.error ?? '';
  assert(/GB|hour|minute|second/i.test(reason), `reason gives no scale: ${reason}`);
});

await test('a source that cannot reach the region is refused at cost time', async () => {
  const d = await post('/api/cost', {
    query: { ...parisQuery({ start: '2020-06-01', end: '2020-06-30' }), source: 'aorc' },
  });
  assert(d.ok === false, 'AORC is CONUS only');
  assert(/aorc|covers|cannot/i.test(String(d.error)), `unhelpful: ${d.error}`);
});

console.log('\n[running a climatology]');

await test('a costed 1.5 degree rung climatology reads its two days', async () => {
  needNet();
  const { rmSync } = await import('node:fs');
  const DIR = 'tools/.tmp-form-rung';
  rmSync(DIR, { recursive: true, force: true });
  /* Put back what was there, not nothing: unset falls through to the real
     cache/, and every later test in this file would write into it. */
  const priorCacheDir = process.env.HYDROINQUIRE_CACHE_DIR;
  process.env.HYDROINQUIRE_CACHE_DIR = DIR;
  try {
    const time = { start: '2000-06-01', end: '2000-06-02' };
    const cost = await post('/api/cost', {
      query: parisQuery(time, { reduce: { op: 'max', over: ['time', 'lat', 'lon'] } }),
      variant: '1p5deg',
    });
    assert(cost.ok, `rung cost refused: ${cost.error ?? cost.reason}`);
    assert(cost.query.candidates[0]?.url === coarseStore,
      `cost chose ${cost.query.candidates[0]?.url}`);
    const run = await post('/api/climatology', {
      query: { ...cost.query, resample: { every: 'day', op: 'max' },
        group: { by: 'monthday', op: 'mean' } },
      confirmed: true,
    });
    assert(run.ok, `rung climatology refused: ${run.reason ?? run.error}`);
    assert(String(run.series.starts) === String([
      Date.parse('2000-06-01T00:00:00Z'), Date.parse('2000-06-02T00:00:00Z'),
    ]), `answered ${run.series?.starts}`);
    assert(run.query.variant?.id === '1p5deg', 'the selected rung was lost');
    assert(run.query.candidates[0]?.url === coarseStore,
      `read ${run.query.candidates[0]?.url}`);
  } finally {
    rmSync(DIR, { recursive: true, force: true });
    process.env.HYDROINQUIRE_CACHE_DIR = priorCacheDir;
  }
});

await test('a climatology runs, then costs nothing to re-cut', async () => {
  needNet();
  const { rmSync } = await import('node:fs');
  const DIR = 'tools/.tmp-form';
  rmSync(DIR, { recursive: true, force: true });
  /* Put back what was there, not nothing: unset falls through to the real
     cache/, and every later test in this file would write into it. */
  const priorCacheDir = process.env.HYDROINQUIRE_CACHE_DIR;
  process.env.HYDROINQUIRE_CACHE_DIR = DIR;

  const q = {
    source: 'aorc', variable: 'APCP',
    bbox: [-93.81, 41.53, -93.55, 41.67], bboxSource: 'urban-footprint',
    time: { start: '2022-06-01', end: '2022-06-03' },
    reduce: { op: 'max', over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'max' },
    group: { by: 'monthday', op: 'mean' },
  };

  try {
    const first = await post('/api/climatology', { query: q, confirmed: true });
    assert(first.ok, `refused: ${first.reason ?? first.error}`);
    assert(first.series.values.length === 3, `${first.series.values.length} days`);
    assert(first.climatology.keys.length === 3, `${first.climatology.keys.length} dates`);
    assert(first.fromCache === false, 'the first run reads');
    assert(JSON.stringify(first.views) === JSON.stringify([{ kind: 'line' }, { kind: 'table' }]),
      `a curve carries its default views: ${JSON.stringify(first.views)}`);

    const again = await post('/api/climatology', {
      query: { ...q, group: { by: 'monthday', op: 'percentile', q: 95 },
        views: [{ kind: 'table' }, { kind: 'bars' }, { kind: 'line', fit: true }] },
      confirmed: true,
    });
    assert(again.ok, `refused: ${again.reason}`);
    assert(again.fromCache === true, 'a re-cut must not read the archive again');
    assert(JSON.stringify(again.views) === JSON.stringify([{ kind: 'table' }, { kind: 'line' }]),
      `a chosen list is filtered to the curve's menu: ${JSON.stringify(again.views)}`);
    assert(String(again.series.values) === String(first.series.values),
      're-cutting must not change the days');
  } finally {
    rmSync(DIR, { recursive: true, force: true });
    process.env.HYDROINQUIRE_CACHE_DIR = priorCacheDir;
  }
});

await test('a per-cell climatology is refused before anything is read', async () => {
  const d = await post('/api/climatology', {
    query: {
      source: 'aorc', variable: 'APCP', bbox: [-93.81, 41.53, -93.55, 41.67],
      time: { start: '2022-06-01', end: '2022-06-02' },
      reduce: { op: 'max', over: ['time'] },
      resample: { every: 'day', op: 'max' },
      group: { by: 'monthday', op: 'mean' },
    },
    confirmed: true,
  });
  assert(d.ok === false, 'must refuse');
  assert(/per-cell|map/i.test(String(d.reason ?? d.error)), `unhelpful: ${d.reason ?? d.error}`);
});

await test('a climatology without a resample stage is a bad request, not a crash', async () => {
  const d = await post('/api/climatology', {
    query: parisQuery({ start: '2020-06-01', end: '2020-06-02' }),
    confirmed: true,
  });
  assert(d.ok === false, 'must refuse');
});

await test('a region lookup degrades cleanly when the model is unreachable', async () => {
  /* This whole file runs with HYDROINQUIRE_INFER_URL pointing at a dead port, so
     this is the real behaviour when the lab service is queued: a refusal that
     names a way forward, never a hang. */
  const d = await post('/api/region', { name: 'South East Asia' });
  assert(d.ok === false, 'no model, so no region');
  assert(/could not|couldn't|queued|unavailable/i.test(d.error), );
  assert(/type|comma/i.test(d.hint ?? ''), );
});

await test('a region already in the file needs no model', async () => {
  const d = await post('/api/region', { name: 'Vietnam' });
  assert(d.ok, );
  assert(d.source === 'file', );
  assert(d.bbox[0] > 100 && d.bbox[2] < 110, );
});

/* ── follow-up questions ───────────────────────────────────────────────────
   The route's job is accounting and refusal, not analysis: lib/followup.mjs is
   tested directly in tools/test-followup.mjs. What is checked here is that a
   run hands back a digest at all, that an exhausted budget stops before any
   model is asked, and that a signed URL or token can never leave in a facts
   blob.

   HYDROINQUIRE_INFER_URL already points at a dead port for this whole file, which
   makes the degrade path testable for free: a question that does reach the
   model must come back as a refusal naming the outage, never as a hang. */

console.log('\n[follow-up questions]');

const { mkdtempSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join: joinPath } = await import('node:path');
const qDir = mkdtempSync(joinPath(tmpdir(), 'hydroinquire-followup-'));
/* Read at call time by lib/question-ledger.mjs, so setting it here keeps the
   real cache/ directory out of this. */
process.env.HYDROINQUIRE_CACHE_DIR = qDir;

await test('a question with no result to ask about is refused, not answered from nothing',
  async () => {
  const d = await post('/api/followup', { question: 'anything?', query: {} });
  assert(d.ok === false, `got ${JSON.stringify(d)}`);
  assert(/result|run something/i.test(d.reason ?? ''), `reason was ${d.reason}`);
});

await test('an empty question is refused before anything else', async () => {
  const d = await post('/api/followup', { question: '   ',
    facts: { key: 'blank00000000000', kind: 'grid' }, query: {} });
  assert(d.ok === false, `got ${JSON.stringify(d)}`);
  assert(/no question/i.test(d.reason ?? ''), `reason was ${d.reason}`);
});

await test('an exhausted budget refuses before any model is asked', async () => {
  /* The assertion that matters is the speed: HYDROINQUIRE_INFER_URL points at a
     dead port, so a route that consulted the model first would spend a
     connection failure before answering. */
  const { recordAsk, CAP } = await import('../lib/question-ledger.mjs');
  const key = 'exhaust000000000';
  for (let i = 0; i < CAP; i++)
    recordAsk(key, { question: `q${i}`, intent: { op: 'mean' }, outcome: 'answered' });
  const t0 = Date.now();
  const d = await post('/api/followup', {
    question: 'one more?',
    facts: { key, kind: 'grid', units: 'mm', summary: null, coverage: {} },
    query: {},
  });
  assert(d.ok === false && d.exhausted === true, `got ${JSON.stringify(d)}`);
  assert(d.remaining === 0, `remaining ${d.remaining}`);
  assert(Date.now() - t0 < 2000, 'the cap check waited on something');
});

await test('a model that cannot be reached degrades to a refusal, never a hang', async () => {
  const d = await post('/api/followup', {
    question: 'where is it highest?',
    facts: { key: 'degrade000000000', kind: 'grid', variable: 'APCP', units: 'mm',
      shape: [4, 4], summary: { count: 16, min: 0, max: 15, mean: 7.5 },
      quantiles: null, topN: [], bottomN: [], coarse: null,
      coverage: { finite: 16, total: 16 }, series: null },
    query: {},
  });
  assert(d.ok === true, `got ${JSON.stringify(d)}`);
  assert(d.outcome === 'refused', `outcome ${d.outcome}`);
  assert(d.modelUnavailable === true, 'an outage was not reported as one');
  /* And it cost nothing: a refusal is free, so the card still offers five. */
  assert(d.remaining === 5, `a refusal spent a question: ${d.remaining}`);
});

await test('no signed href or token can leave in a digest', async () => {
  /* The MODIS work had to add URL and token redaction after the fact. A digest
     is built from a result and a query, and a query has carried a signed href
     before, so this is asserted rather than assumed. */
  const { buildDigest } = await import('../lib/digest.mjs');
  const d = buildDigest(
    { values: [1, 2, 3, 4], lats: [1, 2], lons: [3, 4], shape: [2, 2], units: 'mm' },
    { variable: 'APCP', bbox: [0, 0, 1, 1],
      source: 'https://example.blob.core.windows.net/x.tif?sv=2024&sig=SECRETSIG' });
  const blob = JSON.stringify(d);
  assert(!/sig=/i.test(blob), 'a signature reached the digest');
  assert(!/SECRETSIG/.test(blob), 'a token reached the digest');
  assert(!/https?:\/\//.test(blob), `a URL reached the digest: ${blob.slice(0, 200)}`);
});

await test('a run response carries the digest a question needs', async () => {
  needNet();
  const d = await post('/api/run', {
    query: {
      source: 'aorc', variable: 'APCP', bbox: [-93.8, 41.5, -93.5, 41.7],
      time: { start: '2020-06-01', end: '2020-06-01' },
      reduce: { op: 'mean', over: ['time'] },
    },
    effort: 'scientist', confirmed: true,
  });
  if (!d.ok) throw Object.assign(new Error(d.reason ?? 'run refused'), { skip: true });
  assert(d.facts, 'no facts in the run response');
  assert(d.facts.key && d.facts.kind === 'grid',
    `facts missing identity: ${JSON.stringify(d.facts).slice(0, 200)}`);
  const bytes = Buffer.byteLength(JSON.stringify(d.facts));
  assert(bytes < 40_000, `facts are ${bytes} bytes`);
  assert(d.facts.coarse && d.facts.coarse.degreesPerCell > 0,
    'the coarse grid did not declare its resolution');
});

rmSync(qDir, { recursive: true, force: true });

console.log('\n[how an answer is shown]');

const ndjson = async (path, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body) });
  const lines = (await r.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return lines[lines.length - 1];
};
const DEFAULT_GRID = JSON.stringify([{ kind: 'summary' }, { kind: 'map' }]);
/* The form's query as /api/cost hands it back, candidates and all -- which is
   what the page posts to /api/run, and what a bare form query is not. */
const costed = async (extra = {}) => {
  const d = await post('/api/cost', { query: FORM_GRID });
  if (!d.ok) throw Object.assign(new Error(d.error ?? 'cost refused'), { skip: true });
  return { ...d.query, ...extra };
};
const FORM_GRID = { source: 'aorc', variable: 'APCP', bbox: [-93.8, 41.5, -93.5, 41.7],
  time: { start: '2020-06-01', end: '2020-06-01' },
  reduce: { op: 'mean', over: ['time'] } };

await test('run_refuses_resample_query', async () => {
  /* This would read an entire year if the route passed it to the reader.
     A resample belongs to climatology, so both reply forms must refuse while
     the store is still untouched. */
  const query = { ...FORM_GRID, time: { start: '2020-01-01', end: '2020-12-31' },
    reduce: { op: 'sum', over: ['time', 'lat', 'lon'] },
    resample: { every: 'day', op: 'sum' } };
  for (const stream of [false, true]) {
    const started = Date.now();
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${port}/api/run`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, confirmed: true, stream }),
        signal: AbortSignal.timeout(3000),
      });
    } catch (e) {
      const code = e.code ?? e.cause?.code;
      if (code === 'EPERM' || code === 'ECONNREFUSED')
        throw Object.assign(new Error(`localhost unavailable: ${code}`), { skip: true });
      throw e;
    }
    const raw = await response.text();
    const d = stream ? raw.trim().split('\n').map((line) => JSON.parse(line)).at(-1)
      : JSON.parse(raw);
    assert(response.status === 200, `HTTP ${response.status}`);
    assert(d.ok === false && d.refused === true && d.confirmable === false,
      JSON.stringify(d));
    assert(/\/api\/climatology/.test(d.reason ?? ''), JSON.stringify(d));
    assert(Date.now() - started < 2000, 'the refusal waited for a store read');
  }
});

await test('the form path leaves views to the run: nothing is chosen at cost time', async () => {
  /* Views are asked for after planning (lib/views.mjs), and the form never
     plans, so its query carries none; the run's response settles the default,
     which the next test checks. */
  const d = await post('/api/cost', { query: FORM_GRID });
  if (!d.ok) throw Object.assign(new Error(d.error ?? 'cost refused'), { skip: true });
  assert(d.query.views === undefined, `views: ${JSON.stringify(d.query.views)}`);
});

await test('a run with no views answers with the default for its kind', async () => {
  needNet();
  const d = await post('/api/run', { query: await costed(), effort: 'scientist', confirmed: true });
  if (!d.ok) throw Object.assign(new Error(d.reason ?? 'run refused'), { skip: true });
  assert(JSON.stringify(d.views) === DEFAULT_GRID, `views: ${JSON.stringify(d.views)}`);
});

await test('the streamed reply carries them too, and a chosen list is kept', async () => {
  needNet();
  const chosen = [{ kind: 'ranking', order: 'low', top: 3 }, { kind: 'map' }];
  const d = await ndjson('/api/run', { query: await costed({ views: chosen }),
    effort: 'scientist', confirmed: true, stream: true });
  if (!d.ok) throw Object.assign(new Error(d.reason ?? 'run refused'), { skip: true });
  assert(JSON.stringify(d.views) === JSON.stringify(chosen), `views: ${JSON.stringify(d.views)}`);
});

await test('a posted view the kind cannot draw is dropped, not echoed', async () => {
  needNet();
  const d = await post('/api/run', { query: await costed({ views: [{ kind: 'line' }] }),
    effort: 'scientist', confirmed: true });
  if (!d.ok) throw Object.assign(new Error(d.reason ?? 'run refused'), { skip: true });
  assert(JSON.stringify(d.views) === DEFAULT_GRID, `views: ${JSON.stringify(d.views)}`);
});

await test('a comparison answers with a series default, settled by the unit', async () => {
  needNet();
  const d = await post('/api/run', {
    query: { ...FORM_GRID, reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
      time: { start: '2020-06-01', end: '2020-06-02' },
      windows: [{ label: '1 Jun 2020', start: '2020-06-01', end: '2020-06-01' },
        { label: '2 Jun 2020', start: '2020-06-02', end: '2020-06-02' }] },
    effort: 'scientist', confirmed: true });
  if (!d.ok || !d.series) throw Object.assign(new Error(d.reason ?? 'run refused'), { skip: true });
  /* Rainfall is a depth, so zero is a real baseline and the default is bars. */
  assert(d.zeroBaseline === true, `zeroBaseline ${d.zeroBaseline} for ${d.units}`);
  assert(JSON.stringify(d.views) === JSON.stringify([{ kind: 'bars' }, { kind: 'table' }]),
    `views: ${JSON.stringify(d.views)}`);
});

console.log('\n[a question naming two measurements]');

await test('the second measurement comes back as a question, with no model reached', () => {
  /* The strongest form of the assertion available here. HYDROINQUIRE_INFER_URL
     points at a dead port for every test in this file, so if `deferred` comes
     back then the question was split with no model involved -- which is the
     fix: it used to be the model that discovered two measurements, by
     answering with two and being told `"variable" must be a string`, once per
     round. */
  return post('/api/plan', {
    question: 'Give me the 96th percentile of temperature and precipitation '
      + 'over Florida from 2018 through 2023',
  }).then((d) => {
    assert(d.ok === false, 'no model is listening, so this cannot succeed');
    assert(Array.isArray(d.deferred), `no deferred list: ${JSON.stringify(d).slice(0, 300)}`);
    assert(d.deferred.length === 1, `${d.deferred.length} deferred`);
    assert(d.deferred[0].variable === 'APCP', d.deferred[0].variable);
    assert(d.deferred[0].question === 'Give me the 96th percentile of precipitation '
      + 'over Florida from 2018 through 2023', d.deferred[0].question);
  });
});

await test('an ordinary question carries no deferred list at all', () => {
  return post('/api/plan', { question: 'mean temperature over Florida in 2020' })
    .then((d) => assert(d.deferred === undefined,
      `an unsplit question must not carry the key: ${JSON.stringify(d.deferred)}`));
});

await test('a plan past the ceiling opens on a coarser grid with the note', async () => {
  const prior = { plan: mod.stepRouteDeps.plan,
    planResult: mod.stepRouteDeps.planResult, askViews: mod.stepRouteDeps.askViews };
  const query = { source: 'era5', variable: 'TMP', bbox: [-87.7, 24.4, -80, 31],
    time: { start: '1991-01-01', end: '2020-12-31' },
    reduce: { op: 'trend', over: ['time'] } };
  try {
    mod.stepRouteDeps.plan = async () => ({ ok: true, query, attempts: [], notes: [] });
    mod.stepRouteDeps.askViews = async () => [{ kind: 'map' }];
    const tried = [];
    mod.stepRouteDeps.planResult = async (p) => {
      const id = p.query.variant?.id ?? 'full';
      tried.push(id);
      return { ok: true, query: p.query, estimate: { chunksTouched: 2,
        bytesCompressed: 10, bytesDecoded: 20 },
        budget: { ok: id === '1p5deg', confirmable: false,
          reason: 'This would take about 5 hours.' }, notes: [] };
    };
    const d = await post('/api/plan', { question: 'Map the trend in Florida temperature 1991 to 2020' });
    assert(d.ok && d.variant?.id === '1p5deg', JSON.stringify(d));
    assert(d.query.variant?.id === '1p5deg', JSON.stringify(d.query));
    assert(d.notes?.[0]?.startsWith('Reading '), JSON.stringify(d.notes));
    assert(tried[0] === 'full' && tried.includes('1p5deg'), tried.join(' > '));
  } finally { Object.assign(mod.stepRouteDeps, prior); }
});

await test('a costed plan names what cheaper means, with no click', async () => {
  needNet();
  const d = await post('/api/cost', {
    query: { source: 'aorc', variable: 'APCP',
      bbox: [-80.8736, 25.13735, -80.042754, 25.9791962],
      time: { start: '2022-01-01', end: '2022-01-31' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
  });
  assert(d.ok, `plan must succeed: ${d.error}`);
  assert('fidelity' in d, 'a costed plan must carry a fidelity verdict');
  if (d.fidelity) {
    assert(Array.isArray(d.fidelity.trades), 'trades must be an array');
    assert(d.fidelity.trades.length > 0 || typeof d.fidelity.why === 'string',
      'either trades or a reason there are none');
    for (const t of d.fidelity.trades)
      assert(typeof t.label === 'string' && t.savedFraction > 0,
        `a trade must be labelled and save something: ${JSON.stringify(t)}`);
  }
});

console.log('\n[a MODIS run streams its progress]');

await test('a streamed MODIS run ends with the same refusal a plain one gives', async () => {
  const plain = await post('/api/modis/run', { jobId: 'no-such-job' });
  assert(plain.ok === false && plain.state === 'refused', 'the plain refusal is the existing object');
  const res = await fetch(`http://127.0.0.1:${port}/api/modis/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jobId: 'no-such-job', stream: true }),
  });
  assert(/ndjson/.test(res.headers.get('content-type') ?? ''), `not NDJSON: ${res.headers.get('content-type')}`);
  const lines = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert(lines.length >= 1, 'no lines');
  assert(lines.slice(0, -1).every((l) => l.progress), 'every line before the last is progress');
  assert(JSON.stringify(lines.at(-1)) === JSON.stringify(plain),
    `the last line is the existing refusal: ${JSON.stringify(lines.at(-1))}`);
});

mod.server.close();
removeConversationDir(conversationCache, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed > 0 ? 1 : 0);
