#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withDataKeys } from '../lib/data-keys.mjs';
import { rangeOnCoord } from '../lib/reduce.mjs';
import { CDS_TS_PROCESS } from '../lib/sources/cds-timeseries.mjs';
import { variantsFor, useVariant, cellCount, cdsCell, keyedEstimate } from '../lib/source-templates.mjs';

process.env.HYDROINQUIRE_CACHE_DIR = mkdtempSync(join(tmpdir(), 'hydroinquire-cds-variant-'));

const q = { source: 'era5', variable: 'TMP', bbox: [4.349, 50.859, 4.351, 50.861],
  time: { start: '2019-07-01', end: '2019-07-02' },
  reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
  stages: [{ kind: 'group', by: 'month' }] };
const row = (query) => variantsFor('era5', query).find((v) => v.id === 'cds-point');
assert.match(row(q).why, /needs a CDS key/);
await withDataKeys({ cds: 'SENTINEL-KEY-123' }, async () => {
  assert.equal(row(q).canAnswer, true);
  assert.equal(cellCount(q.bbox), 1);
  assert.deepEqual(cdsCell(q.bbox), [50.75, 4.25]);
  const london = { ...q, bbox: [-0.76, 51.212, 0.814, 51.812] };
  assert.equal(cellCount(london.bbox), 21);
  assert.match(row(london).why, /covers 21 cells/);
  assert.match(row({ ...q, variable: 'TCDC' }).why, /does not carry TCDC/);
  const lonAxis = Float64Array.from({ length: 1440 }, (_, i) => i * 0.25);
  const edgeBox = [4.374, 50.859, 4.376, 50.861];
  const selected = rangeOnCoord(lonAxis, edgeBox[0], edgeBox[2], true);
  assert.equal(cellCount(edgeBox), selected.i1 - selected.i0 + 1);
  const taken = useVariant('era5', q, 'cds-point');
  assert.equal(taken.source, CDS_TS_PROCESS);
  assert.deepEqual(taken.stages, q.stages);
  assert.equal(taken.variable, q.variable);
  assert.equal(taken.variant.keyed, 'cds');
  assert.match(taken.variant.coverage.end, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(taken.variant.cell, [50.75, 4.25]);
  assert.deepEqual(useVariant('era5', { ...q, bbox: edgeBox }, 'cds-point').variant.cell,
    cdsCell(edgeBox));
  assert.equal(taken.candidates.length, 1);
  assert.equal(taken.candidates[0].url, CDS_TS_PROCESS);
  assert.deepEqual(taken.time, q.time);
  assert.deepEqual(keyedEstimate(taken), { seconds: 180, requests: 1,
    chunksTouched: 0, bytesDecoded: 0,
    note: 'exact hourly; CDS queue usually a few minutes; uses your CDS key' });
});
if (process.env.HYDROINQUIRE_NO_LOCALHOST === '1') {
  console.log('CDS cost-route check SKIP (localhost is unavailable)');
} else {
  process.env.PORT = '0';
  process.env.HYDROINQUIRE_NO_WARMUP = '1';
  const { server } = await import('../server.mjs');
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try {
    const reply = await fetch(`http://127.0.0.1:${server.address().port}/api/cost`, {
      method: 'POST', headers: { 'content-type': 'application/json',
        'x-hydroinquire-data-keys': encodeURIComponent(JSON.stringify({ cds: 'SENTINEL-KEY-123' })) },
      body: JSON.stringify({ query: q, variant: 'cds-point', effort: 'scientist' }),
    });
    const result = await reply.json();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.estimate.seconds, 180);
    assert.equal(result.budget.confirmable, true);
    assert.equal(result.budget.ok, false);
  } finally { await new Promise((resolve) => server.close(resolve)); }
}
console.log('CDS variant OK');
