// lib/source-search.mjs
//
// Finding a source this project does not already hold.
//
// The six families in lib/source-templates.mjs are a list of archives someone
// has tested, not a list of URLs we are permitted to fetch. Between them they
// offer no land surface temperature, so a MODIS question is refused before it
// is understood -- and every new dataset would mean another entry in that list.
//
// What this does NOT do is give a model web access. The app already reaches the
// internet and already does it carefully: lib/sources/safety.mjs checks a URL,
// lib/discovery.mjs probes candidates on a budget. Nothing was missing from the
// fetching. What was missing is anyone telling it which URL to try.
//
// So: the app searches, the model judges, the person decides. One model call
// turns the question into a catalogue query, the app runs it, a second call
// ranks what came back. The model never fetches, and the ids it ranks are facts
// the catalogue returned rather than recall -- which is the split AI.md already
// draws, since current URLs are what a model is worst at and what a catalogue
// is for.
//
// Two rounds, fixed. The strong model takes 35-45 seconds when the lab service
// is free and over two minutes when it is not (lib/regions.mjs:18), so a third
// round is minutes a person waits with nothing on screen. The budget is the
// design, not a safeguard bolted to it.
//
// Nothing here reads data or decides anything. It returns candidates; the
// caller probes them, and the person picks.

import { infer, STRONG_MODEL } from './infer.mjs';
import { searchItems, resolveFamily, signAsset, isSignableAsset, redactUrls } from './stac.mjs';
import { preParse, checkBbox, monthWindow } from './planner.mjs';
import { supportedRegion } from './family-plan.mjs';
import { geocode } from './geocode.mjs';
import { findRegion, regionBbox } from './gazetteer.mjs';

/* The roots are ours. A hallucinated catalogue endpoint would spend the whole
   budget on a fetch that cannot answer, so this is the one piece of recall the
   model is not asked for -- it names which of these to use, not what they are.
   It is also a far shorter list than the sources it reaches, so it does not
   reintroduce the hardcoding this exists to escape. */
export const CATALOGUES = Object.freeze({
  planetary: 'https://planetarycomputer.microsoft.com/api/stac/v1',
  earth: 'https://earth-search.aws.element84.com/v1',
});

const QUERY_SCHEMA = {
  type: 'object',
  properties: {
    endpoint: { type: 'string', enum: Object.keys(CATALOGUES) },
    collection: { type: 'string' },
    query: { type: 'string' },
    why: { type: 'string' },
  },
  required: ['endpoint'],
  additionalProperties: false,
};

const RANK_SCHEMA = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        properties: {
          collection: { type: 'string' },
          asset: { type: 'string' },
          why: { type: 'string' },
        },
        required: ['collection'],
        additionalProperties: false,
      },
    },
  },
  required: ['picks'],
  additionalProperties: false,
};

function queryPrompt(question, hints) {
  return [
    'A person asked a climate question about data this project does not hold.',
    'Choose a catalogue to search and what to search it for. Do not answer the',
    'question and do not name a URL -- the catalogue supplies those.',
    '',
    `Their question: ${question}`,
    hints.bbox ? `  area: ${JSON.stringify(hints.bbox)}` : '',
    hints.time ? `  window: ${hints.time.start} to ${hints.time.end}` : '',
    '',
    'Answer with one JSON object and nothing else:',
    `  endpoint    one of ${Object.keys(CATALOGUES).join(', ')}`,
    '  collection  a collection id if you know one, otherwise omit it',
    '  query       free text describing the measurement, e.g. "land surface temperature"',
    '  why         one sentence on why that catalogue holds this',
  ].filter(Boolean).join('\n');
}

/* The catalogue answers with granules, one item per tile and date, so thirty of
   one product are thirty items and one dataset. The model ranks datasets: this is
   the one place that turns the first into the second. Items with no collection
   field stand for themselves. */
