// ERA5's quarter-degree axes, shared by the offer and the CDS read. A small
// box has one cell under rangeOnCoord even when no centre lies inside it.
import { rangeOnCoord } from './reduce.mjs';

const LATS = Float64Array.from({ length: 721 }, (_, i) => 90 - i * 0.25);
const LONS = Float64Array.from({ length: 1440 }, (_, i) => i * 0.25);

export function cellCount([west, south, east, north]) {
  const y = rangeOnCoord(LATS, south, north, false);
  const x = rangeOnCoord(LONS, west, east, true);
  const count = (r) => r?.runs
    ? r.runs.reduce((n, run) => n + run.i1 - run.i0 + 1, 0)
    : r ? r.i1 - r.i0 + 1 : 0;
  return count(x) * count(y);
}

export function cdsCell(bbox) {
  if (cellCount(bbox) !== 1) return null;
  const [west, south, east, north] = bbox;
  const y = rangeOnCoord(LATS, south, north, false);
  const x = rangeOnCoord(LONS, west, east, true);
  if (!y || !x || x.runs || y.runs) return null;
  const lon = LONS[x.i0];
  return [LATS[y.i0], lon > 180 ? lon - 360 : lon];
}
