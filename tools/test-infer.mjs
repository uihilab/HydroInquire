#!/usr/bin/env node
// tools/test-infer.mjs - the inference client.
//
// Parsing and validation are pure and tested offline. The two live tests are
// marked and skip when no server endpoint is configured.

import '../lib/env.mjs';
import { extractJSON, validate, infer, FAST_MODEL, STRONG_MODEL,
  parseModelSettings, withModelSettings } from '../lib/infer.mjs';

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
const liveEndpoint = process.env.HYDROINQUIRE_INFER_URL;
if (!liveEndpoint) process.env.HYDROINQUIRE_INFER_URL = 'http://localhost:8787/v1/jobs';
const online = process.env.HYDROINQUIRE_OFFLINE !== '1' && !!liveEndpoint;
const needNet = () => { if (!online) {
  const e = new Error(liveEndpoint ? 'offline' : 'HYDROINQUIRE_INFER_URL not set');
  e.skip = true; throw e;
} };

console.log('inference client tests\n');

console.log('[getting JSON out of whatever the model said]');

await test('a bare object parses', () => {
  assert(extractJSON('{"a":1}').a === 1);
});

await test('a fenced block parses', () => {
  /* Observed from llama3.1:8b: it fences despite being asked for JSON only. */
  assert(extractJSON('```\n{\n  "city": "Hanoi"\n}\n```').city === 'Hanoi');
  assert(extractJSON('```json\n{"city":"Hanoi"}\n```').city === 'Hanoi');
});

await test('leading prose and a later object leave the first JSON reply intact', () => {
  const reply = 'Here is the rule: {"why":"a brace } inside text","parts":[]}\nAlternative: {"parts":[1]}';
  assert(extractJSON(reply).why === 'a brace } inside text');
});

await test('prose around the object is discarded', () => {
  assert(extractJSON('Sure! Here is the JSON:\n{"a":2}\nHope that helps.').a === 2);
});

await test('a reply with no object at all is refused, not guessed at', () => {
  let threw = false;
  try { extractJSON('I cannot answer that.'); } catch { threw = true; }
  assert(threw, 'must throw rather than return null');
});

console.log('\n[enforcing the schema the service does not]');

const SCHEMA = {
  type: 'object',
  properties: {
    source: { type: 'string' },
    op: { type: 'string', enum: ['max', 'mean'] },
    bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
  },
  required: ['source', 'op'],
  additionalProperties: false,
};

await test('a conforming draft passes', () => {
  assert(validate({ source: 'gfs', op: 'max' }, SCHEMA).length === 0);
});

await test('a missing required field is named', () => {
  const e = validate({ source: 'gfs' }, SCHEMA);
  assert(e.length === 1 && /"op" is required/.test(e[0]), JSON.stringify(e));
});

await test('a value outside the enum is named, with the alternatives', () => {
  const e = validate({ source: 'gfs', op: 'median' }, SCHEMA);
  assert(/must be one of max, mean/.test(e[0]), e[0]);
});

await test('the wrong type is caught', () => {
  const e = validate({ source: 5, op: 'max' }, SCHEMA);
  assert(/"source" must be a string/.test(e[0]), e[0]);
});

await test('a bbox of the wrong length or contents is caught', () => {
  assert(validate({ source: 'g', op: 'max', bbox: [1, 2, 3] }, SCHEMA).length === 1, 'too short');
  assert(validate({ source: 'g', op: 'max', bbox: [1, 2, 3, 'x'] }, SCHEMA).length === 1, 'not numbers');
});

await test('a field nobody asked for is caught', () => {
  /* The service will happily invent keys -- asked for "pop" it returned
     "population" -- and a silently ignored field is a silently wrong plan. */
  const e = validate({ source: 'g', op: 'max', population: 8e6 }, SCHEMA);
  assert(/"population" is not a field I understand/.test(e[0]), e[0]);
});

await test('a non-object reply is refused', () => {
  assert(validate([1, 2], SCHEMA)[0] === 'the reply was not a JSON object');
});

console.log('\n[request-selected models]');

const selected = (worker, reasoning, keys = {}) =>
  ({ worker, reasoning, keys: { openai: '', anthropic: '', ...keys } });
const lab = { provider: 'lab', model: '' };
const labEndpoint = process.env.HYDROINQUIRE_INFER_URL;

