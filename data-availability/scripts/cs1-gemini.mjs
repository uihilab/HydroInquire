#!/usr/bin/env node
// Figure 10, Gemini side: Gemini writes one Python script per London
// question, and the script runs with an empty cache; on failure the error goes back, up to --rounds rounds.
// Time per question = every API call + every script run, capped at HydroInquire's cold time
// for the question + --margin-min. Spend across all runs is capped at --max-usd.
//
// node cs1-gemini.mjs [--hydroinquire results/cs1-hydroinquire-cold.jsonl] [--out results/cs1-gemini.jsonl]
//   [--model gemini-flash-latest] [--margin-min 10] [--rounds 3] [--cap-s N]
//   [--max-usd 10] [--usd-in-per-m X] [--usd-out-per-m Y] [--max-output-tokens N]
//   [--spent] [q1 ...]
// The key comes from GEMINI_API_KEY only and never reaches a record, a log or the script.

import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAPER = resolve(HERE, '..');

/* Gemini 3.8 Flash paid-tier Standard rates, USD per 1M tokens
   (aistudio.google.com/docs/pricing): $1.50 in, $7.50 out. Thinking tokens
   bill as output. */
export const DEFAULT_USD_IN_PER_M = 1.50;
export const DEFAULT_USD_OUT_PER_M = 7.50;
export const DEFAULT_MODEL = 'gemini-flash-latest';

/* The fixed instruction. Same for every question; it names what the human baseline had (a Python environment and a CDS account) and nothing about how to answer. */
export const SYSTEM_PROMPT = `You write Python for a climate scientist. Answer the scientist's question with ERA5 reanalysis data.

Reply with one complete Python 3 script in a single \`\`\`python code block.

The script runs unattended on a laptop with network access, from an empty working directory, with Python 3.14 and only these packages: numpy, pandas, xarray, zarr, gcsfs, fsspec, aiohttp, requests, netCDF4, cdsapi. Not installed: dask, scipy, cfgrib, eccodes, metpy, s3fs, h5netcdf. You cannot install packages. Credentials for the Copernicus Climate Data Store API are configured in ~/.cdsapirc. The script should finish as soon as it can.

The last line the script prints must be exactly one JSON object on one line:
{"answer": <a number, or an object mapping each label to a number>, "units": "<units of the answer>", "region": "<the area used, e.g. a lat/lon box>", "notes": "<anything the scientist should know>"}
Label values the way a person would read them (for example a month name, a year or a date).`;

/* A question may carry its own data sentence ("data"), for one whose words name no
   dataset (q11, the storm question): the ERA5 sentence would decide the data for it. */
export function systemPrompt(question = {}) {
  return question.data ? SYSTEM_PROMPT.replace('with ERA5 reanalysis data.', question.data) : SYSTEM_PROMPT;
}

export function parseArgs(argv) {
  const opts = { hydroinquire: join(PAPER, 'results/cs1-hydroinquire-cold.jsonl'),
    out: join(PAPER, 'results/cs1-gemini.jsonl'), model: DEFAULT_MODEL, marginMin: 10,
    rounds: 3, capS: null, maxUsd: 10, usdIn: DEFAULT_USD_IN_PER_M,
    usdOut: DEFAULT_USD_OUT_PER_M, maxOutputTokens: 32768, spent: false, only: new Set(),
    questions: join(HERE, 'london-questions.json') };
  const value = (i) => { if (argv[i + 1] == null) throw new Error(`${argv[i]} needs a value`); return argv[i + 1]; };
  const number = (i) => { const n = Number(value(i)); if (!Number.isFinite(n)) throw new Error(`${argv[i]} needs a number`); return n; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--hydroinquire') opts.hydroinquire = resolve(value(i++));
    else if (a === '--out') opts.out = resolve(value(i++));
    else if (a === '--questions') opts.questions = resolve(value(i++));
    else if (a === '--model') opts.model = value(i++);
    else if (a === '--margin-min') opts.marginMin = number(i++);
    else if (a === '--rounds') opts.rounds = number(i++);
    else if (a === '--cap-s') opts.capS = number(i++);
    else if (a === '--max-usd') opts.maxUsd = number(i++);
    else if (a === '--usd-in-per-m') opts.usdIn = number(i++);
    else if (a === '--usd-out-per-m') opts.usdOut = number(i++);
    else if (a === '--max-output-tokens') opts.maxOutputTokens = number(i++);
    else if (a === '--spent') opts.spent = true;
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else opts.only.add(a);
  }
  return opts;
}

