#!/usr/bin/env node
// tools/benchmark-models.mjs - manual, throwaway.
//
// Runs the same question through the planner twice, once per model, both
// tiers pinned to that one model so effort/FAST_MODEL/STRONG_MODEL never
// pick a different one mid-run. Prints elapsed time and the result for each,
// side by side, so a human can compare the drafts.
//
// Usage:
//   node tools/benchmark-models.mjs "wettest day in Florida since 2010"
//   node tools/benchmark-models.mjs "..." qwen3.8:27b qwen3:8b
//   node tools/benchmark-models.mjs "..." qwen3.8:27b qwen3:8b extra-hard
//
// effort matters here: 'normal' caps every call at 120s regardless of model,
// 'extra-hard' raises that to 300s (lib/effort.mjs) -- a big model that is
// still legitimately thinking past 120s needs the latter to get a real answer
// instead of a timeout.

import { plan } from '../lib/planner.mjs';

const question = process.argv[2] || 'wettest day in Florida since 2010';
const models = [process.argv[3] || 'qwen3.8:27b', process.argv[4] || 'qwen3:8b'];
const effort = process.argv[5] || 'extra-hard';

console.log(`question: ${question}\neffort: ${effort}\n`);

for (const model of models) {
  console.log(`── ${model} ──`);
  const t0 = performance.now();
  try {
    const result = await plan(question, { model, strongModel: model, effort });
    const ms = Math.round(performance.now() - t0);
    console.log(`  ${ms} ms, ok=${result.ok}, effort=${result.effort}, attempts=${result.attempts.length}`);
    if (result.ok) console.log('  query:', JSON.stringify(result.query ?? result.attempts.at(-1)));
    else console.log('  error:', result.error);
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    console.log(`  ${ms} ms, threw: ${e.message}`);
  }
  console.log();
}
