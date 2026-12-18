#!/usr/bin/env node
import http from 'node:http';
// Cost card vs. the read it promised.
//
// For each case: the hints come from preParse (deterministic), the draft is
// fixed by hand, so no model is in the loop and the comparison is about the
// cost arithmetic alone. /api/reverify returns the estimate exactly as the card
// shows it; /api/run with confirmed:true performs the read and returns what
// was actually fetched.
//
//   node cost-vs-measured.mjs [--queries cost-queries.json] http://localhost:5199 ../results/cost.json [caseId...]

import { writeFileSync, existsSync, readFileSync } from 'node:fs';

const REPO = process.env.HYDROINQUIRE_REPO || new URL('../..', import.meta.url).pathname;
const { preParse } = await import(`${REPO}/lib/planner.mjs`);

const argv = process.argv.slice(2);
const queriesFlag = argv.indexOf('--queries');
let queriesPath = new URL('./cost-queries.json', import.meta.url);
if (queriesFlag !== -1) {
  if (!argv[queriesFlag + 1]) throw new Error('--queries requires a file path');
  queriesPath = argv[queriesFlag + 1];
  argv.splice(queriesFlag, 2);
}
const base = argv[0] || 'http://localhost:5199';
const outPath = argv[1] || new URL('../results/cost.json', import.meta.url).pathname;
const only = argv.slice(2);
const CASES = JSON.parse(readFileSync(queriesPath, 'utf8')).queries;

/* node:http, not fetch: fetch (undici) gives up when no response headers arrive
   within 300 s, and /api/run answers only when the read is done, which can take longer. */
const post = (path, body, ms) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = http.request(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
  }, (res) => {
    const parts = [];
    res.on('data', (c) => parts.push(c));
    res.on('end', () => { clearTimeout(timer); try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch (e) { reject(e); } });
    res.on('error', reject);
  });
  const timer = setTimeout(() => req.destroy(new Error(`no answer after ${ms / 1000} s`)), ms);
  req.on('error', (e) => { clearTimeout(timer); reject(e); });
  req.end(data);
});

const results = existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : {};

for (const c of CASES) {
  if (only.length && !only.includes(c.id)) continue;
  const hints = preParse(c.q);
  const rec = { id: c.id, question: c.q, source: c.source, hints };
  process.stdout.write(`${c.id.padEnd(22)} `);
  try {
    const t0 = performance.now();
    const p = await post('/api/reverify', { hints, draft: c.draft, source: c.source }, 120_000);
    rec.planMs = performance.now() - t0;
    if (!p.ok) { rec.error = p.error; console.log('plan refused:', p.error); results[c.id] = rec; writeFileSync(outPath, JSON.stringify(results, null, 2)); continue; }
    rec.query = p.query;
    rec.estimate = p.estimate;
    rec.budget = p.budget && { ok: p.budget.ok, seconds: p.budget.seconds, memory: p.budget.memory,
      confirmable: p.budget.confirmable, reason: p.budget.reason };
    rec.fidelity = p.fidelity;
    rec.segments = p.segments;

    const t1 = performance.now();
    const r = await post('/api/run', { question: c.q, query: p.query, askedWindow: p.askedWindow,
      pinnedSource: c.source, confirmed: true }, 1_800_000);
    rec.runMs = performance.now() - t1;
    rec.run = { ok: r.ok, refused: r.refused, reason: r.reason, value: r.value ?? r.result?.value,
      units: r.units, stats: r.stats, error: r.error };
    const e = rec.estimate || {}, s = r.stats || {};
    console.log(`est ${(e.bytesCompressed / 1e6).toFixed(1)} MB / ${e.chunksTouched} ch  ` +
      `got ${(s.bytesCompressed / 1e6).toFixed(1)} MB / ${s.chunksTouched ?? s.filesRead} ` +
      `in ${(rec.runMs / 1000).toFixed(1)} s (est ${rec.budget?.seconds?.toFixed?.(1)} s)` +
      (r.ok === false ? `  NOT OK: ${r.reason || r.error}` : ''));
  } catch (err) {
    rec.error = String(err);
    console.log('threw:', err.message);
  }
  results[c.id] = rec;
  writeFileSync(outPath, JSON.stringify(results, null, 2));
}
