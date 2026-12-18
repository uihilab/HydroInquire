// q11: one multi-step question (the storm study's Phoenix question) run through
// HydroInquire's step route by API, the way the page runs it (public/index.html stepsRun):
// /api/plan -> steps; place -> /api/steps/place; event -> /api/steps/prepare,
// /api/event/cost, /api/event/run (streamed); reports -> /api/steps/prepare,
// /api/steps/reports; compare -> /api/steps/compute with every earlier result.
//
// node storm-hydroinquire.mjs <base> <out.jsonl> [--plan-only] [--id q11] [--question "..."]
//
// --plan-only stops after the event's read estimate (no read), to compare plans.
// CS1_PLANNER_MODEL + GEMINI_API_KEY send both model roles to Gemini (modelHeaders).
// Writes one record per run, shaped so cs1-gemini.mjs's hydroinquireMs() reads its totalMs.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { modelHeaders } from './london-hydroinquire.mjs';

export const PHOENIX = 'How many thunderstorm days, with a wind gust of at least 15 m/s and at ' +
  'least 20 mm of rain on the same day, did Phoenix have within 25 km of its centre each May to ' +
  'September from 2015 to 2023, and did NOAA report them?';

export function parseArgs(argv) {
  const opts = { base: argv[0], out: argv[1], planOnly: false, id: 'q11', question: PHOENIX };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--plan-only') opts.planOnly = true;
    else if (argv[i] === '--id') opts.id = argv[++i];
    else if (argv[i] === '--question') opts.question = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!opts.base || !opts.out) throw new Error('usage: storm-hydroinquire.mjs <base> <out.jsonl> [--plan-only]');
  return opts;
}

/* NDJSON: progress lines, then the answer (the page's readRun). */
export async function readStream(response, onProgress) {
  if (!/ndjson/.test(response.headers.get('content-type') ?? '')) return response.json();
  let buf = '', last = null;
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj; try { obj = JSON.parse(line); } catch { continue; }
      if (obj.progress) onProgress?.(obj.progress); else last = obj;
    }
  }
  if (buf.trim()) { try { last = JSON.parse(buf); } catch { /* truncated */ } }
  return last ?? { ok: false, reason: 'the run ended without an answer' };
}

export async function runSteps({ base, question, planOnly = false, headers = modelHeaders(),
  fetchImpl = fetch, log = console.log, now = () => performance.now() }) {
  let conversation = null;
  const timings = [];
  const post = async (path, body, stream = false) => {
    const started = now();
    const response = await fetchImpl(new URL(path, base), { method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ ...body, conversation, ...(stream ? { stream: true } : {}) }) });
    let lastLog = 0;
    const data = stream ? await readStream(response, (p) => {
      if (p.seconds - lastLog >= 60) { lastLog = p.seconds; log(`  ${path} ${p.done}/${p.total} ${p.seconds}s`); }
    }) : await response.json();
    conversation = data.conversation ?? conversation;
    timings.push({ path, ms: now() - started });
    return data;
  };

  const t0 = now();
  const plan = await post('/api/plan', { question, effort: 'normal', review: 'thorough' });
  const record = { question, planMs: now() - t0, state: plan.state, steps: plan.steps ?? null, timings };
  if (plan.state !== 'steps') return { ...record, status: 'not-steps', reason: plan.reason ?? null };

  const places = {}, results = {};
  for (const step of plan.steps) {
    let result;
    if (step.kind === 'place') {
      result = await post('/api/steps/place', { name: step.name, widenKm: step.widenKm, aroundKm: step.aroundKm });
      if (!result.ok) return { ...record, status: 'failed', at: step.id, reason: result.reason };
      places[step.id] = result;
    } else if (step.kind === 'event') {
      const prepared = await post('/api/steps/prepare', { step, place: places[step.area], pinned: [] });
      if (!prepared.ok) return { ...record, status: 'failed', at: step.id, reason: prepared.reason };
      const proposal = prepared.proposal;
      record.proposal = { parts: proposal.parts?.map(p => ({ measure: p.measure, daily: p.daily,
        above: p.above, source: p.source })), event: proposal.event };
      const cost = await post('/api/event/cost', { parts: proposal.parts, effort: 'normal',
        proposal: { id: proposal.proposalId, fromSource: proposal.fromSource } });
      record.estimate = cost.parts?.map(p => ({ measure: p.measure, source: p.source,
        chunks: p.estimate?.chunksTouched, seconds: p.estimate?.seconds ?? p.budget?.seconds }));
      if (planOnly) return { ...record, status: 'planned', prepMs: now() - t0 };
      const parts = proposal.parts.map((part) => ({ ...part,
        expectedChunks: cost.parts?.find((c) => c.measure === part.measure)?.estimate?.chunksTouched ?? null }));
      result = await post('/api/event/run', { parts, event: proposal.event, map: proposal.map === true,
        confirmed: true, effort: 'normal', proposal: { id: proposal.proposalId }, question }, true);
      if (!result.ok) return { ...record, status: 'failed', at: step.id, reason: result.reason };
      record.read = result.parts ?? null;
    } else if (step.kind === 'reports') {
      const event = plan.steps.find((s) => s.id === step.of);
      const place = places[event?.area];
      const prepared = await post('/api/steps/prepare', { step, event, place });
      if (!prepared.ok) return { ...record, status: 'failed', at: step.id, reason: prepared.reason };
      const answer = await post('/api/steps/reports', { step, event, place });
      if (!answer.ok) return { ...record, status: 'failed', at: step.id, reason: answer.reason };
      result = answer.result;
    } else if (step.kind === 'compare') {
      const answer = await post('/api/steps/compute', { step, inputs: results });
      if (!answer.ok) return { ...record, status: 'failed', at: step.id, reason: answer.reason };
      result = answer.result;
      record.answer = { totals: result.totals ?? null, perSeason: result.perSeason ?? null };
    } else {
      return { ...record, status: 'failed', at: step.id, reason: `step kind ${step.kind} is not driven here` };
    }
    results[step.id] = result;
    log(`  ${step.id} ${step.kind} done at ${((now() - t0) / 1000).toFixed(0)} s`);
  }
  return { ...record, status: 'ok' };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const started = performance.now();
  const rec = await runSteps({ base: opts.base, question: opts.question, planOnly: opts.planOnly });
  const totalMs = performance.now() - started;
  const out = { id: opts.id, at: new Date().toISOString(), planner: process.env.CS1_PLANNER_MODEL ?? 'lab',
    ...rec, totalMs, ...(rec.status === 'ok' ? { autoRung: 'steps' } : {}) };
  appendFileSync(opts.out, JSON.stringify(out) + '\n');
  console.log(`${opts.id} ${out.status} ${(totalMs / 1000).toFixed(0)} s plan ${(rec.planMs / 1000).toFixed(1)} s`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