function groupByCollection(items) {
  const groups = new Map();
  for (const item of items) {
    const id = typeof item.collection === 'string' && item.collection ? item.collection : item.id;
    const group = groups.get(id) ?? { id, count: 0, assetKeys: new Set(), representative: item };
    group.count += 1;
    for (const key of Object.keys(item.assets ?? {})) group.assetKeys.add(key);
    groups.set(id, group);
  }
  return [...groups.values()];
}

function rankPrompt(question, groups) {
  return [
    'A catalogue was searched and returned these collections. Rank the two or',
    'three that best answer the question, best first, and name the asset band',
    'in each that holds the measurement. Choose only from this list: a',
    'collection not shown here has no address to read.',
    '',
    `The question: ${question}`,
    '',
    'What the catalogue returned:',
    ...groups.map((g) => `  ${g.id}  assets: ${[...g.assetKeys].join(', ')}  items: ${g.count}`),
    '',
    'Answer with one JSON object and nothing else:',
    '  picks  an array, best first, of { collection, asset, why }',
    '         why is one sentence on what makes it fit',
  ].join('\n');
}

/**
 * Candidate sources for a question, ranked by the model and probed by the
 * caller.
 *
 * @returns {{ candidates: Array, tried: string|null, reason: string|null }}
 *   `candidates` are `{ url, urls, variable, family: null, rank, why,
 *   collection }`, in the model's order. `family: null` is what marks a source
 *   as found rather than templated, which is how candidatesFor already
 *   represents one. `reason` is set only when `candidates` is empty, and
 *   distinguishes a catalogue that could not be reached from one that held
 *   nothing -- sending someone to check their network over an empty result
 *   would waste their time.
 */
