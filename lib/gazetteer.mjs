// lib/gazetteer.mjs
//
// Place name -> polygon. A non-technical user says "Louisiana", not a bbox, and
// a bbox around Louisiana carries east Texas, south Mississippi and a lot of
// Gulf of Mexico. For a precipitation percentile that is a different answer,
// not a rounding difference -- so the mask is a correctness requirement.
//
// Polygons are coarse outlines, adequate for a 0.25 degree grid. The model is
// never asked to invent coordinates; it selects a name from this list.

const P = (name, aliases, ring) => ({ name, aliases, ring });

/* ── DISABLED FOR FETCH TESTING ───────────────────────────────────────────
 *
 * The six hand-drawn outlines are parked here so every place resolves through
 * the geocoder instead. That is the point of the exercise: with these present,
 * a US question never exercises the lookup path.
 *
 * Note what is lost while they are off: these were polygons, and the reducer
 * masked to them. A geocoded box is a rectangle, so a question about Louisiana
 * now includes east Texas, south Mississippi and a lot of the Gulf -- which is
 * exactly what the comment at the top of this file warns about.
 *
 * To restore: rename DISABLED_REGIONS back to REGIONS and delete the empty
 * export below it.
 * ─────────────────────────────────────────────────────────────────────── */
export const REGIONS = [];

const DISABLED_REGIONS = [
  P('Louisiana', ['la', 'louisianna'], [
    [-94.04, 33.02], [-91.16, 33.01], [-91.13, 31.00], [-89.84, 31.00],
    [-89.62, 30.18], [-89.42, 29.29], [-90.24, 28.93], [-91.29, 29.23],
    [-92.06, 29.55], [-93.31, 29.77], [-93.84, 29.69], [-93.72, 30.05],
    [-93.56, 30.29], [-93.76, 31.00], [-94.04, 31.99], [-94.04, 33.02],
  ]),
  P('Mississippi', ['ms'], [
    [-91.65, 31.00], [-88.47, 30.35], [-88.10, 30.32], [-88.20, 31.89],
    [-88.10, 34.99], [-90.31, 34.99], [-90.15, 34.02], [-91.05, 33.01],
    [-91.17, 31.85], [-91.65, 31.00],
  ]),
  P('Texas', ['tx', 'east texas'], [
    [-106.65, 31.90], [-103.06, 31.99], [-103.06, 36.50], [-100.00, 36.50],
    [-100.00, 34.56], [-96.93, 33.96], [-94.04, 33.55], [-94.04, 29.70],
    [-96.50, 28.20], [-97.35, 26.95], [-97.14, 25.84], [-99.10, 26.42],
    [-101.40, 29.77], [-103.28, 28.98], [-104.92, 29.79], [-106.65, 31.90],
  ]),
  P('Florida', ['fl'], [
    [-87.63, 30.99], [-82.05, 30.36], [-81.44, 30.71], [-81.32, 29.00],
    [-80.03, 26.80], [-80.14, 25.20], [-81.17, 25.17], [-81.81, 26.00],
    [-82.65, 27.50], [-82.83, 29.00], [-83.68, 29.92], [-85.10, 29.64],
    [-87.52, 30.28], [-87.63, 30.99],
  ]),
  P('Alabama', ['al'], [
    [-88.47, 30.22], [-87.60, 30.997], [-85.00, 31.00], [-85.00, 32.00],
    [-84.89, 32.26], [-85.61, 34.99], [-88.20, 34.99], [-88.10, 30.35],
    [-88.47, 30.22],
  ]),
  P('Gulf Coast', ['the gulf', 'gulf coast states', 'gulf'], [
    [-97.20, 25.90], [-97.20, 31.00], [-93.00, 33.00], [-88.00, 33.00],
    [-84.00, 31.00], [-82.00, 27.00], [-81.00, 25.20], [-84.00, 29.60],
    [-89.00, 29.00], [-93.50, 29.40], [-97.20, 25.90],
  ]),
];

const norm = (s) => String(s).toLowerCase().replace(/[^a-z\s]/g, '').trim();

/** Find a region by name or alias. Returns null when nothing matches. */
export function findRegion(query) {
  if (!query) return null;
  const q = norm(query);
  for (const r of REGIONS) {
    if (norm(r.name) === q) return r;
    if (r.aliases.some((a) => norm(a) === q)) return r;
  }
  /* Substring fallback, longest name first so "gulf coast" beats "gulf". */
  const byLen = [...REGIONS].sort((a, b) => b.name.length - a.name.length);
  for (const r of byLen) {
    if (q.includes(norm(r.name))) return r;
    if (r.aliases.some((a) => a.length > 2 && q.includes(norm(a)))) return r;
  }
  return null;
}

/** Scan free text for the first region mentioned. */
export function detectRegion(text) {
  const q = norm(text);
  const byLen = [...REGIONS].sort((a, b) => b.name.length - a.name.length);
  for (const r of byLen) {
    if (q.includes(norm(r.name))) return r;
    for (const a of r.aliases) {
      if (a.length > 3 && q.includes(norm(a))) return r;
    }
  }
  return null;
}

export function regionBbox(region) {
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const [lon, lat] of region.ring) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return [minLon, minLat, maxLon, maxLat];
}

export function regionGeometry(region) {
  const ring = region.ring.slice();
  const [f] = ring, l = ring[ring.length - 1];
  if (f[0] !== l[0] || f[1] !== l[1]) ring.push([f[0], f[1]]);
  return { type: 'Polygon', coordinates: [ring] };
}

export const REGION_NAMES = REGIONS.map((r) => r.name);
