// lib/places.mjs
//
// Place names, offline: 34,144 cities and 252 countries with real extents.
//
// Until now every place cost a Nominatim request at one per second, which is
// fine for one question and useless for a form that autocompletes -- and it
// meant the tool could not name a place without the network.
//
// What the extents are, precisely, because the difference is not small:
//
//   a city    Natural Earth's 10m urban areas: the contiguous BUILT-UP
//             footprint. For Paris that is the Ile-de-France conurbation,
//             102 x 77 km, not the commune's 18 x 10. For a question about
//             weather that is usually the better area -- a city's climate is
//             not confined to its administrative boundary -- but it is a
//             different thing from what the geocoder returns, and a caller is
//             told which it got rather than left to assume.
//   a country GeoNames shapes_all_low, 249 real outlines of 252 entries.
//
// Nothing here is estimated from population. A city with no measured footprint
// reports `bbox: null` and keeps its point, so a caller can fall back to the
// geocoder or refuse, rather than reading a box somebody invented. Measured
// against the geocoder, a population-derived radius would have been wrong by a
// factor of five in each direction between Paris and Houston -- and Houston is
// the smaller of the two by population.
//
// Rebuild with tools/build-places.mjs.

import './env.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const FILE = process.env.HYDROINQUIRE_PLACES || join(HERE, '..', 'data', 'places.json');

let db = null;

/** Loaded once, on first use: 1.9 MB of JSON is not worth parsing at import. */
function load() {
  if (db) return db;
  if (!existsSync(FILE)) {
    db = { cities: [], countries: [], byCity: new Map(), byCountry: new Map(), missing: true };
    return db;
  }
  const raw = JSON.parse(readFileSync(FILE, 'utf8'));

  const byCity = new Map();
  const tight = new Map();
  for (const c of raw.cities) {
    const k = norm(c[0]);
    /* Same name, several places: keep them all and let the caller pick. Sorted
       by population so the first is the one a person probably meant -- "Paris"
       is France's, not the one in Texas, unless a country is given. */
    if (!byCity.has(k)) byCity.set(k, []);
    byCity.get(k).push(c);

    /* A second index with the spaces taken out, because GeoNames writes
       "Hanoi" while a person writes "Ha Noi" -- and, stripped of its accents,
       "Hà Nội" is "ha noi". Same for "New York" against "Newyork". This is a
       fallback, consulted only when the spaced form misses, so it can never
       shadow a real name. */
    const t = k.replace(/\s+/g, '');
    if (!tight.has(t)) tight.set(t, []);
    tight.get(t).push(c);
  }
  const byPop = (a, b) => b[4] - a[4];
  for (const list of byCity.values()) list.sort(byPop);
  for (const list of tight.values()) list.sort(byPop);

  const byCountry = new Map();
  for (const c of raw.countries) {
    byCountry.set(norm(c[0]), c);
    byCountry.set(norm(c[1]), c);
  }

  db = { ...raw, byCity, tight, byCountry };
  return db;
}

const norm = (s) => String(s ?? '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')   /* Hanoi === Hà Nội */
  .toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

const city = (c) => ({
  name: c[0], lat: c[1], lon: c[2], country: c[3], population: c[4],
  bbox: c[5],
  /* What the box IS, so nobody has to guess and nothing is silently swapped:
     an urban footprint, or no area at all. */
  extent: c[5] ? 'urban-footprint' : 'point',
  source: 'natural-earth-urban-areas',
});

const country = (c) => ({
  code: c[0], name: c[1], bbox: c[2],
  extent: c[2] ? 'country-outline' : 'none',
  source: 'geonames-shapes',
});

/**
 * Cities matching a name, most populous first.
 *
 * @param opts.country  restrict to a two-letter code, for the Paris problem
 * @returns [] when nothing matches -- the caller falls back to the geocoder
 */
export function findCities(name, opts = {}) {
  const q = norm(name);
  const d = load();
  const hits = d.byCity.get(q) ?? d.tight.get(q.replace(/\s+/g, '')) ?? [];
  const cc = opts.country ? String(opts.country).toUpperCase() : null;
  return hits.filter((c) => !cc || c[3] === cc).map(city);
}

/** The most populous match, or null. */
export function findCity(name, opts = {}) {
  return findCities(name, opts)[0] ?? null;
}

/** A country by ISO code or name, or null. */
export function findCountry(nameOrCode) {
  const c = load().byCountry.get(norm(nameOrCode));
  return c ? country(c) : null;
}

/**
 * The smallest box containing all of them.
 *
 * This is what makes a regional question answerable without asking a model for
 * coordinates: the model says South East Asia is Indonesia, Thailand, Vietnam
 * and the rest, and the boxes come from here. A model naming countries is doing
 * something it is good at; a model naming coordinates is the thing this project
 * has a geocoder to avoid.
 *
 * @returns [minLon, minLat, maxLon, maxLat], or null when nothing had a box
 */
export function unionBbox(boxes) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  let any = false;
  for (const b of boxes) {
    if (!b) continue;
    any = true;
    if (b[0] < w) w = b[0];
    if (b[1] < s) s = b[1];
    if (b[2] > e) e = b[2];
    if (b[3] > n) n = b[3];
  }
  return any ? [w, s, e, n] : null;
}

/**
 * Resolve a list of place names to one box, reporting what was and was not
 * found.
 *
 * Countries first, then cities: "Georgia" is a country and a US state, and for
 * a regional question the country is the reading that makes sense. A name that
 * resolves to neither is returned in `missing` rather than quietly dropped --
 * a union over four of six countries is not the region that was asked for.
 *
 * @returns { bbox, found: [{ name, kind, bbox }], missing: [name] }
 */
export function resolvePlaces(names) {
  const found = [], missing = [];
  for (const name of names) {
    const c = findCountry(name);
    if (c && c.bbox) { found.push({ name: c.name, kind: 'country', bbox: c.bbox }); continue; }
    const t = findCity(name);
    if (t && t.bbox) { found.push({ name: t.name, kind: 'city', bbox: t.bbox }); continue; }
    missing.push(name);
  }
  return { bbox: unionBbox(found.map((f) => f.bbox)), found, missing };
}

/** Names beginning with a prefix, most populous first -- for a picker. */
export function suggest(prefix, limit = 10) {
  const q = norm(prefix);
  if (!q) return [];
  const out = [];
  for (const [k, list] of load().byCity)
    if (k.startsWith(q)) out.push(list[0]);
  return out.sort((a, b) => b[4] - a[4]).slice(0, limit).map(city);
}
