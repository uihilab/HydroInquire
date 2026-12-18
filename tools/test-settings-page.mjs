#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

if (!process.env.CHROME_PATH) {
  console.log('SKIP settings page: CHROME_PATH is unset');
  process.exit(0);
}

const cache = mkdtempSync(join(tmpdir(), 'hydroinquire-settings-page-'));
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
const chrome = spawn(process.env.CHROME_PATH, ['--headless', '--no-sandbox', '--disable-gpu',
  '--remote-debugging-port=0', '--user-data-dir=' + join(cache, 'chrome'), 'about:blank'],
{ stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
chrome.stderr.setEncoding('utf8');
chrome.stderr.on('data', chunk => { stderr += chunk; });
const wait = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Timed out: ' + stderr.slice(-500));
};
let ws;
try {
  const port = await wait(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr)?.[1]);
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  ws = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map(), requests = [];
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
    } else if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  };
  const open = async () => {
    await evaluate('document.querySelector("#modelGear").click()');
    await wait(async () => evaluate('document.querySelector("#modelDialog").open'));
  };
  const reload = async () => {
    await send('Page.reload', { ignoreCache: true });
    await wait(async () => evaluate('document.querySelector("#examples")?.children.length > 1'));
  };
  const test = async (name, fn) => { await fn(); console.log(`ok - ${name}`); };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Page.navigate', { url: base });
  await wait(async () => evaluate('document.querySelector("#examples")?.children.length > 1'));

  await test('the side list shows one section at a time', async () => {
    await open();
    await evaluate('document.querySelector("[data-model-provider=local]").click()');
    assert.equal(await evaluate('document.querySelector("#localAddress").getClientRects().length > 0'), true);
    await evaluate('document.querySelector("#modelForm").requestSubmit()');
    assert.equal(await evaluate('document.querySelector("#modelError").textContent'),
      'Local LLM needs an address.');
    await evaluate('document.querySelector("[data-settings-section=keys]").click()');
    assert.equal(await evaluate('document.querySelector("#cdsKey").getClientRects().length > 0'), true);
    assert.equal(await evaluate('document.querySelector("#localAddress").getClientRects().length'), 0);
    await evaluate('document.querySelector("[data-settings-section=model]").click()');
    assert.equal(await evaluate('document.querySelector("#localAddress").getClientRects().length > 0'), true);
  });

  await test('there is no old provider choice or private connection text', async () => {
    assert.equal(await evaluate(`[...document.querySelectorAll('#modelDialog button, #modelDialog option')]
      .some(el => el.textContent.trim() === 'Lab')`), false);
    const html = await evaluate('document.documentElement.outerHTML');
    assert.equal(html.includes('/lab' + '/infer'), false);
    assert.equal(html.includes('V' + 'PN'), false);
  });

  await test('local settings travel in the next API header', async () => {
    await evaluate(`(() => {
      document.querySelector('#localAddress').value = 'http://localhost:11434/v1';
      document.querySelector('#workerModel').value = 'm1';
      document.querySelector('#reasoningModel').value = 'm2';
      document.querySelector('#modelForm').requestSubmit();
    })()`);
    assert.equal(await evaluate('document.querySelector("#modelDialog").open'), false);
    requests.length = 0;
    await evaluate('fetch("/api/models").then(r => r.json())');
    const request = await wait(() => requests.find(r => r.url.endsWith('/api/models')));
    const header = Object.entries(request.headers).find(([key]) => key.toLowerCase() === 'x-hydroinquire-models')?.[1];
    assert(header);
    const settings = JSON.parse(decodeURIComponent(header));
    assert.equal(settings.worker.provider, 'local');
    assert.equal(settings.worker.address, 'http://localhost:11434/v1');
    assert.equal(settings.worker.model, 'm1');
    assert.equal(settings.reasoning.model, 'm2');
  });

  await test('Test connection reports the format and both model checks', async () => {
    const realFetch = globalThis.fetch;
    let listed = ['m1', 'm2'];
    globalThis.fetch = (input, init) => String(input).startsWith('http://localhost:11434/')
      ? Promise.resolve(Response.json({ data: listed.map(id => ({ id })) }))
      : realFetch(input, init);
    try {
      await open();
      await evaluate('document.querySelector("#modelTest").click()');
      await wait(async () => evaluate(`document.querySelector('#modelTestResult').textContent
        .includes('both models answered')`));
      assert.equal(await evaluate('document.querySelector("#modelTestResult").textContent'),
        'Connected · OpenAI-style chat · both models answered');
      listed = ['m1'];
      await evaluate('document.querySelector("#modelTest").click()');
      await wait(async () => evaluate(`document.querySelector('#modelTestResult').textContent
        .includes('careful model not found')`));
      assert.equal(await evaluate('document.querySelector("#modelTestResult").textContent'),
        'Connected · OpenAI-style chat · careful model not found');
    } finally { globalThis.fetch = realFetch; }
  });

  await test('an old Lab setting opens as this server model without a header', async () => {
    process.env.HYDROINQUIRE_INFER_URL = 'https://your-server/v1/jobs';
    await evaluate(`localStorage.setItem('hydroinquire.models', JSON.stringify({
      worker: { provider: 'lab' }, reasoning: { provider: 'lab' }, keys: {}
    }))`);
    await reload();
    await open();
    assert.equal(await evaluate(`document.querySelector('[data-model-provider=server]')
      .getAttribute('aria-pressed')`), 'true');
    assert.equal(await evaluate('document.querySelector("#serverModels").textContent.includes("default-fast")'), true);
    requests.length = 0;
    await evaluate('fetch("/api/models").then(r => r.json())');
    const request = await wait(() => requests.find(r => r.url.endsWith('/api/models')));
    assert.equal(Object.keys(request.headers).some(key => key.toLowerCase() === 'x-hydroinquire-models'), false);
  });

  await test('custom addresses off removes Local LLM and explains the server choice', async () => {
    await evaluate(`localStorage.setItem('hydroinquire.models', JSON.stringify({
      worker: { provider: 'local', model: 'm1', address: 'http://localhost:11434/v1' },
      reasoning: { provider: 'local', model: 'm2', address: 'http://localhost:11434/v1' },
      keys: { local: '' }
    }))`);
    process.env.HYDROINQUIRE_ALLOW_CUSTOM_LLM = '0';
    await reload();
    await open();
    assert.equal(await evaluate(`document.querySelector('[data-model-provider=server]')
      .getAttribute('aria-pressed')`), 'true');
    assert.equal(await evaluate('document.querySelector("[data-model-provider=local]").getClientRects().length'), 0);
    assert.equal(await evaluate('document.querySelector("#localAddress").getClientRects().length'), 0);
    assert.equal(await evaluate('document.querySelector("#serverModelNote").textContent.includes("server sets the model")'), true);
    requests.length = 0;
    await evaluate('fetch("/api/models").then(r => r.json())');
    const request = await wait(() => requests.find(r => r.url.endsWith('/api/models')));
    assert.equal(Object.keys(request.headers).some(key => key.toLowerCase() === 'x-hydroinquire-models'), false);
    process.env.HYDROINQUIRE_ALLOW_CUSTOM_LLM = '1';
  });

  await test('no model anywhere opens Settings before planning', async () => {
    process.env.HYDROINQUIRE_INFER_URL = '';
    await evaluate('localStorage.removeItem("hydroinquire.models")');
    await reload();
    requests.length = 0;
    await evaluate(`(() => { document.querySelector('#q').value = 'How much rain?';
      document.querySelector('#ask').requestSubmit(); })()`);
    await wait(async () => evaluate('document.querySelector("#modelDialog").open'));
    assert.equal(await evaluate('document.querySelector("#modelError").textContent'),
      'No AI model is set up. Open Settings and choose one.');
    assert.equal(await evaluate(`document.querySelector('[data-settings-section=model]')
      .getAttribute('aria-current')`), 'true');
    assert.equal(requests.some(r => r.url.endsWith('/api/plan')), false);
  });

  await test('narrow screens put section buttons above a pane without overflow', async () => {
    await send('Emulation.setDeviceMetricsOverride',
      { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
    assert.equal(await evaluate(`(() => {
      const dialog = document.querySelector('#modelDialog');
      const nav = dialog.querySelector('.settings-nav').getBoundingClientRect();
      const pane = dialog.querySelector('.settings-pane').getBoundingClientRect();
      return nav.bottom <= pane.top && dialog.scrollWidth <= dialog.clientWidth;
    })()`), true);
  });
  console.log('settings page: OK');
} finally {
  ws?.close(); server.close();
  const exited = new Promise(done => chrome.once('exit', done));
  chrome.kill(); await Promise.race([exited, new Promise(done => setTimeout(done, 2000))]);
  rmSync(cache, { recursive: true, force: true });
}
