// lib/sources/grid-select.mjs
//
// Which cells of a decoded message a bounding box names.
//
// This used to be two axis ranges: the latitudes that fall inside the box, the
// longitudes that fall inside the box, and the index rectangle where they meet.
// That is only true of a grid whose latitude varies solely down the rows and
// whose longitude varies solely across the columns.
//
// `hrrr`, `nam` and `rap` are all grid template 30 -- Lambert Conformal -- and
// on those grids both coordinates vary with both indices. Read as two axes,
// every cell but two edges was placed somewhere it is not. Measured over Iowa
// for the first week of June 2022:
//
//     aorc  3.50 mm/day   1 km observed analysis -- the reference
//     gfs   4.00          regular lat/lon, always read correctly
//     nam   0.110         Lambert, read as axes: 32x too low
//
// So a curvilinear grid is selected cell by cell, each against its own
// coordinates. The answer is an index rectangle plus a mask, rather than a
// rectangle alone, because the cells a box names on a rotated grid are not a
// rectangle in index space and never were.
//
// It lives in its own module because both readers need it -- the inline one in
// ./grib2-file.mjs and the decode thread in ./grib2-worker.mjs -- and the same
// loop written twice is how a threaded answer and a serial one come to differ.
// ../fold-chunk.mjs exists for the same reason.

import { fold } from '../fold.mjs';
import { rangeRuns, rangeLength, rangeIndex } from '../axis-runs.mjs';
import { insideGeometry, cellTouches } from '../geometry.mjs';

/**
 * Inclusive index range on a 1-D coordinate axis. Centre-inside.
 *
 * `wrap360` because forecast grids commonly publish longitude as 0..360 -- HRRR
 * runs 237.28 to 287.71 -- while a bbox arrives as -180..180. Without the
 * conversion every western query selects nothing and the answer is a silent
 * NaN. This mirrors rangeOnCoord in ../reduce.mjs deliberately: the two readers
 * must agree about which cells a bbox names.
 */
