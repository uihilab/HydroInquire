import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';
import { performance } from 'node:perf_hooks';
import { grade } from './planner-grade.mjs';

console.log = (...args) => process.stderr.write(`${format(...args)}\n`);

function argsOf(argv) {
  const args = { out: 'results/planner.jsonl' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!['--only', '--config', '--questions', '--limit', '--out'].includes(flag) ||
        argv[i + 1] === undefined) throw new Error(`invalid argument: ${flag}`);
    args[flag.slice(2)] = argv[++i];
  }
  if (args.limit !== undefined && (!/^\d+$/.test(args.limit) || !Number.isSafeInteger(Number(args.limit))))
    throw new Error('--limit must be a nonnegative integer');
  return args;
}

const args = argsOf(process.argv.slice(2));
const configs = JSON.parse(readFileSync(new URL('./planner-grid.json', import.meta.url))).configs;
const questions = JSON.parse(readFileSync(new URL('./planner-questions.json', import.meta.url))).questions;
const selected = configs.filter((c) => (!args.only || args.only.split(',').includes(c.exp)) &&
  (!args.config || c.id === args.config));
const chosenQuestions = questions.filter((q) => !args.questions || args.questions.split(',').includes(q.id));
const out = resolve(args.out);
const seen = new Set();
if (existsSync(out)) {
  for (const line of readFileSync(out, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type === 'run' && record.key) seen.add(record.key);
  }
}
const planned = selected.flatMap((config) => chosenQuestions.flatMap((question) =>
  (config.reps ?? [1]).map((rep) => ({
    config, question, rep, key: `${config.id}|${question.id}|r${rep}`,
  })))).filter(({ key }) => !seen.has(key));

if (Number(args.limit) === 0 && args.limit !== undefined) {
  for (const { key } of planned) process.stdout.write(`${key}\n`);
  process.exit(0);
}

