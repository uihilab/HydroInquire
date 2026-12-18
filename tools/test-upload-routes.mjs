#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidatesFor, fileCountForCost } from '../lib/source-templates.mjs';
import { buildPrompt } from '../lib/planner.mjs';

const cache = mkdtempSync(join(tmpdir(), 'hydroinquire-upload-routes-'));
process.env.HYDROINQUIRE_CACHE_DIR = cache;
process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_DECODE_THREADS = '0';
process.env.PORT = '0';
const { server, isLoopback } = await import('../server.mjs');
if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const fixture = name => readFileSync(new URL(`./fixtures/uploads/${name}`, import.meta.url));
const post = async (path, body, headers = {}) => (await fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
})).json();
const upload = async (name, conversation) => (await fetch(base + '/api/upload', {
  method: 'POST', headers: { 'x-file-name': name, ...(conversation ? { 'x-conversation': conversation } : {}) },
  body: fixture(name),
})).json();
const uploadAs = async (fixtureName, name, conversation) => (await fetch(base + '/api/upload', {
  method: 'POST', headers: { 'x-file-name': name, 'x-conversation': conversation },
  body: fixture(fixtureName),
})).json();
let passed = 0, failed = 0;
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (error) { failed++; console.log('FAIL'); console.error(error.stack ?? error); }
}
function assert(value, message = 'assertion failed') { if (!value) throw new Error(message); }

