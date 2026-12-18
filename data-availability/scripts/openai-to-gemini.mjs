// Preload for the Figure 10 runs with Gemini as HydroInquire's planner models.
// HydroInquire's "openai" provider posts to api.openai.com; this sends those calls
// to Gemini's OpenAI-compatible endpoint instead, logs each call's tokens and
// dollars to CS1_GEMINI_USAGE_LOG, and refuses a call once CS1_GEMINI_SPENT_BEFORE
// plus this log reaches CS1_GEMINI_MAX_USD.
//
//   node --import <scripts>/openai-to-gemini.mjs server.mjs
//
// The key arrives in the request (Authorization: Bearer …, set by the app from the
// x-hydroinquire-models header) and is never written anywhere by this file.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';

export const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
export const GEMINI_OPENAI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

/* Same rates as cs1-gemini.mjs. */
const USD_IN = Number(process.env.CS1_GEMINI_USD_IN_PER_M ?? 1.5);
const USD_OUT = Number(process.env.CS1_GEMINI_USD_OUT_PER_M ?? 7.5);

/* Output = everything that is not prompt (completion + any thinking), so the tally
   over-counts rather than under-counts if the endpoint leaves thinking out of
   completion_tokens. */
export function usageUsd(usage, usdIn = USD_IN, usdOut = USD_OUT) {
  const prompt = usage?.prompt_tokens ?? 0;
  const output = Math.max(usage?.completion_tokens ?? 0, (usage?.total_tokens ?? 0) - prompt);
  return { prompt, output, usd: (prompt * usdIn + output * usdOut) / 1e6 };
}

export function loggedUsd(path) {
  if (!path || !existsSync(path)) return 0;
  return readFileSync(path, 'utf8').split('\n').filter(Boolean)
    .reduce((sum, line) => sum + (JSON.parse(line).usd ?? 0), 0);
}

export function wrapFetch(realFetch, env = process.env) {
  return async function fetchViaGemini(input, init) {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (url !== OPENAI_URL) return realFetch(input, init);
    const log = env.CS1_GEMINI_USAGE_LOG;
    const cap = Number(env.CS1_GEMINI_MAX_USD ?? 10);
    const spent = Number(env.CS1_GEMINI_SPENT_BEFORE ?? 0) + loggedUsd(log);
    if (spent >= cap)
      return new Response(JSON.stringify({ error: { message: `benchmark spend cap reached ($${spent.toFixed(2)} of $${cap})` } }),
        { status: 429, headers: { 'content-type': 'application/json' } });
    const t0 = performance.now();
    const response = await realFetch(GEMINI_OPENAI_URL, init);
    const ms = performance.now() - t0;
    const text = await response.text();
    let usage = null, model = null;
    try { const body = JSON.parse(text); usage = body.usage ?? null; model = body.model ?? null; } catch {}
    const cost = usageUsd(usage);
    if (log) appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), status: response.status,
      model, ms, ...cost }) + '\n');
    return new Response(text, { status: response.status, statusText: response.statusText,
      headers: response.headers });
  };
}

if (!globalThis.__cs1GeminiFetch) {
  globalThis.__cs1GeminiFetch = true;
  globalThis.fetch = wrapFetch(globalThis.fetch.bind(globalThis));
}
