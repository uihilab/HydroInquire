import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gradeLondon, finalNdjson, postLongJson, completed, parseFilters, isClimatologyQuery, runLondon } from './london-hydroinquire.mjs';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

const questions = JSON.parse(readFileSync(new URL('./london-questions.json', import.meta.url))).questions;

test('monthly plan requires all twelve aligned windows', () => {
  const c = questions.find(q => q.id === 'q3');
  const query = structuredClone(c.query);
  assert.equal(gradeLondon(query, null, c.expected).final.all, true);
  query.windows.pop();
  assert.equal(gradeLondon(query, null, c.expected).final.all, false);
});

test('climatology plan requires ordered stages and percentile', () => {
  const c = questions.find(q => q.id === 'q5');
  const query = structuredClone(c.query);
  assert.equal(gradeLondon(query, null, c.expected).final.all, true);
  query.stages.reverse();
  assert.equal(gradeLondon(query, null, c.expected).final.all, false);
});

test('new questions have valid hand-built plans and route by stages', () => {
  for (const id of ['q7', 'q8', 'q9', 'q10']) {
    const c = questions.find(q => q.id === id);
    assert.ok(c);
    assert.equal(gradeLondon(c.query, null, c.expected).final.all, true, id);
  }
  assert.equal(isClimatologyQuery(questions.find(q => q.id === 'q5').query), true);
  assert.equal(isClimatologyQuery(questions.find(q => q.id === 'q7').query), false);
  const q8 = questions.find(q => q.id === 'q8');
  const short = structuredClone(q8.query); short.windows.pop();
  assert.equal(gradeLondon(short, null, q8.expected).final.all, false);
  const mean = structuredClone(q8.query); mean.reduce.op = 'mean';
  assert.equal(gradeLondon(mean, null, q8.expected).final.all, false);
  const resampled = structuredClone(q8.query);
  delete resampled.windows;
  resampled.resample = { every: 'day', op: 'max' };
  resampled.stages = [{ kind: 'resample', every: 'day', op: 'max' }];
  assert.equal(gradeLondon(resampled, null, q8.expected).final.all, true);
  const winter = questions.find(q => q.id === 'q10');
  const wrong = structuredClone(winter.query); wrong.windows.at(-1).end = '2020-02-28';
  assert.equal(gradeLondon(wrong, null, winter.expected).final.all, false);
});

test('stream parser returns final object after progress', async () => {
  const response = new Response('{"progress":{"done":1}}\n{"ok":true,"values":[280]}\n');
  assert.deepEqual(await finalNdjson(response), { ok: true, values: [280] });
});

test('unstreamed climatology uses a client that accepts delayed headers', async () => {
  const requestImpl = (_url, options, callback) => {
    assert.equal(options.method, 'POST');
    const request = new EventEmitter();
    request.end = body => {
      assert.equal(JSON.parse(body).query.variable, 'TMP');
      setImmediate(() => {
        const response = Readable.from(['{"ok":true,"climatology":{"keys":[101],"values":[280]}}']);
        response.statusCode = 200;
        callback(response);
      });
    };
    return request;
  };
  const result = await postLongJson('http://example.invalid', '/api/climatology',
    { query: { variable: 'TMP' } }, 600_000, requestImpl);
  assert.equal(result.climatology.values[0], 280);
});

test('failed runs retry, completed and refused runs remain resumable', () => {
  assert.equal(completed({ status: 'failed' }), false);
  assert.equal(completed({ status: 'ok' }), true);
  assert.equal(completed({ status: 'refused' }), true);
});

test('rung filters repeat alongside question ids', () => {
  const { only, rungs } = parseFilters(['q5', '--rung', '6h', '--rung', '12h']);
  assert.deepEqual([...only], ['q5']);
  assert.deepEqual([...rungs], ['6h', '12h']);
});

test('q10 grades on winter dates, not on how the winter is labelled', () => {
  const q10 = JSON.parse(readFileSync(new URL('./london-questions.json', import.meta.url))).questions.find(q => q.id === 'q10');
  const windows = Array.from({ length: 10 }, (_, i) => {
    const y = 2010 + i;
    return { label: `DJF ${y + 1}`, start: `${y}-12-01`,
      end: new Date(Date.UTC(y + 1, 2, 0)).toISOString().slice(0, 10) };
  });
  const query = { ...q10.query, region: 'Greater London, England, United Kingdom', windows };
  assert.equal(gradeLondon(query, null, q10.expected).final.breakdown, true);
  assert.equal(gradeLondon({ ...query, windows: windows.slice(0, 9) }, null, q10.expected).final.breakdown, false);
});

test('--hand-built-query keeps the gazetteer box and implies --hand-built-place', () => {
  const f = parseFilters(['q7', '--hand-built-query']);
  assert.equal(f.handBuiltQuery, true);
  assert.equal(f.handBuiltPlace, true);
  assert.deepEqual([...f.only], ['q7']);
  assert.equal(parseFilters(['q7']).handBuiltQuery, false);
});

/* A fake HydroInquire server: answers /api/plan, /api/cost and /api/run from a script. */
async function fakeHydroInquire({ plan, cost, variants = {} }) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const json = JSON.parse(body || '{}'); calls.push({ path: req.url, body: json });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/plan') return res.end(JSON.stringify(plan));
    if (req.url === '/api/cost') return res.end(JSON.stringify(json.variant ? variants[json.variant] : cost));
    if (req.url === '/api/run') return res.end(JSON.stringify({ ok: true, values: [291.5], units: 'K' }) + '\n');
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(resolve => server.listen(0, resolve));
  return { base: `http://localhost:${server.address().port}`, calls, close: () => server.close() };
}
const readJsonl = path => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const scratch = () => join(mkdtempSync(join(tmpdir(), 'cs1-')), 'out.jsonl');

