#!/usr/bin/env node
// tools/test-regions.mjs - a region name becomes a list of countries.
//
// The division of labour this file exists to enforce: the model names
// countries, which it is good at, and every coordinate comes from
// data/places.json. Asked for Vietnam's box directly, a small model answers
// with the Pacific off Mexico -- 219 degrees wrong, the same way every time --
// which is why lib/geocode.mjs exists at all. A country NAME is a different
// kind of question, and this is the one place Scientist asks one.

import { countriesIn, regionBbox } from '../lib/regions.mjs';
import { withModelSettings } from '../lib/infer.mjs';

let passed = 0, failed = 0, skipped = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) {
    if (e && e.skip) { skipped++; console.log(`SKIP (${e.message})`); return; }
    failed++; console.log('FAIL'); console.error('    ->', e.message);
  }
}

/* A model that answers instantly, so the logic can be tested without a lab
   service and without waiting 40 seconds for a real one. */
const saying = (countries) => async () => ({ countries });

console.log('region tests\n');

await test('a named region becomes the countries the model listed', async () => {
  const r = await countriesIn('South East Asia', {
    inferImpl: saying(['Indonesia', 'Thailand', 'Vietnam', 'Singapore']),
  });
  assert(r.ok, `refused: ${r.error}`);
  assert(r.countries.length === 4, `${r.countries.length} countries`);
  assert(r.countries.includes('Vietnam'), `got ${r.countries}`);
});

await test('the box comes from the file, never from the model', async () => {
  /* The model is asked for names and nothing else. Even if it volunteered
     coordinates they would be ignored -- there is nowhere for them to go. */
  const r = await regionBbox('South East Asia', {
    inferImpl: saying(['Indonesia', 'Thailand', 'Vietnam', 'Singapore', 'Malaysia',
      'Philippines', 'Myanmar', 'Cambodia', 'Laos', 'Brunei']),
  });
  assert(r.ok, `refused: ${r.error}`);
  const [w, s, e, n] = r.bbox;
  assert(w > 90 && w < 96, `west ${w}`);
  assert(e > 140 && e < 142, `east ${e}`);
  assert(s > -12 && s < -9, `south ${s}`);
  assert(n > 27 && n < 30, `north ${n}`);
  assert(r.extent === 'country-outline', `extent ${r.extent}`);
  assert(r.source === 'model-named, file-measured', `source ${r.source}`);
});

await test('a country the file does not hold is reported, not dropped', async () => {
  const r = await regionBbox('Somewhere', {
    inferImpl: saying(['Thailand', 'Kingdom of Zzyzx']),
  });
  assert(r.ok, `refused: ${r.error}`);
  assert(r.missing.length === 1, `missing ${JSON.stringify(r.missing)}`);
  assert(r.found.length === 1, `found ${r.found.length}`);
  /* A box over one of two countries is a different region, and the caller has
     to be able to see that before running anything against it. */
});

await test('a model that names nothing is a refusal, not an empty box', async () => {
  const r = await regionBbox('Zzyzxland', { inferImpl: saying([]) });
  assert(!r.ok, 'an empty list must not become a query');
  assert(/no countries|could not|couldn.t|isn.t a region/i.test(r.error), `unhelpful: ${r.error}`);
});

await test('a model that names only unknown places refuses rather than guessing', async () => {
  const r = await regionBbox('Nowhere', { inferImpl: saying(['Kingdom of Zzyzx']) });
  assert(!r.ok, 'nothing resolved, so there is no region');
  assert(/none|not|recognise/i.test(r.error), `unhelpful: ${r.error}`);
});