async function withFetchStub(stub, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return stub(url, init);
  };
  try { await fn(calls); }
  finally { globalThis.fetch = real; }
}

await test('no request settings use the lab endpoint', async () => {
  await withFetchStub(async () => ({ ok: true, json: async () =>
    ({ id: 'lab', status: 'done', result: { response: 'lab reply' } }) }),
  async (calls) => {
    assert(await infer('x') === 'lab reply');
    assert(calls.length === 1, `expected one fetch, got ${calls.length}`);
    assert(calls[0].url === labEndpoint, String(calls[0].url));
  });
});

await test('Anthropic worker and lab reasoning route independently', async () => {
  const settings = selected({ provider: 'anthropic', model: 'claude-haiku-4-5' }, lab,
    { anthropic: 'secret-test-key' });
  await withFetchStub(async (url) => String(url).includes('anthropic.com')
    ? { ok: true, json: async () => ({ content: [
      { type: 'text', text: 'worker ' }, { type: 'thinking', thinking: 'ignored' },
      { type: 'text', text: 'reply' }] }) }
    : { ok: true, json: async () =>
      ({ id: 'lab', status: 'done', result: { response: 'reasoning reply' } }) },
  async (calls) => {
    await withModelSettings(settings, async () => {
      assert(await infer('x', { model: FAST_MODEL }) === 'worker reply');
      assert(await infer('x', { model: STRONG_MODEL }) === 'reasoning reply');
    });
    assert(calls.length === 2, `expected two fetches, got ${calls.length}`);
    assert(String(calls[0].url).includes('api.anthropic.com'));
    assert(calls[0].init.headers['x-api-key'] === 'secret-test-key');
    const body = JSON.parse(calls[0].init.body);
    assert(body.model === 'claude-haiku-4-5' && body.max_tokens === 16000);
    assert(!('temperature' in body) && !('thinking' in body));
    assert(!('anthropic-beta' in calls[0].init.headers) && !('fallbacks' in body));
    assert(calls[1].url === labEndpoint);
  });
});

await test('OpenAI reasoning extracts chat content without temperature', async () => {
  const settings = selected(lab, { provider: 'openai', model: 'chosen-openai-model' },
    { openai: 'secret-test-key' });
  await withFetchStub(async () => ({ ok: true, json: async () =>
    ({ choices: [{ message: { content: 'openai reply' } }] }) }), async (calls) => {
    const reply = await withModelSettings(settings, () => infer('x', { model: STRONG_MODEL }));
    assert(reply === 'openai reply');
    assert(calls.length === 1, `expected one fetch, got ${calls.length}`);
    assert(String(calls[0].url).includes('api.openai.com'));
    assert(calls[0].init.headers.authorization === 'Bearer secret-test-key');
    const body = JSON.parse(calls[0].init.body);
    assert(body.model === 'chosen-openai-model' && !('temperature' in body));
  });
});

await test('provider JSON replies use the same schema checks', async () => {
  for (const provider of ['openai', 'anthropic']) {
    const settings = selected({ provider, model: 'chosen-model' }, lab,
      { [provider]: 'secret-test-key' });
    await withFetchStub(async () => ({ ok: true, json: async () => provider === 'openai'
      ? { choices: [{ message: { content: '```json\n{"source":"gfs","op":"max","bbox":[null,null,null,null]}\n```' } }] }
      : { content: [{ type: 'text', text: '```json\n{"source":"gfs","op":"max","bbox":[null,null,null,null]}\n```' }] } }),
    async (calls) => {
      const reply = await withModelSettings(settings, () => infer('x', { schema: SCHEMA }));
      assert(reply.source === 'gfs' && reply.op === 'max' && reply.bbox === undefined);
      assert(calls.length === 1, `expected one ${provider} fetch, got ${calls.length}`);
    });
  }
});

await test('Opus sends the fallback option and beta header', async () => {
  const settings = selected({ provider: 'anthropic', model: 'claude-opus-5-5' }, lab,
    { anthropic: 'secret-test-key' });
  await withFetchStub(async () => ({ ok: true, json: async () =>
    ({ content: [{ type: 'text', text: 'reply' }] }) }), async (calls) => {
    await withModelSettings(settings, () => infer('x'));
    assert(calls.length === 1, `expected one fetch, got ${calls.length}`);
    assert(calls[0].init.headers['anthropic-beta'] === 'server-side-fallback-2026-07-01');
    assert(JSON.parse(calls[0].init.body).fallbacks === 'default');
  });
});