export function extractPython(text) {
  const match = /```(?:python|py)[^\n]*\n([\s\S]*?)```/i.exec(text ?? '')
    ?? /```[^\n]*\n([\s\S]*?)```/.exec(text ?? '');
  return match ? match[1] : null;
}

/* The last stdout line that parses as a JSON object with an answer (lenient: a
   stray log line after it does not cost Gemini a round). */
export function parseFinalJson(stdout) {
  const lines = (stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const value = JSON.parse(lines[i]);
      if (value && typeof value === 'object' && 'answer' in value) return value;
    } catch { /* keep looking */ }
  }
  return null;
}

export function scrub(text, key) {
  if (text == null || !key) return text;
  return String(text).split(key).join('[GEMINI_API_KEY]');
}

export function callUsd(usage, { usdIn, usdOut }) {
  const input = usage?.promptTokenCount ?? 0;
  const output = (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);
  return (input * usdIn + output * usdOut) / 1e6;
}

export function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
}

/* Every dollar any earlier run spent, counted from the records it left. */
export function spentFrom(records) {
  return records.reduce((sum, rec) => sum + (rec.rounds ?? []).reduce((s, r) => s + (r.usd ?? 0), 0), 0);
}

export const FINISHED = new Set(['ok', 'failed', 'timed-out']);

/* HydroInquire's whole cold time for the question (plan + cost checks + run). */
export function hydroinquireMs(records, id) {
  const rec = records.filter(r => r.id === id && r.autoRung && r.status === 'ok').at(-1);
  return rec ? rec.totalMs : null;
}

export function capMs(hydroinquireTotalMs, { marginMin, capS }) {
  if (capS != null) return capS * 1000;
  if (hydroinquireTotalMs == null) return null;
  return hydroinquireTotalMs + marginMin * 60_000;
}

const estimateTokens = (text) => Math.ceil((text ?? '').length / 3);

/* The most the next call could cost: the whole conversation as input (about 3
   characters a token, generous for English and code) and a full maxOutputTokens of
   output, thinking included. */
export function worstUsd(contents, opts, system = SYSTEM_PROMPT) {
  const chars = system + contents.flatMap(c => c.parts.map(p => p.text ?? '')).join('');
  return callUsd({ promptTokenCount: estimateTokens(chars), candidatesTokenCount: opts.maxOutputTokens }, opts);
}

/* One generateContent call. Retries once on 429/5xx. */
export async function callGemini({ model, key, contents, maxOutputTokens, timeoutMs, fetchImpl = fetch,
  system = SYSTEM_PROMPT }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents,
    generationConfig: { maxOutputTokens } });
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(url, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body,
      signal: AbortSignal.timeout(Math.max(1000, Math.ceil(timeoutMs))) });
    const text = await response.text();
    if (response.ok) return JSON.parse(text);
    if (attempt === 0 && (response.status === 429 || response.status >= 500)) {
      await new Promise(r => setTimeout(r, 5000)); continue;
    }
    throw new Error(`Gemini HTTP ${response.status}: ${text.slice(0, 500)}`);
  }
}

/* Runs a script cold: empty working dir, a HOME holding only .cdsapirc, an environment
   without the API key, the whole process group killed at the deadline. */
