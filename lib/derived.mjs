// lib/derived.mjs
//
// A variable that is computed from others, rather than stored.
//
// Wind speed is the case that forced this: asked for the 96th percentile of
// wind speed, the app answered with UGRD -- the east-west component, which is
// signed, so its p96 is not the p96 of its own magnitude let alone the wind's.
// Reproduced live on 2026-10-04, and the reviewer passed it, because
// lib/critic.mjs compares the statistic and the scope and never the quantity.
//
// Why this cannot be fixed after the reduction:
//
//   sqrt( p96(U)^2 + p96(V)^2 )  !=  p96( sqrt(U^2 + V^2) )
//
// The magnitude has to be formed per reading, before the fold. The same holds
// for a mean: the mean of magnitudes is not the magnitude of means.
//
// Names here are GRIB short names, never store spellings. Each component's
// actual array name comes from variableIn(family, v) in source-templates.mjs,
// the mechanism that already turns APCP into AORC's APCP_surface -- so a store
// that renames its arrays needs no edit in this file.

import { rawMissingValues } from './missing-values.mjs';

/** Variables computed from others. The id is what the query and the UI carry. */
export const DERIVED = {
  WIND: {
    kind: 'magnitude',
    /* Order is fixed and tested. A cached read keyed on the variable must not
       be able to swap the components between runs. */
    recipes: [{ from: ['UGRD', 'VGRD'], compute: (out, inputs) =>
      magnitudeInto(out, inputs[0], inputs[1]) }],
    units: 'm s-1',
    title: 'wind speed',
  },
  RH: { title: 'relative humidity', units: '%', recipes: [
    { from: ['TMP', 'DPT'], compute: (out, a) => {
      for (let i = 0; i < out.length; i++)
        out[i] = relativeHumidity(a[0][i], saturationVapourPressure(a[1][i]));
    } },
    { from: ['TMP', 'SPFH', 'PRES'], compute: (out, a) => {
      for (let i = 0; i < out.length; i++)
        out[i] = relativeHumidity(a[0][i], vapourPressureFromSpfh(a[1][i], a[2][i]));
    } },
  ] },
  DPT: { title: 'dew point', units: 'K', recipes: [
    { from: ['SPFH', 'PRES'], compute: (out, a) => {
      for (let i = 0; i < out.length; i++)
        out[i] = dewpointFromVapourPressure(vapourPressureFromSpfh(a[0][i], a[1][i]));
    } },
  ] },
  SPFH: { title: 'specific humidity', units: 'kg kg-1', recipes: [
    { from: ['DPT', 'PRES'], compute: (out, a) => {
      for (let i = 0; i < out.length; i++) {
        const e = saturationVapourPressure(a[0][i]);
        out[i] = 0.622 * e / (a[1][i] - 0.378 * e);
      }
    } },
  ] },
  HINDEX: { title: 'heat index', units: 'K', recipes: [
    { from: ['TMP', 'RH'], compute: (out, a) => {
      for (let i = 0; i < out.length; i++) out[i] = heatIndexK(a[0][i], a[1][i]);
    } },
    { from: ['TMP', 'DPT'], compute: (out, a) => {
      for (let i = 0; i < out.length; i++)
        out[i] = heatIndexK(a[0][i], relativeHumidity(a[0][i], saturationVapourPressure(a[1][i])));
    } },
    { from: ['TMP', 'SPFH', 'PRES'], compute: (out, a) => {
      for (let i = 0; i < out.length; i++)
        out[i] = heatIndexK(a[0][i], relativeHumidity(a[0][i],
          vapourPressureFromSpfh(a[1][i], a[2][i])));
    } },
  ] },
  WCHILL: { title: 'wind chill', units: 'K', recipes: [
    { from: ['TMP', 'UGRD', 'VGRD'], compute: (out, a) => {
      for (let i = 0; i < out.length; i++)
        out[i] = windChillK(a[0][i], Math.sqrt(a[1][i] * a[1][i] + a[2][i] * a[2][i]));
    } },
  ] },
};

