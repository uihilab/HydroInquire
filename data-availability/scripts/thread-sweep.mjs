#!/usr/bin/env node
// Decode-thread sweep for the §4.2 queries that use the worker pool (q2–q5).
// Each run: fresh server process, fresh empty cache dir, HYDROINQUIRE_DECODE_THREADS
// pinned, one /api/reverify (code checks only, no model) then one /api/run.
// Output: one JSON line per run.
//
//   node thread-sweep.mjs <out.jsonl>

import { spawn } from 'node:child_process';
import { mkdtempSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = process.env.HYDROINQUIRE_REPO || new URL('../..', import.meta.url).pathname;
const TMP = process.env.SWEEP_TMP || tmpdir();
const out = process.argv[2];
if (!out) { console.error('usage: thread-sweep.mjs <out.jsonl>'); process.exit(2); }
const { preParse } = await import(`${REPO}/lib/planner.mjs`);

// §4.2 windows: q2 Jan 2023, q3 1 Jul 2023, q4 Jul 2023, q5 1 Jan 2024.
const CASES = [
  { id: 'q2', q: 'map of total rain over Louisiana in January 2023', source: 'aorc', draft: { region: 'Louisiana', variable: 'APCP', op: 'sum', over: 'per-cell' } },
  { id: 'q3', q: 'mean temperature in Hanoi on 1 July 2023', source: 'era5', draft: { region: 'Hanoi', variable: 'TMP', op: 'mean', over: 'whole-area' } },
  { id: 'q4', q: 'highest temperature in Paris in July 2023', source: 'era5', draft: { region: 'Paris', variable: 'TMP', op: 'max', over: 'whole-area' } },
  { id: 'q5', q: 'total rain in Iowa on 1 January 2024', source: 'hrrr', draft: { region: 'Iowa', variable: 'APCP', op: 'sum', over: 'whole-area' } },
];
const THREADS = (process.env.SWEEP_THREADS || '0,4,8,11').split(',').map(Number);
const ROUNDS = Number(process.env.SWEEP_ROUNDS || 3);
const PORT = 5291;
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(threads, cacheDir) {
  const env = { ...process.env, PORT: String(PORT), HYDROINQUIRE_DECODE_THREADS: String(threads), HYDROINQUIRE_CACHE_DIR: cacheDir };
  const child = spawn(process.execPath, ['server.mjs'], { cwd: REPO, env, stdio: ['ignore', 'ignore', 'ignore'] });
  for (let i = 0; i < 120; i++) {           // liveness is GET / only
    try { const r = await fetch(base + '/', { signal: AbortSignal.timeout(1000) }); if (r.ok) return child; } catch {}
    await sleep(250);
  }
  child.kill('SIGKILL');
  throw new Error('server did not start');
}

const post = async (path, body, ms) => (await fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
})).json();

for (let round = 1; round <= ROUNDS; round++) {
  for (const threads of THREADS) {
    for (const c of CASES) {
     for (let attempt = 1; attempt <= 3; attempt++) {
      const cacheDir = mkdtempSync(join(TMP, 'sweep-cache-'));
      const rec = { id: c.id, source: c.source, threads, round, attempt, at: new Date().toISOString() };
      let child;
      try {
        child = await startServer(threads, cacheDir);
        const p = await post('/api/reverify', { hints: preParse(c.q), draft: c.draft, source: c.source }, 120_000);
        if (!p.ok) throw new Error('plan refused: ' + p.error);
        const t1 = performance.now();
        const r = await post('/api/run', { question: c.q, query: p.query, askedWindow: p.askedWindow,
          pinnedSource: c.source, confirmed: true }, 1_800_000);
        rec.runMs = performance.now() - t1;
        rec.ok = r.ok;
        rec.value = r.value ?? r.result?.value ?? null;
        rec.bytesCompressed = r.stats?.bytesCompressed ?? null;
        rec.chunks = r.stats?.chunksTouched ?? r.stats?.filesRead ?? null;
        rec.estSeconds = p.budget?.seconds ?? null;
        if (r.ok === false) rec.error = r.reason || r.error;
      } catch (err) {
        rec.error = String(err.message || err);
      } finally {
        if (child) { child.kill('SIGTERM'); await sleep(500); }
        rmSync(cacheDir, { recursive: true, force: true });
      }
      appendFileSync(out, JSON.stringify(rec) + '\n');
      console.log(`r${round} t${String(threads).padStart(2)} ${c.id} ` +
        (rec.error ? `ERROR ${rec.error}` : `${(rec.runMs / 1000).toFixed(1)} s  ${((rec.bytesCompressed ?? 0) / 1e6).toFixed(1)} MB  ${rec.chunks} chunks`));
      if (!(rec.error && /fetch failed|ECONNRESET|ETIMEDOUT|socket/i.test(rec.error))) break;
     }
    }
  }
}
