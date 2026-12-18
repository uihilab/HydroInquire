// Drive a storm step list through the real page like a person would: ask, Start,
// approve each read, and record every /api/ response the page receives.
//   CHROME_PATH=... BASE=http://localhost:5199/ node storm-steps-drive.mjs <out-prefix> "<question>"
import { Browser, sleep } from './cdp.mjs';
import { appendFileSync, writeFileSync } from 'node:fs';

const [prefix, question] = process.argv.slice(2);
const BASE = process.env.BASE || 'http://localhost:5199/';
const t0 = Date.now(); const secs = () => +((Date.now() - t0) / 1000).toFixed(1);
const log = (r) => { appendFileSync(`${prefix}.jsonl`, JSON.stringify({ ...r, s: secs() }) + '\n');
  console.log(secs(), JSON.stringify(r).slice(0, 400)); };

const browser = await Browser.launch({ width: 1280, height: 1000 });
const page = await browser.newPage({ width: 1280, height: 1000 });
const errors = [];
await page.send('Runtime.enable');
browser.on(page.sessionId, 'Runtime.exceptionThrown', (e) =>
  errors.push(e.exceptionDetails.exception?.description?.split('\n')[0] || e.exceptionDetails.text));
const dump = async () => writeFileSync(`${prefix}-api.json`, await page.eval('JSON.stringify(window.__rec ?? [])'));

try {
  await page.goto(BASE);
  await page.eval(`(() => { window.__rec = []; const f = window.fetch.bind(window);
    window.fetch = async (u, o) => { const r = await f(u, o); const url = String(u);
      if (url.includes('/api/')) r.clone().text().then((t) => window.__rec.push({ url, at: Date.now(),
        request: o?.body ? String(o.body).slice(0, 20000) : null, body: t })); return r; }; })()`);
  await page.eval((v) => { document.getElementById('q').value = v; document.getElementById('ask').requestSubmit(); }, question);
  log({ event: 'asked', question });
  let started = false, last = '', clicks = 0;
  const end = Date.now() + 3 * 3600_000;
  while (Date.now() < end) {
    await sleep(2000);
    const state = await page.eval(`(() => {
      const start = document.getElementById('stepsStart');
      const sug = document.querySelector('#planBody .suggestion-run');
      const run = document.querySelector('#planBody #run, #planBody #runAnyway');
      return { start: start && !start.hidden && !start.disabled && !document.getElementById('stepsModify').classList.contains('hidden') ? start.textContent : null,
        sug: sug && !sug.disabled && !/Costing|Redrafting/.test(document.getElementById('planBody').innerText) ? true : false,
        run: run && !run.disabled ? run.id : null,
        out: document.getElementById('stepsOut').innerText,
        list: document.getElementById('stepsList').innerText,
        plan: document.getElementById('planBody').innerText.slice(0, 1500) }; })()`);
    const snap = state.list + '|' + state.out;
    if (snap !== last) { log({ event: 'state', list: state.list, out: state.out }); last = snap; }
    if (/planned as one query instead/.test(state.plan)) { log({ event: 'fell-back', plan: state.plan }); break; }
    if (/Stopped at/.test(state.out)) { log({ event: 'stopped', out: state.out, plan: state.plan }); break; }
    if (/confirmed by NOAA/.test(state.list) && !state.sug && !state.run) { log({ event: 'done', list: state.list }); break; }
    if (state.start === 'Start' && !started) { started = true; log({ event: 'start' }); await page.eval(`document.getElementById('stepsStart').click()`); continue; }
    if (state.sug && clicks > 0 && !/Nothing is read until you approve/.test(state.plan)) {
      log({ event: 'run-failed', card: state.plan }); break; }
    if (state.sug) { log({ event: 'event-card', card: state.plan }); clicks++;
      await page.eval(`document.querySelector('#planBody .suggestion-run').click()`); await sleep(5000); continue; }
    if (state.run) { log({ event: 'read-card', card: state.plan }); clicks++;
      await page.eval((id) => document.getElementById(id).click(), state.run); await sleep(5000); continue; }
  }
  log({ event: 'final', page: await page.eval(`document.getElementById('planSteps').innerText`), errors });
  await dump();
  await page.eval(`document.getElementById('planSteps').scrollIntoView()`);
  await page.screenshot({ path: `${prefix}.jpg` });
} catch (e) { log({ event: 'error', message: e.message, errors }); await dump().catch(() => {}); }
finally { await browser.close(); }
