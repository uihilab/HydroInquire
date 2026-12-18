#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

if (!process.env.CHROME_PATH) {
  console.log('SKIP datasets page: CHROME_PATH is unset');
  process.exit(0);
}

const cache = mkdtempSync(join(tmpdir(), 'hydroinquire-datasets-page-'));
process.env.HYDROINQUIRE_CACHE_DIR = cache;
process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_DECODE_THREADS = '0';
process.env.HYDROINQUIRE_INFER_URL = 'https://your-server/v1/jobs';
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
const q1 = { source: 'aorc', variable: 'precipitation', time: { start: '1990-01-01', end: '2020-12-31' } };
const q2 = { source: 'era5', variable: 'temperature', time: { start: '2000-01-01', end: '2001-01-01' } };
const facts = { remaining: 3, cap: 5, key: 'seed' };
const entries = [
  { id: 'one', name: '<img src=x onerror=alert(1)>', describe: 'AORC · precipitation',
    query: q1, facts, readSources: ['aorc'], savedAt: 1, lastUsedAt: 2 },
  { id: 'two', name: 'Louisiana summer rain 1990–2020',
    query: q2, facts: null, readSources: ['era5'], savedAt: 1, lastUsedAt: 1 },
];
const last = { query: { ...q1, time: { start: '1980-01-01', end: '1981-01-01' } },
  facts: null, readSources: ['aorc'] };
