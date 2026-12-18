#!/usr/bin/env node
// tools/test-geocode.mjs - place name to bounding box.
//
// The cache and the parsing are tested with an injected fetch, so they run
// offline and do not spend anyone's rate limit. The two live tests are marked
// and skip when offline.

import '../lib/env.mjs';
import strictAssert from 'node:assert/strict';
import { geocode, geocodeDetailed, clearGeocodeCache } from '../lib/geocode.mjs';
import { checkBbox } from '../lib/planner.mjs';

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
const online = process.env.HYDROINQUIRE_OFFLINE !== '1';
const needNet = () => { if (!online) { const e = new Error('offline'); e.skip = true; throw e; } };

/* Nominatim reports [minLat, maxLat, minLon, maxLon]; the project uses
   [minLon, minLat, maxLon, maxLat]. Getting that backwards puts Vietnam in the
   Indian Ocean, so it is worth a test of its own. */
const fakeHit = (bb, extra = {}) => async () => ({
  ok: true, json: async () => [{ boundingbox: bb.map(String), display_name: 'X', type: 'administrative', ...extra }],
});

console.log('geocoder tests\n');

console.log('[parsing]');
await test('city address carries county and state', async () => {
  clearGeocodeCache();
  const hit = await geocode('Phoenix', { waitImpl: async () => {}, fetchImpl: fakeHit([33, 34, -113, -111],
    { address: { county: 'Maricopa County', state: 'Arizona', country_code: 'us' } }) });
  assert(hit.address.county === 'Maricopa County' && hit.address.state === 'Arizona');
});

await test('city centre uses numeric longitude and latitude', async () => {
  clearGeocodeCache();
  const hit = await geocode('Phoenix', { waitImpl: async () => {}, fetchImpl: fakeHit([33, 34, -113, -111],
    { lat: '33.45', lon: '-112.07' }) });
  strictAssert.deepEqual(hit.center, [-112.07, 33.45]);
});

await test('429 then hit retries once and returns the hit', async () => {
  clearGeocodeCache();
  let calls = 0;
  const r = await geocodeDetailed('Retrytown', { waitImpl: async () => {}, fetchImpl: async () =>
    ++calls === 1 ? { ok: false, status: 429 } : fakeHit([1, 2, 3, 4])() });
  assert(calls === 2 && r.hit?.bbox[0] === 3 && !r.unreachable, JSON.stringify(r));
});

await test('two 429s are unreachable and never cached', async () => {
  clearGeocodeCache();
  let calls = 0;
  const opts = { waitImpl: async () => {}, fetchImpl: async () => { calls++; return { ok: false, status: 429 }; } };
  const first = await geocodeDetailed('Busyplace', opts);
  await geocodeDetailed('Busyplace', opts);
  assert(first.hit === null && first.unreachable && calls === 4, JSON.stringify({ first, calls }));
});

await test('a 200 empty list is cached without a retry', async () => {
  clearGeocodeCache();
  let calls = 0;
  const opts = { waitImpl: async () => {}, fetchImpl: async () => { calls++; return { ok: true, json: async () => [] }; } };
  const first = await geocodeDetailed('Emptyplace', opts);
  const second = await geocodeDetailed('Emptyplace', opts);
  assert(!first.unreachable && first.hit === null && !second.unreachable && calls === 1, JSON.stringify({ first, calls }));
});

await test('a malformed hit is not cached as not found', async () => {
  clearGeocodeCache();
  let calls = 0;
  const opts = { waitImpl: async () => {}, fetchImpl: async () =>
    ++calls === 1 ? fakeHit(['a', 'b', 'c', 'd'])() : fakeHit([1, 2, 3, 4])() };
  await geocodeDetailed('Malformedplace', opts);
  const second = await geocodeDetailed('Malformedplace', opts);
  assert(calls === 2 && second.hit?.bbox[0] === 3, JSON.stringify({ calls, second }));
});

await test('a malformed response body is not cached as an empty match', async () => {
  clearGeocodeCache();
  let calls = 0;
  const opts = { waitImpl: async () => {}, fetchImpl: async () =>
    ++calls === 1 ? { ok: true, json: async () => ({ error: 'bad payload' }) } : fakeHit([1, 2, 3, 4])() };
  await geocodeDetailed('Malformedbodyplace', opts);
  const second = await geocodeDetailed('Malformedbodyplace', opts);
  assert(calls === 2 && second.hit?.bbox[0] === 3, JSON.stringify({ calls, second }));
});