test('--no-fallback runs a wrong plan as planned', async () => {
  const c = questions.find(q => q.id === 'q1');
  const wrong = structuredClone(c.query); wrong.reduce.op = 'max';
  const fake = await fakeHydroInquire({ plan: { ok: true, query: wrong },
    cost: { ok: true, query: wrong, budget: { ok: true } } });
  try {
    const out = scratch();
    await runLondon(fake.base, out, ['q1', '--no-fallback', '--auto-rung'], { log: () => {} });
    const [rec] = readJsonl(out);
    assert.equal(rec.chosen, 'planned');
    assert.equal(rec.plan.verdict.final.all, false);
    assert.equal(fake.calls.find(call => call.path === '/api/run').body.query.reduce.op, 'max');
    assert.equal(rec.status, 'ok');
    assert.ok(rec.totalMs >= rec.wallMs && rec.costMs >= 0);
  } finally { fake.close(); }
});

test('--no-fallback records a failed plan and reads nothing', async () => {
  const fake = await fakeHydroInquire({ plan: { ok: false, refused: true, reason: 'no data' } });
  try {
    const out = scratch();
    await runLondon(fake.base, out, ['q1', '--no-fallback'], { log: () => {} });
    const [rec] = readJsonl(out);
    assert.equal(rec.planStatus, 'plan-failed');
    assert.equal(rec.reason, 'no data');
    assert.equal(fake.calls.some(call => call.path !== '/api/plan'), false);
    // resume: a finished plan failure is not retried
    await runLondon(fake.base, out, ['q1', '--no-fallback'], { log: () => {} });
    assert.equal(readJsonl(out).length, 1);
  } finally { fake.close(); }
});

test('--auto-rung picks native when it is within budget', async () => {
  const q = questions.find(x => x.id === 'q1').query;
  const fake = await fakeHydroInquire({ plan: { ok: true, query: q },
    cost: { ok: true, query: q, budget: { confirmable: true },
      variants: [{ id: '0p7deg', canAnswer: true }] } });
  try {
    const out = scratch();
    await runLondon(fake.base, out, ['q1', '--no-fallback', '--auto-rung'], { log: () => {} });
    const recs = readJsonl(out);
    assert.deepEqual(recs.map(r => r.rung), ['native']);
    assert.equal(fake.calls.filter(call => call.path === '/api/run').length, 1);
  } finally { fake.close(); }
});

test('--auto-rung falls to the first answering offer when native is over budget', async () => {
  const q = questions.find(x => x.id === 'q1').query;
  const fake = await fakeHydroInquire({ plan: { ok: true, query: q },
    cost: { ok: true, query: q, budget: { ok: false, confirmable: false, reason: 'too big' },
      variants: [{ id: 'mean-only', canAnswer: false }, { id: '1deg', canAnswer: true },
        { id: '0p7deg', canAnswer: true }] },
    variants: { '1deg': { ok: true, query: q, budget: { ok: false } },
      '0p7deg': { ok: true, query: q, budget: { ok: true } } } });
  try {
    const out = scratch();
    await runLondon(fake.base, out, ['q1', '--no-fallback', '--auto-rung'], { log: () => {} });
    const recs = readJsonl(out);
    assert.deepEqual(recs.map(r => [r.rung, r.status]), [['0p7deg', 'ok']]);
    assert.equal(fake.calls.filter(call => call.path === '/api/run').length, 1);
    // resume: the question is done, nothing reruns
    await runLondon(fake.base, out, ['q1', '--no-fallback', '--auto-rung'], { log: () => {} });
    assert.equal(fake.calls.filter(call => call.path === '/api/run').length, 1);
  } finally { fake.close(); }
});

test('--auto-rung records a refusal when no offer fits', async () => {
  const q = questions.find(x => x.id === 'q1').query;
  const fake = await fakeHydroInquire({ plan: { ok: true, query: q },
    cost: { ok: true, query: q, budget: { ok: false }, variants: [] } });
  try {
    const out = scratch();
    await runLondon(fake.base, out, ['q1', '--no-fallback', '--auto-rung'], { log: () => {} });
    const [rec] = readJsonl(out);
    assert.equal(rec.rung, 'none'); assert.equal(rec.status, 'refused');
  } finally { fake.close(); }
});

test('--no-fallback refuses the hand-built flags', () => {
  assert.throws(() => parseFilters(['--no-fallback', '--hand-built-query']), /cannot be combined/);
});

test('CS1_PLANNER_MODEL sends both roles to the openai provider with the Gemini key', async () => {
  const { modelHeaders } = await import('./london-hydroinquire.mjs');
  assert.deepEqual(modelHeaders({}), {});
  assert.throws(() => modelHeaders({ CS1_PLANNER_MODEL: 'gemini-flash-latest' }), /GEMINI_API_KEY/);
  const header = modelHeaders({ CS1_PLANNER_MODEL: 'gemini-flash-latest', GEMINI_API_KEY: 'k1' })['x-hydroinquire-models'];
  const settings = JSON.parse(decodeURIComponent(header));
  assert.deepEqual(settings.worker, { provider: 'openai', model: 'gemini-flash-latest' });
  assert.deepEqual(settings.reasoning, settings.worker);
  assert.equal(settings.keys.openai, 'k1');
  // the app accepts it
  const { parseModelSettings } = await import(`${process.env.HYDROINQUIRE_REPO || new URL('../..', import.meta.url).pathname}/lib/infer.mjs`);
  assert.equal(parseModelSettings(header).worker.provider, 'openai');
});
