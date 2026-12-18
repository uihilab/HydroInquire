#!/usr/bin/env node
// hydroinquire_run.mjs - run one resolved query through HydroInquire,
// with no model call, in this (fresh) Node process.
//
//   node hydroinquire_run.mjs q3 [--round 1] [--out file.json] [--plan-only]
//
// --plan-only stops after the plan (estimate + budget-gate verdict) and reads no chunk;
// run_scaling.py uses it to apply the size/time cap before deciding to run a cell.
// The gate's verdict (ok / confirmable "offer" / refused) is always recorded under
// estimate.gate. A run is never blocked here by an "offer": server.mjs asks a person to
// confirm, and the harness (run_scaling.py) applies the cap instead. A refusal is not run.
//
// Reads raw/resolved-<id>.json (see resolve.mjs). It does exactly what the
// server does for a card and a run, without the HTTP layer:
//   plan  : discover() the source, adapter.costOf() -> the estimate; checkBudget()
//           -> the estimated seconds (the same calls planResult() in server.mjs makes)
//   run   : planSegments() + runSegments() (as tools/ask.mjs does) -> the answer
//           and the measured stats.
//
// HYDROINQUIRE_INFER_URL points at a dead port, so any model call fails loudly.
// The last line printed on stdout is the result JSON; --out also writes it.

process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';
process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.HYDROINQUIRE_REPO || path.resolve(HERE, '..', '..', '..');
const lib = (p) => import(pathToFileURL(path.join(REPO, 'lib', p)).href);
const RAW_DIR = process.env.BENCH_RAW_DIR ||
  path.resolve(HERE, '..', 'rerun', 'raw');

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const id = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--round' && argv[i - 1] !== '--out');
if (!id) { console.error('usage: hydroinquire_run.mjs <id> [--round n] [--out file]'); process.exit(2); }
const round = Number(flag('--round') ?? 1);
const planOnly = argv.includes('--plan-only');

const resolved = JSON.parse(fs.readFileSync(path.join(RAW_DIR, `resolved-${id}.json`), 'utf8'));
const { query: Q, askedWindow, pinnedSource } = resolved.hydroinquire;

const tImport0 = performance.now();
const { discover } = await lib('discovery.mjs');
const { checkBudget } = await lib('budget.mjs');
const { planSegments, runSegments } = await lib('stitch.mjs');
const { SOURCE_FAMILIES } = await lib('source-templates.mjs');
const importMs = performance.now() - tImport0;

const pinned = SOURCE_FAMILIES.find((f) => f.id === pinnedSource);
const opts = pinned ? { families: [pinned] } : {};

// The same shim server.mjs hands the budget gate for a discovered source.
const famOf = (d) => SOURCE_FAMILIES.find((f) => f.id === (d.query && d.query.family)) || null;
const sourceShim = (d) => ({
  id: d.adapter.id,
  title: (famOf(d) && famOf(d).title) || d.source,
  chunking: (famOf(d) && famOf(d).chunking) || { tiled: true, note: '' },
  store: { local: false }, variables: [], axes: null,
});

const t0 = performance.now();

// ---- plan: the estimate, before any data is read -------------------------
const discovered = await discover(Q.candidates, Q);
const est = await discovered.adapter.costOf(discovered.probe, discovered.query);
const gate = checkBudget(sourceShim(discovered), discovered.query, est);
const planMs = performance.now() - t0;
const es = est.stats;

if (planOnly) {
  const verdict = gate.ok ? 'ok' : (gate.confirmable ? 'offer' : 'refused');
  console.log(JSON.stringify({
    schema: 'bench-compare/plan/1', tool: 'hydroinquire', id, plan_only: true, ok: true,
    estimate: {
      chunks: es.chunksTouched, requests: es.requests,
      bytes_compressed: es.efficiency?.bytesToFetch ?? es.bytesCompressed,
      bytes_whole_chunks: es.bytesCompressed, bytes_decoded: es.bytesDecoded,
      seconds: gate.seconds ?? null,
      gate: { verdict, reason: gate.reason ?? null, seconds: gate.seconds ?? null,
        memory_bytes: gate.memory?.total ?? null },
    },
    time: { plan_ms: planMs },
  }));
  process.exit(0);
}