await test('a thrown request is retried once', async () => {
  clearGeocodeCache();
  let calls = 0;
  const r = await geocodeDetailed('Throwtown', { waitImpl: async () => {}, fetchImpl: async () => {
    if (++calls === 1) throw new Error('ENETDOWN');
    return fakeHit([1, 2, 3, 4])();
  } });
  assert(calls === 2 && r.hit?.bbox[0] === 3 && !r.unreachable, JSON.stringify(r));
});

await test('the axis order is converted, not passed through', async () => {
  clearGeocodeCache();
  const r = await geocode('somewhere', { fetchImpl: fakeHit([7.69, 23.39, 102.14, 114.86]) });
  assert(JSON.stringify(r.bbox) === JSON.stringify([102.14, 7.69, 114.86, 23.39]),
    `got ${JSON.stringify(r.bbox)}`);
});

await test('an empty result is null, not a guess', async () => {
  clearGeocodeCache();
  const r = await geocode('nowhere', { fetchImpl: async () => ({ ok: true, json: async () => [] }) });
  assert(r === null, `got ${JSON.stringify(r)}`);
});

await test('a non-numeric bbox is refused rather than passed on as NaN', async () => {
  clearGeocodeCache();
  const r = await geocode('bad', { fetchImpl: fakeHit(['a', 'b', 'c', 'd']) });
  assert(r === null, `got ${JSON.stringify(r)}`);
});

await test('a network failure returns null so the caller can fall back', async () => {
  clearGeocodeCache();
  const r = await geocode('x', { fetchImpl: async () => { throw new Error('ENETDOWN'); } });
  assert(r === null, 'must not throw');
});

await test('the same place is not looked up twice', async () => {
  clearGeocodeCache();
  let calls = 0;
  const f = async (...a) => { calls++; return fakeHit([1, 2, 3, 4])(...a); };
  await geocode('Vietnam', { fetchImpl: f });
  await geocode('vietnam', { fetchImpl: f });
  await geocode('  VIETNAM  ', { fetchImpl: f });
  assert(calls === 1, `${calls} requests for one place`);
});

await test('Phoenix selects the most important result and caches it', async () => {
  clearGeocodeCache();
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    assert(/[?&]limit=5\b/.test(url), `asked for only one candidate: ${url}`);
    return { ok: true, json: async () => [
      { boundingbox: ['40', '41', '-90', '-89'], display_name: 'Phoenix, Illinois', importance: 0.50 },
      { boundingbox: ['33', '34', '-113', '-111'], display_name: 'Phoenix, Arizona', importance: 0.69 },
    ] };
  };
  const first = await geocode('Phoenix', { fetchImpl });
  const second = await geocode(' phoenix ', { fetchImpl });
  assert(first.displayName === 'Phoenix, Arizona', first.displayName);
  assert(JSON.stringify(first.bbox) === JSON.stringify([-113, 33, -111, 34]));
  assert(second === first && calls === 1, `cache made ${calls} requests`);
});

for (const place of ['Alps', 'the Alps']) {
  await test(`${place} selects the Alps region over a more important French state`, async () => {
    clearGeocodeCache();
    const r = await geocode(place, { fetchImpl: async () => ({ ok: true, json: async () => [
      { boundingbox: ['43.41', '48.41', '5.05', '16.61'],
        display_name: 'Alps, Italia', class: 'boundary', type: 'region', importance: 0.50 },
      { boundingbox: ['44', '46', '3', '7'],
        display_name: 'Auvergne-Rhône-Alpes, France métropolitaine, France',
        class: 'boundary', type: 'administrative', importance: 0.75 },
    ] }) });
    assert(r.displayName === 'Alps, Italia', r.displayName);
  });
}

/* Nominatim's own ordering for "London", 2026-11-08. The exact-name rule kept
   only the third, so every "London" question read London, Ontario. */
await test('London selects Greater London over London, Ontario', async () => {
  clearGeocodeCache();
  const r = await geocode('London', { fetchImpl: async () => ({ ok: true, json: async () => [
    { boundingbox: ['51.2867601', '51.6918741', '-0.5103751', '0.3340155'],
      display_name: 'Greater London, England, United Kingdom', importance: 0.892 },
    { boundingbox: ['51.5068696', '51.5233122', '-0.1138295', '-0.0718840'],
      display_name: 'City of London, Greater London, England, United Kingdom', importance: 0.662 },
    { boundingbox: ['42.8245667', '43.0730461', '-81.3906556', '-81.1070784'],
      display_name: 'London, Southwestern Ontario, Ontario, Canada', importance: 0.611 },
  ] }) });
  assert(r.displayName === 'Greater London, England, United Kingdom', r.displayName);
});

