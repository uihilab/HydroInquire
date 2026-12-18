#!/usr/bin/env node
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_CACHE_DIR = mkdtempSync(join(tmpdir(), 'hydroinquire-difference-map-'));
process.env.PORT = '0';
const { server } = await import('../server.mjs');
if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
after(() => new Promise((resolve) => server.close(resolve)));

test('Task 6: /api/steps/compute returns a difference map from two maps', async () => {
  const makeMap = (values) => ({ values, shape: [2, 2], lats: [0, .25], lons: [0, .25],
    units: 'degC', facts: { variable: 'TMP', window: { start: '2022-07-01', end: '2022-07-02' } } });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/steps/compute`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ step: { id: 's4', kind: 'difference-map', of: ['s2', 's3'], reference: 1 },
      inputs: { s2: makeMap([2, 3, 4, 5]), s3: makeMap([1, 2, 3, 4]) } }),
  });
  const data = await response.json();
  assert.equal(data.ok, true, data.reason);
  assert.deepEqual(data.result.values, [1, 1, 1, 1]);
  assert.equal(data.result.stats.n, 4);
});