console.log('upload routes\n');
let nc, renamedGrib;
await test('upload stores a NetCDF file and returns a mapped family', async () => {
  nc = await upload('tmp.nc');
  assert(nc.ok && nc.id && nc.conversation, JSON.stringify(nc));
  assert(nc.family.variables.includes('TMP'), JSON.stringify(nc.family));
});
await test('unknown file content is refused by the upload route', async () => {
  const response = await fetch(base + '/api/upload', { method: 'POST',
    headers: { 'x-file-name': 'fake.nc', 'x-conversation': nc.conversation }, body: 'hello world' });
  const result = await response.json();
  assert(!result.ok && result.code === 'unknown-type', JSON.stringify(result));
});
await test('content determines the reader even when the supplied suffix is wrong', async () => {
  renamedGrib = await uploadAs('tmp.grb2', 'temperatures.nc', nc.conversation);
  assert(renamedGrib.ok && renamedGrib.family.format === 'grib2', JSON.stringify(renamedGrib));
  assert(renamedGrib.family.url.endsWith('.grb2'), renamedGrib.family.url);
});
await test('range and HEAD reads work for owned loopback files', async () => {
  const url = `${base}/uploads/${nc.id}/tmp.nc`;
  const range = await fetch(url, { headers: { Range: 'bytes=0-7' } });
  assert(range.status === 206 && (await range.arrayBuffer()).byteLength === 8);
  const head = await fetch(url, { method: 'HEAD' });
  assert(head.status === 200 && Number(head.headers.get('content-length')) === fixture('tmp.nc').length);
});
await test('zipped Zarr entries are served from the unpacked store', async () => {
  const zarr = await upload('tmp.zarr.zip', nc.conversation);
  assert(zarr.ok && zarr.family.format === 'zarr', JSON.stringify(zarr));
  const response = await fetch(`${base}/uploads/${zarr.id}/store/.zgroup`);
  assert(response.ok && JSON.parse(await response.text()).zarr_format === 2);
});
await test('the loopback predicate excludes a remote socket', () => {
  assert(isLoopback('127.0.0.1') && isLoopback('::1') && isLoopback('::ffff:127.0.0.1'));
  assert(!isLoopback('10.0.0.5'));
});
await test('list, mapping and removal stay inside one conversation', async () => {
  const second = await upload('tmp.nc', nc.conversation);
  assert(second.ok && second.id !== nc.id);
  const list = await (await fetch(`${base}/api/uploads?conversation=${nc.conversation}`)).json();
  assert(list.uploads.some(item => item.id === second.id));
  const foreign = await (await fetch(`${base}/api/uploads?conversation=abcdef1234567890`)).json();
  assert(!foreign.uploads.some(item => item.id === second.id));
  const changed = await post(`/api/upload/${second.id}/mapping`,
    { conversation: nc.conversation, mapping: { t2m: null } });
  assert(changed.ok && changed.family.variables.includes('t2m') && !changed.family.variableMap.TMP);
  const denied = await post(`/api/upload/${second.id}/mapping`,
    { conversation: 'abcdef1234567890', mapping: { t2m: 'TMP' } });
  assert(!denied.ok);
  const removed = await (await fetch(`${base}/api/upload/${second.id}?conversation=${nc.conversation}`,
    { method: 'DELETE' })).json();
  assert(removed.ok);
  const stillReadable = await fetch(`${base}/uploads/${nc.id}/tmp.nc`, { headers: { Range: 'bytes=0-0' } });
  assert(stillReadable.status === 206);
});
await test('the model description names only the file variable and mapping', () => {
  const prompt = buildPrompt('temperature in Phoenix', {}, [nc.family]);
  assert(prompt.includes('t2m (= TMP, K)'), prompt);
  assert(!prompt.includes('band_1 (=') && !prompt.includes('Temperature (='));
});
await test('another conversation cannot attach the upload to prepare', async () => {
  const other = 'abcdef1234567890';
  const reply = await post('/api/prepare', { question: 'mean temperature in Phoenix on 2022-07-01',
    conversation: other, uploads: [nc.id] });
  assert(!reply.ok && reply.reason === 'That uploaded file is not part of this conversation.', JSON.stringify(reply));
});
await test('a custom family cannot impersonate an uploaded family', async () => {
  const reply = await post('/api/prepare', { question: 'mean temperature in Phoenix on 2022-07-01',
    conversation: 'abcdef1234567890', customFamilies: [nc.family] });
  assert(!reply.ok && reply.reason === 'That uploaded file is not part of this conversation.', JSON.stringify(reply));
});
await test('climatology and fidelity reject another conversation upload', async () => {
  const query = { source: nc.family.id, variable: 't2m', extraFamilies: [nc.family],
    candidates: [{ family: nc.family.id, variable: 't2m', url: nc.family.url, urls: [nc.family.url] }],
    bbox: [-112.4, 33.2, -111.6, 33.8], time: { start: '2022-07-01', end: '2022-07-02' },
    reduce: { op: 'mean', over: ['lat', 'lon'] }, resample: { every: 'day', op: 'mean' } };
  const conversation = 'abcdef1234567890';
  const climate = await post('/api/climatology', { conversation, query });
  assert(!climate.ok && climate.reason === 'That uploaded file is not part of this conversation.', JSON.stringify(climate));
  const fidelity = await post('/api/fidelity', { conversation, query });
  assert(!fidelity.ok && fidelity.why === 'That uploaded file is not part of this conversation.', JSON.stringify(fidelity));
});
await test('one NetCDF file covers a two-day window in discovery and cost', () => {
  const query = { bbox: [-112.4, 33.2, -111.6, 33.8], variable: 'TMP',
    time: { start: '2022-07-01', end: '2022-07-02' }, extraFamilies: [nc.family] };
  const candidates = candidatesFor(query, { families: [nc.family.id] });
  assert(candidates.length === 1 && candidates[0].urls.length === 1, JSON.stringify(candidates));
  assert(fileCountForCost({ ...query, source: nc.family.id, urls: candidates[0].urls,
    windows: [query.time, query.time] }, 'netcdf4').files === 1);
});
await test('a one-day question on the first or last day of the file finds it', () => {
  /* Every other test asked about two days. A single day on the first day was
     refused live (2026-12-11): coverage carried full timestamps, and
     "2022-07-01" sorts before "2022-07-01T00:00:00Z". */
  for (const day of ['2022-07-01', '2022-07-02']) {
    const candidates = candidatesFor({ bbox: [-112.3, 33.3, -111.9, 33.9], variable: 'TMP',
      time: { start: day, end: day }, extraFamilies: [nc.family] }, { families: [nc.family.id] });
    assert(candidates.length === 1 && candidates[0].urls.length === 1, `${day}: ${JSON.stringify(candidates)}`);
  }
  const before = candidatesFor({ bbox: [-112.3, 33.3, -111.9, 33.9], variable: 'TMP',
    time: { start: '2022-06-30', end: '2022-06-30' }, extraFamilies: [nc.family] }, { families: [nc.family.id] });
  assert(before.length === 0, 'a day before the file must not find it');
});
await test('another conversation cannot run an upload URL supplied in a query', async () => {
  const query = { source: nc.family.id, variable: 'TMP', time: { start: '2022-07-01', end: '2022-07-02' },
    bbox: [-112.4, 33.2, -111.6, 33.8], reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
    candidates: [{ url: nc.family.url, urls: [nc.family.url], family: nc.family.id, variable: 't2m' }] };
  const reply = await post('/api/run', { conversation: 'abcdef1234567890', query });
  assert(!reply.ok && reply.reason === 'That uploaded file is not part of this conversation.', JSON.stringify(reply));
  const cost = await post('/api/cost', { conversation: 'abcdef1234567890', query });
  assert(!cost.ok && cost.reason === 'That uploaded file is not part of this conversation.', JSON.stringify(cost));
});

