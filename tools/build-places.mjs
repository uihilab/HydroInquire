#!/usr/bin/env node
// tools/build-places.mjs - rebuild data/places.json.
//
// A place name has to become a bounding box, and until now every one of them
// cost a Nominatim request at one per second. That is fine for a question at a
// time and useless for a form that wants to autocomplete, and it means the tool
// cannot answer anything offline.
//
// So the names ship with the code. What does NOT ship is an invented extent:
// GeoNames publishes points, not boundaries, and a radius guessed from
// population is wrong in exactly the way that matters. Measured against the
// geocoder: Paris is 18 x 10 km and Houston is 87 x 64 km, a factor of five in
// each direction, and Houston has the smaller population. Any population rule
// gets both wrong and says nothing about it.
//
// Two real sources instead:
//
//   cities    GeoNames cities15000 for the names and points, matched against
//             Natural Earth's 10m urban areas -- actual built-up footprints --
//             for the extent. A city with no urban polygon keeps its point and
//             is marked `point`, so a caller knows it has a location and not an
//             area.
//   countries GeoNames shapes_all_low, which is 250 real country polygons.
//             This is what makes "South East Asia" answerable: a model names
//             the countries, and their boxes come from here rather than from
//             the model.
//
// Run: node tools/build-places.mjs
// Downloads ~40 MB into a scratch directory, writes ~2 MB, and is not part of
// any test run.

import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const TMP = process.env.PLACES_TMP || '.places-build';
const OUT = 'data/places.json';

const GEONAMES = 'https://download.geonames.org/export/dump';
const URBAN =
  'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_urban_areas.geojson';

mkdirSync(TMP, { recursive: true });

async function fetchTo(url, name) {
  const path = `${TMP}/${name}`;
  if (existsSync(path)) { console.log(`  ${name} (already here)`); return path; }
  process.stdout.write(`  ${name} ... `);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  writeFileSync(path, bytes);
  console.log(`${(bytes.length / 1048576).toFixed(1)} MB`);
  return path;
}

console.log('downloading');
const citiesZip = await fetchTo(`${GEONAMES}/cities15000.zip`, 'cities15000.zip');
const shapesZip = await fetchTo(`${GEONAMES}/shapes_all_low.zip`, 'shapes_all_low.zip');
const urbanPath = await fetchTo(URBAN, 'urban.geojson');
const countryInfo = await fetchTo(`${GEONAMES}/countryInfo.txt`, 'countryInfo.txt');

execFileSync('unzip', ['-o', '-q', citiesZip, '-d', TMP]);
execFileSync('unzip', ['-o', '-q', shapesZip, '-d', TMP]);

/* ── urban footprints ─────────────────────────────────────────────────────── */

console.log('\nindexing urban areas');
const urban = JSON.parse(readFileSync(`${TMP}/urban.geojson`, 'utf8'));

/** [minLon, minLat, maxLon, maxLat] of a GeoJSON ring set. */
function ringsBbox(coords, depth) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  const walk = (c, d) => {
    if (d === 0) {
      if (c[0] < w) w = c[0];
      if (c[0] > e) e = c[0];
      if (c[1] < s) s = c[1];
      if (c[1] > n) n = c[1];
      return;
    }
    for (const x of c) walk(x, d - 1);
  };
  walk(coords, depth);
  return [w, s, e, n];
}

const bboxOf = (geom) => (geom.type === 'Polygon'
  ? ringsBbox(geom.coordinates, 2)
  : ringsBbox(geom.coordinates, 3));

/* A one-degree grid over the urban polygons' boxes, so a city tests a handful
   of candidates rather than all 11,000. */
const CELL = 1;
const cellKey = (lon, lat) => `${Math.floor(lon / CELL)}:${Math.floor(lat / CELL)}`;
const grid = new Map();
const areas = [];