/* The prefix allowance is for administrative words only: "York" is not "New York". */
await test('York stays York when New York outranks it', async () => {
  clearGeocodeCache();
  const r = await geocode('York', { fetchImpl: async () => ({ ok: true, json: async () => [
    { boundingbox: ['40', '41', '-75', '-73'], display_name: 'New York, United States', importance: 0.90 },
    { boundingbox: ['53', '54', '-2', '-1'],
      display_name: 'York, York and North Yorkshire, England, United Kingdom', importance: 0.658 },
  ] }) });
  assert(r.displayName.startsWith('York, York and North Yorkshire'), r.displayName);
});

await test('candidate names match without accents', async () => {
  clearGeocodeCache();
  const r = await geocode('Ecrins', { fetchImpl: async () => ({ ok: true, json: async () => [
    { boundingbox: ['44', '45', '6', '7'], display_name: 'Écrins, France', importance: 0.40 },
    { boundingbox: ['43', '46', '5', '8'], display_name: 'Hautes-Alpes, France', importance: 0.75 },
  ] }) });
  assert(r.displayName === 'Écrins, France', r.displayName);
});

await test('without an exact candidate name, highest importance still wins', async () => {
  clearGeocodeCache();
  const r = await geocode('mountain range', { fetchImpl: async () => ({ ok: true, json: async () => [
    { boundingbox: ['43', '48', '5', '16'], display_name: 'Alps, Italia', importance: 0.50 },
    { boundingbox: ['44', '46', '3', '7'], display_name: 'Auvergne-Rhône-Alpes, France', importance: 0.75 },
  ] }) });
  assert(r.displayName === 'Auvergne-Rhône-Alpes, France', r.displayName);
});

await test('missing importance keeps the first geocoder result', async () => {
  clearGeocodeCache();
  const r = await geocode('unranked place', { fetchImpl: async () => ({
    ok: true, json: async () => [
      { boundingbox: ['1', '2', '3', '4'], display_name: 'First' },
      { boundingbox: ['5', '6', '7', '8'], display_name: 'Second' },
    ],
  }) });
  assert(r.displayName === 'First', r.displayName);
});

console.log('\n[the hard cases are caught by checkBbox, not by luck]');

await test('an antimeridian country is refused after geocoding', async () => {
  clearGeocodeCache();
  const r = await geocode('Russia', { fetchImpl: fakeHit([41.2, 82.1, -180, 180]) });
  const c = checkBbox(r.bbox);
  assert(!c.ok, 'must be refused');
  assert(/antimeridian/i.test(c.why), c.why);
});

await test('a fictional place geocodes to a point and is refused', async () => {
  clearGeocodeCache();
  /* Nominatim answers "Wakanda" with a zero-area point in Bangkok rather than
     with nothing, so the emptiness check is what stops it. */
  const r = await geocode('Wakanda', { fetchImpl: fakeHit([13.75, 13.75, 100.5, 100.5]) });
  const c = checkBbox(r.bbox);
  assert(!c.ok, 'a point is not an area');
});

console.log('\n[live]');

await test('Vietnam resolves to somewhere in south-east Asia', async () => {
  needNet();
  clearGeocodeCache();
  const r = await geocode('Vietnam');
  assert(r, 'must resolve');
  const [minLon, minLat, maxLon, maxLat] = r.bbox;
  assert(minLon > 100 && maxLon < 120, `longitude ${minLon}..${maxLon} is not south-east Asia`);
  assert(minLat > 5 && maxLat < 25, `latitude ${minLat}..${maxLat} is not south-east Asia`);
  assert(checkBbox(r.bbox).ok, 'and must pass the bbox checks');
});

await test('Louisiana agrees with the hand-drawn outline', async () => {
  needNet();
  clearGeocodeCache();
  const { findRegion, regionBbox, REGIONS } = await import('../lib/gazetteer.mjs');
  if (REGIONS.length === 0) { const e = new Error('outlines disabled'); e.skip = true; throw e; }
  const drawn = regionBbox(findRegion('louisiana'));
  const got = (await geocode('Louisiana')).bbox;
  for (let i = 0; i < 4; i++)
    assert(Math.abs(got[i] - drawn[i]) < 1.0,
      `axis ${i}: geocoder ${got[i]} vs outline ${drawn[i]}`);
});

console.log('\n[outlines, not just rectangles]');

/* Iowa's rectangle reaches into Illinois and Missouri, which are wetter: a
   1 km analysis over the box read 753 mm for 2023 against the state's official
   681, and the box's own gradient runs from 708 mm in the interior to 860 in
   the south-east corner. The outline is the fix, and Nominatim will supply one
   for the asking. */
const square = [[[-96, 40], [-90, 40], [-90, 43], [-96, 43], [-96, 40]]];