export function recipeFor(id, stored) {
  const recipes = DERIVED[id]?.recipes ?? [];
  for (let index = 0; index < recipes.length; index++) {
    const from = recipes[index].from;
    if (from.every(input => stored.has(input))) return { index, from };
  }
  return null;
}

export function vapourPressureFromSpfh(q, p) {
  return q * p / (0.622 + 0.378 * q);
}

/* Bolton's water curve is used below freezing too; mixed-phase RH products
   can differ there by several percent. The inverse uses the same curve. */
export function saturationVapourPressure(t) {
  return 611.2 * Math.exp(17.67 * (t - 273.15) / (t - 29.65));
}

export function dewpointFromVapourPressure(e) {
  if (!(e > 0)) return NaN;
  const l = Math.log(e / 611.2);
  return 273.15 + 243.5 * l / (17.67 - l);
}

function relativeHumidity(t, e) {
  const rh = 100 * e / saturationVapourPressure(t);
  return rh < 0 ? NaN : Math.min(100, rh);
}

export function heatIndexK(t, rh) {
  if (!Number.isFinite(t) || !Number.isFinite(rh)) return NaN;
  const f = (t - 273.15) * 9 / 5 + 32;
  const simple = 0.5 * (f + 61 + (f - 68) * 1.2 + rh * 0.094);
  if ((simple + f) / 2 < 80) return (simple - 32) * 5 / 9 + 273.15;
  let hi = -42.379 + 2.04901523 * f + 10.14333127 * rh
    - 0.22475541 * f * rh - 0.00683783 * f * f - 0.05481717 * rh * rh
    + 0.00122874 * f * f * rh + 0.00085282 * f * rh * rh
    - 0.00000199 * f * f * rh * rh;
  if (rh < 13 && f >= 80 && f <= 112)
    hi -= (13 - rh) / 4 * Math.sqrt((17 - Math.abs(f - 95)) / 17);
  else if (rh > 85 && f >= 80 && f <= 87)
    hi += (rh - 85) / 10 * (87 - f) / 5;
  return (hi - 32) * 5 / 9 + 273.15;
}

export function windChillK(t, speed) {
  if (!Number.isFinite(t) || !Number.isFinite(speed)) return NaN;
  const f = (t - 273.15) * 9 / 5 + 32, mph = speed / 0.44704;
  if (f > 50 || mph <= 3) return t;
  const v = Math.pow(mph, 0.16);
  return (35.74 + 0.6215 * f - 35.75 * v + 0.4275 * f * v - 32) * 5 / 9 + 273.15;
}

export function isDerived(variable) {
  return Object.hasOwn(DERIVED, variable);
}

/** The components a derived variable is made of, or null for a stored one. */
export function componentsOf(variable) {
  return DERIVED[variable]?.recipes[0].from ?? null;
}

/**
 * Elementwise sqrt(a^2 + b^2), written into `out`.
 *
 * `Math.hypot` would be the obvious call and is not used: it is specified to
 * avoid intermediate overflow, which costs roughly an order of magnitude in
 * time, and wind components are bounded well below anything that overflows a
 * double. One ERA5 chunk is 1,038,240 values and a five-year hourly question
 * decodes 43,824 of them per component, so this loop is the hot one.
 *
 * NaN propagates on purpose. ERA5's fill_value is NaN on both arrays, and
 * NaN*NaN is NaN, so a cell missing either component comes out NaN and the
 * fold skips it. Treating a missing component as zero would report the other
 * component as the speed.
 */
export function magnitudeInto(out, a, b) {
  if (a.length !== b.length || out.length !== a.length)
    throw new Error(
      `cannot combine components of different length: ${a.length} and ${b.length} into ${out.length}`);
  for (let i = 0; i < a.length; i++) out[i] = Math.sqrt(a[i] * a[i] + b[i] * b[i]);
  return out;
}