for (const f of urban.features) {
  const bbox = bboxOf(f.geometry);
  const i = areas.length;
  areas.push({ bbox, geom: f.geometry });
  for (let lon = Math.floor(bbox[0]); lon <= Math.floor(bbox[2]); lon += CELL)
    for (let lat = Math.floor(bbox[1]); lat <= Math.floor(bbox[3]); lat += CELL) {
      const k = cellKey(lon, lat);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(i);
    }
}
console.log(`  ${areas.length.toLocaleString()} urban areas`);

/** Ray casting, the same rule lib/reduce.mjs masks with. */
function inRing(ring, lon, lat) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) &&
        lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function covers(geom, lon, lat) {
  const polys = geom.type === 'MultiPolygon' ? geom.coordinates : [geom.coordinates];
  for (const rings of polys) {
    if (!inRing(rings[0], lon, lat)) continue;
    if (!rings.slice(1).some((h) => inRing(h, lon, lat))) return true;
  }
  return false;
}

/* ── cities ───────────────────────────────────────────────────────────────── */

console.log('\nmatching cities to footprints');
const lines = readFileSync(`${TMP}/cities15000.txt`, 'utf8').trim().split('\n');
const r3 = (v) => Math.round(v * 1000) / 1000;

const cities = [];
let measured = 0;
for (const line of lines) {
  const f = line.split('\t');
  const name = f[1], lat = +f[4], lon = +f[5], cc = f[8], pop = +f[14];
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

  let bbox = null;
  for (const i of grid.get(cellKey(lon, lat)) ?? []) {
    const a = areas[i];
    if (lon < a.bbox[0] || lon > a.bbox[2] || lat < a.bbox[1] || lat > a.bbox[3]) continue;
    if (covers(a.geom, lon, lat)) { bbox = a.bbox; break; }
  }
  if (bbox) measured++;

  cities.push(bbox
    ? [name, r3(lat), r3(lon), cc, pop, bbox.map(r3)]
    : [name, r3(lat), r3(lon), cc, pop, null]);
}
console.log(`  ${cities.length.toLocaleString()} cities, ` +
  `${measured.toLocaleString()} with a real footprint ` +
  `(${(100 * measured / cities.length).toFixed(0)}%)`);

/* ── countries ────────────────────────────────────────────────────────────── */

console.log('\nreading country shapes');
const byId = new Map();
for (const line of readFileSync(`${TMP}/shapes_all_low.txt`, 'utf8').trim().split('\n').slice(1)) {
  const tab = line.indexOf('\t');
  const id = line.slice(0, tab);
  try { byId.set(id, bboxOf(JSON.parse(line.slice(tab + 1)))); } catch { /* skip */ }
}

const countries = [];
for (const line of readFileSync(`${TMP}/countryInfo.txt`, 'utf8').split('\n')) {
  if (line.startsWith('#') || !line.trim()) continue;
  const f = line.split('\t');
  const cc = f[0], name = f[4], geonameId = f[16];
  const bbox = byId.get(geonameId);
  if (!cc || !name) continue;
  countries.push([cc, name, bbox ? bbox.map(r3) : null]);
}
console.log(`  ${countries.length} countries, ` +
  `${countries.filter((c) => c[2]).length} with a real outline`);

/* ── write ────────────────────────────────────────────────────────────────── */

mkdirSync('data', { recursive: true });
const out = {
  version: 1,
  built: new Date().toISOString().slice(0, 10),
  note: 'City extents are Natural Earth 10m urban areas; a null bbox means the '
    + 'city has a point and no measured footprint. Country extents are GeoNames '
    + 'shapes_all_low. Nothing here is estimated from population.',
  cityFields: ['name', 'lat', 'lon', 'country', 'population', 'bbox'],
  countryFields: ['code', 'name', 'bbox'],
  cities,
  countries,
};
writeFileSync(OUT, JSON.stringify(out));
const mb = (readFileSync(OUT).length / 1048576).toFixed(2);
console.log(`\nwrote ${OUT}  ${mb} MB`);
