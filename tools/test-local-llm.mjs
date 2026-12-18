#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  FAST_MODEL, NO_MODEL_MESSAGE, chatUrl, hasServerModel, infer, localFormat,
  localText, parseModelSettings, withModelSettings,
} from '../lib/infer.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const chatAddress = 'http://localhost:11434/v1';
const jobAddress = 'http://localhost:8787/v1/jobs';
const schema = { type: 'object', properties: { answer: { type: 'string' } },
  required: ['answer'], additionalProperties: false };

function settings(worker, key = '') {
  return { worker, reasoning: { provider: 'server', model: '' },
    keys: { local: key, openai: '', anthropic: '' } };
}

function parse(value) {
  return parseModelSettings(encodeURIComponent(JSON.stringify(value)));
}

async function withEnv(name, value, fn) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try { return await fn(); }
  finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

async function withFetchStub(stub, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return stub(url, init);
  };
  try { return await fn(calls); }
  finally { globalThis.fetch = real; }
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('saved lab and missing providers use the server model', () => {
  const parsed = parse({ worker: { provider: 'lab' }, reasoning: {} });
  assert.equal(parsed.worker.provider, 'server');
  assert.equal(parsed.reasoning.provider, 'server');
});

test('a local role needs an HTTP address and model', () => {
  for (const worker of [
    { provider: 'local', model: 'small' },
    { provider: 'local', model: 'small', address: 'ftp://x' },
  ]) assert.throws(() => parse({ worker }), /address/i);
  assert.throws(() => parse({ worker: { provider: 'local', address: chatAddress } }), /model/i);
});

test('disabling custom addresses drops a saved local address', async () => {
  await withEnv('HYDROINQUIRE_ALLOW_CUSTOM_LLM', '0', () => {
    const parsed = parse({ worker: { provider: 'local', model: 'small', address: chatAddress } });
    assert.deepEqual(parsed.worker, { provider: 'server', model: 'small' });
  });
});

test('a saved local choice uses the server model when custom addresses are off', async () => {
  await withEnv('HYDROINQUIRE_ALLOW_CUSTOM_LLM', '0', async () => {
    await withEnv('HYDROINQUIRE_INFER_URL', jobAddress, async () => {
      const chosen = parse({ worker: { provider: 'local', model: 'small', address: chatAddress } });
      await withFetchStub(async () => ({ ok: true, json: async () =>
        ({ id: 'j1', status: 'done', result: { response: 'server reply' } }) }),
      async (calls) => {
        assert.equal(await withModelSettings(chosen, () => infer('hello')), 'server reply');
        assert.equal(calls[0].url, jobAddress);
        assert.equal(JSON.parse(calls[0].init.body).model, FAST_MODEL);
      });
    });
  });
});

test('format and chat URL normalize base, slash and complete path', () => {
  assert.equal(localFormat(jobAddress), 'jobs');
  assert.equal(localFormat(chatAddress), 'chat');
  for (const address of [chatAddress, `${chatAddress}/`, `${chatAddress}/chat/completions`])
    assert.equal(chatUrl(address), `${chatAddress}/chat/completions`);
});