await test('an unreachable model degrades to a clear message, never a hang', async () => {
  /* The form must keep working when the lab service is queued, which today it
     frequently is. Typing the countries by hand stays available, and the error
     has to say so rather than leaving a spinner. */
  const r = await regionBbox('South East Asia', {
    inferImpl: async () => { throw new Error('infer service: still queued after 120s'); },
  });
  assert(!r.ok, 'must refuse');
  assert(/queued|unavailable|could not|couldn't/i.test(r.error), `unhelpful: ${r.error}`);
  assert(/type|name|list/i.test(r.hint ?? ''), `no way forward offered: ${r.hint}`);
});

await test('a region already in the file needs no model at all', async () => {
  /* "Vietnam" is a country, not a region. Spending forty seconds of a 27B
     model on a name the file already holds would be silly, so it is checked
     first and the model is never called. */
  let called = false;
  const r = await regionBbox('Vietnam', {
    inferImpl: async () => { called = true; return { countries: [] }; },
  });
  assert(r.ok, `refused: ${r.error}`);
  assert(called === false, 'the model must not be asked about a name we hold');
  assert(r.source === 'file', `source ${r.source}`);
});

/* Goes through the real infer() and its parser: the model is a stubbed OpenAI
   endpoint that answers with raw text. */
async function withReply(text, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: text } }] }) });
  const settings = { worker: { provider: 'openai', model: 'x' }, reasoning: { provider: 'openai', model: 'x' },
    keys: { openai: 'k', anthropic: '' } };
  try { return await withModelSettings(settings, fn); } finally { globalThis.fetch = real; }
}

await test('a bare JSON array reply is read as the country list', async () => {
  const r = await withReply('["Thailand"]', () => regionBbox('Gulf coast'));
  assert(r.ok, `refused: ${r.error}`);
  assert(r.found[0].name === 'Thailand', JSON.stringify(r.found));
  const f = await withReply('```json\n["Thailand", "Laos"]\n```', () => countriesIn('Somewhere'));
  assert(f.ok && f.countries.length === 2, `fenced: ${JSON.stringify(f)}`);
});

await test('a bare empty array gives the plain no-countries error', async () => {
  const r = await withReply('[]', () => regionBbox('Zzyzxland'));
  assert(!r.ok, 'must refuse');
  assert(r.error === `"Zzyzxland" isn't a region I can split into countries.`, r.error);
  assert(!/JSON/.test(r.error), r.error);
});

await test('a city in the file resolves with no model call', async () => {
  let calls = 0;
  const r = await regionBbox('Bangkok', { inferImpl: async () => { calls++; return { countries: [] }; } });
  assert(r.ok, `refused: ${r.error}`);
  assert(calls === 0, `model called ${calls} times`);
  assert(r.source === 'file' && r.found[0].kind === 'city', JSON.stringify(r));
  assert(r.extent === 'urban-footprint', `extent ${r.extent}`);
});

await test('four typed numbers are the box, with no model call', async () => {
  let calls = 0;
  const inferImpl = async () => { calls++; return { countries: [] }; };
  for (const text of ['99.62, 12.82, 101.27, 14.26', '99.62 12.82 101.27 14.26']) {
    const r = await regionBbox(text, { inferImpl });
    assert(r.ok, `refused: ${r.error}`);
    assert(JSON.stringify(r.bbox) === '[99.62,12.82,101.27,14.26]', JSON.stringify(r.bbox));
    assert(r.source === 'typed' && r.extent === 'typed-box', `${r.source} ${r.extent}`);
  }
  assert(calls === 0, `model called ${calls} times`);
});

await test('an out-of-range or reversed box gives a plain error', async () => {
  for (const text of ['99, 12, 200, 14', '99, 12, 101, 95', '101, 12, 99, 14', '99, 14, 101, 12']) {
    const r = await regionBbox(text, { inferImpl: async () => { throw new Error('must not be called'); } });
    assert(!r.ok, `${text} accepted`);
    assert(/box/i.test(r.error) && !/JSON/.test(r.error), r.error);
    assert(r.hint, 'no hint');
  }
});

await test('a failing model never leaks parser wording', async () => {
  const r = await regionBbox('Somewhere', {
    inferImpl: async () => { throw new Error('no JSON object in: []'); },
  });
  assert(!r.ok && !/JSON/.test(r.error + (r.hint ?? '')), r.error);
  assert(r.error === `Couldn't get a country list for "Somewhere" from the model.`, r.error);
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed > 0 ? 1 : 0);
