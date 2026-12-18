// lib/map-cells.mjs - decide whether a proposed map has enough native cells
// to show a spatial pattern, using the family grid before any archive is read.

import { SOURCE_FAMILIES } from './source-templates.mjs';
import { selectionShape } from './explain.mjs';
import { polygonMask, rangeOnCoord } from './reduce.mjs';

export const MIN_MAP_CELLS = 9;

export function overlapMapQuery(query) {
  if (!query?.geometry || !query?.reduce?.over?.includes('time') ||
      query.reduce.over.includes('lat')) return query;
  const resolution = SOURCE_FAMILIES.find(f => f.id === query.source)?.coverage?.resolutionDeg;
  if (!resolution || !query.bbox) return query;
  const bbox = query.askedBbox ?? query.bbox;
  const half = resolution / 2;
  return { ...query, cover: 'overlap', askedBbox: bbox,
    bbox: [bbox[0] - half, bbox[1] - half, bbox[2] + half, bbox[3] + half] };
}

export function mapCells(query) {
  const family = SOURCE_FAMILIES.find((f) => f.id === query?.source);
  const grid = family?.coverage;
  const box = query?.bbox;
  if (!box || !grid?.bbox || !family.grid?.nx || !family.grid?.ny) return null;
  const half = query.cover === 'overlap' && !query.askedBbox ? grid.resolutionDeg / 2 : 0;
  const [west, south, east, north] = [box[0] - half, box[1] - half,
    box[2] + half, box[3] + half];
  const [gridWest, gridSouth, gridEast, gridNorth] = grid.bbox;
  /* The catalog's cost and budget use selectionShape, which in turn uses the
     same centre-inside and sub-cell selection as the reader. Families have the
     measured grid and coverage but no catalog axis object, so supply those
     facts in catalog shape here instead of inventing another index formula. */
  const spacing = (span, n) => Math.abs(span - n * grid.resolutionDeg) < grid.resolutionDeg / 2
    ? grid.resolutionDeg : span / (n - 1);
  const latStep = spacing(gridNorth - gridSouth, family.grid.ny);
  const lonStep = spacing(gridEast - gridWest, family.grid.nx);
  const ds = { store: {}, variables: [{ name: query.variable, shape: [1,
    family.grid.ny, family.grid.nx] }], axes: {
    lat: { start: gridSouth, step: latStep, count: family.grid.ny },
    lon: { start: gridWest, step: lonStep, count: family.grid.nx },
    time: { start: query.time?.start ?? '2000-01-01', stepSeconds: 86400, count: 1 },
  } };
  const shape = selectionShape(ds, { ...query, bbox: [west, south, east, north] });
  if (!shape) return null;
  if (!query.geometry) return shape.ny * shape.nx;
  const coords = (start, step, count, lo, hi) => {
    const all = Array.from({ length: count }, (_, i) => start + i * step);
    const range = rangeOnCoord(all, lo, hi);
    if (!range) return [];
    return (range.runs ?? [range]).flatMap(({ i0, i1 }) => all.slice(i0, i1 + 1));
  };
  const lats = coords(gridSouth, latStep, family.grid.ny, south, north);
  const lons = coords(gridWest, lonStep, family.grid.nx, west, east);
  if (!lats.length || !lons.length) return shape.ny * shape.nx;
  const mask = polygonMask(query.geometry, lats, lons,
    query.cover === 'overlap' ? { overlap: true, cellDeg: grid.resolutionDeg } : {});
  /* The reader drops a polygon mask that contains no cell (reduce.mjs), so
     counting that as zero here would refuse a map the reader can actually draw. */
  return mask?.some(Boolean)
    ? mask.reduce((n, kept) => n + kept, 0) : shape.ny * shape.nx;
}

export function widerMapQuery(query) {
  const [west, south, east, north] = query.bbox;
  const lon = (west + east) / 2, lat = (south + north) / 2;
  const offer = structuredClone(query);
  offer.bbox = [lon - 0.5, lat - 0.5, lon + 0.5, lat + 0.5];
  if (query.geometry) offer.outline = query.geometry;
  offer.region = `a 1° box around ${query.region ?? 'the selected place'}`;
  /* A wider box is intentionally a different area from the named outline.
     Keeping its polygon would silently trim the costed read back to the tiny
     place and defeat the offer. */
  delete offer.geometry;
  delete offer.cover;
  delete offer.askedBbox;
  delete offer.candidates;
  delete offer.families;
  offer.bboxSource = 'wider-box';
  return offer;
}