test('chat sender posts one prompt, authenticates only with a key, and validates fenced JSON', async () => {
  const content = '<think>working</think>\n```json\n{"answer":"yes"}\n```';
  for (const key of ['', 'k']) {
    const chosen = settings({ provider: 'local', model: 'small', address: `${chatAddress}/` }, key);
    await withFetchStub(async () => ({ ok: true, json: async () =>
      ({ choices: [{ message: { content } }] }) }), async (calls) => {
      const result = await withModelSettings(chosen, () => infer('hello', { schema }));
      assert.deepEqual(result, { answer: 'yes' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, `${chatAddress}/chat/completions`);
      assert.equal(calls[0].init.method, 'POST');
      assert.deepEqual(JSON.parse(calls[0].init.body), {
        model: 'small', messages: [{ role: 'user', content: 'hello' }], temperature: 0,
      });
      assert.equal(calls[0].init.headers.authorization, key ? 'Bearer k' : undefined);
    });
  }
});

test('job sender posts and polls at the chosen address', async () => {
  const chosen = settings({ provider: 'local', model: 'small', address: jobAddress });
  await withEnv('HYDROINQUIRE_INFER_URL', 'http://default.example/v1/jobs', async () => {
    await withFetchStub(async (_url, init) => ({ ok: true, json: async () =>
      init?.method === 'POST'
        ? { job_id: 'j1', status: 'running' }
        : { id: 'j1', status: 'done', result: { response: 'finished' } } }),
    async (calls) => {
      assert.equal(await withModelSettings(chosen, () => infer('hello')), 'finished');
      assert.deepEqual(calls.map((call) => call.url), [jobAddress, `${jobAddress}/j1`]);
      assert.equal(JSON.parse(calls[0].init.body).model, 'small');
    });
  });
});

test('unreachable local model reports a plain provider message', async () => {
  await withFetchStub(async () => { throw new TypeError('fetch failed'); }, async () => {
    await assert.rejects(() => localText({ address: chatAddress, model: 'small', prompt: 'hello' }),
      (error) => error.message === 'Your local model could not be reached.');
  });
});

test('without settings or a server model, infer stops before fetch', async () => {
  await withEnv('HYDROINQUIRE_INFER_URL', undefined, async () => {
    assert.equal(hasServerModel(), false);
    await withFetchStub(async () => { throw new Error('unexpected fetch'); }, async (calls) => {
      await assert.rejects(() => infer('hello', { model: FAST_MODEL }),
        (error) => error.message === NO_MODEL_MESSAGE);
      assert.equal(calls.length, 0);
    });
  });
});

test('server model errors never reveal its default address', async () => {
  await withEnv('HYDROINQUIRE_INFER_URL', 'http://default.example/v1/jobs', async () => {
    assert.equal(hasServerModel(), true);
    await withFetchStub(async () => ({ ok: false, status: 500 }), async () => {
      await assert.rejects(() => infer('hello'),
        (error) => !error.message.includes('default.example'));
    });
  });
});

test('invalid model text does not return the server address in a parse error', async () => {
  const address = 'http://default.example/v1/jobs';
  await withEnv('HYDROINQUIRE_INFER_URL', address, async () => {
    for (const response of [address, `{"answer":"${address}",}`]) {
      await withFetchStub(async () => ({ ok: true, json: async () =>
        ({ id: 'j1', status: 'done', result: { response } }) }), async () => {
        await assert.rejects(() => infer('hello', { schema }),
          (error) => !error.message.includes(address));
      });
    }
  });
});

test('tracked text contains no private model address or network term', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root }).toString().split('\0');
  // The private address lives only in the gitignored .env; no part of it is written here.
  const forbidden = ['V' + 'PN'];
  const envFile = resolve(root, '.env');
  if (existsSync(envFile)) {
    const line = readFileSync(envFile, 'utf8').split(/\r?\n/)
      .find((l) => l.startsWith('HYDROINQUIRE_INFER_URL='));
    const value = line ? line.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '') : '';
    if (value) {
      const url = new URL(value);
      forbidden.push(url.host + url.pathname);
      if (url.pathname.length > 1) forbidden.push(url.pathname);
    }
  }
  for (const name of tracked) {
    if (!name || name.startsWith('node_modules/')) continue;
    const bytes = readFileSync(resolve(root, name));
    if (bytes.includes(0)) continue;
    const source = bytes.toString('utf8');
    for (const pattern of forbidden)
      assert(!source.includes(pattern), `${name} contains forbidden text`);
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try { await fn(); console.log(`ok - ${name}`); }
  catch (error) { failed++; console.error(`not ok - ${name}: ${error.stack}`); }
}
if (failed) process.exitCode = 1;