export function rangeOn(values, lo, hi, wrap360) {
  const a = Math.min(lo, hi), b = Math.max(lo, hi);
  const at = (i) => { const v = values[i]; return (wrap360 && v > 180) ? v - 360 : v; };
  let i0 = null, i1 = null;
  for (let i = 0; i < values.length; i++) {
    const v = at(i);
    if (v >= a && v <= b) { if (i0 === null) i0 = i; i1 = i; }
  }
  if (i0 !== null) {
    /* Reported 2026-10-17: mirror the Zarr range, including its seam order. */
    if (wrap360 && i0 === 0 && i1 === values.length - 1) {
      let end = 0, start = i1;
      while (end + 1 < values.length && at(end + 1) >= a && at(end + 1) <= b) end++;
      while (start - 1 >= 0 && at(start - 1) >= a && at(start - 1) <= b) start--;
      if (end + 1 < start)
        return { runs: [{ i0: start, i1 }, { i0, i1: end }] };
    }
    return { i0, i1 };
  }

  /* See rangeOnCoord in ../reduce.mjs: a box smaller than one cell takes the
     cell it sits in. The two readers must agree about which cells a bbox
     names, so this fallback is the same fallback -- including its limit.

     A centre is the middle of a cell, so the grid reaches half a spacing past
     the outermost centre and no further. Without that, the nearest-centre
     search below has no notion of too far: a box over Kazakhstan against a
     CONUS grid snapped to its northern edge and answered. tools/test-reduce.mjs
     pins the two implementations against each other, because this comment
     claimed they matched while they had already drifted. */
  const n = values.length;
  if (n === 0) return null;
  let lowI = 0, highI = 0;
  for (let i = 1; i < n; i++) {
    if (at(i) < at(lowI)) lowI = i;
    if (at(i) > at(highI)) highI = i;
  }
  const halfAt = (i) => {
    if (n < 2) return 0;
    const j = i === 0 ? 1 : i === n - 1 ? n - 2 : i + 1;
    return Math.abs(at(j) - at(i)) / 2;
  };
  if (b < at(lowI) - halfAt(lowI) || a > at(highI) + halfAt(highI)) return null;

  const mid = (a + b) / 2;
  let best = null, bestD = Infinity;
  for (let i = 0; i < values.length; i++) {
    const d = Math.abs(at(i) - mid);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best === null ? null : { i0: best, i1: best, subCell: true };
}

/**
 * Fold the selected cells of one decoded message into an accumulator.
 *
 * Here rather than in each reader for the same reason `selectCells` is: the
 * inline reader and the decode thread must fold the same cells, and a mask
 * applied in one copy and forgotten in the other is a wrong number with no
 * error attached.
 *
 * @param sel       what selectCells returned
 * @param values    the decoded message, row-major over the NATIVE grid
 * @param gridNx    the native grid's width, which is the row stride of `values`
 * @param acc       the accumulator to fold into
 * @param perCell   false collapses the area to acc index 0
 */
export function foldSelected(sel, values, gridNx, acc, perCell) {
  /* Reported 2026-10-17: an area sum is mean depth per message, then a sum
     over messages. Scaling here leaves the accumulator additive across grids. */
  const divisor = !perCell && acc.op === 'sum' ? sel.selectedCells : 1;
  for (let y = sel.yR.i0; y <= sel.yR.i1; y++) {
    const row = (y - sel.yR.i0) * sel.nx;
    let col = 0;
    for (const run of rangeRuns(sel.xR)) for (let x = run.i0; x <= run.i1; x++, col++) {
      const cell = row + col;
      /* The mask is what makes a Lambert grid honest: the cells a box names are
         not a rectangle in index space, so the rectangle is walked and the
         cells whose own coordinates fall outside the box are skipped. A regular
         grid has no mask and walks exactly the rectangle it always did. */
      if (sel.mask && !sel.mask[cell]) continue;
      const v = values[y * gridNx + x];
      if (!Number.isFinite(v)) continue;
      fold(acc, perCell ? cell : 0, v / divisor);
    }
  }
}

/** A grid is curvilinear when it carries a coordinate per cell, not per axis. */
function isCurvilinear(a) {
  /* The built toolkit says so outright. Before that dist lands the length is
     the only evidence there is -- and it is good evidence, since a separable
     axis pair is ny + nx values and a per-cell one is ny * nx. The flag is
     preferred because it also settles the case the length cannot see: a square
     grid whose arrays are genuinely axes. */
  if (typeof a.curvilinear === 'boolean') return a.curvilinear;
  return a.lats.length === a.ny * a.nx && a.lats.length !== a.ny;
}

/**
 * The cells a bbox names on a decoded message.
 *
 * @param a      the decoded arrays: { ny, nx, lats, lons, curvilinear? }
 * @param bbox   [minLon, minLat, maxLon, maxLat]
 * @param geometry optional Polygon or MultiPolygon outline
 * @returns null when the box names no cell, otherwise
 *   {
 *     yR, xR,        index rectangle, inclusive, in the native grid
 *     ny, nx,        its dimensions, which are the answer's shape
 *     lats, lons,    coordinates of the answer: one per axis when the grid is
 *                    separable, one per cell (ny*nx, row-major) when it is not
 *     mask,          null when every cell in the rectangle counts; otherwise
 *                    ny*nx of 0/1 over the rectangle, row-major
 *     curvilinear,
 *   }
 */
export function selectCells(a, bbox, geometry = null, { overlap = false } = {}) {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const wrap360 = Array.prototype.some.call(a.lons, (x) => x > 180);
  const lonOf = (v) => (wrap360 && v > 180 ? v - 360 : v);

  if (!isCurvilinear(a)) {
    /* The path every regular grid has always taken, unchanged: two axes and
       the rectangle where they meet. */
    const yR = rangeOn(a.lats, minLat, maxLat, false);
    const xR = rangeOn(a.lons, minLon, maxLon, wrap360);
    if (!yR || !xR) return null;
    const sel = {
      yR, xR,
      ny: yR.i1 - yR.i0 + 1,
      nx: rangeLength(xR),
      lats: Array.from({ length: yR.i1 - yR.i0 + 1 }, (_, i) => a.lats[yR.i0 + i]),
      lons: Array.from({ length: rangeLength(xR) }, (_, i) => lonOf(a.lons[rangeIndex(xR, i)])),
      mask: null,
      selectedCells: rangeLength(xR) * (yR.i1 - yR.i0 + 1),
      curvilinear: false,
    };
    if (!geometry) return sel;
    const mask = new Uint8Array(sel.ny * sel.nx);
    for (let y = 0; y < sel.ny; y++)
      for (let x = 0; x < sel.nx; x++) {
        if (!overlap) {
          mask[y * sel.nx + x] = insideGeometry(geometry, sel.lons[x], sel.lats[y]) ? 1 : 0;
          continue;
        }
        const nativeX = rangeIndex(xR, x), nativeY = yR.i0 + y;
        const halfLon = a.nx > 1 ? Math.abs(lonOf(a.lons[Math.min(nativeX + 1, a.nx - 1)]) -
          lonOf(a.lons[Math.max(nativeX - 1, 0)])) / (nativeX > 0 && nativeX < a.nx - 1 ? 4 : 2) : 0;
        const halfLat = a.ny > 1 ? Math.abs(a.lats[Math.min(nativeY + 1, a.ny - 1)] -
          a.lats[Math.max(nativeY - 1, 0)]) / (nativeY > 0 && nativeY < a.ny - 1 ? 4 : 2) : 0;
        mask[y * sel.nx + x] = cellTouches(geometry, sel.lons[x], sel.lats[y], halfLon, halfLat) ? 1 : 0;
      }
    const selectedCells = mask.reduce((n, kept) => n + kept, 0);
    if (!selectedCells) return { ...sel, maskDropped: true };
    return { ...sel, mask, selectedCells, maskDropped: false };
  }

  /* Curvilinear: every cell judged on its own coordinates. One pass to find
     which cells are in and how far they reach, a second to write the mask over
     the rectangle that bounds them -- rather than one pass into a grid-sized
     mask, because the rectangle is usually a small corner of a continental
     grid and a full-grid mask would be 1.9M bytes of HRRR to keep a few
     thousand cells. */
  let y0 = Infinity, y1 = -Infinity, x0 = Infinity, x1 = -Infinity;
  const inside = (i) => {
    const lat = a.lats[i], lon = lonOf(a.lons[i]);
    return lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon;
  };

  for (let y = 0; y < a.ny; y++)
    for (let x = 0; x < a.nx; x++)
      if (inside(y * a.nx + x)) {
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
      }

  if (y1 < y0) return null;

  const ny = y1 - y0 + 1, nx = x1 - x0 + 1;
  const mask = new Uint8Array(ny * nx);
  /* Plain arrays, not Float64Array: these travel to the browser as JSON, and a
     typed array stringifies to {"0":1,"1":2} rather than to a list. The mask
     stays typed because it never leaves the reader. */
  const lats = new Array(ny * nx);
  const lons = new Array(ny * nx);
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      const src = y * a.nx + x;
      const dst = (y - y0) * nx + (x - x0);
      mask[dst] = inside(src) ? 1 : 0;
      lats[dst] = a.lats[src];
      lons[dst] = lonOf(a.lons[src]);
    }

  const sel = {
    yR: { i0: y0, i1: y1 }, xR: { i0: x0, i1: x1 },
    ny, nx, lats, lons, mask,
    selectedCells: mask.reduce((n, kept) => n + kept, 0),
    curvilinear: true,
  };
  if (!geometry) return sel;
  const outlined = mask.map((kept, i) => {
    if (!kept) return 0;
    if (!overlap) return insideGeometry(geometry, lons[i], lats[i]) ? 1 : 0;
    const y = y0 + Math.floor(i / nx), x = x0 + i % nx;
    const at = (yy, xx) => yy * a.nx + xx;
    const halfLon = a.nx > 1 ? Math.abs(lonOf(a.lons[at(y, Math.min(x + 1, a.nx - 1))]) -
      lonOf(a.lons[at(y, Math.max(x - 1, 0))])) / (x > 0 && x < a.nx - 1 ? 4 : 2) : 0;
    const halfLat = a.ny > 1 ? Math.abs(a.lats[at(Math.min(y + 1, a.ny - 1), x)] -
      a.lats[at(Math.max(y - 1, 0), x)]) / (y > 0 && y < a.ny - 1 ? 4 : 2) : 0;
    return cellTouches(geometry, lons[i], lats[i], halfLon, halfLat) ? 1 : 0;
  });
  const selectedCells = outlined.reduce((n, kept) => n + kept, 0);
  if (!selectedCells) return { ...sel, maskDropped: true };
  return { ...sel, mask: outlined, selectedCells, maskDropped: false };
}
