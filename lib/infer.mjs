// lib/infer.mjs
//
// A job-style inference service.
//
// POST a job and it usually comes back finished:
//
//   POST …/v1/jobs
//   { model, input: { prompt }, app_id }
//   -> { id, status: 'done', result: { response, eval_count, ... } }
//
// Usually, but not always. Under load the POST returns before the model is
// done, and the reply then looks different: { job_id, status: 'running',
// timed_out: true } -- job_id, not id. The job is polled at GET
// /v1/jobs/{id} until it settles, and treating the first reply as final
// produced "planner model unavailable: infer service: running" -- a working
// service reported as a broken one. The fix for that surfaced a second,
// nastier bug: reading `.id` off this reply is undefined, so a real job
// finishing seconds later was invisible -- every poll hit
// /v1/jobs/undefined, 404ed, and got silently ignored, so the job kept
// reporting as running until our own deadline even though the service had
// already answered. `.id ?? .job_id` below is the fix.
//
// The important difference from a local Ollama is that this service does NOT
// constrain output to a JSON schema. `params.format` is accepted and echoed
// back, but the model is free to ignore it: asked for a schema with `pop` it
// answered `population`, wrapped the whole thing in a markdown fence, and on
// another run emitted `8,144,999` -- which is not valid JSON at all. So the
// schema has to be enforced here, after the fact, and a draft that does not
// conform is a retry rather than a crash.

import './env.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';

const APP_ID = process.env.HYDROINQUIRE_APP_ID || 'irqsci';
export const NO_MODEL_MESSAGE = 'No AI model is set up. Open Settings and choose one.';
export const hasServerModel = () => !!process.env.HYDROINQUIRE_INFER_URL;

export function localFormat(address) {
  return new URL(address).pathname.replace(/\/+$/, '').endsWith('/jobs') ? 'jobs' : 'chat';
}

export function chatUrl(address) {
  const url = new URL(address);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/chat/completions') ? path : `${path}/chat/completions`;
  return url.toString();
}

/**
 * The lookup model: small, fast, and not a reasoning model.
 *
 * Its whole job is translation -- a question into a query, a family id, a
 * variable name. That is a lookup, not an argument: the prompt already carries
 * the source list, the coverage windows and worked examples, so there is
 * nothing to deliberate about. Everything that genuinely requires judgement
 * goes to STRONG_MODEL instead: the critic reading a plan back
 * (lib/critic.mjs), and naming the countries in a region (lib/regions.mjs).
 *
 * qwen3.5:4b was tried here and measured against this one on the project's own
 * flagship question. Both produced a correct query. The work differed by 165x:
 *
 *   llama3.1:8b       80 tokens
 *   qwen3.5:4b    13,232 tokens   209s / 355s / 412s on three identical runs
 *
 * Identical token counts with the schema loosened, and with `format` removed
 * altogether, so it is neither constrained decoding nor our schema -- the model
 * simply generates that much. The spread is the service's throughput, and at
 * the slow end it crosses the service's own 600s cap and the job is killed. A
 * model that succeeds at 63 tok/s and fails at 22 is unreliable at any timeout
 * we could choose, which is what decided this rather than speed alone.
 *
 * Note what makes the small model sufficient: the stages are derived from the
 * question, the place comes from the gazetteer, the window from preParse, and
 * the spatial op defaults. If that vocabulary grows -- more sources, more stage
 * kinds -- this measurement expires and should be taken again.
 */
/* gemma4:e4b, not llama3.1:8b, since 2026-10-29: on the 18-question planner
   benchmark at Normal effort (paper/results/planner-e4b-swap-2026-10-28.jsonl)
   it planned 13/18 correctly against llama's 11/18, and 7/8 simple questions
   against 3/8 -- llama kept adding resample/group stages nobody asked for. It
   drafts slower (51 s median against 14 s), which the reviewer's time hides.
   HYDROINQUIRE_MODEL_FAST=llama3.1:8b restores the old default. */
export const FAST_MODEL = process.env.HYDROINQUIRE_MODEL_FAST || 'gemma4:e4b';
/** The reasoning model. Judgement, never lookup. */
export const STRONG_MODEL = process.env.HYDROINQUIRE_MODEL_STRONG || 'qwen3.8:27b';