await test('a rejected provider key is never echoed', async () => {
  const settings = selected({ provider: 'openai', model: 'chosen-model' }, lab,
    { openai: 'secret-test-key' });
  await withFetchStub(async () => ({ ok: false, status: 401 }), async (calls) => {
    let error;
    try { await withModelSettings(settings, () => infer('x')); } catch (e) { error = e; }
    assert(calls.length === 1, `expected one fetch, got ${calls.length}`);
    assert(error && /your OpenAI key was rejected \(HTTP 401\)/.test(error.message));
    assert(!error.message.includes('secret-test-key'));
  });
});

await test('provider errors remove a key echoed by the provider', async () => {
  const settings = selected(lab, { provider: 'anthropic', model: 'claude-opus-5-5' },
    { anthropic: 'secret-test-key' });
  await withFetchStub(async () => ({ ok: false, status: 429, json: async () =>
    ({ error: { message: 'rate limited secret-test-key' } }) }), async (calls) => {
    let error;
    try { await withModelSettings(settings, () => infer('x', { model: STRONG_MODEL })); }
    catch (e) { error = e; }
    assert(calls.length === 1, `expected one fetch, got ${calls.length}`);
    assert(error?.message === 'Anthropic: HTTP 429 - rate limited [redacted]');
    assert(!error.message.includes('secret-test-key'));
  });
});

await test('provider transport errors do not expose request headers', async () => {
  const settings = selected({ provider: 'openai', model: 'chosen-model' }, lab,
    { openai: 'secret-test-key' });
  await withFetchStub(async () => { throw new TypeError('invalid Bearer secret-test-key'); },
  async (calls) => {
    let error;
    try { await withModelSettings(settings, () => infer('x')); } catch (e) { error = e; }
    assert(calls.length === 1, `expected one fetch, got ${calls.length}`);
    assert(error?.message === 'OpenAI request failed');
    assert(!error.message.includes('secret-test-key'));
  });
});

await test('a missing provider key fails before fetch', async () => {
  const settings = selected({ provider: 'anthropic', model: 'claude-haiku-4-5' }, lab);
  await withFetchStub(async () => { throw new Error('fetch must not run'); }, async (calls) => {
    let error;
    try { await withModelSettings(settings, () => infer('x')); } catch (e) { error = e; }
    assert(calls.length === 0, `unexpected fetches: ${calls.length}`);
    assert(error?.message === 'Worker model is set to Anthropic but no Anthropic key was given');
  });
});

await test('model settings parse and reject invalid choices', () => {
  assert(parseModelSettings('') === null && parseModelSettings(undefined) === null);
  const parsed = parseModelSettings(encodeURIComponent(JSON.stringify(
    selected({ provider: 'openai', model: 'chosen-model' }, lab))));
  assert(parsed.worker.provider === 'openai' && parsed.worker.model === 'chosen-model');
  for (const value of [
    { worker: { provider: 'other', model: 'x' } },
    { worker: { provider: 'openai', model: ' ' } },
  ]) {
    let error;
    try { parseModelSettings(encodeURIComponent(JSON.stringify(value))); }
    catch (e) { error = e; }
    assert(error instanceof Error, 'invalid settings must throw');
  }
  let malformed;
  try { parseModelSettings('%7Bbroken'); } catch (e) { malformed = e; }
  assert(malformed?.message === 'Invalid model settings');
});

console.log('\n[a job that is not finished yet]');

await test('a running job is polled until it settles', async () => {
  /* The POST can return before the model has answered; treating that first
     reply as final reported a working service as a broken one. */
  const real = globalThis.fetch;
  let polls = 0;
  globalThis.fetch = async (url, init) => {
    if (init && init.method === 'POST')
      return { ok: true, json: async () => ({ id: 'j1', status: 'running', result: null }) };
    polls++;
    return { ok: true, json: async () => (polls < 2
      ? { id: 'j1', status: 'running', result: null }
      : { id: 'j1', status: 'done', result: { response: '{"source":"gfs","op":"max"}' } }) };
  };
  try {
    process.env.HYDROINQUIRE_INFER_POLL_MS = '10';
    const { infer: freshInfer } = await import('../lib/infer.mjs?poll=' + Date.now());
    const r = await freshInfer('x', { schema: SCHEMA });
    assert(r.source === 'gfs', JSON.stringify(r));
    assert(polls >= 2, `polled ${polls} times`);
  } finally { globalThis.fetch = real; }
});