await test('a polygon outline is carried back, not discarded', async () => {
  clearGeocodeCache();
  const r = await geocode('iowa', {
    fetchImpl: fakeHit([40, 43, -96, -90], { geojson: { type: 'Polygon', coordinates: square } }),
  });
  assert(r.geometry, 'the outline must survive the lookup');
  assert(r.geometry.type === 'Polygon', r.geometry.type);
  assert(r.source === 'geocoder-outline',
    `an outline is a stronger claim than a rectangle: ${r.source}`);
});

await test('a multipolygon is carried back too', async () => {
  clearGeocodeCache();
  const r = await geocode('somewhere', {
    fetchImpl: fakeHit([40, 43, -96, -90],
      { geojson: { type: 'MultiPolygon', coordinates: [square, square] } }),
  });
  assert(r.geometry && r.geometry.type === 'MultiPolygon', JSON.stringify(r.geometry));
});

await test('a point or a line is not an outline', async () => {
  for (const geojson of [
    { type: 'Point', coordinates: [-93, 42] },
    { type: 'LineString', coordinates: [[-96, 40], [-90, 43]] },
  ]) {
    clearGeocodeCache();
    const r = await geocode('somewhere', { fetchImpl: fakeHit([40, 43, -96, -90], { geojson }) });
    assert(!r.geometry, `${geojson.type} must not be used as a mask`);
    assert(r.source === 'geocoder', r.source);
    assert(r.bbox.length === 4, 'the rectangle still answers');
  }
});

await test('no outline at all still answers with the rectangle', async () => {
  clearGeocodeCache();
  const r = await geocode('somewhere', { fetchImpl: fakeHit([40, 43, -96, -90]) });
  assert(!r.geometry, 'nothing to mask with');
  assert(r.source === 'geocoder', r.source);
  assert(JSON.stringify(r.bbox) === JSON.stringify([-96, 40, -90, 43]), JSON.stringify(r.bbox));
});

await test('the outline is asked for in the request', async () => {
  clearGeocodeCache();
  let asked = '';
  await geocode('iowa', {
    fetchImpl: async (url) => {
      asked = String(url);
      return { ok: true, json: async () => [] };
    },
  });
  assert(/polygon_geojson=1/.test(asked), `must request the outline: ${asked}`);
  assert(/addressdetails=1/.test(asked), `must request county and state: ${asked}`);
  assert(/polygon_threshold=/.test(asked),
    `and a simplification tolerance, or a state boundary is tens of thousands of points: ${asked}`);
});

await test('the place name is asked for in English', async () => {
  clearGeocodeCache();
  /* Without it Nominatim answers in the local script: Kathmandu came back as
     "काठमाडौँ महानगरपालिका, ..." and Dhaka as "ঢাকা, ...", the right area
     under a name an English reader of the answer cannot read. */
  let asked = '';
  await geocode('kathmandu', {
    fetchImpl: async (url) => {
      asked = String(url);
      return { ok: true, json: async () => [] };
    },
  });
  assert(/[?&]accept-language=en\b/.test(asked), `must ask for English names: ${asked}`);
});

await test('live: Kathmandu comes back with an English name', async () => {
  needNet();
  clearGeocodeCache();
  const r = await geocode('Kathmandu');
  if (!r) { const e = new Error('geocoder unreachable'); e.skip = true; throw e; }
  assert(/Kathmandu/.test(r.displayName), r.displayName);
});

await test('an outline too detailed to mask cheaply falls back to the rectangle', async () => {
  clearGeocodeCache();
  /* A ring is walked once per grid cell, so a huge one turns a fast answer
     into a slow one. Better a labelled rectangle than a minute of masking. */
  const huge = [Array.from({ length: 60000 }, (_, i) => [-96 + (i % 100) * 0.01, 40 + (i % 30) * 0.01])];
  huge[0].push(huge[0][0]);
  const r = await geocode('somewhere', {
    fetchImpl: fakeHit([40, 43, -96, -90], { geojson: { type: 'Polygon', coordinates: huge } }),
  });
  assert(!r.geometry, 'an unusable outline must not be kept');
  assert(r.source === 'geocoder', r.source);
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
/* Set the code and let the loop drain rather than calling process.exit().
   The live checks above reach Nominatim over fetch, and undici holds the
   connection open for reuse; tearing that socket down mid-exit trips a libuv
   assertion on Windows -- "!(handle->flags & UV_HANDLE_CLOSING)" -- which
   surfaced as an exit code of 127 after every test had already passed, and
   took the rest of the `npm test` chain with it. */
process.exitCode = failed ? 1 : 0;
