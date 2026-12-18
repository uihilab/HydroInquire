// Cell-centre membership for GeoJSON Polygon and MultiPolygon outlines.

/** Ray casting on the cell centre. A cell is in or out; no partial weights. */
function inRing(ring, lon, lat) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) &&
        lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function insideGeometry(geometry, lon, lat) {
  if (geometry.type === 'Buffer') {
    if (insideGeometry(geometry.geometry, lon, lat)) return true;
    const polygons = geometry.geometry.type === 'MultiPolygon'
      ? geometry.geometry.coordinates : [geometry.geometry.coordinates];
    const xScale = 111.32 * Math.cos(lat * Math.PI / 180);
    for (const polygon of polygons) for (const ring of polygon) {
      for (let i = 1; i < ring.length; i++) {
        const [ax, ay] = ring[i - 1], [bx, by] = ring[i];
        const x1 = (ax - lon) * xScale, y1 = (ay - lat) * 111.32;
        const dx = (bx - ax) * xScale, dy = (by - ay) * 111.32;
        const t = Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / (dx * dx + dy * dy || 1)));
        if (Math.hypot(x1 + t * dx, y1 + t * dy) <= geometry.km) return true;
      }
    }
    return false;
  }
  const polys = geometry.type === 'MultiPolygon'
    ? geometry.coordinates
    : [geometry.coordinates];
  for (const rings of polys) {
    if (!inRing(rings[0], lon, lat)) continue;
    /* Interior rings are holes. */
    if (!rings.slice(1).some((h) => inRing(h, lon, lat))) return true;
  }
  return false;
}

/** Sample the same 7×7 footprint used by polygonMask for an overlapping cell. */
export function cellTouches(geometry, lon, lat, halfLon, halfLat) {
  for (let sy = 0; sy < 7; sy++)
    for (let sx = 0; sx < 7; sx++)
      if (insideGeometry(geometry, lon + (sx - 3) * 2 * halfLon / 7,
        lat + (sy - 3) * 2 * halfLat / 7)) return true;
  return false;
}

export function widenBbox(bbox, km) {
  const latitude = Math.max(Math.abs(bbox[1]), Math.abs(bbox[3]));
  const dy = km / 111.32;
  const dx = km / (111.32 * Math.max(1e-9, Math.cos(latitude * Math.PI / 180)));
  return [Math.max(-180, bbox[0] - dx), Math.max(-90, bbox[1] - dy),
    Math.min(180, bbox[2] + dx), Math.min(90, bbox[3] + dy)];
}

export function boxAround([lon, lat], km) {
  const dy = km / 111.32;
  const dx = km / (111.32 * Math.cos(lat * Math.PI / 180));
  return [lon - dx, lat - dy, lon + dx, lat + dy];
}

export function widenGeometry(geometry, bbox, km) {
  const [west, south, east, north] = bbox;
  return { type: 'Buffer', km, geometry: geometry ?? { type: 'Polygon',
    coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]] } };
}