let ws;
try {
  const port = await wait(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr)?.[1]);
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  ws = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map(), events = [];
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
    } else events.push(msg);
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
  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `try {
    if (!sessionStorage.getItem('datasets-test-seeded')) {
      localStorage.setItem('hydroinquire.datasets', ${JSON.stringify(JSON.stringify(entries))});
      sessionStorage.setItem('datasets-test-seeded', '1');
    }
    if (!sessionStorage.getItem('datasets-test-kept'))
      localStorage.setItem('hydroinquire.lastUnsaved', ${JSON.stringify(JSON.stringify(last))});
  } catch {}` });
  await send('Fetch.enable', { patterns: [{ urlPattern: '*api/followup', requestStage: 'Request' },
    { urlPattern: '*api/plan', requestStage: 'Request' },
    { urlPattern: '*api/cost', requestStage: 'Request' }] });
  await send('Page.navigate', { url: base });
  await wait(async () => evaluate('document.querySelectorAll("#datasetsList .datasets-item").length === 2'));
  assert.equal(await evaluate('localStorage.getItem("hydroinquire.datasets")'), null);
  /* The footer is pinned to the window: scrolled to the end, the sheet must stop
     above it, and no footer label may be cut off. */
  const footerCoversNothing = () => evaluate(`(() => {
    scrollTo(0, document.documentElement.scrollHeight);
    const sheet = document.querySelector('.sheet').getBoundingClientRect();
    const footer = document.querySelector('.site-footer').getBoundingClientRect();
    const clipped = [...document.querySelectorAll('.site-footer > *')]
      .filter(el => getComputedStyle(el).display !== 'none' && el.scrollWidth > el.clientWidth + 1);
    scrollTo(0, 0);
    return sheet.bottom <= footer.top + 1 && clipped.length === 0;
  })()`);
  await send('Page.reload', { ignoreCache: true });
  await wait(async () => evaluate('document.querySelectorAll("#datasetsList .datasets-item").length === 2'));
  await wait(async () => evaluate('document.querySelector(".site-footer img").naturalWidth > 0'));
  assert.equal(await evaluate('localStorage.getItem("hydroinquire.datasets")'), null);
  for (const width of [1920, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    assert.equal(await evaluate(`(() => {
      const sheet = document.querySelector('.sheet').getBoundingClientRect();
      const footer = document.querySelector('.site-footer').getBoundingClientRect();
      const brand = document.querySelector('.footer-brand').getBoundingClientRect();
      return Math.abs(footer.bottom - innerHeight) <= 1 && Math.abs(brand.left - sheet.left) <= 1 &&
        footer.right <= innerWidth && document.querySelector('.site-footer img').naturalWidth > 0;
    })()`), true);
    assert.equal(await footerCoversNothing(), true);
    assert.equal(await evaluate(`(() => {
      const sheet = document.querySelector('.sheet').getBoundingClientRect();
      const rail = document.querySelector('#datasets').getBoundingClientRect();
      return sheet.width <= 1122 && sheet.right < rail.left &&
        (innerWidth !== 1920 || rail.left - sheet.right <= 24);
    })()`), true);
    assert.equal(await evaluate(`(() => {
      const card = document.querySelector('[data-dataset-id=two]').getBoundingClientRect();
      const name = document.querySelector('[data-dataset-id=two] .datasets-item-name');
      const box = name.getBoundingClientRect();
      return box.right <= card.right && getComputedStyle(name).whiteSpace === 'normal' &&
        getComputedStyle(name).textAlign === 'left' &&
        getComputedStyle(name).borderTopWidth === '0px';
    })()`), true);
  }
  for (const width of [1100, 390]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width === 390 });
    assert.equal(await evaluate(`(() => {
      const sheet = document.querySelector('.sheet').getBoundingClientRect();
      const footer = document.querySelector('.site-footer').getBoundingClientRect();
      return Math.abs(footer.bottom - innerHeight) <= 1 && footer.right <= innerWidth &&
        document.documentElement.scrollWidth <= innerWidth;
    })()`), true);
    assert.equal(await footerCoversNothing(), true);
    await evaluate('document.querySelector("#datasetsToggle").click()');
    assert.equal(await evaluate('document.querySelector("#datasets").classList.contains("open") && document.activeElement.id === "datasetsClose"'), true);
    assert.equal(await evaluate('document.querySelector("#datasetsScrim").classList.contains("open")'), true);
    assert.equal(await evaluate(`(() => {
      const card = document.querySelector('#datasetsBack .datasets-back').getBoundingClientRect();
      const input = document.querySelector('#datasetsBack input').getBoundingClientRect();
      const drawer = document.querySelector('#datasets').getBoundingClientRect();
      return input.left >= card.left && input.right <= card.right &&
        (innerWidth !== 390 || drawer.width === innerWidth);
    })()`), true);
    await evaluate('document.querySelector("#datasetsScrim").click()');
    assert.equal(await evaluate('!document.querySelector("#datasets").classList.contains("open") && document.activeElement.id === "datasetsToggle"'), true);
    await evaluate('document.querySelector("#datasetsToggle").click()');
    await evaluate('document.querySelector("#datasetsClose").click()');
    assert.equal(await evaluate('!document.querySelector("#datasets").classList.contains("open") && document.activeElement.id === "datasetsToggle"'), true);
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  assert.equal(await evaluate(`(() => {
    const description = document.querySelector('[data-dataset-id=two] .datasets-desc')?.textContent.trim();
    return !!description && !description.includes('undefined');
  })()`), true);
  await evaluate('document.querySelector("[data-dataset-id=two]").click()');
  await wait(async () => evaluate('document.querySelector("[data-dataset-id=two]").classList.contains("selected")'));
  assert.equal(await evaluate('document.querySelector("#datasetsList img") === null'), true);
  assert.equal(await evaluate('document.querySelector("#datasetsList").textContent.includes("<img src=x onerror=alert(1)>")'), true);
  assert.equal(await evaluate('document.querySelector("#datasetsBack input")?.value'),
    'AORC · precipitation · 1 Jan 1980 – 1 Jan 1981');
  await evaluate('document.querySelector("#datasetsBack [data-action=keep]").click()');
  await wait(async () => evaluate('document.querySelector("#datasetsBack").textContent.trim() === ""'));
  assert.equal(await evaluate('document.querySelectorAll("#datasetsList .datasets-item").length'), 3);
  await evaluate('sessionStorage.setItem("datasets-test-kept", "1")');
  await send('Page.reload', { ignoreCache: true });
  await wait(async () => evaluate('document.querySelectorAll("#datasetsList .datasets-item").length === 3'));
  const baselinePageHeight = await evaluate('document.documentElement.scrollHeight');
  assert.equal(await evaluate('localStorage.getItem("hydroinquire.datasets")'), null);
  assert.equal(await evaluate('document.querySelector("#datasetsBack").textContent.trim()'), '');
  await evaluate('document.querySelector("[data-dataset-id=one] [data-action=select]").click()');
  await wait(async () => evaluate('document.querySelector("#datasetChip").textContent.includes("Asking about:")'));
  assert.equal(await evaluate('document.querySelector("#datasetChip").textContent.includes("Asking about:")'), true);
  assert.equal(await evaluate('document.querySelector("#answerBody #askq") !== null'), true);
  await evaluate('document.querySelector("#askq").value = "wettest cell?"; document.querySelector("#askgo").click()');
  const follow = await wait(() => events.find(e => e.method === 'Fetch.requestPaused' && e.params.request.url.endsWith('/api/followup')));
  const body = JSON.parse(follow.params.request.postData);
  assert.deepEqual(body.query, q1);
  assert.deepEqual(body.facts, facts);
  await send('Fetch.fulfillRequest', { requestId: follow.params.requestId, responseCode: 200,
    responseHeaders: [{ name: 'content-type', value: 'application/json' }],
    body: Buffer.from(JSON.stringify({ ok: false, reason: 'test' })).toString('base64') });
  await evaluate('document.querySelector("#datasetChip button").click()');
  assert.equal(await evaluate('document.querySelector("#datasetChip").classList.contains("hidden")'), true);
  const followCount = events.filter(e => e.method === 'Fetch.requestPaused' && e.params.request.url.endsWith('/api/followup')).length;
  await evaluate('document.querySelector("#q").value = "another question"; document.querySelector("#ask").requestSubmit()');
  const plan = await wait(() => events.find(e => e.method === 'Fetch.requestPaused' && e.params.request.url.endsWith('/api/plan')));
  assert.equal(events.filter(e => e.method === 'Fetch.requestPaused' && e.params.request.url.endsWith('/api/followup')).length, followCount);
  await send('Fetch.fulfillRequest', { requestId: plan.params.requestId, responseCode: 200,
    responseHeaders: [{ name: 'content-type', value: 'application/json' }],
    body: Buffer.from(JSON.stringify({ ok: false, error: 'test response' })).toString('base64') });
  await evaluate('document.querySelector("[data-dataset-id=two] [data-action=select]").click()');
  await wait(async () => evaluate('document.querySelector("#answerBody [data-action=read-again]") !== null'));
  assert.equal(await evaluate('document.querySelector("#answerBody #askq") === null'), true);
  assert.equal(await evaluate('document.querySelector("#answerBody [data-action=read-again]") !== null'), true);
  /* A cost card left from the last question must not stay clickable while this
     dataset is priced: its button would download the other dataset. */
  await evaluate('document.querySelector("#planPanel").classList.remove("hidden")');
  await evaluate('document.querySelector("#answerBody [data-action=read-again]").click()');
  const cost = await wait(() => events.find(e => e.method === 'Fetch.requestPaused' && e.params.request.url.endsWith('/api/cost')));
  assert.deepEqual(JSON.parse(cost.params.request.postData).query, q2);
  assert.equal(await evaluate('document.querySelector("#planPanel").classList.contains("hidden")'), true);
  await send('Fetch.fulfillRequest', { requestId: cost.params.requestId, responseCode: 200,
    responseHeaders: [{ name: 'content-type', value: 'application/json' }],
    body: Buffer.from(JSON.stringify({ ok: false, reason: 'This reference cannot be replayed.' })).toString('base64') });
  await wait(async () => evaluate('document.querySelector("#savedReadStatus").textContent.includes("cannot be replayed")'));
  await evaluate(`(() => {
    const saved = [{ id: 'modis', name: 'MODIS heat', describe: 'MODIS · temperature',
      query: { source: 'MODIS', variable: 'temperature' }, facts: null,
      readSources: ['MODIS'], savedAt: 1, lastUsedAt: 1 }];
    localStorage.setItem('hydroinquire.datasets', JSON.stringify(saved));
  })()`);
  await send('Page.reload', { ignoreCache: true });
  await wait(async () => evaluate('document.querySelector("[data-dataset-id=modis]") !== null'));
  assert.equal(await evaluate('localStorage.getItem("hydroinquire.datasets")'), null);
  assert.equal(await evaluate('document.querySelector("[data-dataset-id=modis] [data-action=run-again]").disabled'), true);
  await evaluate('document.querySelector("[data-dataset-id=modis] [data-action=select]").click()');
  await wait(async () => evaluate('document.querySelector("#answerBody [data-action=read-again]")?.disabled'));
  assert.equal(await evaluate('document.querySelector("#answerBody [data-action=read-again]").disabled'), true);
  await evaluate('document.querySelector("[data-dataset-id=two] [data-action=menu]").click(); document.querySelector("[data-dataset-id=two] [data-action=delete]").click()');
  await wait(async () => evaluate('document.querySelector("[data-dataset-id=two]") === null'));
  await evaluate('document.querySelector("#datasetsUndo button").click()');
  await wait(async () => evaluate('document.querySelector("[data-dataset-id=two]") !== null'));
  const ignored = { query: { source: 'era5', variable: 'wind',
    time: { start: '2022-01-01', end: '2023-01-01' } }, facts: null, readSources: [] };
  await evaluate(`localStorage.setItem('hydroinquire.lastUnsaved', ${JSON.stringify(JSON.stringify(ignored))})`);
  await send('Page.reload', { ignoreCache: true });
  await wait(async () => evaluate('document.querySelector("#datasetsBack input") !== null'));
  await evaluate('document.querySelector("[data-dataset-id=one] [data-action=select]").click()');
  await wait(async () => evaluate('document.querySelector("#datasetChip").textContent.includes("Asking about:")'));
  await send('Page.reload', { ignoreCache: true });
  await wait(async () => evaluate('document.querySelector("#datasetsBack input") !== null'));
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `many-${i}`,
    name: `Dataset ${i}`, query: { source: 'era5', variable: `test-${i}` },
    facts: null, readSources: [], savedAt: 1, lastUsedAt: 1 }));
  await evaluate(`localStorage.setItem('hydroinquire.datasets', ${JSON.stringify(JSON.stringify(many))})`);
  await send('Page.reload', { ignoreCache: true });
  await wait(async () => evaluate('document.querySelectorAll("#datasetsList .datasets-item").length >= 60'));
  assert.equal(await evaluate('localStorage.getItem("hydroinquire.datasets")'), null);
  assert.equal(await evaluate(`(() => {
    const list = document.querySelector('#datasetsList');
    const rail = document.querySelector('#datasets').getBoundingClientRect();
    return list.scrollHeight > list.clientHeight && rail.bottom <= innerHeight;
  })()`), true);
  assert.equal(await evaluate('document.documentElement.scrollHeight'), baselinePageHeight);
  assert.equal(await evaluate(`(() => {
    const list = document.querySelector('#datasetsList');
    const back = document.querySelector('#datasetsBack').getBoundingClientRect().top;
    document.querySelector('[data-dataset-id="many-59"] .datasets-item-name').focus();
    const item = document.querySelector('[data-dataset-id="many-59"]').getBoundingClientRect();
    const box = list.getBoundingClientRect();
    return list.scrollTop > 0 && item.top >= box.top && item.bottom <= box.bottom &&
      document.querySelector('#datasetsBack').getBoundingClientRect().top === back;
  })()`), true);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  await evaluate('document.querySelector("#datasetsToggle").click()');
  assert.equal(await evaluate(`(() => {
    const list = document.querySelector('#datasetsList');
    const drawer = document.querySelector('#datasets').getBoundingClientRect();
    return list.scrollHeight > list.clientHeight && drawer.bottom <= innerHeight;
  })()`), true);
  await evaluate(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('hydroinquire', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const transaction = db.transaction('datasets', 'readwrite');
      transaction.objectStore('datasets').clear();
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    });
    db.close();
    const now = Date.now(), day = 86400000;
    localStorage.setItem('hydroinquire.datasets', JSON.stringify([
      { id: 'keep-recent', name: 'Recent', query: ${JSON.stringify(q1)},
        facts: null, readSources: [], savedAt: now, lastUsedAt: now - 10 * day },
      { id: 'forget-old', name: 'Old', query: ${JSON.stringify(q2)},
        facts: null, readSources: [], savedAt: now, lastUsedAt: now - 40 * day }
    ]));
    localStorage.setItem('hydroinquire.datasetsKeepDays', '30');
  })()`);
  await send('Page.reload', { ignoreCache: true });
  await wait(async () => evaluate('document.querySelectorAll("#datasetsList .datasets-item").length === 1'));
  assert.equal(await evaluate('document.querySelector("[data-dataset-id=keep-recent]") !== null'), true);
  assert.equal(await evaluate('document.querySelector("[data-dataset-id=forget-old]") === null'), true);
  assert.equal(await evaluate('document.querySelector("#datasetsNotice").textContent.includes("Removed 1")'), true);
  await evaluate('document.querySelector("#modelGear").click()');
  await wait(async () => evaluate('document.querySelector("#datasetsStorage").textContent.startsWith("1 saved dataset")'));
  assert.equal(await evaluate('document.querySelector("#datasetsStorage").textContent.includes("KB")'), true);
  assert.equal(await evaluate('document.querySelector("#datasetsKeepDays").value'), '30');
  await evaluate(`(() => {
    const choice = document.querySelector('#datasetsKeepDays');
    choice.value = '';
    choice.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait(async () => evaluate('localStorage.getItem("hydroinquire.datasetsKeepDays") === null'));
  await evaluate(`(() => {
    const choice = document.querySelector('#datasetsKeepDays');
    choice.value = '30';
    choice.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait(async () => evaluate('localStorage.getItem("hydroinquire.datasetsKeepDays") === "30"'));
  await wait(async () => evaluate('document.querySelector("#datasetsNotice").textContent === ""'));
  assert.equal(await evaluate('document.querySelectorAll("#datasetsList .datasets-item").length'), 1);
  await evaluate('document.querySelector("[data-dataset-id=keep-recent] [data-action=select]").click()');
  await wait(async () => evaluate('!document.querySelector("#datasetChip").classList.contains("hidden")'));
  await evaluate(`(() => {
    const actualNow = Date.now;
    Date.now = () => actualNow() + 40 * 86400000;
    document.querySelector('#datasetsKeepDays').dispatchEvent(new Event('change', { bubbles: true }));
    Date.now = actualNow;
  })()`);
  await wait(async () => evaluate('document.querySelectorAll("#datasetsList .datasets-item").length === 0'));
  assert.equal(await evaluate('document.querySelector("#datasetChip").classList.contains("hidden")'), true);
  assert.equal(await evaluate('document.querySelector("#answerPanel").classList.contains("hidden")'), true);
  assert.equal(await evaluate('document.querySelector("#answerQ").textContent'), '');
  console.log('datasets page: OK');
} finally {
  ws?.close(); server.close();
  const exited = new Promise(done => chrome.once('exit', done));
  chrome.kill(); await exited;
  rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
}