/* Captures the request body infer() would send, without a network. */
async function captureBody(opts) {
  const realFetch = globalThis.fetch;
  let body;
  globalThis.fetch = async (_u, o) => { body = JSON.parse(o.body); throw new Error('captured'); };
  try { await infer('QUESTION', opts); } catch { /* expected */ }
  finally { globalThis.fetch = realFetch; }
  return body;
}

console.log('\n[a field filled with nothing]');

await test('an optional array of nulls is dropped, not rejected', async () => {
  /* llama3.1:8b answered "bbox": [null,null,null,null] beside
     "region": "Paris". The draft died on "bbox must contain only numbers"
     while the place it needed sat in the next field. */
  const S = { type: 'object',
    properties: { source: { type: 'string' },
      bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 } },
    required: ['source'], additionalProperties: false };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_u, o) => o?.method === 'POST'
    ? { ok: true, json: async () => ({ id: 'j', status: 'done',
        result: { response: '{"source":"era5","bbox":[null,null,null,null]}' } }) }
    : { ok: true, json: async () => ({ id: 'j', status: 'done' }) };
  try {
    const r = await infer('x', { schema: S });
    assert(r.source === 'era5', JSON.stringify(r));
    assert(r.bbox === undefined, `an empty bbox should be absent, got ${JSON.stringify(r.bbox)}`);
  } finally { globalThis.fetch = realFetch; }
});

await test('a PARTLY filled array still fails', async () => {
  /* Dropping empties must not become "ignore malformed input". Three numbers
     and a null is a broken box, not an absent one. */
  const S = { type: 'object',
    properties: { source: { type: 'string' },
      bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 } },
    required: ['source'], additionalProperties: false };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ id: 'j', status: 'done',
    result: { response: '{"source":"era5","bbox":[1,2,3,null]}' } }) });
  try {
    await infer('x', { schema: S });
    throw new Error('a half-filled bbox must not pass');
  } catch (e) {
    assert(e.validation, `expected a validation failure, got: ${e.message}`);
  } finally { globalThis.fetch = realFetch; }
});

console.log('\n[one budget, spent once]');

await test('a slow POST eats into the budget rather than doubling it', async () => {
  /* The bug: the POST got `budget` from an abort timer, the timer was cleared,
     and polling then started a FRESH `budget`. 120s permitted 240s. Against a
     service that takes ~60s to refuse a POST, every call cost ~180s and a
     two-round plan spent six minutes reporting that nothing had happened. */
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_u, o) => {
    if (o?.method === 'POST') {
      await new Promise((r) => setTimeout(r, 1500));
      return { ok: true, json: async () => ({ job_id: 'stub', status: 'queued' }) };
    }
    return { ok: true, json: async () => ({ id: 'stub', status: 'queued' }) };
  };
  const t0 = Date.now();
  try {
    await infer('x', { timeoutMs: 3000 });
    throw new Error('a job that never settles must not resolve');
  } catch (e) {
    const elapsed = Date.now() - t0;
    assert(/still queued/.test(e.message), `unexpected: ${e.message}`);
    assert(elapsed < 4500, `call took ${elapsed}ms against a 3000ms budget`);
    assert(elapsed >= 3000, `call returned after ${elapsed}ms, before its budget`);
  } finally { globalThis.fetch = realFetch; }
});

await test('a deadline of 0 waits instead of giving up', async () => {
  /* The default now. Measured on this service the same prompt took 183s, 227s
     and 228s, so any budget near that range fails some of the time and
     succeeds the rest -- which is worse than always waiting. */
  const realFetch = globalThis.fetch;
  let polls = 0;
  globalThis.fetch = async (_u, o) => {
    if (o?.method === 'POST')
      return { ok: true, json: async () => ({ job_id: 'slow', status: 'running' }) };
    polls++;
    return { ok: true, json: async () => (polls < 4
      ? { id: 'slow', status: 'running' }
      : { id: 'slow', status: 'done', result: { response: '{"source":"gfs","op":"max"}' } }) };
  };
  try {
    process.env.HYDROINQUIRE_INFER_POLL_MS = '10';
    const { infer: fresh } = await import('../lib/infer.mjs?wait=' + Date.now());
    const r = await fresh('x', { timeoutMs: 0, schema: SCHEMA });
    assert(r.source === 'gfs', JSON.stringify(r));
    assert(polls >= 4, `should have kept polling, polled ${polls}`);
  } finally { globalThis.fetch = realFetch; }
});