export async function searchForSources(question, hints = {}, opts = {}) {
  const ask = opts.inferImpl ?? infer;
  const search = opts.searchImpl ?? searchItems;
  const none = (reason, tried = null) => ({ candidates: [], tried, reason });

  let plan;
  try {
    plan = await ask(queryPrompt(question, hints),
      { model: STRONG_MODEL, schema: QUERY_SCHEMA, timeoutMs: opts.timeoutMs });
  } catch (e) {
    return none(`the model could not be asked which catalogue to search: ${e.message}`);
  }
  /* An OWN property, not merely a truthy lookup. Every object inherits
     __proto__ and constructor, so `CATALOGUES[endpoint]` tested for truthiness
     accepted both: a model answering "__proto__" reached the fetch with
     [object Object] as the API root, and "constructor" with a function. Never
     an arbitrary URL, so never SSRF -- but the guarantee this constant exists
     to make is that the model chooses FROM it, and truthiness is not
     membership. */
  const named = typeof plan?.endpoint === 'string' ? plan.endpoint : '';
  let apiRoot = Object.prototype.hasOwnProperty.call(CATALOGUES, named)
    ? CATALOGUES[named] : null;
  if (typeof apiRoot !== 'string')
    return none('the model named no catalogue this project knows, so nothing was searched');

  let tried = `${plan.endpoint} for ${plan.collection ?? plan.query ?? question}`;

  /* A family this project knows lives on Planetary Computer whatever catalogue
     the model named: it chose Element84 (no MODIS) for a MODIS question. The
     family text is the model's, so it is resolved here, not trusted. A name
     that resolves to nothing keeps the model's endpoint, and one naming another
     product is left for the search to refuse with its own message. */
  const resolved = new Map();
  let refusedProduct = false;
  for (const text of [plan.collection, plan.query]) {
    if (typeof text !== 'string' || !text.trim()) continue;
    try { const id = resolveFamily(text); if (id) resolved.set(text, id); }
    catch { refusedProduct = true; }
  }
  if (resolved.size > 0 && !refusedProduct) {
    if (apiRoot !== CATALOGUES.planetary) tried = `planetary (model said ${named}) for MODIS`;
    apiRoot = CATALOGUES.planetary;
  }

  /* The model fills `collection` and `query` loosely: either may hold the name
     the catalogue knows, and the other a phrase it does not. When the catalogue
     refuses the first as an unsupported family, the second gets one try -- an
     extra catalogue call, never an extra model call, so the two-round budget
     stands. Only that refusal retries; an unreachable catalogue would fail
     the same way twice. */
  const names = [plan.collection, plan.query]
    .filter((n, i, all) => typeof n === 'string' && n.trim() && all.indexOf(n) === i);
  let items;
  try {
    for (let i = 0; ; i += 1) {
      try {
        const name = names[i] ?? plan.collection ?? plan.query;
        items = await search({
          family: resolved.get(name) ?? name, bbox: hints.bbox,
          start: hints.time?.start, end: hints.time?.end,
        }, { apiRoot });
        break;
      } catch (e) {
        if (i + 1 >= names.length || !/unsupported data family/i.test(e.message)) throw e;
      }
    }
  } catch (e) {
    return none(`the catalogue could not be reached: ${e.message}`, tried);
  }
  if (!Array.isArray(items) || items.length === 0)
    return none('the catalogue returned no collection matching this question', tried);

  let ranked;
  try {
    ranked = await ask(rankPrompt(question, groupByCollection(items)),
      { model: STRONG_MODEL, schema: RANK_SCHEMA, timeoutMs: opts.timeoutMs });
  } catch (e) {
    return none(`the model could not be asked to rank what was found: ${e.message}`, tried);
  }
  const picks = Array.isArray(ranked?.picks) ? ranked.picks : null;
  if (!picks) return none('the model returned no ranking for what was found', tried);

  /* Only what the catalogue actually returned. A pick naming a collection that
     was not in the reply is recall leaking back in, and it carries no asset to
     read. */
  const byId = new Map(groupByCollection(items).map((g) => [g.id, g.representative]));
  const candidates = [];
  for (const pick of picks) {
    const item = byId.get(pick.collection);
    if (!item) continue;
    const assets = item.assets ?? {};
    const href = assets[pick.asset]?.href ?? Object.values(assets)[0]?.href;
    if (!href) continue;
    candidates.push({
      url: href, urls: [href],
      variable: pick.asset ?? hints.variable ?? null,
      family: null,
      rank: candidates.length + 1,
      why: pick.why ?? '',
      collection: pick.collection,
    });
  }

  if (candidates.length === 0)
    return none('nothing the model ranked was in what the catalogue returned', tried);
  return { candidates, tried, reason: null };
}

/**
 * Probe every candidate before any of them is shown.
 *
 * A probe is an index read, not data, so this is cheap — and the alternative is
 * a list where two of three options turn out dead when clicked. A candidate
 * that cannot be probed is kept, with the reason, rather than dropped: knowing
 * a collection exists but stops in 2015 tells a person what to ask instead,
 * and a bare "nothing found" tells them nothing.
 *
 * @returns the candidates, each with `{ ok, why }` recording what the probe
 *          found. Order is unchanged, so the model's ranking survives.
 */
export async function probeCandidates(candidates, query, opts = {}) {
  const probe = opts.probeImpl ?? (async (c) => {
    const { openSource } = await import('./sources/index.mjs');
    const p = await openSource(c.url);
    const cover = await p.adapter.covers(p, query);
    return cover?.ok === false
      ? { ok: false, why: cover.why ?? 'does not cover this question' }
      : { ok: true };
  });

  const sign = opts.signImpl ?? signAsset;
  const out = [];
  for (const c of candidates) {
    try {
      /* Planetary Computer storage refuses an unsigned read (409), so its asset
         is signed for the probe. The signed copy goes to the probe only; the
         candidate keeps the unsigned url and nothing signed is returned. */
      const target = isSignableAsset(c.url, opts.allowedAssetHosts)
        ? { ...c, url: (await sign(c.url, opts.allowedAssetHosts ? { allowedAssetHosts: opts.allowedAssetHosts } : {})).href }
        : c;
      const r = await probe(target, query);
      out.push({ ...c, ok: r?.ok !== false, why: r?.why ?? c.why });
    } catch (e) {
      /* A throw is a refusal with a reason, not a candidate to lose. The most
         common one is "no source adapter can read this source", which is worth
         saying by name. */
      out.push({ ...c, ok: false, why: redactUrls(e.message) });
    }
  }
  return out;
}