/**
 * 0 means wait until the job settles, with no deadline at all.
 *
 * Measured on this service, the same prompt took 183s, 227s and 228s -- so any
 * finite budget near that range fails some of the time and succeeds the rest,
 * which is worse than either always waiting or always refusing. A model that
 * spends 13,853 tokens thinking about a lookup is slow, not broken, and cutting
 * it off 27 seconds before it answers wastes the whole 200 seconds already
 * spent.
 *
 * The risk this accepts: a job that never STARTS. One was observed queued for
 * 212 seconds with started_at still null, and with no deadline that wait has no
 * end. Set HYDROINQUIRE_INFER_TIMEOUT_MS to a number of milliseconds to bound it
 * again.
 */
const TIMEOUT_MS = process.env.HYDROINQUIRE_INFER_TIMEOUT_MS !== undefined
  ? Number(process.env.HYDROINQUIRE_INFER_TIMEOUT_MS)
  : 0;
const POLL_MS = Number(process.env.HYDROINQUIRE_INFER_POLL_MS) || 750;

/** Statuses that mean "not finished yet" rather than "finished badly". */
const PENDING = new Set(['running', 'queued', 'pending', 'started', 'in_progress']);
const modelSettings = new AsyncLocalStorage();

export function parseModelSettings(raw) {
  if (!raw) return null;
  let value;
  try { value = JSON.parse(decodeURIComponent(raw)); }
  catch { throw new Error('Invalid model settings'); }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid model settings');
  const role = (name) => {
    const choice = value[name] ?? {};
    const requested = choice.provider ?? 'server';
    const provider = requested === 'lab' ||
      (requested === 'local' && process.env.HYDROINQUIRE_ALLOW_CUSTOM_LLM === '0')
      ? 'server' : requested;
    if (!['server', 'local', 'openai', 'anthropic'].includes(provider))
      throw new Error(`Invalid ${name} model provider`);
    const model = typeof choice.model === 'string' ? choice.model.trim() : '';
    if (provider !== 'server' && !model)
      throw new Error(`${name === 'worker' ? 'Worker' : 'Reasoning'} model name is required`);
    if (provider === 'local') {
      const address = typeof choice.address === 'string' ? choice.address.trim() : '';
      let url;
      try { url = new URL(address); } catch { /* Invalid address is reported below. */ }
      if (!url || !['http:', 'https:'].includes(url.protocol))
        throw new Error(`${name === 'worker' ? 'Worker' : 'Reasoning'} model address must be an HTTP URL`);
      return { provider, model, address };
    }
    return { provider, model };
  };
  return {
    worker: role('worker'), reasoning: role('reasoning'),
    keys: {
      local: typeof value.keys?.local === 'string' ? value.keys.local : '',
      openai: typeof value.keys?.openai === 'string' ? value.keys.openai : '',
      anthropic: typeof value.keys?.anthropic === 'string' ? value.keys.anthropic : '',
    },
  };
}

export function withModelSettings(settings, fn) {
  return modelSettings.run(settings, fn);
}

function checkedText(text, schema, bareArrayKey) {
  if (!schema) return text;
  const draft = stripEmpty(bareArray(text, bareArrayKey) ?? extractJSON(text), schema);
  const errors = validate(draft, schema);
  if (errors.length)
    throw Object.assign(new Error(errors.join('; ')), { validation: errors, draft });
  return draft;
}

/* A model asked for {"countries": [...]} sometimes answers the list alone.
   Only a caller that names the key gets it wrapped; extractJSON itself stays
   object-only for everyone else. */