export function runPython(scriptPath, { timeoutMs, python = join(PAPER, '.venv/bin/python'),
  cdsapirc = join(homedir(), '.cdsapirc') } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'cs1-gemini-run-'));
  const home = mkdtempSync(join(tmpdir(), 'cs1-gemini-home-'));
  if (existsSync(cdsapirc)) copyFileSync(cdsapirc, join(home, '.cdsapirc'));
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: work, LANG: 'en_US.UTF-8' };
  return new Promise((resolvePromise) => {
    const t0 = performance.now();
    const child = spawn(python, ['-I', scriptPath], { cwd: work, env, detached: true });
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', d => { stdout += d; if (stdout.length > 4e6) stdout = stdout.slice(-2e6); });
    child.stderr.on('data', d => { stderr += d; if (stderr.length > 4e6) stderr = stderr.slice(-2e6); });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch {} },
      Math.max(0, Math.ceil(timeoutMs)));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      for (const dir of [work, home]) rmSync(dir, { recursive: true, force: true });
      resolvePromise({ code, signal, timedOut, stdout, stderr, ms: performance.now() - t0 });
    });
    child.on('error', error => { stderr += String(error); });
  });
}

function textOf(candidate) {
  return (candidate?.content?.parts ?? []).filter(p => !p.thought && p.text).map(p => p.text).join('');
}

export async function runQuestion(question, { opts, key, cap, spentSoFar, scriptsDir,
  fetchImpl = fetch, runScript = runPython, log = console.log }) {
  const rec = { id: question.id, question: question.question, model: opts.model,
    promptSha: createHash('sha256').update(systemPrompt(question)).digest('hex').slice(0, 12),
    capMs: cap, rounds: [], status: 'failed' };
  const contents = [{ role: 'user', parts: [{ text: question.question }] }];
  const t0 = performance.now();
  let spent = spentSoFar;
  const left = () => cap - (performance.now() - t0);
  for (let n = 1; n <= opts.rounds; n++) {
    const round = { n };
    rec.rounds.push(round);
    const worst = worstUsd(contents, opts, systemPrompt(question));
    if (spent + worst > opts.maxUsd) {
      rec.status = 'budget'; round.error = `spend cap: $${spent.toFixed(3)} spent, next call could cost up to $${worst.toFixed(3)}`;
      break;
    }
    if (left() <= 0) { rec.status = 'timed-out'; break; }
    const a0 = performance.now();
    let response;
    try {
      response = await callGemini({ model: opts.model, key, contents,
        maxOutputTokens: opts.maxOutputTokens, timeoutMs: left(), fetchImpl, system: systemPrompt(question) });
    } catch (error) {
      round.apiMs = performance.now() - a0;
      round.error = scrub(error?.name === 'TimeoutError' ? 'API call ran past the cap' : String(error), key);
      rec.status = error?.name === 'TimeoutError' || left() <= 0 ? 'timed-out' : 'api-error';
      break;
    }
    round.apiMs = performance.now() - a0;
    round.modelVersion = response.modelVersion;
    rec.modelVersion ??= response.modelVersion;
    round.usage = response.usageMetadata;
    round.usd = callUsd(response.usageMetadata, opts);
    spent += round.usd;
    round.usdTotal = spent;
    const candidate = response.candidates?.[0];
    round.finishReason = candidate?.finishReason;
    log(`${question.id} r${n}  $${round.usd.toFixed(3)}  total $${spent.toFixed(2)} / $${opts.maxUsd}`);
    if (candidate?.content) contents.push({ role: 'model', parts: candidate.content.parts });
    const reply = textOf(candidate);
    const script = extractPython(reply);
    let feedback;
    if (!script) {
      round.error = 'no python code block in the reply';
      round.reply = reply.slice(0, 4000);
      feedback = 'Your reply had no ```python code block. Reply with the complete script in one ```python block.';
    } else {
      const path = join(scriptsDir, `${question.id}-r${n}.py`);
      writeFileSync(path, script);
      round.script = path;
      if (left() <= 0) { rec.status = 'timed-out'; break; }
      const run = await runScript(path, { timeoutMs: left() });
      round.runMs = run.ms; round.exitCode = run.code; round.signal = run.signal;
      round.stderrTail = scrub(run.stderr.slice(-4096), key);
      round.stdoutTail = scrub(run.stdout.slice(-2048), key);
      if (run.timedOut) { rec.status = 'timed-out'; break; }
      const final = run.code === 0 ? parseFinalJson(run.stdout) : null;
      if (final) { rec.status = 'ok'; rec.answer = final; break; }
      round.error = run.code === 0 ? 'no final JSON line with an answer' : `exit code ${run.code}`;
      feedback = run.code === 0
        ? `The script finished but its last line was not the required JSON object. Output tail:\n${round.stdoutTail}\nFix the script and reply with the complete corrected script.`
        : `The script failed with exit code ${run.code}. Error output:\n${round.stderrTail}\nFix the script and reply with the complete corrected script.`;
    }
    if (n < opts.rounds) contents.push({ role: 'user', parts: [{ text: feedback }] });
  }
  rec.totalMs = performance.now() - t0;
  rec.usd = rec.rounds.reduce((s, r) => s + (r.usd ?? 0), 0);
  return { rec, spent };
}

