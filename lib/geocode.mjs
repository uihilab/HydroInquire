// lib/geocode.mjs
//
// A place name becomes a bounding box.
//
// Not from the model. Asked where Vietnam is, qwen2.5:3b answers
// [-115.4, 9.2, -109.7, 16.6] -- the Pacific off Mexico, 219 degrees wrong,
// and it answers it the same way every time. A 3B model recognises a place
// name reliably and recalls coordinates not at all, so the name is its job and
// the coordinates are this file's.
//
// Nominatim is OpenStreetMap's geocoder: structured JSON, no key, and it knows
// cities, provinces and lakes rather than only countries. Its policy is one
// request a second with a real User-Agent, and it asks heavy users to self-host
// -- so results are cached and the rate limit is enforced here rather than
// hoped for.

import './env.mjs';

const ENDPOINT = process.env.HYDROINQUIRE_GEOCODER
  || 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = process.env.HYDROINQUIRE_USER_AGENT
  || 'HydroInquire/0.1 (climate query prototype)';
const MIN_INTERVAL_MS = Number(process.env.HYDROINQUIRE_GEOCODE_INTERVAL_MS) || 1100;
/* Simplification tolerance in degrees. About 1 km, which is the finest grid
   here, so the outline is as detailed as anything can use and no more. */
const POLYGON_THRESHOLD = process.env.HYDROINQUIRE_POLYGON_THRESHOLD || '0.01';
/* A ring is walked once per grid cell, so an enormous one turns a fast answer
   into a slow one. Past this, the rectangle is the better trade -- and it is
   labelled as a rectangle, which an unusably slow outline never gets to be. */
const MAX_RING_POINTS = Number(process.env.HYDROINQUIRE_MAX_RING_POINTS) || 20000;
const TIMEOUT_MS = Number(process.env.HYDROINQUIRE_GEOCODE_TIMEOUT_MS) || 6000;

/* Same question twice must not cost two requests: place names repeat far more
   often than they vary, and the rate limit is per second. */
const cache = new Map();
let lastCall = 0;

const norm = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').trim();
/* "Greater London" and "City of London" are London: without the administrative
   prefix the exact-name rule kept only London, Ontario (2026-11-08). Only these
   words: "New York" must not become a match for "York". */
const ownName = (s) => norm(s).normalize('NFD').replace(/\p{M}/gu, '')
  .replace(/^the /, '').replace(/^(?:greater|city of) /, '');

async function rateLimit(waitImpl = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const wait = MIN_INTERVAL_MS - (Date.now() - lastCall);
  if (wait > 0) await waitImpl(wait);
  lastCall = Date.now();
}

/**
 * @returns { bbox, displayName, type, source } or null when nothing matched.
 *          `bbox` is [minLon, minLat, maxLon, maxLat], the order the rest of
 *          the project uses -- Nominatim reports [minLat, maxLat, minLon, maxLon].
 */
export async function geocode(place, opts = {}) {
  return (await geocodeDetailed(place, opts)).hit;
}