await test('an explicit budget is still honoured', async () => {
  /* Removing the default must not remove the ability to bound it. */
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ job_id: 'j', status: 'running' }) });
  try {
    await infer('x', { timeoutMs: 800 });
    throw new Error('should have timed out');
  } catch (e) {
    assert(e.timedOut === true, 'an explicit budget still expires');
  } finally { globalThis.fetch = realFetch; }
});

await test('a timeout is flagged as a timeout, not as an outage', async () => {
  /* A real job finished at 228s against a 200s budget and was reported as
     "the lab inference service is not responding". The service was fine. The
     remedies are opposite -- wait or raise the budget, versus go fix the
     service -- so the two must be distinguishable by the caller. */
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ job_id: 'j9', status: 'running' }) });
  try {
    await infer('x', { timeoutMs: 1200 });
    throw new Error('should have timed out');
  } catch (e) {
    assert(e.timedOut === true, 'a pending job at the deadline is a timeout');
    assert(e.jobId === 'j9', `job id should be carried: ${e.jobId}`);
    assert(e.waitedMs >= 1200, `waited should be real: ${e.waitedMs}`);
  } finally { globalThis.fetch = realFetch; }
});

await test('a genuinely failed job is NOT flagged as a timeout', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ job_id: 'j8', status: 'failed', error: 'oom' }) });
  try {
    await infer('x', { timeoutMs: 1200 });
    throw new Error('should have thrown');
  } catch (e) {
    assert(!e.timedOut, 'a failure is not a timeout');
    assert(/oom/.test(e.message), e.message);
  } finally { globalThis.fetch = realFetch; }
});

await test('the timeout names the job, so it can be looked up', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ job_id: 'abc123', status: 'queued' }) });
  try {
    await infer('x', { timeoutMs: 1200 });
    throw new Error('should have timed out');
  } catch (e) {
    assert(/abc123/.test(e.message), `the job id must be in the message: ${e.message}`);
  } finally { globalThis.fetch = realFetch; }
});

console.log('\n[thinking, which a lookup does not need]');

await test('the think flag is sent as a param and nothing is added to the prompt', async () => {
  /* A Qwen3 `/no_think` directive used to be appended here. Measured against
     the real service on one prompt, with and without: 2,950 generated tokens
     and 45s with the directive, 531 tokens and 8s without. It is not read as a
     control token -- the model reasons about the stray line. Pinned so it is
     not reintroduced on the assumption that it helps. */
  const seen = await captureBody({ model: 'qwen3.5:4b', think: false });
  assert(!/no_think/.test(seen.input.prompt),
    'a prompt directive measured WORSE; do not add one back without measuring');
  assert(seen.params.think === false, 'the param is still sent, for the day it is honoured');
});

await test('a call that should think adds no param at all', async () => {
  const seen = await captureBody({ model: 'qwen3.5:4b', think: true });
  assert(seen.params.think === undefined, 'nothing added');
});

console.log('\n[live]');

await test('the fast model answers and conforms', async () => {
  needNet();
  const r = await infer(
    'Reply with JSON only: which source covers the whole globe, gfs or hrrr? ' +
    'Use fields source (string) and op (one of max, mean).',
    { model: FAST_MODEL, schema: SCHEMA });
  assert(typeof r.source === 'string', JSON.stringify(r));
  assert(['max', 'mean'].includes(r.op), JSON.stringify(r));
});

await test('a validation failure carries the reasons back to the caller', async () => {
  needNet();
  /* Ask for something the schema forbids, and check the error is usable as
     feedback rather than a bare "invalid". */
  let err = null;
  try {
    await infer('Reply with JSON only: {"source":"gfs","op":"median"}',
      { model: FAST_MODEL, schema: SCHEMA });
  } catch (e) { err = e; }
  if (!err) { console.log('(model complied; nothing to check)'); return; }
  assert(Array.isArray(err.validation), 'the reasons must be a list');
  assert(err.draft !== undefined, 'the rejected draft must come back for logging');
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
