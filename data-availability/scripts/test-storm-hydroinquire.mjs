import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSteps, parseArgs, PHOENIX } from './storm-hydroinquire.mjs';

const STEPS = [
  { id: 's1', kind: 'place', name: 'Phoenix', aroundKm: 25 },
  { id: 's2', kind: 'event', area: 's1', parts: [{ measure: 'GUST' }, { measure: 'APCP' }] },
  { id: 's3', kind: 'reports', of: 's2' },
  { id: 's4', kind: 'compare', of: ['s2', 's3'] },
];

function fakeHydroInquire(calls) {
  const reply = {
    '/api/plan': { ok: true, state: 'steps', steps: STEPS, conversation: 'c1' },
    '/api/steps/place': { ok: true, bbox: [1, 2, 3, 4] },
    '/api/steps/prepare': { ok: true, proposal: { proposalId: 'p1', event: { where: { kind: 'any' } },
      parts: [{ measure: 'GUST', source: 'hrrr' }, { measure: 'APCP', source: 'aorc' }] } },
    '/api/event/cost': { ok: true, parts: [{ measure: 'GUST', source: 'hrrr', estimate: { chunksTouched: 7 } }] },
    '/api/steps/reports': { ok: true, result: { reports: [] } },
    '/api/steps/compute': { ok: true, result: { totals: { eventDays: 41 }, perSeason: [] } },
  };
  return async (url, init) => {
    const path = new URL(url).pathname, body = JSON.parse(init.body);
    calls.push({ path, body, headers: init.headers });
    if (path === '/api/event/run') {
      const lines = [{ progress: { done: 1, total: 2, seconds: 5 } }, { ok: true, eventDays: 41, parts: [] }];
      return new Response(lines.map(l => JSON.stringify(l)).join('\n') + '\n',
        { headers: { 'content-type': 'application/x-ndjson' } });
    }
    return Response.json(reply[path]);
  };
}

test('drives place, event, reports and compare in the page order', async () => {
  const calls = [];
  const rec = await runSteps({ base: 'http://x', question: PHOENIX, headers: {}, fetchImpl: fakeHydroInquire(calls), log: () => {} });
  assert.equal(rec.status, 'ok');
  assert.deepEqual(calls.map(c => c.path), ['/api/plan', '/api/steps/place', '/api/steps/prepare',
    '/api/event/cost', '/api/event/run', '/api/steps/prepare', '/api/steps/reports', '/api/steps/compute']);
  assert.equal(calls[1].body.conversation, 'c1', 'conversation threads through');
  const run = calls.find(c => c.path === '/api/event/run').body;
  assert.equal(run.confirmed, true);
  assert.equal(run.parts[0].expectedChunks, 7);
  assert.deepEqual(Object.keys(calls.at(-1).body.inputs), ['s1', 's2', 's3'], 'compare gets every earlier result');
  assert.equal(calls.at(-1).body.inputs.s2.eventDays, 41, 'event result is the streamed answer');
  assert.deepEqual(rec.answer.totals, { eventDays: 41 });
});

test('--plan-only stops after the estimate, before any read', async () => {
  const calls = [];
  const rec = await runSteps({ base: 'http://x', question: PHOENIX, planOnly: true, headers: {},
    fetchImpl: fakeHydroInquire(calls), log: () => {} });
  assert.equal(rec.status, 'planned');
  assert.equal(calls.at(-1).path, '/api/event/cost');
  assert.equal(rec.proposal.parts[0].source, 'hrrr');
});

test('sends the model header on every call', async () => {
  const calls = [];
  await runSteps({ base: 'http://x', question: PHOENIX, headers: { 'x-hydroinquire-models': 'm' },
    fetchImpl: fakeHydroInquire(calls), log: () => {} });
  assert.ok(calls.every(c => c.headers['x-hydroinquire-models'] === 'm'));
});

test('parseArgs', () => {
  assert.equal(parseArgs(['http://x', 'o.jsonl', '--plan-only']).planOnly, true);
  assert.throws(() => parseArgs(['http://x']));
});