const modelSettings = { worker: { provider: 'openai', model: 'fake' },
  reasoning: { provider: 'openai', model: 'fake' }, keys: { openai: 'test', anthropic: '' } };
const modelHeaders = { 'x-hydroinquire-models': JSON.stringify(modelSettings) };
const question = 'mean temperature over -112.39, 33.21, -111.61, 33.79 from 2022-07-01 to 2022-07-02';
async function withFakeModel(source, variable, fn, region = 'Phoenix') {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== 'https://api.openai.com/v1/chat/completions')
      return realFetch(input, init);
    const prompt = JSON.parse(init.body).messages[0].content;
    let answer;
    if (prompt.includes('You translate a climate question')) answer = {
      source, variable, op: 'mean', over: 'whole-area', region,
      bbox: region === 'Denver' ? [-105.1, 39.6, -104.8, 39.9] : [-112.39, 33.21, -111.61, 33.79],
    };
    else if (prompt.includes('Answer with one JSON object and nothing else:')) answer = {
      op: 'mean', over: 'space', viz: 'map', needs: 'new-run',
      why: 'A map needs a value for each cell.',
    };
    else if (prompt.includes('You pick chart types')) answer = { views: [{ kind: 'table' }] };
    else answer = { expected_statistic: 'mean', expected_scope: 'one-number',
      expected_quantity: variable, expected_grouping: 'none' };
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
  };
  try { return await fn(); } finally { globalThis.fetch = realFetch; }
}
const expected = JSON.parse(fixture('expected.json').toString('utf8'));
const gribSteps = fixture('tmp.grb2').toString('latin1').match(/GRIB/g)?.length ?? 0;
assert(gribSteps === 48, `GRIB2 fixture has ${gribSteps} steps, expected 48`);
function pointInRing(ring, lon, lat) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) &&
      lon < xi + (lat - yi) * (xj - xi) / (yj - yi)) inside = !inside;
  }
  return inside;
}
function pointInOutline(geometry, lon, lat) {
  if (!geometry) return true;
  const polygons = geometry.type === 'MultiPolygon'
    ? geometry.coordinates : [geometry.coordinates];
  return polygons.some(rings => pointInRing(rings[0], lon, lat) &&
    !rings.slice(1).some(hole => pointInRing(hole, lon, lat)));
}
function fixtureMean(run, window, steps, geometry) {
  const start = Date.parse(expected.start);
  const from = Date.parse(window.start);
  const through = Date.parse(window.end) + (/^\d{4}-\d{2}-\d{2}$/.test(window.end) ? 86_399_999 : 0);
  let sum = 0, count = 0;
  for (let t = 0; t < steps; t++) {
    const at = start + t * 3_600_000;
    if (at < from || at > through) continue;
    for (const lat of run.lats) for (const lon of run.lons) {
      if (!pointInOutline(geometry, lon, lat)) continue;
      const y = Math.round((34 - 0.8 / expected.height / 2 - lat) / (0.8 / expected.height));
      const x = Math.round((lon - (-112.4 + 0.8 / expected.width / 2)) / (0.8 / expected.width));
      assert(y >= 0 && y < expected.height && x >= 0 && x < expected.width,
        `run cell ${lat}, ${lon} lies outside the fixture`);
      sum += 290 + t * 0.25 + (y * expected.width + x) * 0.01;
      count++;
    }
  }
  assert(count > 0, `no fixture cells in ${JSON.stringify(window)}`);
  return sum / count;
}
async function answerUpload(entry, asked = question) {
  return withFakeModel(entry.family.id, 'TMP', async () => {
    const prepared = await post('/api/prepare', {
      question: asked, conversation: entry.conversation, uploads: [entry.id],
    }, modelHeaders);
    assert(prepared.ok && prepared.query, `prepare: ${JSON.stringify(prepared)}`);
    const cost = await post('/api/cost', { conversation: entry.conversation, query: prepared.query }, modelHeaders);
    assert(cost.ok && cost.estimate?.bytesCompressed === 0, `cost: ${JSON.stringify(cost)}`);
    assert((cost.notes ?? []).some(note => /already on this server/i.test(note)));
    assert(cost.query.bboxSource === 'geocoder-outline' && cost.query.geometry,
      `expected Phoenix outline: ${JSON.stringify(cost.query)}`);
    assert(!(cost.notes ?? []).some(note => note.includes('null')),
      `cost note names a null place: ${JSON.stringify(cost.notes)}`);
    /* The fixture's west column (-112.32) lies outside Phoenix's outline, so
       the oracle must drop it: a whole-box mean would pass a reader that
       ignores the outline. */
    assert(!pointInOutline(cost.query.geometry, -112.32, 33.6) &&
      pointInOutline(cost.query.geometry, -112.0, 33.76),
      'the west fixture column should lie outside the Phoenix outline, the east inside');
    const run = await post('/api/run', { conversation: entry.conversation, question: asked,
      query: cost.query, askedWindow: cost.askedWindow ?? prepared.askedWindow,
      pinnedSource: entry.family.id, confirmed: true, effort: 'scientist-guided' }, modelHeaders);
    const steps = entry.family.format === 'grib2' ? gribSteps : expected.steps;
    assert(run.ok && Math.abs(run.summary?.mean - fixtureMean(run, cost.query.time, steps,
      cost.query.geometry)) < 1e-4,
      `run: ${JSON.stringify(run)}`);
    return { prepared, cost, run };
  });
}
const oneDayQuestion = 'What was the mean temperature in Phoenix on 2022-07-01?';
await test('NetCDF4 upload answers the first day alone', async () => {
  const { run } = await answerUpload(nc, oneDayQuestion);
  assert(Math.abs(run.summary.mean - 292.99) < 1e-4, JSON.stringify(run.summary));
});
await test('NetCDF3 upload answers the first day alone', async () => {
  const nc3 = await upload('tmp.nc3', nc.conversation);
  assert(nc3.ok && nc3.family.format === 'netcdf3', JSON.stringify(nc3));
  const { run, cost } = await answerUpload(nc3, oneDayQuestion);
  assert(Math.abs(run.summary.mean - 292.99) < 1e-4, JSON.stringify(run.summary));
  assert(cost.estimate.files === 1, JSON.stringify(cost.estimate));
  assert(run.stats.filesRead === 1, JSON.stringify(run.stats));
});
await test('zipped Zarr upload answers the first day alone', async () => {
  const zarr = await upload('tmp.zarr.zip', nc.conversation);
  const { run } = await answerUpload(zarr, oneDayQuestion);
  assert(Math.abs(run.summary.mean - 292.99) < 1e-4, JSON.stringify(run.summary));
});
await test('NetCDF upload answers a two-day mean through prepare, cost and run', async () => {
  const { run } = await answerUpload(nc);
  assert(run.segments?.some(s => s.title?.startsWith('From your uploaded file tmp.nc')),
    `answer source line: ${JSON.stringify(run.segments)}`);
});
await test('a map follow-up reads the same local upload with no outside bytes', async () => {
  const { run, cost: firstCost } = await answerUpload(nc);
  await withFakeModel(nc.family.id, 'TMP', async () => {
    const followup = await post('/api/followup', { conversation: nc.conversation,
      question: 'show that as a map', facts: run.facts, query: firstCost.query,
      readSources: run.readSources }, modelHeaders);
    assert(followup.outcome === 'proposed' && followup.query?.source === nc.family.id,
      `follow-up: ${JSON.stringify(followup)}`);
    const cost = await post('/api/cost', { conversation: nc.conversation,
      query: followup.query }, modelHeaders);
    assert(cost.ok && cost.estimate?.bytesCompressed === 0, `follow-up cost: ${JSON.stringify(cost)}`);
    const map = await post('/api/run', { conversation: nc.conversation,
      question: 'show that as a map', query: cost.query, confirmed: true,
      effort: 'scientist-guided' }, modelHeaders);
    assert(map.ok && map.stats?.bytesCompressed === 0,
      `follow-up read: ${JSON.stringify(map)}`);
  });
});
await test('a place partly or wholly beyond the upload box is refused in words', async () => {
  await withFakeModel(nc.family.id, 'TMP', async () => {
    const result = await post('/api/prepare', { question: 'mean temperature in Denver on 2022-07-01',
      conversation: nc.conversation, uploads: [nc.id] }, modelHeaders);
    assert(!result.ok && result.reason?.includes(
      'Your file covers 33.2–34.0° N, 112.4–111.6° W; Denver is outside it.'),
      JSON.stringify(result));
  }, 'Denver');
});
await test('dates beyond the upload window are refused with both date ranges', async () => {
  await withFakeModel(nc.family.id, 'TMP', async () => {
    const result = await post('/api/prepare', { question: 'mean temperature in Phoenix on 2023-07-01',
      conversation: nc.conversation, uploads: [nc.id] }, modelHeaders);
    assert(!result.ok && /Your file covers 2022-07-01–2022-07-02; you asked about 2023-07-01\./.test(result.reason ?? ''),
      JSON.stringify(result));
  });
});
await test('GRIB2 upload reads Temperature through the TMP variable mapping', async () => {
  const grib = await upload('tmp.grb2', nc.conversation);
  assert(grib.ok && grib.family.variableMap.TMP === 'Temperature', JSON.stringify(grib));
  const index = await fetch(`${base}/uploads/${grib.id}/tmp.grb2.idx`);
  assert(index.ok && (await index.text()).includes(':Temperature:2 m above ground:'));
  await answerUpload(grib);
  await answerUpload(renamedGrib);
  const { run } = await answerUpload(grib, oneDayQuestion);
  assert(Math.abs(run.summary.mean - 292.99) < 1e-4, JSON.stringify(run.summary));
});
await test('an undated GeoTIFF can be prepared without asking for dates', async () => {
  const tiff = await upload('tmp.tif', nc.conversation);
  assert(tiff.ok && tiff.family.coverage.start === null, JSON.stringify(tiff));
  const mapped = await post(`/api/upload/${tiff.id}/mapping`,
    { conversation: tiff.conversation, mapping: { band_1: 'TMP' } });
  assert(mapped.ok && mapped.family.variableMap.TMP === 'band_1', JSON.stringify(mapped));
  await withFakeModel(tiff.family.id, 'TMP', async () => {
    const result = await post('/api/prepare', { question: 'mean value over -112.39, 33.21, -111.61, 33.79',
      conversation: tiff.conversation, uploads: [tiff.id] }, modelHeaders);
    assert(result.ok && result.query, JSON.stringify(result));
  });
});
await test('an undated GeoTIFF over Phoenix averages only the cells inside the outline', async () => {
  /* Live 2026-12-11 the GeoTIFF read averaged every pixel the box touched
     (15) with centres placed across the requested box; the other formats keep
     the 6 whose centres are inside Phoenix's outline. */
  const tiff = await upload('tmp.tif', nc.conversation);
  const mapped = await post(`/api/upload/${tiff.id}/mapping`,
    { conversation: tiff.conversation, mapping: { band_1: 'TMP' } });
  await withFakeModel(mapped.family.id, 'TMP', async () => {
    const asked = 'mean temperature in Phoenix';
    const prepared = await post('/api/prepare', { question: asked,
      conversation: tiff.conversation, uploads: [tiff.id] }, modelHeaders);
    assert(prepared.ok && prepared.query, `prepare: ${JSON.stringify(prepared)}`);
    const cost = await post('/api/cost', { conversation: tiff.conversation, query: prepared.query }, modelHeaders);
    assert(cost.ok && cost.query.geometry, `cost: ${JSON.stringify(cost)}`);
    const run = await post('/api/run', { conversation: tiff.conversation, question: asked,
      query: cost.query, askedWindow: cost.askedWindow ?? prepared.askedWindow,
      pinnedSource: mapped.family.id, confirmed: true, effort: 'scientist-guided' }, modelHeaders);
    const inside = [];
    for (let y = 0; y < expected.height; y++) for (let x = 0; x < expected.width; x++) {
      const lat = 34 - (y + 0.5) * 0.8 / expected.height, lon = -112.4 + (x + 0.5) * 0.8 / expected.width;
      if (pointInOutline(cost.query.geometry, lon, lat)) inside.push(y * expected.width + x);
    }
    assert(inside.length === 6, `expected 6 fixture cells inside Phoenix, got ${inside}`);
    const oracle = 290 + inside.reduce((a, c) => a + c, 0) / inside.length * 0.01;
    assert(run.ok && Math.abs(run.summary?.mean - oracle) < 1e-4,
      `run mean ${run.summary?.mean}, oracle ${oracle}: ${JSON.stringify(run).slice(0, 600)}`);
    assert((run.notes ?? []).some((note) => /the file gives no units for band_1/.test(note)),
      `no units note: ${JSON.stringify(run.notes)}`);
  }, 'Phoenix');
});
await test('an undated GeoTIFF is not refused for a date outside the NetCDF window', async () => {
  const tiff = await upload('tmp.tif', nc.conversation);
  const mapped = await post(`/api/upload/${tiff.id}/mapping`,
    { conversation: tiff.conversation, mapping: { band_1: 'TMP' } });
  assert(mapped.ok && mapped.family.coverage.start === null);
  await withFakeModel(mapped.family.id, 'TMP', async () => {
    const result = await post('/api/prepare', { question: 'mean temperature in Phoenix on 2023-07-01',
      conversation: tiff.conversation, uploads: [tiff.id] }, modelHeaders);
    assert(result.ok && result.query, JSON.stringify(result));
  });
});
await test('a model named variable absent from the file is refused with available names', async () => {
  await withFakeModel(nc.family.id, 'APCP', async () => {
    const result = await post('/api/prepare', { question: question.replace('temperature', 'rainfall'), conversation: nc.conversation,
      uploads: [nc.id] }, modelHeaders);
    assert(!result.ok && /t2m/.test(result.reason ?? ''), JSON.stringify(result));
  });
});

