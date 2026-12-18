import '../lib/env.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.HYDROINQUIRE_CACHE_DIR = mkdtempSync(join(tmpdir(), 'hydroinquire-family-prepare-'));
process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';
process.env.HYDROINQUIRE_OFFLINE = '1';
process.env.PORT = '0';
const { planFamilyQuestion } = await import('../lib/family-plan.mjs');

const items = [{ id: 'MOD11A2.A2010001.h10v04', collection: 'modis-11A2-061' }];
const SPAIN = [-9.4, 35.9, 3.4, 43.8];
const outline = { type: 'Polygon', coordinates: [[[-9, 36], [3, 36], [3, 43], [-9, 36]]] };
const yearly = Array.from({ length: 18 }, (_, i) => ({
  label: String(2003 + i), start: `${2003 + i}-01-01`, end: `${2003 + i}-12-31`,
}));
const baseQuery = {
  bbox: SPAIN, geometry: outline, region: 'Spain',
  time: { start: '2003-01-01', end: '2020-12-31' }, months: null,
  windows: yearly, reduce: { op: 'mean', over: ['time', 'lat', 'lon'] },
};
const question = 'How did yearly mean daytime land surface temperature in Spain change from 2003 to 2020?';
const views = [{ kind: 'line', fit: true }];
const noNetwork = {
  planImpl: async () => ({ ok: true, query: baseQuery }),
  askViewsImpl: async () => views,
  searchImpl: async () => items,
};

console.log('\nMODIS family planning');
{
  let searched;
  const out = await planFamilyQuestion({ family: 'MODIS', question }, {
    ...noNetwork, searchImpl: async (q) => { searched = q; return items; },
  });
  assert.deepEqual(searched, { family: 'MODIS', bbox: SPAIN,
    start: '2003-01-01', end: '2020-12-31', platform: 'terra' });
  assert.equal(out.place, 'Spain');
  assert.deepEqual(out.geometry, outline);
  assert.deepEqual(out.windows, yearly);
  assert.deepEqual(out.reduce, baseQuery.reduce);
  assert.deepEqual(out.views, views);
  assert.equal(out.itemCount, 1);
  assert.equal(JSON.stringify(out).includes('href'), false);
}
{
  const conusQuestion = 'Mean MODIS land surface temperature over CONUS from 2003 to 2020';
  let plannerOptions;
  const out = await planFamilyQuestion({ family: 'MODIS', question: conusQuestion }, {
    ...noNetwork,
    planImpl: async (_question, options) => {
      plannerOptions = options;
      return { ok: true, query: baseQuery };
    },
  });
  assert.deepEqual(plannerOptions.bbox, [-124.848974, 24.396308, -66.885444, 49.384358]);
  assert.equal(plannerOptions.bboxLabel, 'Contiguous United States');
  assert.equal(out.place, 'Contiguous United States');
  assert.deepEqual(out.bbox, [-124.848974, 24.396308, -66.885444, 49.384358]);
  assert.equal(out.geometry, null);
}
{
  const rejects = [
    [{ ...baseQuery, stages: [{ kind: 'resample', every: 'day', op: 'mean' }] }, /8-day composite.*daily step|8-day composite.*calendar curve/i],
    [{ ...baseQuery, reduce: { op: 'sum', over: ['time', 'lat', 'lon'] } }, /MODIS.*mean.*min.*max/i],
    [{ ...baseQuery, time: { start: '2016-01-01', end: '2020-12-31' }, windows: null,
      reduce: { op: 'trend', over: ['time'] } }, /at least 8 years/i],
  ];
  for (const [query, message] of rejects) {
    let searches = 0;
    await assert.rejects(planFamilyQuestion({ family: 'MODIS', question }, {
      ...noNetwork, planImpl: async () => ({ ok: true, query }),
      searchImpl: async () => { searches++; return items; },
    }), message);
    assert.equal(searches, 0);
  }
}
{
  await assert.rejects(planFamilyQuestion({ family: 'MODIS', question }, {
    ...noNetwork, planImpl: async () => ({ ok: false, error: 'the planner could not place Spain' }),
  }), /the planner could not place Spain/);
  await assert.rejects(planFamilyQuestion({ family: 'MODIS',
    question: 'Total precipitation in Spain from 2003 to 2020' }, noNetwork),
    /daytime land-surface temperature/);
  await assert.rejects(planFamilyQuestion({ family: 'MODIS',
    question: 'MODIS land surface temperature in Spain from 1999 to 2020' }, noNetwork),
    /supports years 2000/);
  await assert.rejects(planFamilyQuestion({ family: 'LANDSAT', question }, noNetwork),
    /unsupported.*family/i);
}
console.log('Family prepare tests passed');

if (process.env.HYDROINQUIRE_NO_LOCALHOST !== '1') {
  console.log('\nPrepare API publishes and dispatches named families');
  const { server } = await import('../server.mjs');
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  {
    const sources = await (await fetch(`${root}/api/sources`)).json();
    assert.equal(sources.discoverableFamilies[0].id, 'MODIS');
    assert.equal(sources.discoverableFamilies[0].product, 'MOD11A2.061');
  }
  {
    const response = await fetch(`${root}/api/prepare`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ family: 'LANDSAT', question }),
    });
    const result = await response.json();
    assert.equal(result.state, 'refused');
    assert.match(result.reason, /unsupported.*family/i);
  }
  server.close();
}