// ---- run: the measured read ----------------------------------------------
const t1 = performance.now();
const segmentPlan = planSegments({ ...Q, time: askedWindow }, { effort: 'normal', ...opts });
if (segmentPlan.segments.length === 0) throw new Error('no archive covers the question');
const r = await runSegments(segmentPlan, Q, opts);
const runMs = performance.now() - t1;
const ms = r.stats;

const values = Array.from(r.values, (v) => (Number.isFinite(v) ? v : null));
const finite = values.filter((v) => v !== null);
function summarise(a) {
  let mn = Infinity, mx = -Infinity, sum = 0;
  for (const v of a) { if (v < mn) mn = v; if (v > mx) mx = v; sum += v; }
  return { count: a.length, min: mn, max: mx, mean: sum / a.length };
}
const result = {
  schema: 'bench-compare/result/1',
  tool: 'hydroinquire', id, round,
  ok: true,
  answer: {
    shape: r.shape, units: r.units ?? null,
    // whole-area: one value. per-cell map: values is the grid, row-major over `shape`.
    value: values.length === 1 ? values[0] : null,
    values: values.length === 1 ? null : values,
    summary: values.length === 1 ? null : summarise(finite),
    cells: r.segments.reduce((n, s) => n + (s.cells ?? 0), 0),
    method: r.method, exact: r.exact,
  },
  estimate: {
    chunks: es.chunksTouched, requests: es.requests,
    // The figure the cost card shows: bytes after the block-read saving when the
    // adapter computed one (efficiency.bytesToFetch), else the chunk total.
    bytes_compressed: es.efficiency?.bytesToFetch ?? es.bytesCompressed,
    bytes_whole_chunks: es.bytesCompressed,
    bytes_is_estimate: !!(es.bytesCompressedIsEstimate || es.efficiency?.isEstimate),
    bytes_decoded: es.bytesDecoded,
    seconds: gate.seconds ?? null,
    gate_ok: gate.ok, gate_confirmable: gate.confirmable ?? null,
    gate: { verdict: gate.ok ? 'ok' : (gate.confirmable ? 'offer' : 'refused'),
      reason: gate.reason ?? null, seconds: gate.seconds ?? null,
      memory_bytes: gate.memory?.total ?? null },
    known_before_reading: true,
  },
  measured: {
    chunks: ms.chunksTouched, requests: ms.requests,
    bytes_compressed: ms.bytesCompressed,
    bytes_is_estimate: !!ms.bytesCompressedIsEstimate,
    bytes_decoded: ms.bytesDecoded,
    files_read: ms.filesRead ?? null, files_missing: ms.filesMissing ?? null,
    decode_threads: ms.decodeThreads ?? null,
  },
  time: {
    plan_ms: planMs, run_ms: runMs, wall_ms: planMs + runMs,
    module_import_ms: importMs,
    // plan_ms = open + cost the source; run_ms = read + decode + fold.
  },
  // process.resourceUsage().maxRSS is in kilobytes; the whole Node process, incl. the V8 heap and worker threads.
  peak_rss_bytes: process.resourceUsage().maxRSS * 1024,
  worker_threads: ms.decodeThreads ?? 0,
  segments: r.segments.map((s) => ({ family: s.family, time: s.time, cells: s.cells ?? null, failed: !!s.failed })),
  notes: r.notes,
  model_calls: 0,
  host: { node: process.version, platform: process.platform, cpus: os.cpus().length },
};

if (flag('--out')) fs.writeFileSync(flag('--out'), JSON.stringify(result));
console.log(JSON.stringify(result));
process.exit(0);