function bareArray(text, key) {
  if (!key) return null;
  const s = String(text ?? '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : s).trim();
  if (!body.startsWith('[')) return null;
  try {
    const list = JSON.parse(body);
    return Array.isArray(list) ? { [key]: list } : null;
  } catch { return null; }
}

async function providerText(provider, model, key, prompt, signal) {
  const anthropic = provider === 'anthropic';
  const name = anthropic ? 'Anthropic' : 'OpenAI';
  const fallback = anthropic && ['claude-opus-5-5', 'claude-sonnet-5-5',
    'claude-fable-5-1'].includes(model);
  const headers = anthropic
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      ...(fallback ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}) }
    : { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const body = anthropic
    ? { model, max_tokens: 16000, messages: [{ role: 'user', content: prompt }],
      ...(fallback ? { fallbacks: 'default' } : {}) }
    : { model, messages: [{ role: 'user', content: prompt }] };
  let res;
  try {
    res = await fetch(anthropic
      ? 'https://api.anthropic.com/v1/messages'
      : 'https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers, body: JSON.stringify(body), signal,
    });
  } catch {
    /* Header validation and transport errors can quote request headers, so
       neither their message nor their cause may reach the server's logger. */
    throw new Error(`${name} request failed`);
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403)
      throw new Error(`your ${name} key was rejected (HTTP ${res.status})`);
    let message = '';
    try { message = (await res.json())?.error?.message ?? ''; }
    catch { /* Some provider errors have no JSON body. */ }
    const safeMessage = String(message).replaceAll(key, '[redacted]');
    throw new Error(`${name}: HTTP ${res.status}${safeMessage ? ` - ${safeMessage}` : ''}`);
  }
  let data;
  try { data = await res.json(); }
  catch { throw new Error(`${name} returned an invalid reply`); }
  if (anthropic) {
    if (data.stop_reason === 'refusal') throw new Error('Anthropic declined this request');
    return (data.content ?? []).filter((part) => part.type === 'text')
      .map((part) => part.text ?? '').join('');
  }
  return data.choices?.[0]?.message?.content ?? '';
}

/**
 * Pull JSON out of whatever the model actually said.
 *
 * A fenced block is the common case; a bare object is the other. Anything
 * before or after the braces is prose the model added despite being asked not
 * to, and is discarded rather than fought with.
 */
