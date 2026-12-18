// Step-plan benchmark: does the gate leave single questions alone,
// and does one strong-model request draft the right step list?
//
//   node scripts/steps-bench.mjs [--out results/steps.jsonl] [--reps 1] [--skip-drafts]
//
// Part 1 (no model): the gate over every planner and London benchmark question.
// Part 2 (model): draftSteps on scripts/steps-questions.json, ONE request each
// (STEP_DRAFT_ROUNDS), graded on the step-kind sequence. Resumable:
// a draft already in --out is not redone.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const argv = process.argv.slice(2);
const flag = (name, fallback) => { const i = argv.indexOf(name); return i < 0 ? fallback : argv[i + 1]; };
const out = resolve(flag('--out', 'results/steps.jsonl'));
const reps = Number(flag('--reps', '1'));
const skipDrafts = argv.includes('--skip-drafts');
const only = flag('--only', null)?.split(',') ?? null;
const root = process.env.HYDROINQUIRE_ROOT || process.env.HYDROINQUIRE_REPO || new URL('../..', import.meta.url).pathname;
const load = (name) => import(pathToFileURL(`${root}/lib/${name}`).href);
const { needsSteps } = await load('steps-gate.mjs');
const { draftSteps, STEP_DRAFT_ROUNDS, exampleFor } = await load('step-plan.mjs');
const { checkSteps } = await load('steps.mjs');
const { STRONG_MODEL } = await load('infer.mjs');

const here = (f) => JSON.parse(readFileSync(new URL(`./${f}`, import.meta.url), 'utf8'));
mkdirSync(dirname(out), { recursive: true });
const write = (record) => appendFileSync(out, `${JSON.stringify(record)}\n`);
const done = new Set(existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter(Boolean)
  .map((l) => JSON.parse(l)).filter((r) => r.type === 'draft').map((r) => r.key) : []);

/* Part 1: the gate. Every single-query benchmark question must still plan as one query. */
const single = [
  ...here('planner-questions.json').questions.map((q) => ({ id: q.id, question: q.question })),
  ...(here('london-questions.json').questions ?? []).map((q, i) => ({ id: q.id ?? `L${i + 1}`, question: q.question ?? q.text })),
].filter((q) => q.question);
const steps = here('steps-questions.json').questions;
let tripped = 0;
for (const q of single) {
  const g = needsSteps(q.question);
  if (g.steps) tripped++;
  write({ type: 'gate', set: 'single', id: q.id, steps: g.steps, cue: g.cue, at: new Date().toISOString() });
}
let caught = 0;
for (const q of steps) {
  const g = needsSteps(q.question);
  if (g.steps) caught++;
  write({ type: 'gate', set: 'steps', id: q.id, steps: g.steps, cue: g.cue, at: new Date().toISOString() });
}
console.log(`gate: ${tripped}/${single.length} single questions tripped (want 0); ` +
  `${caught}/${steps.length} multi-part questions caught (want ${steps.length})`);

/* Part 2: one-request drafts, graded on the kind sequence. */
function grade(q, list) {
  const kinds = list.map((s) => s.kind);
  if (q.kinds) return { correct: JSON.stringify(kinds) === JSON.stringify(q.kinds), kinds };
  if (q.rule === 'two-reads-compare')
    return { correct: kinds.filter((k) => k === 'fetch').length >= 2 && kinds.includes('compare'), kinds };
  return { correct: false, kinds };
}
if (!skipDrafts) {
  for (let rep = 1; rep <= reps; rep++) for (const q of steps.filter((x) => !only || only.includes(x.id))) {
    const key = `${q.id}|r${rep}`;
    if (done.has(key)) { console.log(`${key} already done`); continue; }
    const t = performance.now();
    let result;
    try { result = await draftSteps(q.question); }
    catch (e) { result = { ok: false, error: e.message, steps: [] }; }
    const ms = performance.now() - t;
    const g = result.ok ? grade(q, result.steps) : { correct: false, kinds: [] };
    write({ type: 'draft', key, id: q.id, rep, model: STRONG_MODEL, rounds: STEP_DRAFT_ROUNDS,
      exampleSent: exampleFor(q.question) ? exampleFor(q.question).slice(0, 40) : null,
      ok: result.ok, unavailable: !!result.unavailable, error: result.error ?? null,
      checked: result.ok ? checkSteps(result.steps).ok : false, correct: g.correct, kinds: g.kinds,
      steps: result.steps, ms: Math.round(ms), at: new Date().toISOString() });
    console.log(`${key}: ${result.ok ? (g.correct ? 'correct' : 'wrong shape') : (result.unavailable ? 'service failed' : 'rejected')} ` +
      `in ${Math.round(ms / 1000)} s ${g.kinds.join(' > ')}${result.error ? ` (${result.error.slice(0, 120)})` : ''}`);
  }
}