/* The family a found collection belongs to, when the page has a route that runs
   it. MODIS has one -- cost, then run -- and a found id such as modis-11A2-061
   is not a source the re-verify route knows, so the page needs to be told. */
function familyOf(c) {
  try { return resolveFamily(c.collection) ? 'MODIS' : undefined; }
  catch { return undefined; }
}

/**
 * Probed candidates as rows for the "Sources considered" card.
 *
 * The same shape `renderSourceOverview` already consumes, so a found source is
 * chosen exactly as a template one is — that card exists so that "choosing
 * after seeing the list works, not only choosing blind beforehand", which is
 * what this needs.
 *
 * `rank` and `why` are the model's judgement and travel with the row. The cost
 * measured by a probe may disagree with that order; both are shown, because
 * reordering silently would hide the model's reasoning and keeping its order
 * silently would hide a cheaper option.
 */
export function overviewFor(probed) {
  return probed.map((c) => ({
    id: c.collection ?? c.url,
    ...(familyOf(c) ? { family: familyOf(c) } : {}),
    eligible: c.ok !== false,
    selected: false,
    reasons: c.ok === false ? [c.why].filter(Boolean) : [],
    rank: c.rank,
    why: c.why,
    /* So the card can say this came from a search rather than the catalogue of
       families, which is a different claim about how much is known about it. */
    found: true,
    url: c.url,
  }));
}

const NEEDS_PLACE_AND_TIME =
  "Name a place and a time to search for data, e.g. 'land surface temperature over Texas in July 2023'.";

/**
 * The area and window a search needs, read from the question when the caller
 * did not supply them.
 *
 * searchItems rejects a missing bbox with its own validation text, and that is
 * what a person saw when they searched from a question alone. The place and the
 * dates are facts in the sentence, so they come from the same code that plans a
 * question: CONUS by the MODIS planner's own pattern, a gazetteer region or a
 * geocoded name as planner.verify() does, and the window as askedWindow derives
 * it. Anything that cannot be derived is a refusal a person can act on, never a
 * validation message.
 *
 * @returns { bbox, time } or { refusal }
 */
export async function deriveSearchHints(question, { bbox = null, time = null,
  geocodeImpl = geocode, now = new Date() } = {}) {
  const asked = String(question ?? '').trim();
  const hints = preParse(asked, { now });
  const refuse = { refusal: NEEDS_PLACE_AND_TIME };

  let area = bbox;
  if (!area) {
    try { area = supportedRegion(asked).bbox; } catch { /* not CONUS */ }
  }
  if (!area) {
    const named = hints.region ?? hints.unknownPlace;
    const region = hints.region ? findRegion(hints.region) : null;
    if (region) area = regionBbox(region);
    else if (named) {
      let found = null;
      try { found = await geocodeImpl(named); } catch { /* unreachable: same as unknown */ }
      if (found && checkBbox(found.bbox).ok) area = found.bbox;
    }
  }

  let window = time;
  if (!window) {
    const years = hints.years;
    if (hints.window) window = hints.window;
    else if (hints.day) {
      const p = (n) => String(n).padStart(2, '0');
      const d = `${hints.day.year}-${p(hints.day.month)}-${p(hints.day.day)}`;
      window = { start: d, end: d };
    } else if (years && years[0] != null && years[1] != null)
      window = monthWindow(years, hints.months);
  }
  return area && window ? { bbox: area, time: window } : refuse;
}