for (const [label, source] of [['no source', undefined], ['catalog source', 'hrrr'],
  ['upload source', nc.family.id]]) {
  for (const [name, question, variable, region, expectedReason] of [
    ['missing variable', 'How much rain fell in Phoenix on 2022-07-01?', 'APCP', 'Phoenix',
      'Your file has t2m, but no precipitation.'],
    ['outside place', 'What was the mean temperature in Denver on 2022-07-01?', 'TMP', 'Denver',
      'Your file covers 33.2–34.0° N, 112.4–111.6° W; Denver is outside it.'],
    ['outside dates', 'What was the mean temperature in Phoenix on 2023-07-01?', 'TMP', 'Phoenix',
      'Your file covers 2022-07-01–2022-07-02; you asked about 2023-07-01.'],
  ]) {
    await test(`${label} draft refuses ${name} with upload wording`, async () => {
      await withFakeModel(source, variable, async () => {
        const result = await post('/api/prepare', { question, conversation: nc.conversation,
          uploads: [nc.id], families: [], review: 'thorough' }, modelHeaders);
        assert(!result.ok && result.reason?.includes(expectedReason), JSON.stringify(result));
        /* A refusal written for people is shown as written, with no "could not build a
           valid query:" in front of it. */
        assert(result.reason.startsWith(expectedReason), result.reason);
        assert(!result.suggestion?.startsWith('Nothing you picked can answer this.'),
          JSON.stringify(result));
      }, region);
    });
  }
}

