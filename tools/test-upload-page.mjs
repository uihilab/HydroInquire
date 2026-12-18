#!/usr/bin/env node
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
/* The prepare body is written inline in prepare(); uploads (and the
   conversation they belong to) are added only when the person picked one. The
   browser run below checks the body actually sent. */
const prepareFn = page.slice(page.search(/async function prepare\s*\(/));
const prepareSrc = prepareFn.slice(0, prepareFn.indexOf('\n  if (d.state'));
if (!/\.\.\.\(sci\.uploads\.length \? \{ uploads: sci\.uploads, conversation: conversationId \} : \{\}\)/.test(prepareSrc))
  throw new Error('prepare must add uploads only when an upload is picked');
console.log('prepare adds uploads only when one is picked: OK');

if (!process.env.CHROME_PATH) {
  console.log('SKIP browser page test: CHROME_PATH is unset');
  process.exit(0);
}

const cache = mkdtempSync(join(tmpdir(), 'hydroinquire-upload-page-'));
process.env.HYDROINQUIRE_CACHE_DIR = cache;
process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_DECODE_THREADS = '0';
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
  const pending = new Map();
  const events = [];
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
    } else events.push(msg);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  };
  await send('Page.enable'); await send('Runtime.enable'); await send('DOM.enable');
  await send('Network.enable'); await send('Fetch.enable', { patterns: [
    { urlPattern: '*api/prepare', requestStage: 'Request' }] });
  await send('Page.navigate', { url: base });
  await wait(async () => evaluate('location.pathname === "/" && document.querySelector("#sciRoutes") !== null'));
  await evaluate(`document.querySelector('#sciRoutes [data-route="guided"]').click()`);
  /* Node ids go stale when the document is replaced under us (a navigation or
     reload still settling), so the input is looked up afresh until it takes the file. */
  const setFile = (path) => wait(async () => {
    try {
      const doc = await send('DOM.getDocument');
      const input = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#sciUploadFile' });
      await send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [path] });
      return true;
    } catch { return false; }
  });
  const file = resolve('tools/fixtures/uploads/tmp.nc');
  await setFile(file);
  await wait(async () => evaluate(`document.querySelector('#sciUploadCard')?.textContent.includes('t2m') &&
    document.querySelector('#sciUploadCard')?.textContent.includes('K') &&
    document.querySelector('#sciUploadCard')?.textContent.includes('= temperature') &&
    document.querySelector('#sciUploadCard')?.textContent.includes('2022-')`));
  /* The page script is a module, so its variables are not reachable from
     Runtime.evaluate: read the id from the tile, and the conversation from the
     prepare body the page sends below. */
  const id = await wait(async () => evaluate(`document.querySelector('[data-id^="upload-"]')?.dataset.id.slice(7)`));
  const upload = { id, conversation: null };
  if (!await evaluate(`document.querySelector('[data-id="upload-${upload.id}"]')?.getAttribute('aria-pressed') === 'true'`))
    throw new Error('upload tile is not pressed');
  await evaluate(`document.querySelector('#sciAsk').value = 'temperature in Phoenix'; document.querySelector('#sciPrepare').click()`);
  const interception = await wait(() => events.find(e => e.method === 'Fetch.requestPaused' && e.params.request.url.endsWith('/api/prepare')));
  const body = JSON.parse(interception.params.request.postData);
  if (JSON.stringify(body.uploads) !== JSON.stringify([upload.id])) throw new Error('prepare uploads mismatch');
  upload.conversation = body.conversation;
  if (!upload.conversation) throw new Error('prepare body carries no conversation');
  await send('Fetch.fulfillRequest', { requestId: interception.params.requestId, responseCode: 200,
    responseHeaders: [{ name: 'content-type', value: 'application/json' }],
    body: Buffer.from(JSON.stringify({ state: 'refused', reason: 'test response' })).toString('base64') });
  await evaluate(`document.querySelector('[data-upload-remove="${upload.id}"]').click()`);
  await wait(async () => evaluate(`!document.querySelector('[data-id="upload-${upload.id}"]')`));
  const listed = await (await fetch(`${base}/api/uploads?conversation=${upload.conversation}`)).json();
  if (listed.uploads.some(item => item.id === upload.id)) throw new Error('removed upload remains listed');
  const before = events.filter(e => e.method === 'Network.requestWillBeSent' && e.params.request.url.endsWith('/api/upload')).length;
  const fake = join(cache, 'fake.nc');
  const { writeFileSync } = await import('node:fs'); writeFileSync(fake, 'hello world');
  await setFile(fake);
  await wait(async () => evaluate(`document.querySelector('#sciUploadStatus')?.textContent.includes('This file is not a format I can read (GRIB2, NetCDF, GeoTIFF or zipped Zarr)')`));
  const after = events.filter(e => e.method === 'Network.requestWillBeSent' && e.params.request.url.endsWith('/api/upload')).length;
  if (after !== before) throw new Error('invalid file was uploaded');
  /* A stalled scanner download (a slow CDN) must not hold the upload: the page
     gives up on its own scan after a few seconds and lets the server scan. */
  await send('Fetch.enable', { patterns: [{ urlPattern: '*vendor/hydroslice/*', requestStage: 'Request' },
    { urlPattern: '*cdn.jsdelivr.net*', requestStage: 'Request' }] });
  await send('Page.reload', { ignoreCache: true });
  await wait(async () => evaluate('document.querySelector("#sciRoutes") !== null'));
  await evaluate(`document.querySelector('#sciRoutes [data-route="guided"]').click()`);
  const started = Date.now();
  await setFile(file);
  await wait(async () => evaluate('document.querySelector("#sciUploadStatus")?.textContent.includes("File ready")'), 15000);
  if (Date.now() - started > 12000) throw new Error('upload waited on the stalled scanner');
  console.log('stalled scanner does not hold the upload: OK');
  console.log('upload page: OK');
} finally {
  ws?.close(); server.close();
  /* Chrome keeps writing its profile until it has exited; removing the folder
     before then fails with ENOTEMPTY and hides the real result. */
  const exited = new Promise(done => chrome.once('exit', done));
  chrome.kill(); await exited;
  rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
}
