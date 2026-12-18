#!/usr/bin/env node
// London case study runner. Append one line per id/rung; restart skips completed keys.
// node scripts/london-hydroinquire.mjs http://localhost:5199 results/london-hydroinquire.jsonl [q1 ...]

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { grade } from './planner-grade.mjs';

const QUESTIONS = JSON.parse(readFileSync(new URL('./london-questions.json', import.meta.url))).questions;

export function gradeLondon(query, draft, expected) {
  const verdict = grade(query, draft, expected);
  const fields = verdict.final;
  /* As in planner-grade: with stages the answer comes from the stages, and the
     read ignores reduce.op, so only a stage-free label grades the statistic. */
  if (!expected.stages)
    fields.stat = !!query && query.reduce?.op === expected.op &&
      (!('q' in expected) || query.reduce?.q === expected.q);
  if (expected.breakdown) {
    const start = expected.time.start;
    const end = expected.time.end;
    const windows = query?.windows ?? [];
    const count = expected.breakdown === 'month' ? 12
      : expected.breakdown === 'day' ? Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1
      : expected.breakdown === 'winter' ? Number(end.slice(0, 4)) - Number(start.slice(0, 4))
      : Number(expected.time.end.slice(0, 4)) - Number(expected.time.start.slice(0, 4)) + 1;
    const resampledDay = expected.breakdown === 'day' &&
      query?.resample?.every === 'day' && query.resample.op === expected.op &&
      query?.stages?.length === 1 && query.stages[0].kind === 'resample' &&
      query.stages[0].every === 'day' && query.stages[0].op === expected.op;
    if (resampledDay) fields.stages = true;
    fields.breakdown = resampledDay || (windows.length === count && windows[0]?.start === start &&
      windows.at(-1)?.end === end && windows.every((w, i) => {
        if (expected.breakdown === 'day') {
          const date = new Date(Date.parse(start) + i * 86400000).toISOString().slice(0, 10);
          return w.start === date && w.end === date;
        }
        if (expected.breakdown === 'winter') {
          const year = Number(start.slice(0, 4)) + i;
          return w.start === `${year}-12-01` &&
            /* Dates, not label: HydroInquire names a winter "DJF 2011", the question "2010–11". */
            w.end === new Date(Date.UTC(year + 1, 2, 0)).toISOString().slice(0, 10);
        }
        const month = expected.breakdown === 'month' ? i + 1 : 1;
        const y0 = Number(expected.time.start.slice(0, 4));
        const year = expected.breakdown === 'month' ? y0 : y0 + i;
        const first = `${year}-${String(month).padStart(2, '0')}-01`;
        const last = expected.breakdown === 'month'
          ? new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
          : `${year}-12-31`;
        return w.start === first && w.end === last;
      }));
  }
  fields.all = Object.entries(fields).every(([key, value]) => key === 'all' || !!value);
  return verdict;
}

export function isClimatologyQuery(query) {
  return query?.stages?.some(stage => stage.kind === 'resample') === true;
}

export async function finalNdjson(response) {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', final = null;
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) {
      const item = JSON.parse(line);
      if (!item.progress) final = item;
    }
    if (done) break;
  }
  if (buffer.trim()) final = JSON.parse(buffer);
  if (!final) throw new Error('stream ended without a final object');
  return final;
}

export function completed(record) {
  return record.status === 'ok' || record.status === 'refused';
}

export function parseFilters(args) {
  const only = new Set(), rungs = new Set();
  let handBuiltPlace = false, handBuiltQuery = false, noFallback = false, autoRung = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--hand-built-place') handBuiltPlace = true;
    /* Gemini comparison: read what the local model planned, right
       or wrong, so HydroInquire gets no help Gemini does not get. */
    else if (args[i] === '--no-fallback') noFallback = true;
    /* Run native if its budget allows, else the first offered rung that can answer;
       one run per question, as a user taking the app's first workable offer. */
    else if (args[i] === '--auto-rung') autoRung = true;
    /* Read the hand-built query (21-cell gazetteer box) even when the plan is
       right, so new questions read the same cells as q1–q6, the reference and
       the scripts. The plan is still made and graded. */
    else if (args[i] === '--hand-built-query') { handBuiltQuery = true; handBuiltPlace = true; }
    else if (args[i] === '--rung') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('--rung needs a name');
      rungs.add(args[++i]);
    } else if (args[i].startsWith('--')) {
      throw new Error(`unknown option ${args[i]}`);
    } else only.add(args[i]);
  }
  if (noFallback && (handBuiltQuery || handBuiltPlace))
    throw new Error('--no-fallback cannot be combined with --hand-built-*');
  return { only, rungs, handBuiltPlace, handBuiltQuery, noFallback, autoRung };
}