for (const [label, source] of [['no source', undefined], ['catalog source', 'hrrr']]) {
  await test(`${label} draft reads the upload for a covered question`, async () => {
    await withFakeModel(source, 'TMP', async () => {
      const asked = 'What was the mean temperature in Phoenix on 2022-07-01?';
      const prepared = await post('/api/prepare', { question: asked,
        conversation: nc.conversation, uploads: [nc.id], families: [], review: 'thorough' }, modelHeaders);
      assert(prepared.ok && prepared.query?.source === nc.family.id, JSON.stringify(prepared));
      const cost = await post('/api/cost', { conversation: nc.conversation,
        query: prepared.query }, modelHeaders);
      assert(cost.ok, JSON.stringify(cost));
      const run = await post('/api/run', { conversation: nc.conversation, question: asked,
        query: cost.query, askedWindow: cost.askedWindow ?? prepared.askedWindow,
        confirmed: true, effort: 'scientist-guided' }, modelHeaders);
      assert(run.ok && run.readSources?.length === 1 && run.readSources[0] === nc.family.id,
        JSON.stringify(run));
    });
  });
}
await test('upload-only planning picks the attached file that holds the drafted variable', async () => {
  const first = await upload('tmp.nc', nc.conversation);
  assert(first.ok, JSON.stringify(first));
  const unmapped = await post(`/api/upload/${first.id}/mapping`,
    { conversation: nc.conversation, mapping: { t2m: null } });
  assert(unmapped.ok && !unmapped.family.variables.includes('TMP'), JSON.stringify(unmapped));
  await withFakeModel('hrrr', 'TMP', async () => {
    const prepared = await post('/api/prepare', {
      question: 'What was the mean temperature in Phoenix on 2022-07-01?',
      conversation: nc.conversation, uploads: [first.id, nc.id], families: [], review: 'thorough',
    }, modelHeaders);
    assert(prepared.ok && prepared.query?.source === nc.family.id, JSON.stringify(prepared));
  });
});

await new Promise(resolve => server.close(resolve));
rmSync(cache, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