export function extractJSON(text) {
  const s = String(text ?? '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : s).trim();
  const start = body.indexOf('{');
  if (start < 0) throw new Error('no JSON object in model reply');
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < body.length; i++) {
    const char = body[i];
    if (escaped) { escaped = false; continue; }
    if (char === '\\' && quoted) { escaped = true; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (char === '{') depth++;
    if (char === '}' && --depth === 0) {
      try { return JSON.parse(body.slice(start, i + 1)); }
      catch { throw new Error('invalid JSON object in model reply'); }
    }
  }
  throw new Error('no complete JSON object in model reply');
}

/**
 * Check a draft against the planner's schema.
 *
 * Deliberately small: it covers exactly the shapes SCHEMA uses -- required
 * keys, primitive types, enums, fixed-length number arrays -- rather than
 * pulling in a JSON Schema library for six rules. Returns a list of complaints
 * in the planner's own voice, because they are fed straight back to the model
 * as the reason its previous answer was rejected.
 */
/**
 * Drop optional fields a model filled with nothing.
 *
 * A model with no value for a field writes `null` rather than omitting it, and
 * for an array it writes `[null, null, null, null]` -- which is the same
 * statement in a shape the type check cannot recognise. llama3.1:8b answered
 * `"bbox": [null,null,null,null]` beside `"region": "Paris"`, and the draft
 * died on "bbox must contain only numbers" while the place it needed was
 * sitting in the next field.
 *
 * Only OPTIONAL fields, and only values that carry no information. A required
 * field left empty is still a missing field, and a partly-filled array is still
 * a malformed one -- both must keep failing.
 */
export function stripEmpty(draft, schema) {
  const required = new Set(schema.required ?? []);
  const out = { ...draft };
  for (const key of Object.keys(schema.properties ?? {})) {
    if (required.has(key)) continue;
    const v = out[key];
    if (v === null) delete out[key];
    else if (Array.isArray(v) && v.length && v.every((x) => x === null || x === undefined))
      delete out[key];
  }
  return out;
}

export function validate(draft, schema) {
  const errors = [];
  if (draft === null || typeof draft !== 'object' || Array.isArray(draft))
    return ['the reply was not a JSON object'];

  for (const key of schema.required ?? [])
    if (draft[key] === undefined || draft[key] === null)
      errors.push(`"${key}" is required and was missing`);

  for (const [key, spec] of Object.entries(schema.properties ?? {})) {
    const v = draft[key];
    if (v === undefined || v === null) continue;

    if (spec.type === 'string' && typeof v !== 'string')
      errors.push(`"${key}" must be a string, got ${typeof v}`);
    if (spec.type === 'number' && typeof v !== 'number')
      errors.push(`"${key}" must be a number, got ${typeof v}`);
    if (spec.type === 'array') {
      if (!Array.isArray(v)) errors.push(`"${key}" must be an array`);
      else {
        if (spec.minItems && v.length < spec.minItems)
          errors.push(`"${key}" needs at least ${spec.minItems} items, got ${v.length}`);
        if (spec.maxItems && v.length > spec.maxItems)
          errors.push(`"${key}" takes at most ${spec.maxItems} items, got ${v.length}`);
        if (spec.items?.type === 'number' && !v.every((x) => typeof x === 'number'))
          errors.push(`"${key}" must contain only numbers`);
      }
    }
    if (spec.enum && !spec.enum.includes(v))
      errors.push(`"${key}" must be one of ${spec.enum.join(', ')}, got "${v}"`);
  }

  if (schema.additionalProperties === false)
    for (const key of Object.keys(draft))
      if (!(key in (schema.properties ?? {})))
        errors.push(`"${key}" is not a field I understand`);

  return errors;
}

/**
 * One completion.
 *
 * @param bareArrayKey when given with a schema, a reply that is a bare JSON
 *        array is read as { [bareArrayKey]: array }.
 * @param schema when given, the reply is parsed and validated against it, and
 *               a non-conforming reply throws with the reasons -- which the
 *               caller feeds back on its next attempt.
 * @returns the parsed object when a schema is given, otherwise the raw text.
 */
/**
 * @param think  false for lookup -- translation, not judgement.
 *
 * It is sent as a param and nothing more. Appending Qwen3's `/no_think`
 * directive to the prompt was tried and REMOVED: measured against this service
 * on one prompt with and without it, the directive cost 2,950 generated tokens
 * and 45 seconds versus 531 tokens and 8 seconds plain. The model does not
 * read it as a control token -- it reasons about the stray line instead, which
 * is exactly the cost it was meant to remove. The service reaches Ollama
 * through a raw prompt, so the chat template that would honour the directive
 * is never applied.
 *
 * Suppressing thinking therefore needs a change on the service side (passing
 * Ollama's top-level `think` flag) or a model that does not think. Do not
 * reintroduce a prompt directive without measuring it again.
 */
async function jobText(endpoint, { model, prompt, schema, think, key, signal,
  deadline = Infinity, startedAt = Date.now(), budgetMs = 0 }) {
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model, input: { prompt },
        params: { temperature: 0, ...(schema ? { format: schema } : {}),
          ...(think ? {} : { think: false }) },
        app_id: APP_ID,
      }),
      signal,
    });
  } catch {
    throw Object.assign(new Error('Model service could not be reached.'), { unreachable: true });
  }
  if (!res.ok) throw new Error(`infer service: HTTP ${res.status}`);
  let job;
  try { job = await res.json(); }
  catch { throw new Error('Model service returned an invalid reply.'); }

  /* The POST reply has two shapes: a job that settles inside the service's own
     window comes back as { id, status: 'done', result }; one that does not comes
     back as { job_id, status: 'running', timed_out: true }. Reading only `id`
     polled …/jobs/undefined and reported finished jobs as still running. */
  const id = job.id ?? job.job_id;
  const safeId = typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id) ? id : null;
  if (PENDING.has(job.status))
    console.log(`  model: ${model} still working; polling (job ${safeId ?? 'unknown'})`);

  /* Poll against the one deadline `infer` fixed before the POST, so a slow POST
     leaves less polling time rather than buying a fresh budget (a 120 s budget
     once allowed 240 s). */
  while (PENDING.has(job.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    try {
      const r = await fetch(`${endpoint}/${id}`, { headers: { accept: 'application/json' } });
      if (r.ok) job = await r.json();
    } catch { /* A dropped poll can be retried until the deadline. */ }
  }

  if (job.status !== 'done') {
    if (PENDING.has(job.status)) {
      /* Still working when we stopped waiting is a timeout, not an outage: the
         remedies are opposite (wait or raise the budget, versus fix the service). */
      const waitedMs = Date.now() - startedAt;
      throw Object.assign(
        new Error(`infer service: still ${job.status} after ` +
          `${Math.round(waitedMs / 1000)}s` + (safeId ? ` (job ${safeId})` : '')),
        { timedOut: true, jobId: safeId, waitedMs, budgetMs });
    }
    /* Only plain status details are safe to show; service errors may contain URLs or keys. */
    const detail = typeof job.error === 'string' && /^[a-z0-9 _-]{1,80}$/i.test(job.error)
      && (!key || !job.error.includes(key)) ? ` - ${job.error}` : '';
    const status = ['failed', 'error', 'cancelled', 'canceled'].includes(job.status)
      ? job.status : 'failed';
    throw new Error(`infer service: ${status}${detail}`);
  }

  console.log(`  model: ${model} done after ${((Date.now() - startedAt) / 1000).toFixed(0)} s (job ${safeId ?? 'unknown'})`);
  return job.result?.response ?? '';
}