export async function runAll({ opts, questions, key, fetchImpl = fetch, runScript = runPython,
  log = console.log, scriptsDir = join(dirname(opts.out), 'cs1-gemini-scripts') }) {
  const existing = readJsonl(opts.out);
  const done = new Set(existing.filter(r => FINISHED.has(r.status)).map(r => r.id));
  const hydroinquire = readJsonl(opts.hydroinquire);
  let spent = spentFrom(existing);
  mkdirSync(scriptsDir, { recursive: true });
  const promptFile = join(dirname(opts.out), 'cs1-gemini-prompt.txt');
  if (!existsSync(promptFile)) writeFileSync(promptFile, SYSTEM_PROMPT + '\n');
  log(`model ${opts.model}; $${opts.usdIn}/M in, $${opts.usdOut}/M out; spent so far $${spent.toFixed(2)} of $${opts.maxUsd}`);
  for (const q of questions) {
    if (opts.only.size && !opts.only.has(q.id)) continue;
    if (done.has(q.id)) continue;
    const cap = capMs(hydroinquireMs(hydroinquire, q.id), opts);
    if (cap == null) { log(`${q.id}: no finished HydroInquire record and no --cap-s; skipped`); continue; }
    const { rec, spent: after } = await runQuestion(q, { opts, key, cap, spentSoFar: spent,
      scriptsDir, fetchImpl, runScript, log });
    spent = after;
    rec.hydroinquireMs = hydroinquireMs(hydroinquire, q.id);
    appendFileSync(opts.out, JSON.stringify(rec) + '\n');
    log(`${q.id} ${rec.status} ${Math.round(rec.totalMs / 1000)}s (cap ${Math.round(cap / 1000)}s) $${rec.usd.toFixed(3)}`);
    if (rec.status === 'budget') { log(`stopped: spend cap reached ($${spent.toFixed(2)} spent)`); break; }
  }
  return spent;
}

export function spentReport(records) {
  const lines = records.map(r => `${r.id}  ${r.status}  $${(r.usd ?? 0).toFixed(3)}`);
  lines.push(`total $${spentFrom(records).toFixed(3)}`);
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.spent) { console.log(spentReport(readJsonl(opts.out))); return; }
  const key = process.env.GEMINI_API_KEY;
  if (!key || key === 'your-key-here') {
    console.error('GEMINI_API_KEY is not set (add it to ~/.zshrc, then run from a new shell or zsh -ic).');
    process.exit(2);
  }
  const questions = JSON.parse(readFileSync(opts.questions, 'utf8')).questions;
  try {
    await runAll({ opts, questions, key });
  } catch (error) {
    console.error(scrub(error?.stack ?? String(error), key));
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  await main();
