#!/usr/bin/env node
// London questions: plan each at Normal effort and grade the plan, with no reads.
// london-hydroinquire.mjs does the reads.
// node scripts/london-plan-only.mjs http://localhost:5198 results/london-plans.jsonl [q1 ...]

import { appendFileSync, readFileSync } from 'node:fs';
import { gradeLondon } from './london-hydroinquire.mjs';

const QUESTIONS = JSON.parse(readFileSync(new URL('./london-questions.json', import.meta.url))).questions;
const base = process.argv[2] ?? 'http://localhost:5198';
const out = process.argv[3] ?? new URL('../results/london-plans.jsonl', import.meta.url).pathname;
const only = new Set(process.argv.slice(4));

for (const c of QUESTIONS) {
  if (only.size && !only.has(c.id)) continue;
  const t0 = performance.now();
  let planned;
  try {
    const r = await fetch(`${base}/api/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: c.question, effort: 'normal', source: 'era5' }),
      signal: AbortSignal.timeout(300_000),
    });
    planned = await r.json();
  } catch (error) {
    planned = { ok: false, error: String(error) };
  }
  const planMs = performance.now() - t0;
  const verdict = gradeLondon(planned.ok ? planned.query : null, planned.draft ?? null, c.expected);
  const rec = { id: c.id, question: c.question, ok: !!planned.ok, error: planned.error ?? null,
    planMs, verdict, disputed: planned.disputed ?? null, query: planned.query ?? null,
    draft: planned.draft ?? null, attempts: planned.attempts?.length ?? null,
    at: new Date().toISOString() };
  appendFileSync(out, JSON.stringify(rec) + '\n');
  const wrong = Object.entries(verdict.final).filter(([k, v]) => k !== 'all' && !v).map(([k]) => k);
  console.log(c.id, planned.ok ? (verdict.final.all ? 'correct' : `wrong: ${wrong.join(', ')}`)
    : `failed: ${planned.error}`, `${(planMs / 1000).toFixed(0)}s`);
}