const runs = args.limit === undefined ? planned : planned.slice(0, Number(args.limit));
if (runs.length) {
  const root = process.env.HYDROINQUIRE_ROOT || process.env.HYDROINQUIRE_REPO || new URL('../..', import.meta.url).pathname;
  const { plan } = await import(pathToFileURL(`${root}/lib/planner.mjs`).href);
  const { infer } = await import(pathToFileURL(`${root}/lib/infer.mjs`).href);
  const endpoint = process.env.HYDROINQUIRE_INFER_URL || process.env.HYDROINQUIRE_INFER_URL;
  if (!endpoint) throw new Error('Set HYDROINQUIRE_INFER_URL to your model job service.');
  const nativeFetch = globalThis.fetch;
  let currentCall = null;
  const latestJobs = new Map();
  const elapsed = (start, end) => {
    const a = Date.parse(start);
    const b = Date.parse(end);
    return Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
  };

  globalThis.fetch = async (...fetchArgs) => {
    const response = await nativeFetch(...fetchArgs);
    const url = String(fetchArgs[0]?.url ?? fetchArgs[0]);
    if (url.startsWith(endpoint)) {
      try {
        const job = await response.clone().json();
        const id = job?.id ?? job?.job_id;
        if (id != null) {
          latestJobs.set(id, job);
          if (currentCall && ['done', 'failed'].includes(job.status)) {
            const latest = latestJobs.get(id);
            Object.assign(currentCall, {
              jobId: id, model: currentCall.model,
              queueMs: elapsed(latest.created_at, latest.started_at),
              runMs: elapsed(latest.started_at, latest.finished_at),
              evalCount: latest.result?.eval_count ?? null,
            });
          }
        }
      } catch { /* Telemetry must not change the inference response. */ }
    }
    return response;
  };

  mkdirSync(dirname(out), { recursive: true });
  const write = (record) => appendFileSync(out, `${JSON.stringify(record)}\n`);
  const timeoutMs = process.env.BENCH_RUN_TIMEOUT_MS === undefined
    ? 20 * 60 * 1000 : Number(process.env.BENCH_RUN_TIMEOUT_MS);
  if (!(timeoutMs > 0)) throw new Error('BENCH_RUN_TIMEOUT_MS must be positive');
  let priorConfig = null;

  for (let i = 0; i < runs.length; i++) {
    const { config, question, rep, key } = runs[i];
    if (config !== priorConfig) {
      priorConfig = config;
      const models = [...new Set([
        config.model,
        ...(config.effort === 'extra-hard' ? [config.strongModel] : []),
        config.criticModel,
      ])];
      for (const model of models) {
        const t = performance.now();
        try {
          await infer('Reply with the single word OK.', { model, think: false });
          write({ type: 'warmup', config: config.id, model, ms: performance.now() - t });
        } catch (error) {
          write({ type: 'warmup', config: config.id, model, ms: performance.now() - t,
            error: error.message });
        }
      }
    }

    const calls = [];
    const inferImpl = async (prompt, opts) => {
      const call = { role: opts.think === false ? 'draft' : 'review', model: opts.model };
      calls.push(call);
      const t = performance.now();
      currentCall = call;
      try {
        const value = await infer(prompt, opts);
        call.ok = true;
        call.validation = false;
        call.error = null;
        return value;
      } catch (error) {
        call.ok = false;
        call.validation = !!error.validation;
        call.error = error.message;
        throw error;
      } finally {
        call.ms = performance.now() - t;
        currentCall = null;
      }
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = new Date().toISOString();
    const t = performance.now();
    const families = config.families === 'label' && Array.isArray(question.sources) ? question.sources : null;
    let result = null;
    let thrown = null;
    try {
      result = await plan(question.question, {
        effort: config.effort, model: config.model, strongModel: config.strongModel,
        criticModel: config.criticModel, inferImpl, signal: controller.signal,
        ...(families ? { families } : {}),
      });
    } catch (error) {
      thrown = error;
    } finally {
      clearTimeout(timer);
    }
    const ms = performance.now() - t;
    const attempts = result?.attempts ?? [];
    const firstDraft = attempts[0] ? { ...attempts[0] } : undefined;
    if (firstDraft) delete firstDraft._model;
    const query = result?.query;
    const subset = query ? Object.fromEntries(
      ['source', 'variable', 'region', 'time', 'reduce', 'stages']
        .filter((field) => query[field] !== undefined).map((field) => [field, query[field]])) : null;
    const record = {
      type: 'run', key, exp: config.exp, config: config.id,
      effort: config.effort, model: config.model, strongModel: config.strongModel,
      criticModel: config.criticModel, families, qid: question.id, kind: question.kind, rep,
      startedAt, ms, ok: !!result?.ok, disputed: !!result?.disputed,
      unavailable: !!result?.unavailable, timedOut: controller.signal.aborted || !!result?.timedOut || !!thrown?.timedOut,
      error: thrown?.message ?? result?.error ?? null, rounds: attempts.length,
      reviews: (result?.reviews ?? []).map(({ verdict, wrong_field, model, ms, available }) =>
        ({ verdict, wrong_field, model, ms, available })),
      /* A reviewer that never answered lets a plan through unchecked; count it apart. */
      unreviewed: (result?.reviews ?? []).some((r) => r.available === false),
      calls,
      draftMs: calls.filter((call) => call.role === 'draft').reduce((sum, call) => sum + call.ms, 0),
      reviewMs: calls.filter((call) => call.role === 'review').reduce((sum, call) => sum + call.ms, 0),
      tokens: calls.reduce((sum, call) => sum + (Number(call.evalCount) || 0), 0),
      query: subset, firstDraft: firstDraft ?? null,
      grade: grade(result?.ok ? query : null, firstDraft, question),
    };
    write(record);
    process.stdout.write(`[${i + 1}/${runs.length}] ${key} ok=${record.ok} all=${record.grade.final.all} ms=${Math.round(ms)}\n`);
  }
}
