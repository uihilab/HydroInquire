// A small Chrome DevTools Protocol client for storm-steps-drive.mjs.
// It provides only what the driver uses: Browser.launch, newPage, on, close, and Page.send, goto,
// eval and screenshot. It needs Node 22+ (built-in WebSocket) and an installed Chrome or Chromium,
// found through CHROME_PATH.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Browser {
  static async launch({ width = 1280, height = 1000 } = {}) {
    const exe = process.env.CHROME_PATH;
    if (!exe) throw new Error('Set CHROME_PATH to a Chrome or Chromium executable.');
    const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-chrome-'));
    const proc = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`,
      '--no-first-run', '--no-default-browser-check', `--window-size=${width},${height}`, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome did not start: ' + stderr.slice(-300))), 20000);
      proc.stderr.on('data', (chunk) => {
        stderr += chunk;
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
    });
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    return new Browser(ws, proc, dir);
  }

  constructor(ws, proc, dir) {
    this.ws = ws; this.proc = proc; this.dir = dir; this.seq = 0;
    this.pending = new Map(); this.listeners = [];
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id); this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
        return;
      }
      for (const l of this.listeners)
        if (l.sessionId === msg.sessionId && l.method === msg.method) l.fn(msg.params);
    };
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(sessionId, method, fn) { this.listeners.push({ sessionId, method, fn }); }

  async newPage({ width = 1280, height = 1000 } = {}) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this, sessionId);
    await page.send('Page.enable');
    await page.send('Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false });
    return page;
  }

  async close() {
    try { await this.send('Browser.close'); } catch { /* already gone */ }
    try { this.proc.kill('SIGKILL'); } catch { /* already gone */ }
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export class Page {
  constructor(browser, sessionId) { this.browser = browser; this.sessionId = sessionId; }

  send(method, params = {}) { return this.browser.send(method, params, this.sessionId); }

  async goto(url, { settleMs = 1500 } = {}) {
    const loaded = new Promise((resolve) => this.browser.on(this.sessionId, 'Page.loadEventFired', resolve));
    await this.send('Page.navigate', { url });
    await Promise.race([loaded, sleep(25000)]);
    await sleep(settleMs);
  }

  /* A function is called with one JSON argument; a string is evaluated as is. */
  async eval(fnOrExpr, arg) {
    const expression = typeof fnOrExpr === 'function'
      ? `(${fnOrExpr})(${JSON.stringify(arg)})` : fnOrExpr;
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async screenshot({ path, format = 'jpeg', quality = 80 } = {}) {
    const { data } = await this.send('Page.captureScreenshot',
      { format, ...(format === 'jpeg' ? { quality } : {}), captureBeyondViewport: true });
    writeFileSync(path, Buffer.from(data, 'base64'));
  }
}