export async function geocodeDetailed(place, { fetchImpl = globalThis.fetch, signal,
  waitImpl } = {}) {
  const key = norm(place);
  if (!key) return { hit: null, unreachable: false, reason: null };
  if (cache.has(key)) return { hit: cache.get(key), unreachable: false, reason: null };

  /* Ask for the outline as well as the box. A rectangle around Iowa reaches
     into Illinois and Missouri, which are wetter: over 2023 the box read
     753 mm against the state's official 681, and the box's own gradient runs
     from 708 mm in the interior to 860 in the south-east corner. The mask
     already exists for the hand-drawn regions (see lib/reduce.mjs's
     polygonMask); this gives it something to work with everywhere else. */
  /* English names: the name is shown in the answer, and without this Nominatim
     answers in the local script ("काठमाडौँ महानगरपालिका, ..." for Kathmandu). */
  const url = `${ENDPOINT}?q=${encodeURIComponent(place)}&format=json&limit=5` +
    `&polygon_geojson=1&polygon_threshold=${POLYGON_THRESHOLD}&addressdetails=1&accept-language=en`;
  let hit = null;
  let emptyMatch = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    await rateLimit(waitImpl);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, {
        headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
        signal: signal ?? ac.signal,
      });
      if (!res.ok) {
        if (attempt === 1) return { hit: null, unreachable: true, reason: `HTTP ${res.status ?? 'error'}` };
        continue;
      }
      const body = await res.json();
      emptyMatch = Array.isArray(body) && body.length === 0;
      if (Array.isArray(body) && body.length) {
        /* A similarly named state can outrank the place itself by importance. */
        const matches = body.filter((candidate) =>
          ownName(String(candidate.display_name ?? '').split(',')[0]) === ownName(place));
        const candidates = matches.length ? matches : body;
        hit = candidates[0];
        for (const candidate of candidates.slice(1))
          if (Number.isFinite(candidate.importance) &&
              candidate.importance > (Number.isFinite(hit.importance) ? hit.importance : -Infinity))
            hit = candidate;
      }
      break;
    } catch (error) {
      if (attempt === 1) return { hit: null, unreachable: true, reason: error?.message ?? String(error) };
    } finally { clearTimeout(timer); }
  }

  if (!hit) {
    if (emptyMatch) cache.set(key, null);
    return { hit: null, unreachable: false, reason: null };
  }
  if (!Array.isArray(hit.boundingbox)) return { hit: null, unreachable: false, reason: null };

  const [minLat, maxLat, minLon, maxLon] = hit.boundingbox.map(Number);
  if (![minLat, maxLat, minLon, maxLon].every(Number.isFinite)) {
    return { hit: null, unreachable: false, reason: null };
  }

  const geometry = usableOutline(hit.geojson);
  const center = [Number(hit.lon), Number(hit.lat)];
  const out = {
    bbox: [minLon, minLat, maxLon, maxLat],
    ...(hit.lon != null && hit.lat != null && center.every(Number.isFinite) ? { center } : {}),
    ...(geometry ? { geometry } : {}),
    displayName: hit.display_name ?? place,
    type: hit.type ?? null,
    address: { county: hit.address?.county ?? null, state: hit.address?.state ?? null,
      country_code: hit.address?.country_code ?? null },
    /* Two different strengths of claim, and the card says which: an outline
       masks to the place, a rectangle masks to a box around it. */
    source: geometry ? 'geocoder-outline' : 'geocoder',
  };
  cache.set(key, out);
  return { hit: out, unreachable: false, reason: null };
}

export async function reverseGeocode(lon, lat, { fetchImpl = globalThis.fetch, waitImpl } = {}) {
  await rateLimit(waitImpl);
  const url = `${ENDPOINT.replace(/\/search(?:\?.*)?$/, '/reverse')}?lat=${lat}&lon=${lon}&format=json&addressdetails=1&accept-language=en`;
  const response = await fetchImpl(url, { headers: { 'user-agent': USER_AGENT, accept: 'application/json' } });
  if (!response.ok) throw new Error(`Reverse geocode HTTP ${response.status}`);
  const address = (await response.json()).address ?? {};
  return { county: address.county ?? null, state: address.state ?? null,
    country_code: address.country_code ?? null };
}

/**
 * A GeoJSON outline the mask can actually use, or null.
 *
 * Only areas: Nominatim answers with a Point for a village and a LineString
 * for a river, and neither describes a region to average over. Rings are
 * counted because the mask walks one per grid cell, so an outline past the
 * ceiling is dropped in favour of the rectangle rather than made everyone's
 * problem.
 */
function usableOutline(geojson) {
  if (!geojson || (geojson.type !== 'Polygon' && geojson.type !== 'MultiPolygon'))
    return null;
  const polys = geojson.type === 'MultiPolygon' ? geojson.coordinates : [geojson.coordinates];
  let points = 0;
  for (const rings of polys) {
    if (!Array.isArray(rings) || !Array.isArray(rings[0])) return null;
    for (const ring of rings) points += ring.length;
  }
  if (points === 0 || points > MAX_RING_POINTS) return null;
  return geojson;
}

/** Test seam: forget everything looked up so far. */
export function clearGeocodeCache() { cache.clear(); }
