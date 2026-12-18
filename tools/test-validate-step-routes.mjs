#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cache = mkdtempSync(join(tmpdir(), 'hydroinquire-validate-steps-'));
process.env.HYDROINQUIRE_CACHE_DIR = cache;
process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_DECODE_THREADS = '0';
process.env.PORT = '0';
const { server, stepRouteDeps } = await import('../server.mjs');
const { draftSteps, reviseSteps } = await import('../lib/step-plan.mjs');
if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const post = async (path, body) => (await fetch(base + path, { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const postText = async (path, body) => (await fetch(base + path, { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).text();
const file = readFileSync(new URL('./fixtures/uploads/tmp.nc', import.meta.url));
const upload = async (conversation) => (await fetch(base + '/api/upload', { method: 'POST',
  headers: { 'x-file-name': 'tmp.nc', ...(conversation ? { 'x-conversation': conversation } : {}) },
  body: file })).json();
const place = { ok: true, bbox: [-112.39, 33.21, -111.61, 33.79],
  geometry: null, label: 'Phoenix' };
const question = "check my file's temperature against ERA5 for Phoenix on 2022-07-01 and 02";
const steps = [
  { id: 's1', kind: 'place', title: 'Find Phoenix', name: 'Phoenix' },
  { id: 's2', kind: 'fetch', title: 'Read file', ask: 'daily temperature in my file, one value per day', area: 's1' },
  { id: 's3', kind: 'fetch', title: 'Read ERA5', ask: 'daily temperature from ERA5, one value per day', area: 's1' },
  { id: 's4', kind: 'compare', title: 'Compare', of: ['s2', 's3'] },
];
const query = { source: 'era5', variable: 'TMP', bbox: place.bbox,
  time: { start: '2022-07-01', end: '2022-07-02' },
  windows: ['01', '02'].map(day => ({ label: `2022-07-${day}`,
    start: `2022-07-${day}`, end: `2022-07-${day}` })),
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
stepRouteDeps.draftSteps = (asked, opts) => draftSteps(asked, { ...opts,
  inferImpl: async () => JSON.stringify({ steps, choices: [] }) });
stepRouteDeps.reviseSteps = (asked, current, instruction, opts) => reviseSteps(
  asked, current, instruction, { ...opts,
    inferImpl: async () => JSON.stringify({ steps, choices: [] }) });
let planOptions;
stepRouteDeps.plan = async (ask, opts) => {
  planOptions = opts;
  const family = opts.extraFamilies?.[0];
  const native = family?.fileVariables?.find(variable => variable.measurement === 'TMP')?.name;
  return { ok: true, query: { ...query, source: opts.source ?? query.source,
    ...(family ? { candidates: [{ url: family.url, urls: [family.url],
      family: family.id, variable: native, wanted: 1, truncated: false }] } : {}) },
  attempts: [], notes: [], askedWindow: query.time };
};
const realPlanResult = stepRouteDeps.planResult;
stepRouteDeps.planResult = (p, ...rest) => p.query.source.startsWith('upload-')
  ? realPlanResult(p, ...rest)
  : { ok: true, query: p.query,
      estimate: { chunksTouched: 0, bytesCompressed: 0, bytesDecoded: 0 } };

try {
  const mine = await upload();
  assert.equal(mine.ok, true);
  const other = await upload();
  assert.equal(other.ok, true);
  const prepared = await post('/api/prepare', { question, conversation: mine.conversation,
    uploads: [mine.id], families: [], review: 'thorough' });
  assert.equal(prepared.state, 'steps', JSON.stringify(prepared));
  assert.equal(prepared.steps[1].source, `upload-${mine.id}`);
  assert.equal(prepared.steps[3].reference, 1);

  const fileRead = await post('/api/steps/prepare', { conversation: mine.conversation,
    uploads: [mine.id], step: prepared.steps[1], steps: prepared.steps, place });
  assert.equal(fileRead.ok, true, JSON.stringify(fileRead));
  assert.equal(fileRead.query.source, `upload-${mine.id}`);
  assert.deepEqual(planOptions.families, [`upload-${mine.id}`]);
  assert.equal(planOptions.source, `upload-${mine.id}`);
  assert.deepEqual(planOptions.extraFamilies?.map(f => f.id), [`upload-${mine.id}`]);
  assert.equal(fileRead.estimate.bytesCompressed, 0);

  const archiveRead = await post('/api/steps/prepare', { conversation: mine.conversation,
    uploads: [mine.id], step: prepared.steps[2], steps: prepared.steps, place });
  assert.equal(archiveRead.ok, true, JSON.stringify(archiveRead));
  assert(!planOptions.extraFamilies?.some(f => f.id === `upload-${mine.id}`),
    'the archive fetch never sees the upload as a candidate');

  const series = (values, units) => ({ units, facts: { variable: 'TMP' },
    series: values.map((value, i) => ({ start: `2022-07-0${i + 1}`,
      end: `2022-07-0${i + 1}`, value })) });
  const compared = await post('/api/steps/compute', { conversation: mine.conversation,
    step: prepared.steps[3], inputs: { s2: series([21, 22, 23], 'degC'),
      s3: series([293.15, 294.15, 295.15], 'K') } });
  assert.equal(compared.ok, true, JSON.stringify(compared));
  assert.equal(compared.result.difference.sign, 'file-minus-reference');
  assert.equal(compared.result.difference.bias, 1);

  for (const path of ['/api/steps/prepare', '/api/steps/revise']) {
    const body = path.endsWith('revise') ? { question, steps: prepared.steps,
      instruction: 'keep the same steps' } : { step: prepared.steps[1],
      steps: prepared.steps, place };
    for (const ownership of [
      { conversation: other.conversation, uploads: [mine.id] },
      { conversation: other.conversation, uploads: [],
        ...(path.endsWith('revise') ? { pinned: [`upload-${mine.id}`] } : {}) },
    ]) {
      const denied = await post(path, { ...body, ...ownership });
      assert.equal(denied.ok, false, JSON.stringify(denied));
      assert.equal(denied.reason, 'That uploaded file is not part of this conversation.');
    }
  }

  const unchanged = await postText('/api/steps/prepare', { conversation: mine.conversation,
    step: prepared.steps[2], steps: prepared.steps, place });
  const emptyUploads = await postText('/api/steps/prepare', { conversation: mine.conversation,
    uploads: [], step: prepared.steps[2], steps: prepared.steps, place });
  assert.equal(emptyUploads, unchanged, 'step replies without uploads remain byte for byte the same');
  console.log('validation step routes: OK');
} finally {
  await new Promise(resolve => server.close(resolve));
  rmSync(cache, { recursive: true, force: true });
}
