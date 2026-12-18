#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cache = mkdtempSync(join(tmpdir(), 'hydroinquire-models-route-'));
process.env.HYDROINQUIRE_CACHE_DIR = cache;
process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_DECODE_THREADS = '0';
process.env.HYDROINQUIRE_INFER_URL = '';
process.env.HYDROINQUIRE_ALLOW_CUSTOM_LLM = '1';
process.env.HYDROINQUIRE_MODEL_FAST = 'default-fast';
process.env.HYDROINQUIRE_MODEL_STRONG = 'default-careful';
process.env.PORT = '0';

const { server } = await import('../server.mjs');
if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const realFetch = globalThis.fetch;

async function withEnv(name, value, fn) {
  const previous = process.env[name];
  process.env[name] = value;
  try { return await fn(); }
  finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

async function withOutbound(stub, fn) {
  const calls = [];
  globalThis.fetch = (input, init) => {
    if (String(input).startsWith(base)) return realFetch(input, init);
    calls.push({ url: String(input), init });
    return stub(input, init);
  };
  try { return await fn(calls); }
  finally { globalThis.fetch = realFetch; }
}

async function post(path, body, headers = {}) {
  const response = await fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  return response.json();
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('GET reports a server model without exposing its address', async () => {
  await withEnv('HYDROINQUIRE_INFER_URL', 'https://default.example/v1/jobs', async () => {
    const response = await fetch(base + '/api/models');
    assert.equal(response.status, 200);
    const text = await response.text();
    assert(!text.includes('default.example'), text);
    assert.deepEqual(JSON.parse(text), {
      serverModel: true, fast: 'default-fast', careful: 'default-careful', customAllowed: true,
    });
  });
});

test('GET reports no server model when the default is empty', async () => {
  const response = await fetch(base + '/api/models');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    serverModel: false, fast: null, careful: null, customAllowed: true,
  });
});

test('chat model list marks a listed name ok and an absent name missing', async () => {
  await withOutbound(async () => Response.json({ object: 'list', data: [
    { id: 'small', object: 'model' },
  ] }), async (calls) => {
    const result = await post('/api/models/test', {
      address: 'http://localhost:11434/v1/', key: 'secret', fast: 'small', careful: 'large',
    });
    assert.deepEqual(result, { ok: true, format: 'chat', fast: 'ok', careful: 'missing' });
    assert.deepEqual(calls.map(call => call.url), ['http://localhost:11434/v1/models']);
    assert.equal(calls[0].init.headers.authorization, 'Bearer secret');
  });
});

test('an unavailable model list falls back to one tiny chat prompt per name', async () => {
  for (const status of [404, 405]) {
    await withOutbound(async (input, init) => {
      if (String(input).endsWith('/models')) return new Response('', { status });
      assert.equal(init.method, 'POST');
      assert.equal(JSON.parse(init.body).messages[0].content, 'Reply with only the word OK.');
      return Response.json({ choices: [{ message: { content: 'OK' } }] });
    }, async (calls) => {
      const result = await post('/api/models/test', {
        address: 'http://localhost:11434/v1/chat/completions', fast: 'small', careful: 'large',
      });
      assert.deepEqual(result, { ok: true, format: 'chat', fast: 'ok', careful: 'ok' });
      assert.deepEqual(calls.map(call => call.url), [
        'http://localhost:11434/v1/models',
        'http://localhost:11434/v1/chat/completions',
        'http://localhost:11434/v1/chat/completions',
      ]);
      assert.deepEqual(calls.slice(1).map(call => JSON.parse(call.init.body).model), ['small', 'large']);
    });
  }
});

test('a connection error does not return the address or key', async () => {
  const address = 'https://your-server/v1';
  const key = 'private-key';
  await withOutbound(async () => { throw new Error(`${address} ${key}`); }, async () => {
    const result = await post('/api/models/test', { address, key, fast: 'small', careful: 'large' });
    assert.deepEqual(result, { ok: false, reason: 'Your local model could not be reached.' });
    assert(!JSON.stringify(result).includes(address));
    assert(!JSON.stringify(result).includes(key));
  });
});

test('job service tests each model with one tiny job', async () => {
  await withOutbound(async (_input, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(JSON.parse(init.body).input.prompt, 'Reply with only the word OK.');
    return Response.json({ id: 'j1', status: 'done', result: { response: 'OK' } });
  }, async (calls) => {
    const result = await post('/api/models/test', {
      address: 'https://your-server/v1/jobs', fast: 'small', careful: 'large',
    });
    assert.deepEqual(result, { ok: true, format: 'jobs', fast: 'ok', careful: 'ok' });
    assert.deepEqual(calls.map(call => call.url), [
      'https://your-server/v1/jobs', 'https://your-server/v1/jobs',
    ]);
  });
});

test('custom addresses off refuses a connection test without making a call', async () => {
  await withEnv('HYDROINQUIRE_ALLOW_CUSTOM_LLM', '0', async () => {
    await withOutbound(async () => { throw new Error('unexpected outbound call'); }, async (calls) => {
      const result = await post('/api/models/test', {
        address: 'http://localhost:11434/v1', fast: 'small', careful: 'large',
      });
      assert.deepEqual(result, {
        ok: false, reason: 'This server does not allow custom model addresses.',
      });
      assert.equal(calls.length, 0);
      const models = await (await fetch(base + '/api/models')).json();
      assert.equal(models.customAllowed, false);
    });
  });
});

test('saved local settings use the server default when custom addresses are off', async () => {
  await withEnv('HYDROINQUIRE_ALLOW_CUSTOM_LLM', '0', async () => {
    await withEnv('HYDROINQUIRE_INFER_URL', 'https://default.example/v1/jobs', async () => {
      await withOutbound(async () => Response.json({ id: 'j1', status: 'done',
        result: { response: 'server answer' } }), async (calls) => {
        const settings = { worker: { provider: 'local', model: 'small',
          address: 'http://localhost:11434/v1' }, reasoning: { provider: 'server' } };
        const result = await post('/api/narrate', {
          question: 'How did it change?', query: { variable: 'rain',
            time: { start: '2020-01-01', end: '2020-01-01' } },
          climatology: { values: [1], keys: ['0101'], counts: [12] },
        }, { 'x-hydroinquire-models': JSON.stringify(settings) });
        assert.deepEqual(result, { ok: true, text: 'server answer' });
        assert.deepEqual(calls.map(call => call.url), ['https://default.example/v1/jobs']);
        assert.equal(JSON.parse(calls[0].init.body).model, 'default-fast');
      });
    });
  });
});

let failed = 0;
try {
  for (const { name, fn } of tests) {
    try { await fn(); console.log(`ok - ${name}`); }
    catch (error) { failed++; console.error(`not ok - ${name}: ${error.stack}`); }
  }
} finally {
  globalThis.fetch = realFetch;
  await new Promise(resolve => server.close(resolve));
  rmSync(cache, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
