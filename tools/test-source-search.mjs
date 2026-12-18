#!/usr/bin/env node
// tools/test-source-search.mjs - finding a source we do not already hold.
//
// Two model calls bracket one catalogue fetch. The budget is the design, not a
// safeguard: the strong model takes 35-45 seconds when the lab service is free
// and over two minutes when it is not (lib/regions.mjs:18), so a third round is
// minutes a person waits with nothing on screen.
//
// Nothing here reaches the network. The model is stubbed through inferImpl, as
// tools/test-followup.mjs already does, and the catalogue through searchImpl.

import { searchForSources, CATALOGUES, probeCandidates, overviewFor, deriveSearchHints }
  from '../lib/source-search.mjs';
import { searchItems } from '../lib/stac.mjs';
import { offerSearch } from '../public/search-offer.js';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('source search\n');

const HINTS = { bbox: [-106, 25, -93, 37],
  time: { start: '2003-01-01', end: '2020-12-31' }, variable: 'LST' };
const ROUND1 = { endpoint: 'planetary', collection: 'modis', query: 'land surface temperature' };
const ITEM = (id) => ({ id, assets: { LST_Day_1km: { href: `https://x/${id}.tif` } } });
/* Round 2 is the only prompt that lists what came back, so that line identifies
   it. Keying on a word like "choose" matched round 1 as well, which handed the
   loop a ranking where it expected a query -- a fault in the stub, not the
   loop, and exactly what a discriminator has to be exact about. */
const isRanking = (p) => /What the catalogue returned/.test(p);

await test('two model calls, and no more, whatever comes back', async () => {
  let calls = 0;
  await searchForSources('land surface temperature over Texas', HINTS, {
    inferImpl: async () => { calls++; return calls === 1 ? ROUND1
      : { picks: [{ collection: 'modis-11A2-061', asset: 'LST_Day_1km', why: 'daytime LST' }] }; },
    searchImpl: async () => [ITEM('modis-11A2-061')],
  });
  assert(calls === 2, `two rounds is the budget; the loop made ${calls} model calls`);
});