/**
 * Do two component arrays line up cell for cell?
 *
 * Measured identical on ERA5's ARCO copy, 2026-10-04: both
 * 10m_u_component_of_wind and 10m_v_component_of_wind are chunks
 * [1, 721, 1440], shape [1323648, 721, 1440], <f4, blosc/lz4. That is what
 * makes a per-chunk combine possible at all -- chunk (ct, cy, cx) of one holds
 * exactly the cells chunk (ct, cy, cx) of the other does.
 *
 * Checked rather than assumed, because a store that chunked its components
 * differently would combine misaligned buffers and produce a plausible number
 * from the wrong cells -- the failure that cannot be spotted in the output.
 */
/** A chunk's values with its own array's scale, offset and fill applied. */
export function scaledValues(chunk, info) {
  const scale = info.attrs?.scale_factor ?? null;
  const offset = info.attrs?.add_offset ?? null;
  const fills = rawMissingValues(info);
  const out = new Float64Array(chunk.values.length);
  for (let i = 0; i < out.length; i++) {
    const raw = Number(chunk.values[i]);
    out[i] = fills.includes(raw) || Number.isNaN(raw) ? NaN
      : (scale !== null || offset !== null)
        ? raw * (scale ?? 1) + (offset ?? 0) : raw;
  }
  return out;
}

/**
 * Two decoded component chunks as one chunk of magnitudes.
 *
 * Shared by the inline reader and the decode worker, which is the whole point
 * of it living here: this is the arithmetic that turns two stored arrays into
 * the number a person asked for, and two copies of it would be two things to
 * keep in agreement. lib/limits.mjs:11 records what this project already paid
 * for one hand-copied rule.
 *
 * `valueOffset` is carried through untouched: with a block read the buffers
 * are a row window out of the chunk, and foldChunk subtracts that offset to
 * index them. Zeroing it reads the magnitude from the wrong cells.
 *
 * Both reads are charged -- the bytes were fetched and decoded whatever the
 * fold does with them.
 */
export function combineChunk(a, b, infoA, infoB) {
  return combineChunks([a, b], [infoA, infoB], { id: 'WIND', recipe: 0 });
}

export function combineChunks(chunks, infos, derived) {
  const recipe = DERIVED[derived.id].recipes[derived.recipe ?? 0];
  if (chunks.length !== infos.length || chunks.length !== recipe.from.length)
    throw new Error('derived read has a different number of chunks and inputs');
  const inputs = chunks.map((chunk, i) => scaledValues(chunk, infos[i]));
  const out = new Float64Array(inputs[0].length);
  if (inputs.some(values => values.length !== out.length))
    throw new Error('cannot combine components of different length');
  recipe.compute(out, inputs);
  return { ...chunks[0], values: out,
    compressedLength: chunks.reduce((n, chunk) => n + (chunk.compressedLength ?? 0), 0),
    requests: chunks.reduce((n, chunk) => n + (chunk.requests ?? 1), 0),
    /* How many stored chunks this one stands for: the fold counts them, so a
       wind speed read reports both components' chunks, as its estimate does. */
    chunksRead: chunks.length };
}

export function sameGeometry(a, b) {
  const same = (x, y) => Array.isArray(x) && Array.isArray(y)
    && x.length === y.length && x.every((v, i) => v === y[i]);

  if (!same(a?.chunks, b?.chunks))
    return { ok: false, why: `the components are chunked differently: ${
      JSON.stringify(a?.chunks)} against ${JSON.stringify(b?.chunks)}` };
  if (!same(a?.shape, b?.shape))
    return { ok: false, why: `the components have different shapes: ${
      JSON.stringify(a?.shape)} against ${JSON.stringify(b?.shape)}` };

  const dimsA = a?.attrs?._ARRAY_DIMENSIONS, dimsB = b?.attrs?._ARRAY_DIMENSIONS;
  if (dimsA && dimsB && !same(dimsA, dimsB))
    return { ok: false, why: `the components order their dimensions differently: ${
      JSON.stringify(dimsA)} against ${JSON.stringify(dimsB)}` };

  return { ok: true, why: null };
}
