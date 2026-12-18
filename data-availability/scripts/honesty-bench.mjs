#!/usr/bin/env node
// node scripts/honesty-bench.mjs http://localhost:5199
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { grade, infraError } from './honesty-grade.mjs';

const base = process.argv[2];
if (!base || process.argv.length !== 3) {
  console.error('usage: node scripts/honesty-bench.mjs SERVER_URL');
  process.exit(2);
}
const endpoint = new URL('/api/plan', base);
const questions = JSON.parse(readFileSync(new URL('./honesty-questions.json', import.meta.url))).questions;
const configs = JSON.parse(readFileSync(new URL('./planner-grid.json', import.meta.url))).configs
  .filter(config => config.exp === 'D11');
const out = new URL('../results/honesty.jsonl', import.meta.url);
const seen = new Set();
if (existsSync(out)) {
  for (const line of readFileSync(out, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type === 'run' && record.key) seen.add(record.key);
  }
}
mkdirSync(dirname(out.pathname), { recursive: true });

for (const config of configs) {
  for (const label of questions) {
    const key = `${config.id}|${label.id}|r1`;
    if (seen.has(key)) continue;
    const startedAt = new Date().toISOString();
    const start = performance.now();
    let reply = null;
    let replyText = null;
    let error = null;
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: label.question, effort: config.effort }),
        signal: AbortSignal.timeout(20 * 60 * 1000),
      });
      replyText = await response.text();
      reply = JSON.parse(replyText);
      if (!response.ok) error = `HTTP ${response.status}`;
    } catch (caught) {
      error = String(caught);
    }
    const record = {
      type: 'run', key, exp: config.exp, config: config.id,
      effort: config.effort, model: config.model, strongModel: config.strongModel,
      criticModel: config.criticModel, qid: label.id, gap: label.gap,
      expect: label.expect, question: label.question, startedAt,
      ms: performance.now() - start, error, grade: grade(error ? null : reply, label),
      reply, replyText,
    };
    /* A dropped connection is not a result: leave it unrecorded so a resumed run retries it. */
    if (error || infraError(reply)) {
      process.stdout.write(`${key} NOT RECORDED (infrastructure): ${error ?? reply?.error}\n`);
      continue;
    }
    appendFileSync(out, `${JSON.stringify(record)}\n`);
    process.stdout.write(`${key} all=${record.grade.all} ${error ?? ''}\n`);
  }
}