await test('the catalogue list is ours, not the model\'s', async () => {
  /* A hallucinated catalogue root wastes the entire budget on a fetch that
     cannot answer, so the endpoints are a constant and the model only names
     which of them to use. */
  assert(Object.keys(CATALOGUES).length > 0, 'there must be catalogues to choose from');
  for (const url of Object.values(CATALOGUES))
    assert(/^https:\/\//.test(url), `a catalogue root must be https: ${url}`);
  let used = null;
  await searchForSources('q', HINTS, {
    inferImpl: async () => ROUND1,
    searchImpl: async (q, opts) => { used = opts.apiRoot; return [ITEM('a')]; },
  });
  assert(Object.values(CATALOGUES).includes(used),
    `the fetch must go to a known root, went to ${used}`);
});

await test('an inherited property is not a catalogue', () => {
  /* The guard was `CATALOGUES[plan.endpoint]` tested for truthiness, and every
     object inherits __proto__ and constructor. A model answering "__proto__"
     therefore passed the membership check and reached the fetch with
     [object Object] as the API root; "constructor" gets a function. Not an
     arbitrary URL, so not SSRF -- but the stated guarantee is that the model
     can only choose FROM this constant, and truthiness is not membership. */
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty'])
    assert(!Object.prototype.hasOwnProperty.call(CATALOGUES, key),
      `${key} must not be a catalogue`);
});

await test('a model naming an inherited property is refused, not fetched', async () => {
  for (const endpoint of ['__proto__', 'constructor']) {
    let reached = null;
    const r = await searchForSources('q', HINTS, {
      inferImpl: async () => ({ endpoint }),
      searchImpl: async (q, o) => { reached = o.apiRoot; return []; },
    });
    assert(reached === null,
      `no fetch may be made for endpoint ${endpoint}; reached ${String(reached)}`);
    assert(/no catalogue/i.test(r.reason ?? ''),
      `${endpoint} must be refused as an unknown catalogue, got: ${r.reason}`);
  }
});

/* The real searchItems behind a stubbed fetch, so these tests reach the
   catalogue's own family check -- which is where "MOD11A2" and "daytime land
   surface temperature" were refused when the model gave them. */
const realSearch = (collections) => (q, o) => searchItems(q, {
  ...o, allowedAssetHosts: ['modiseuwest.blob.core.windows.net'],
  resolve: async () => [{ address: '93.184.216.34', family: 4 }],
  fetchImpl: async (url, init) => {
    collections.push(...JSON.parse(init.body).collections);
    return { status: 200, ok: true, headers: { get: () => null },
      json: async () => ({ type: 'FeatureCollection', features: [], links: [] }) };
  },
});

await test('the names a model actually gives reach the catalogue with a valid collection', async () => {
  for (const plan of [
    { endpoint: 'planetary', collection: 'MOD11A2' },
    { endpoint: 'planetary', query: 'daytime land surface temperature' },
  ]) {
    const collections = [];
    const r = await searchForSources('q', HINTS, {
      inferImpl: async () => plan, searchImpl: realSearch(collections),
    });
    assert(collections[0] === 'modis-11A2-061',
      `${JSON.stringify(plan)} must reach the search as the MOD11A2 collection, got ${collections[0]}`);
    assert(!/unsupported/i.test(r.reason ?? ''), `refused as unsupported: ${r.reason}`);
  }
});

await test('a MODIS family always searches Planetary Computer, whatever endpoint the model chose', async () => {
  /* The exact output the live model gave: Element84 has no MODIS, and the whole
     sentence sits in `query`. */
  const seen = [];
  const r = await searchForSources('MODIS daytime LST across CONUS 2023', HINTS, {
    inferImpl: async () => ({ endpoint: 'earth',
      query: 'MODIS daytime land surface temperature 2023 seasonal means contiguous United States' }),
    searchImpl: async (q, o) => { seen.push({ q, o }); return []; },
  });
  assert(seen.length === 1, `one catalogue call, made ${seen.length}`);
  assert(seen[0].o.apiRoot === CATALOGUES.planetary, `went to ${seen[0].o.apiRoot}`);
  assert(seen[0].q.family === 'modis-11A2-061', `family was ${seen[0].q.family}`);
  assert(/planetary \(model said earth\)/.test(r.tried ?? ''), `tried was: ${r.tried}`);
  /* An unknown family keeps the model's endpoint. */
  const other = [];
  await searchForSources('precipitation', HINTS, {
    inferImpl: async () => ({ endpoint: 'earth', query: 'precipitation' }),
    searchImpl: async (q, o) => { other.push(o.apiRoot); return []; },
  });
  assert(other[0] === CATALOGUES.earth, `an unknown family must keep the model's endpoint, went to ${other[0]}`);
  for (const [query, ok] of [['land surface temperature over Texas', true], ['modisx', false], ['precipitation', false]]) {
    const roots = [];
    await searchForSources('q', HINTS, {
      inferImpl: async () => ({ endpoint: 'earth', query }),
      searchImpl: async (q, o) => { roots.push(o.apiRoot); return []; },
    });
    assert((roots[0] === CATALOGUES.planetary) === ok, `"${query}" routed to ${roots[0]}`);
  }
  const refused = await searchForSources('q', HINTS, {
    inferImpl: async () => ({ endpoint: 'earth', query: 'MOD11A1 daily LST' }),
    searchImpl: realSearch([]),
  });
  assert(refused.candidates.length === 0 && /MOD11A2 \(Terra 8-day LST\) only/.test(refused.reason ?? ''),
    `MOD11A1 must be refused with the MOD11A2-only message, got: ${refused.reason}`);
});

await test('an unusable collection name is retried once with the query, with no extra model call', async () => {
  let calls = 0; const collections = [];
  const r = await searchForSources('q', HINTS, {
    inferImpl: async () => { calls++; return { endpoint: 'planetary', collection: 'nonsense-xyz', query: 'MOD11A2' }; },
    searchImpl: realSearch(collections),
  });
  assert(collections.length === 1 && collections[0] === 'modis-11A2-061',
    `the second name must be tried; the catalogue saw ${JSON.stringify(collections)}`);
  assert(calls === 1, `the retry is a catalogue call, not a model call; the model was asked ${calls} times`);
  assert(/no collection matching/i.test(r.reason ?? ''), `an empty catalogue answer follows: ${r.reason}`);
});

await test('both names unusable still refuses, naming the catalogue error', async () => {
  const r = await searchForSources('q', HINTS, {
    inferImpl: async () => ({ endpoint: 'planetary', collection: 'nonsense-xyz', query: 'also nonsense' }),
    searchImpl: realSearch([]),
  });
  assert(r.candidates.length === 0 && /unsupported data family/.test(r.reason ?? ''), `reason was: ${r.reason}`);
});

await test('a catalogue that cannot be reached refuses, and names what was tried', async () => {
  const r = await searchForSources('q', HINTS, {
    inferImpl: async () => ROUND1,
    searchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND stac.example'); },
  });
  assert(r.candidates.length === 0, 'a failed search yields no candidates');
  assert(/could not be reached|ENOTFOUND/i.test(r.reason), `reason was: ${r.reason}`);
  assert(r.tried, 'the refusal must say what was searched');
});

await test('a catalogue that returns nothing refuses differently', async () => {
  /* An empty result is not an error, and saying "could not be reached" about it
     would send someone to check their network over a question the catalogue
     simply has no answer for. */
  const r = await searchForSources('q', HINTS, {
    inferImpl: async () => ROUND1,
    searchImpl: async () => [],
  });
  assert(r.candidates.length === 0, 'nothing found');
  assert(/no collection|nothing matching/i.test(r.reason),
    `an empty result needs its own words, got: ${r.reason}`);
  assert(!/could not be reached/i.test(r.reason), 'and must not read as a network failure');
});

await test('candidates carry family null, which is how a found source is marked', async () => {
  const r = await searchForSources('q', HINTS, {
    inferImpl: async (p) => (isRanking(p)
      ? { picks: [{ collection: 'modis-11A2-061', asset: 'LST_Day_1km', why: 'daytime LST' }] }
      : ROUND1),
    searchImpl: async () => [ITEM('modis-11A2-061')],
  });
  assert(r.candidates.length === 1, `one pick, one candidate; got ${r.candidates.length}`);
  const c = r.candidates[0];
  assert(c.family === null, 'family must be null: that is what marks a non-template source');
  assert(Array.isArray(c.urls) && c.urls.length >= 1, 'urls is what the adapters read');
  assert(c.url, 'url is what safety and discovery check');
  assert(c.why, 'each candidate carries the reason it was ranked where it is');
  assert(c.collection, 'and the collection it came from');
});

await test('the ranking survives into candidate order', async () => {
  const r = await searchForSources('q', HINTS, {
    inferImpl: async (p) => (isRanking(p)
      ? { picks: [
          { collection: 'B', asset: 'LST_Day_1km', why: 'finer grid' },
          { collection: 'A', asset: 'LST_Day_1km', why: 'coarser' }] }
      : ROUND1),
    searchImpl: async () => [ITEM('A'), ITEM('B')],
  });
  assert(r.candidates.map((c) => c.collection).join(',') === 'B,A',
    `the model ranked B first; got ${r.candidates.map((c) => c.collection).join(',')}`);
  assert(r.candidates[0].rank === 1 && r.candidates[1].rank === 2,
    'rank is carried so the card can show it beside a measured cost that may disagree');
});

await test('a pick the catalogue never returned is dropped, not invented', async () => {
  /* The model ranks what it was shown. A collection id that was not in the
     reply is recall leaking back in, and it has no asset href to read. */
  const r = await searchForSources('q', HINTS, {
    inferImpl: async (p) => (isRanking(p)
      ? { picks: [
          { collection: 'not-in-the-reply', asset: 'LST_Day_1km', why: 'remembered' },
          { collection: 'A', asset: 'LST_Day_1km', why: 'real' }] }
      : ROUND1),
    searchImpl: async () => [ITEM('A')],
  });
  assert(r.candidates.length === 1, `only the real one survives; got ${r.candidates.length}`);
  assert(r.candidates[0].collection === 'A', 'and it is the one the catalogue returned');
});

await test('a malformed model reply refuses rather than throwing', async () => {
  const r = await searchForSources('q', HINTS, {
    inferImpl: async () => ({ nonsense: true }),
    searchImpl: async () => [ITEM('A')],
  });
  assert(Array.isArray(r.candidates), 'a refusal still returns the shape');
  assert(r.candidates.length === 0 && r.reason, `expected a refusal, got ${JSON.stringify(r)}`);
});

console.log('\nthe card a found source appears on\n');

const CAND = (collection, rank) => ({ url: `https://x/${collection}.tif`,
  urls: [`https://x/${collection}.tif`], variable: 'LST_Day_1km', family: null,
  rank, why: 'daytime LST', collection });

await test('every candidate is probed before any is shown', async () => {
  /* A list where two of three turn out dead when clicked is worse than a short
     honest one. A probe is an index read, not data. */
  let probed = 0;
  const cands = [CAND('A', 1), CAND('B', 2), CAND('C', 3)];
  const out = await probeCandidates(cands, {}, { probeImpl: async () => { probed++; return { ok: true }; } });
  assert(probed === 3, `all three probed before showing; probed ${probed}`);
  assert(out.length === 3, 'and all three come back to be shown');
});

await test('a candidate that cannot be probed is shown rejected, with its reason', async () => {
  const cands = [CAND('good', 1), CAND('bad', 2)];
  const probed = await probeCandidates(cands, {}, {
    probeImpl: async (c) => (c.collection === 'bad'
      ? { ok: false, why: 'no items in the window' } : { ok: true }),
  });
  const rows = overviewFor(probed);
  const bad = rows.find((r) => r.id.includes('bad'));
  assert(bad, 'a failed probe is shown, not dropped');
  assert(bad.eligible === false, 'and marked ineligible');
  assert(bad.reasons.some((x) => /no items/.test(x)),
    `the probe's own reason must survive: ${JSON.stringify(bad.reasons)}`);
});

await test('all rejected still lists them, rather than saying nothing was found', async () => {
  /* The list is what tells a person what to ask instead. "Not found" tells
     them nothing. */
  const probed = await probeCandidates([CAND('A', 1), CAND('B', 2)], {}, {
    probeImpl: async () => ({ ok: false, why: 'outside the window' }),
  });
  const rows = overviewFor(probed);
  assert(rows.length === 2, `both are listed; got ${rows.length}`);
  assert(rows.every((r) => r.eligible === false), 'both rejected');
});

await test('a format no adapter reads is refused by name', async () => {
  const probed = await probeCandidates([CAND('nc4', 1)], {}, {
    probeImpl: async () => { throw new Error('no source adapter can read this source'); },
  });
  const rows = overviewFor(probed);
  assert(rows[0].eligible === false, 'unreadable is not eligible');
  assert(rows[0].reasons.some((x) => /no source adapter|cannot read/i.test(x)),
    `expected a named refusal, got ${JSON.stringify(rows[0].reasons)}`);
});

await test('the model rank is carried onto the card, beside what was measured', async () => {
  /* The model ranks on fit, because that is all it can see before a probe. The
     two can disagree, and hiding either would be a lie about one of them. */
  const probed = await probeCandidates([CAND('B', 1), CAND('A', 2)], {}, {
    probeImpl: async () => ({ ok: true }),
  });
  const rows = overviewFor(probed);
  assert(rows[0].rank === 1 && rows[0].id.includes('B'), 'the model order is kept');
  assert(rows.every((r) => r.why), 'and the reason it gave travels with it');
  assert(rows.every((r) => r.found === true),
    'a found source is marked as such, so the card can say where it came from');
});

await test('a found MODIS collection is marked as a family, so the page can run it', async () => {
  const probed = await probeCandidates([CAND('modis-11A2-061', 1), CAND('other-collection', 2)], {}, {
    probeImpl: async () => ({ ok: true }),
  });
  const rows = overviewFor(probed);
  const modis = rows.find((r) => r.id === 'modis-11A2-061');
  assert(modis && modis.family === 'MODIS', `MODIS is marked; got ${JSON.stringify(modis)}`);
  assert(rows.find((r) => r.id === 'other-collection').family === undefined,
    'anything else is not marked');
});

console.log('\nthe catalogue returns granules; the search ranks datasets\n');

await test('30 granules of one collection are one candidate, with the real collection id', async () => {
  const granules = Array.from({ length: 30 }, (_, i) => ({
    id: `MOD11A2.A2019${String(i * 8 + 1).padStart(3, '0')}.h07v05.061.2020354124424`,
    collection: 'modis-11A2-061',
    assets: { LST_Day_1km: { href: `https://x/g${i}.tif` }, QC_Day: { href: `https://x/q${i}.tif` } } }));
  let rankPrompted = '';
  const r = await searchForSources('land surface temperature over Texas', HINTS, {
    inferImpl: async (p) => {
      if (!isRanking(p)) return ROUND1;
      rankPrompted = p;
      return { picks: [{ collection: 'modis-11A2-061', asset: 'LST_Day_1km', why: 'daytime LST' }] };
    },
    searchImpl: async () => granules,
  });
  assert(r.candidates.length === 1, `one dataset; got ${r.candidates.length}`);
  assert(r.candidates[0].collection === 'modis-11A2-061', `collection ${r.candidates[0].collection}`);
  assert(r.candidates[0].url === 'https://x/g0.tif', 'a representative item supplies the href');
  const lines = rankPrompted.split('\n').filter((l) => /modis-11A2-061/.test(l));
  assert(lines.length === 1, `one prompt line per collection; got ${lines.length}`);
  assert(/LST_Day_1km, QC_Day/.test(lines[0]) && /30/.test(lines[0]), `assets and count: ${lines[0]}`);
  assert(!/MOD11A2\.A2019/.test(rankPrompted), 'granule ids are not shown to the model');
  const rows = overviewFor(r.candidates.map((c) => ({ ...c, ok: true })));
  assert(rows[0].id === 'modis-11A2-061' && rows[0].family === 'MODIS', JSON.stringify(rows[0]));
});

console.log('\na Planetary Computer asset is signed before it is probed\n');

await test('a Planetary Computer href is probed signed, another host as-is', async () => {
  const PC = 'https://modiseuwest.blob.core.windows.net/modis-draft/a.tif';
  const OTHER = 'https://data.example.org/b.tif';
  const seen = [];
  const cands = [{ ...CAND('pc', 1), url: PC, urls: [PC] }, { ...CAND('other', 2), url: OTHER, urls: [OTHER] }];
  const out = await probeCandidates(cands, {}, {
    signImpl: async (href) => ({ href: `${href}?sig=SECRET`, expiresAt: Date.now() + 1e6 }),
    probeImpl: async (c) => { seen.push(c.url); return { ok: true }; },
  });
  assert(seen[0] === `${PC}?sig=SECRET`, `signed: ${seen[0]}`);
  assert(seen[1] === OTHER, `as-is: ${seen[1]}`);
  assert(out.every((c) => !/sig=/.test(JSON.stringify(c))), 'the signed href is never kept on the candidate');
  assert(out[0].url === PC, 'the candidate keeps its unsigned url');
});

await test('a signing failure is that candidate\'s redacted reason, and the rest are still probed', async () => {
  const PC = 'https://modiseuwest.blob.core.windows.net/modis-draft/a.tif';
  const OTHER = 'https://data.example.org/b.tif';
  const cands = [{ ...CAND('pc', 1), url: PC, urls: [PC] }, { ...CAND('other', 2), url: OTHER, urls: [OTHER] }];
  const out = await probeCandidates(cands, {}, {
    signImpl: async (href) => { throw new Error(`could not sign ${href}?sig=SECRET&se=1`); },
    probeImpl: async () => ({ ok: true }),
  });
  assert(out[0].ok === false && /could not sign/.test(out[0].why), JSON.stringify(out[0]));
  assert(!/SECRET/.test(out[0].why), `redacted: ${out[0].why}`);
  assert(out[1].ok === true, 'the other candidate is unaffected');
  const failing = await probeCandidates([{ ...CAND('x', 1), url: OTHER, urls: [OTHER] }], {}, {
    probeImpl: async () => { throw new Error(`HTTP 409 on ${OTHER}?sig=SECRET`); } });
  assert(!/SECRET/.test(failing[0].why), `a probe failure is redacted too: ${failing[0].why}`);
});

console.log('\nthe search derives its own area and window\n');

const NO_GEOCODE = async () => { throw new Error('the geocoder must not be called'); };

await test('a CONUS question gets the CONUS box and the whole year', async () => {
  const got = await deriveSearchHints(
    'Mean daytime land surface temperature over the continental United States in 2023',
    { geocodeImpl: NO_GEOCODE });
  assert(!got.refusal, `no refusal; got ${got.refusal}`);
  assert(got.bbox[0] === -124.848974 && got.bbox[3] === 49.384358,
    `the CONUS box; got ${JSON.stringify(got.bbox)}`);
  assert(got.time.start === '2023-01-01' && got.time.end === '2023-12-31',
    `the 2023 window; got ${JSON.stringify(got.time)}`);
});

await test('a named place is geocoded and the month is kept', async () => {
  const asked = [];
  const got = await deriveSearchHints('land surface temperature over Texas in July 2023', {
    geocodeImpl: async (name) => { asked.push(name); return { bbox: [-106.6, 25.8, -93.5, 36.5], displayName: 'Texas' }; },
  });
  assert(asked.length === 1 && /texas/i.test(asked[0]), `the geocoder was asked for Texas; got ${asked}`);
  assert(JSON.stringify(got.bbox) === JSON.stringify([-106.6, 25.8, -93.5, 36.5]), 'the geocoded box');
  assert(got.time.start === '2023-07-01' && got.time.end === '2023-07-31',
    `July 2023; got ${JSON.stringify(got.time)}`);
});

await test('a question with no place refuses in words a person can act on', async () => {
  const got = await deriveSearchHints('land surface temperature in July 2023',
    { geocodeImpl: NO_GEOCODE });
  assert(!got.bbox && /Name a place and a time/.test(got.refusal), `got ${JSON.stringify(got)}`);
  assert(!/bbox must be/.test(got.refusal), 'internal validation text never reaches the person');
});

await test('a place the geocoder does not know, and a question with no time, refuse the same way', async () => {
  const unknown = await deriveSearchHints('land surface temperature over Atlantis in July 2023',
    { geocodeImpl: async () => null });
  assert(/Name a place and a time/.test(unknown.refusal), `got ${JSON.stringify(unknown)}`);
  const noTime = await deriveSearchHints('land surface temperature over the continental United States',
    { geocodeImpl: NO_GEOCODE });
  assert(/Name a place and a time/.test(noTime.refusal), `got ${JSON.stringify(noTime)}`);
});

await test('the page offers the search only for a non-empty question that was not an outage', () => {
  assert(offerSearch('land surface temperature over Texas, 2023', { ok: false }) === true, 'a refusal offers it');
  assert(offerSearch('', { ok: false }) === false, 'empty question: nothing to search');
  assert(offerSearch('   ', {}) === false, 'blank question: nothing to search');
  assert(offerSearch(undefined, {}) === false, 'missing question');
  assert(offerSearch('a question', { unavailable: true }) === false, 'an outage is retried, not searched');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
