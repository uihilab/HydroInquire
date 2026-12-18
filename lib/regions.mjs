// lib/regions.mjs
//
// "South East Asia" becomes a box, without anyone inventing a coordinate.
//
// This is the only place the Scientist mode asks a model anything, and the
// question is deliberately the one a model is good at: which countries make up
// a region. The coordinates then come from data/places.json -- 249 real
// country outlines -- so the model's answer is a list of names that either
// resolve or do not.
//
// Why the split matters: asked for Vietnam's bounding box directly, a small
// model answers [-115.4, 9.2, -109.7, 16.6], the Pacific off Mexico, 219
// degrees wrong, and it answers that the same way every time. lib/geocode.mjs
// exists because of it. A country NAME is a different kind of question; a
// coordinate is never asked for here and there is nowhere for one to go.
//
// The model is qwen3.6:27b, the same one extra-hard effort uses. It costs
// 35-45 seconds when the lab service is free and has been queueing past two
// minutes when it is not, so every path through here degrades to "type the
// countries yourself" rather than to a spinner.

import { infer, STRONG_MODEL } from './infer.mjs';
import { findCountry, findCity, resolvePlaces } from './places.mjs';

const SCHEMA = {
  type: 'object',
  properties: {
    countries: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 60 },
  },
  required: ['countries'],
  additionalProperties: false,
};

const HINT = 'Type a city or country, a box as minLon, minLat, maxLon, maxLat, ' +
  'or list the countries separated by commas.';

/** Four numbers, or null. Coordinates here are typed by the person, never the model. */
function typedBox(name) {
  const parts = String(name).trim().split(/[\s,]+/);
  if (parts.length !== 4 || !parts.every((p) => /^[-+]?(\d+\.?\d*|\.\d+)$/.test(p))) return null;
  return parts.map(Number);
}

const prompt = (name) => `Name the countries that make up this region.

Region: "${name}"

Rules:
  - Answer with country names in English, as a country would be listed in an
    atlas: "Vietnam", not "Socialist Republic of Vietnam" and not "VN".
  - Only sovereign countries. No provinces, states, cities or seas.
  - No coordinates of any kind. They are not wanted and will be discarded.
  - If the name is not a region, answer with the single country it is, or an
    empty list if it is neither.

JSON:`;

/**
 * The countries a region is made of.
 *
 * @param opts.inferImpl  the model call, injectable so the suite does not need
 *                        a lab service and does not wait forty seconds.
 * @returns { ok, countries } or { ok: false, error, hint }
 */
export async function countriesIn(name, opts = {}) {
  const ask = opts.inferImpl ?? infer;
  let draft;
  try {
    draft = await ask(prompt(name), {
      model: opts.model ?? STRONG_MODEL,
      schema: SCHEMA,
      timeoutMs: opts.timeoutMs ?? 120_000,
      bareArrayKey: 'countries',
    });
  } catch (e) {
    /* An empty list fails the schema's minItems but is a real answer: the
       model says it is not a region. */
    if (Array.isArray(e.draft?.countries) && e.draft.countries.length === 0) draft = e.draft;
  }
  if (!draft) {
    return {
      ok: false,
      /* e.message is parser or service wording; none of it belongs on the page. */
      error: `Couldn't get a country list for "${name}" from the model.`,
      hint: HINT,
    };
  }

  const countries = (draft.countries ?? []).filter((c) => typeof c === 'string' && c.trim());
  if (countries.length === 0)
    return {
      ok: false,
      error: `"${name}" isn't a region I can split into countries.`,
      hint: HINT,
    };
  return { ok: true, countries };
}

/**
 * A region name to one bounding box.
 *
 * Checks the file first: "Vietnam" is a country, and spending forty seconds of
 * a 27B model on a name already held would be silly. Only an unrecognised name
 * is worth asking about.
 *
 * @returns { ok, bbox, found, missing, extent, source } or { ok: false, error, hint }
 */
export async function regionBbox(name, opts = {}) {
  const box = typedBox(name);
  if (box) {
    const [w, s, e, n] = box;
    const why = [w, e].some((v) => v < -180 || v > 180) ? 'Longitudes must be between -180 and 180.'
      : [s, n].some((v) => v < -90 || v > 90) ? 'Latitudes must be between -90 and 90.'
      : w >= e ? 'The west edge must be smaller than the east edge.'
      : s >= n ? 'The south edge must be smaller than the north edge.' : null;
    if (why)
      return { ok: false, error: `That box doesn't work. ${why}`,
        hint: 'Give it as minLon, minLat, maxLon, maxLat.' };
    return { ok: true, bbox: box, found: [], missing: [], extent: 'typed-box', source: 'typed' };
  }

  const known = findCountry(name);
  if (known && known.bbox)
    return {
      ok: true, bbox: known.bbox,
      found: [{ name: known.name, kind: 'country', bbox: known.bbox }],
      missing: [], extent: 'country-outline', source: 'file',
    };
  const city = findCity(name);
  if (city && city.bbox)
    return {
      ok: true, bbox: city.bbox,
      found: [{ name: city.name, kind: 'city', bbox: city.bbox }],
      missing: [], extent: city.extent ?? 'city-outline', source: 'file',
    };

  const named = await countriesIn(name, opts);
  if (!named.ok) return named;

  const r = resolvePlaces(named.countries);
  if (!r.bbox)
    return {
      ok: false,
      error: `none of the countries named for "${name}" are ones I hold: ` +
        `${r.missing.join(', ')}.`,
      hint: 'Type the countries yourself, separated by commas.',
    };

  return {
    ok: true,
    bbox: r.bbox,
    found: r.found,
    /* Reported rather than swallowed: a box over eight of ten countries is a
       different region from the one that was asked for, and only the person
       asking can decide whether that matters. */
    missing: r.missing,
    countries: named.countries,
    extent: 'country-outline',
    /* Said explicitly on the card: the model chose the members, the file
       measured them. */
    source: 'model-named, file-measured',
  };
}