/* A cost answer the run step will accept. */
export function runnable(cost) {
  return !!(cost?.ok && cost.query && (cost.budget?.ok || cost.budget?.confirmable));
}

/* CS1_PLANNER_MODEL: run both of HydroInquire's model roles on that model through
   the app's "openai" provider; the server is started with openai-to-gemini.mjs, which sends
   those calls to Gemini. The key comes from GEMINI_API_KEY and travels only in this header
   to the local server. Unset: no header, so the server's own models plan. */
export function modelHeaders(env = process.env) {
  if (!env.CS1_PLANNER_MODEL) return {};
  if (!env.GEMINI_API_KEY) throw new Error('CS1_PLANNER_MODEL needs GEMINI_API_KEY');
  const role = { provider: 'openai', model: env.CS1_PLANNER_MODEL };
  return { 'x-hydroinquire-models': encodeURIComponent(JSON.stringify({ worker: role, reasoning: role,
    keys: { openai: env.GEMINI_API_KEY } })) };
}

// /api/climatology returns one JSON object after the whole read.
// Node's fetch has a 300 s headers timeout; the HTTP client waits for the final
// headers up to the explicit benchmark timeout instead.
export function postLongJson(base, path, body, timeoutMs,
  requestImpl = base.startsWith('https:') ? httpsRequest : httpRequest) {
  return new Promise((resolve, reject) => {
    const request = requestImpl(new URL(path, base), {
      method: 'POST', headers: { 'content-type': 'application/json', ...modelHeaders() },
      signal: AbortSignal.timeout(timeoutMs),
    }, async response => {
      try {
        let content = '';
        for await (const chunk of response) content += chunk.toString();
        if (response.statusCode < 200 || response.statusCode >= 300)
          throw new Error(`HTTP ${response.statusCode}: ${content}`);
        resolve(JSON.parse(content));
      } catch (error) { reject(error); }
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

async function post(base, path, body, timeoutMs, stream = false) {
  const response = await fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...modelHeaders() }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs) });
  if (stream) return finalNdjson(response);
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return response.json();
}

function compactResponse(r) {
  return { ok: r.ok, refused: r.refused, reason: r.reason ?? r.error ?? r.why,
    values: r.values, series: r.series, climatology: r.climatology,
    units: r.units, lats: r.lats, lons: r.lons, shape: r.shape,
    stats: r.stats, segments: r.segments, notes: r.notes, gaps: r.gaps,
    fileGaps: r.fileGaps, runMs: r.runMs, trade: r.trade };
}

export async function runLondon(base, out, args, { questions = QUESTIONS, log = console.log } = {}) {
  const { only, rungs, handBuiltPlace, handBuiltQuery, noFallback, autoRung } = parseFilters(args);
  const seen = new Set();
  if (existsSync(out)) for (const line of readFileSync(out, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    if (completed(rec)) seen.add(`${rec.id}/${rec.rung}`);
  }
  const append = (rec) => { appendFileSync(out, JSON.stringify(rec) + '\n');
    if (completed(rec)) seen.add(`${rec.id}/${rec.rung}`); };

  for (const c of questions) {
    if (only.size && !only.has(c.id)) continue;
    /* --auto-rung keeps one answering run per question; a finished one means done. */
    if (autoRung && [...seen].some(key => key.startsWith(`${c.id}/`) && key !== `${c.id}/plan`)) continue;
    if (noFallback && seen.has(`${c.id}/plan`)) continue;
    let planned, verdict, query, chosen = 'hand-built';
    try {
      const t0 = performance.now();
      planned = await post(base, '/api/plan', { question: c.question, effort: 'normal', source: 'era5' }, 300_000);
      planned.benchmarkPlanMs = performance.now() - t0;
      verdict = gradeLondon(planned.query, planned.draft, c.expected);
      if (!handBuiltQuery && planned.ok && (noFallback ? !!planned.query : verdict.final.all)) {
        query = planned.query; chosen = 'planned';
      }
    } catch (error) {
      planned = { ok: false, error: String(error) };
      verdict = gradeLondon(null, null, c.expected);
    }
    const plan = { ok: planned.ok, error: planned.error, refused: planned.refused,
      reason: planned.reason ?? planned.why, planMs: planned.benchmarkPlanMs ?? planned.planMs,
      query: planned.query, draft: planned.draft, verdict };
    if (!query && noFallback) {
      /* The model could not produce a query: that is HydroInquire's answer to this question. */
      append({ id: c.id, question: c.question, plan, chosen: 'none', rung: 'plan',
        status: 'refused', planStatus: 'plan-failed',
        reason: planned.error ?? planned.reason ?? planned.why ?? 'no query planned' });
      log(c.id, 'plan failed');
      continue;
    }
    if (!query) {
      query = structuredClone(c.query);
      // Preserve the place the typed route resolved when only the statistic/time was wrong.
      // --hand-built-place keeps the 21-cell gazetteer box the reference and the Python
      // scripts use, so every run reads the same cells as the reference.
      if (!handBuiltPlace && planned?.query?.region?.toLowerCase().includes('london') && planned.query.bbox) {
        for (const key of ['bbox', 'bboxSource', 'geometry'])
          if (planned.query[key] != null) query[key] = planned.query[key];
      }
    }
    let native, nativeMs;
    try {
      const t0 = performance.now();
      native = await post(base, '/api/cost', { query, effort: 'normal' }, 300_000);
      nativeMs = performance.now() - t0;
    } catch (error) {
      native = { ok: false, error: String(error) };
    }
    const common = { id: c.id, question: c.question, plan, chosen, query };
    if (!native.ok && !native.query) {
      if (!seen.has(`${c.id}/cost`)) append({ ...common, rung: 'cost', status: 'failed',
        reason: native.error ?? native.reason ?? 'cost failed', cost: native });
      log(c.id, 'cost failed');
      continue;
    }
    const offers = [{ id: 'native', canAnswer: true }, ...(native.variants ?? [])];
    let costMsSoFar = 0, answered = false;
    for (const offer of offers) {
      const rung = offer.id;
      if (rungs.size && !rungs.has(rung)) continue;
      if (seen.has(`${c.id}/${rung}`)) continue;
      const rec = { ...common, rung, offer, status: 'failed' };
      if (!offer.canAnswer) {
        if (autoRung) continue;
        rec.status = 'refused'; rec.reason = offer.why ?? 'rung cannot answer this question';
        append(rec); log(c.id, rung, rec.status); continue;
      }
      try {
        const t0 = performance.now();
        const cost = rung === 'native' ? native : await post(base, '/api/cost',
          { query, variant: rung, effort: 'normal' }, 300_000);
        costMsSoFar += rung === 'native' ? nativeMs : performance.now() - t0;
        rec.cost = { ok: cost.ok, budget: cost.budget, estimate: cost.estimate,
          error: cost.error, reason: cost.reason, notes: cost.notes };
        if (!runnable(cost)) {
          /* --auto-rung: an over-budget offer is not an answer; try the next one. */
          if (autoRung) { log(c.id, rung, 'over budget, next offer'); continue; }
          rec.status = 'refused'; rec.reason = cost.reason ?? cost.error ??
            cost.budget?.reason ?? 'over the execution ceiling';
        } else {
          rec.runQuery = cost.query;
          const t0 = performance.now();
          const climatology = isClimatologyQuery(cost.query);
          const body = climatology
            ? { query: cost.query, confirmed: true, stream: true }
            : { question: c.question, query: cost.query, askedWindow: cost.askedWindow,
                pinnedSource: cost.pinnedSource ?? 'era5', confirmed: true, stream: true, effort: 'normal' };
          const result = climatology
            ? await postLongJson(base, '/api/climatology', body, 10_800_000)
            : await post(base, '/api/run', body, 10_800_000, true);
          rec.wallMs = performance.now() - t0;
          rec.response = compactResponse(result);
          rec.status = result.ok ? 'ok' : result.refused ? 'refused' : 'failed';
          rec.reason = result.ok ? null : result.reason ?? result.error ?? 'run failed';
        }
      } catch (error) {
        rec.reason = String(error);
      }
      if (autoRung) {
        rec.autoRung = true;
        /* HydroInquire's whole time for the question: plan, every cost check, the run. */
        rec.costMs = costMsSoFar;
        rec.totalMs = (plan.planMs ?? 0) + costMsSoFar + (rec.wallMs ?? 0);
      }
      append(rec);
      log(c.id, rung, rec.status, rec.reason ?? `${Math.round(rec.wallMs / 1000)}s`);
      if (autoRung) { answered = true; break; }
    }
    if (autoRung && !answered && !rungs.size) {
      append({ ...common, rung: 'none', status: 'refused', costMs: costMsSoFar,
        totalMs: (plan.planMs ?? 0) + costMsSoFar, reason: 'no offer within the budget' });
      log(c.id, 'no offer within the budget');
    }
  }
}

async function main() {
  const base = process.argv[2] ?? 'http://localhost:5199';
  const out = process.argv[3] ?? new URL('../results/london-hydroinquire.jsonl', import.meta.url).pathname;
  await runLondon(base, out, process.argv.slice(4));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  await main();
