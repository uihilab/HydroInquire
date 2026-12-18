#!/usr/bin/env node
// tools/ask.mjs - ask HydroInquire a question from the command line.
//
//   node tools/ask.mjs "wettest day in Iowa since 1995"
//   node tools/ask.mjs "wettest day in Iowa since 1995" --effort extra-hard
//
// Rewritten onto the discovery path. The previous version asked the catalog for
// a dataset by name and read a local zip, which stopped working when the planner
// began naming a source family and a series of URLs instead: there has been no
// `query.dataset` since that landed, so `findDataset(q.dataset)` was looking up
// undefined and the CLI had been dead ever since.

import { plan } from '../lib/planner.mjs';
import { planSegments, runSegments } from '../lib/stitch.mjs';
import { crosscheck } from '../lib/crosscheck.mjs';
import { profileFor, EFFORTS } from '../lib/effort.mjs';
/* Only a unit the reader measured may be printed. See lib/units.mjs. */
import { withUnits } from '../lib/units.mjs';

const fmt = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB'
  : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB'
    : (n / 1e3).toFixed(0) + ' KB');

const argv = process.argv.slice(2);
const flag = argv.indexOf('--effort');
const effort = flag >= 0 ? argv[flag + 1] : undefined;
if (effort !== undefined && !EFFORTS.includes(effort)) {
  console.error(`unknown effort "${effort}". One of: ${EFFORTS.join(', ')}`);
  process.exitCode = 1;
} else {
  const question = (flag >= 0 ? [...argv.slice(0, flag), ...argv.slice(flag + 2)] : argv)
    .join(' ').trim();

  if (!question) {
    console.error('usage: node tools/ask.mjs "<question>" [--effort normal|extra-hard]');
    process.exitCode = 1;
  } else {
    await ask(question, profileFor(effort));
  }
}

async function ask(question, mode) {
  console.log(`\n  ?  ${question}`);
  console.log(`     effort: ${mode.name}\n`);

  const t0 = performance.now();
  const p = await plan(question, { effort: mode.name });
  const tPlan = performance.now() - t0;

  if (!p.ok) {
    console.error(`  planner failed: ${p.error}`);
    console.error(`  extracted: ${JSON.stringify(p.hints)}`);
    process.exitCode = 1;
    return;
  }

  const q = p.query;
  console.log(`  PLAN  (${tPlan.toFixed(0)} ms, ${p.attempts.length} model call${p.attempts.length > 1 ? 's' : ''})`);
  /* No unit here on purpose: nothing has been read yet, so there is no
     measured unit to name. `units_out` is not in the planner's schema, so this
     printed "(undefined)" on every planner-built query. The unit belongs with
     the ANSWER, where the reader has actually seen the store. */
  console.log(`    variable   ${q.variable}`);
  console.log(`    region     ${q.region ?? 'whole domain'}   bbox ${q.bbox.map((n) => n.toFixed(2)).join(', ')}`);
  console.log(`    time       ${q.time.start} .. ${q.time.end}` +
    (q.months ? `  months ${q.months.join(',')}${q.season ? ` (${q.season})` : ''}` : ''));
  console.log(`    reduce     ${q.reduce.op}${q.reduce.q ? ` p${q.reduce.q}` : ''} over ${q.reduce.over.join('+')}`);
  for (const n of p.notes) console.log(`    note       ${n}`);

  /* Tiled against p.askedWindow, not q.time: verify() already clamped
     q.time down to whatever single family q.source names, so segmenting
     against it could only ever rediscover that one archive. askedWindow is
     the window as actually asked, which is what lets a window wider than
     any single archive tile across several instead of silently narrowing. */
  const segmentPlan = planSegments({ ...q, time: p.askedWindow }, { effort: mode.name });
  console.log(`\n  SOURCES`);
  for (const s of segmentPlan.segments)
    console.log(`    ${String(s.title).padEnd(22)} ${s.time.start} .. ${s.time.end}` +
      `  (${s.urls.length} file${s.urls.length === 1 ? '' : 's'})`);
  for (const g of segmentPlan.gaps)
    console.log(`    ${'(gap)'.padEnd(22)} ${g.start} .. ${g.end}  no archive covers this`);
  for (const n of segmentPlan.notes) console.log(`    note  ${n}`);

  if (segmentPlan.segments.length === 0) { process.exitCode = 1; return; }

  const t1 = performance.now();
  let r;
  try {
    r = await runSegments(segmentPlan, q);
  } catch (e) {
    console.error(`\n  run failed: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  const tRun = performance.now() - t1;

  console.log(`\n  ANSWER  (${tRun.toFixed(0)} ms)`);
  const s = r.summary;
  if (r.shape.length === 1 || r.values.length === 1) {
    console.log(`    ${withUnits(r.values[0].toFixed(2), r.units)}`);
  } else {
    console.log(`    ${r.shape[0]} x ${r.shape[1]} grid, ${s ? s.count : 0} cells with data`);
    if (s) console.log(
      `    ${withUnits(`range ${s.min.toFixed(2)} .. ${s.max.toFixed(2)}`, r.units)}` +
      `   (mean ${s.mean.toFixed(2)})`);
  }
  console.log(`    read ${fmt(r.stats.bytesDecoded)} across ` +
    `${r.segments.length} archive${r.segments.length === 1 ? '' : 's'}`);
  console.log(`    method ${r.method}${r.exact ? '' : ' — APPROXIMATE'}`);

  if (r.fileGaps && r.fileGaps.missing) {
    const total = (r.stats.filesRead ?? 0) + r.fileGaps.missing;
    console.log(`    gaps   ${r.fileGaps.missing.toLocaleString()} of ${total.toLocaleString()} files absent` +
      (r.fileGaps.filled.length
        ? `; filled ${r.fileGaps.filled.map((f) => `${f.day} from ${f.family}`).join(', ')}`
        : '') +
      (r.fileGaps.unfilled.length
        ? `; not filled: ${r.fileGaps.unfilled.map((u) => u.day ?? `${u.cycles} cycles`).join(', ')}`
        : ''));
  }

  if (mode.crosscheck) {
    const v = await crosscheck(q, segmentPlan.segments[0].family);
    console.log(`\n  CROSS-CHECK  ${v.status.toUpperCase()}`);
    console.log(`    ${v.why}`);
  }
  console.log();
}