export async function localText({ address, model, key, prompt, schema, think = true,
  signal, deadline = Infinity }) {
  if (localFormat(address) === 'jobs') {
    try { return await jobText(address.replace(/\/+$/, ''),
      { model, prompt, schema, think, key, signal, deadline }); }
    catch (error) {
      if (error.unreachable) throw new Error('Your local model could not be reached.');
      throw error;
    }
  }
  let res;
  try {
    res = await fetch(chatUrl(address), {
      method: 'POST',
      headers: { 'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }],
        temperature: 0 }),
      signal,
    });
  } catch { throw new Error('Your local model could not be reached.'); }
  if (!res.ok) throw new Error(`Your local model returned HTTP ${res.status}.`);
  let data;
  try { data = await res.json(); }
  catch { throw new Error('Your local model returned an invalid reply.'); }
  return data.choices?.[0]?.message?.content ?? '';
}

export async function infer(prompt,
    { model = FAST_MODEL, schema, signal, timeoutMs, think = true, bareArrayKey } = {}) {
  const budget = timeoutMs === undefined || timeoutMs === null
    ? TIMEOUT_MS : Number(timeoutMs);
  const startedAt = Date.now();
  const deadline = budget > 0 ? startedAt + budget : Infinity;
  const ac = new AbortController();
  const timer = budget > 0 ? setTimeout(() => ac.abort(), budget) : null;
  const requestSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
  const settings = modelSettings.getStore();
  const role = model === STRONG_MODEL ? 'reasoning' : 'worker';
  const choice = settings?.[role];
  const provider = choice?.provider === 'lab' ||
    (choice?.provider === 'local' && process.env.HYDROINQUIRE_ALLOW_CUSTOM_LLM === '0')
    ? 'server' : choice?.provider ?? 'server';
  try {
    let text;
    if (provider === 'local') {
      text = await localText({ address: choice.address, model: choice.model,
        key: settings.keys?.local, prompt, schema, think, signal: requestSignal, deadline });
    } else if (provider === 'openai' || provider === 'anthropic') {
      const name = provider === 'anthropic' ? 'Anthropic' : 'OpenAI';
      const key = settings.keys?.[provider];
      if (!key) throw new Error(`${role === 'worker' ? 'Worker' : 'Reasoning'} model is set to ${name} but no ${name} key was given`);
      text = await providerText(provider, choice.model, key, prompt, requestSignal);
    } else {
      const endpoint = process.env.HYDROINQUIRE_INFER_URL || null;
      if (!endpoint) throw new Error(NO_MODEL_MESSAGE);
      text = await jobText(endpoint, { model, prompt, schema, think,
        signal: requestSignal, deadline, startedAt, budgetMs: budget });
    }
    return checkedText(text, schema, bareArrayKey);
  } finally { if (timer) clearTimeout(timer); }
}
