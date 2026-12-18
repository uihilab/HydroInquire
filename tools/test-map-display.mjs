#!/usr/bin/env node
// The map's display helpers run without a browser; the live MapLibre paths
// still need the browser check in the approved plan.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
function helper(name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`missing ${name}`);
  const open = source.indexOf(') {', start) + 2;
  let depth = 0, end = open;
  for (; end < source.length; end++) {
    if (source[end] === '{') depth++;
    if (source[end] === '}' && --depth === 0) break;
  }
  return source.slice(start, end + 1);
}
function load(names, globals = {}) {
  if ((names.includes('mapUnits') || names.includes('viewHead')) && !names.includes('mapDisplay')) names = ['mapDisplay', ...names];
  const ramps = names.includes('mapRampColors')
    ? source.slice(source.indexOf('const MAP_RAMPS ='), source.indexOf('\n};', source.indexOf('const MAP_RAMPS =')) + 3)
    : '';
  const code = ramps + '\n' + names.map(helper).join('\n') + `\n({ ${names.join(', ')} })`;
  return runInNewContext(code, globals);
}
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ${name} ... OK`); }
  catch (error) { failed++; console.error(`  ${name} ... FAIL: ${error.message}`); }
}
function assert(ok, message) { if (!ok) throw Error(message); }

test('Light, Streets and None basemaps put labels above cells', () => {
  const { basemapStyle } = load(['basemapStyle'], { chartHex: () => '#777777' });
  const cells = { type: 'image', url: 'data:image/png;base64,AAAA', coordinates: [[0, 1], [1, 1], [1, 0], [0, 0]] };
  const light = basemapStyle('light', cells);
  assert(light.sources.lightBase.tiles[0].includes('World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}'), 'light base tiles');
  assert(light.sources.lightReference.attribution.includes('Esri'), 'light attribution');
  assert(light.layers.findIndex(x => x.id === 'light-labels') > light.layers.findIndex(x => x.id === 'cells'), 'labels order');
  const streets = basemapStyle('streets', cells);
  assert(streets.sources.osm.tiles[0].includes('tile.openstreetmap.org'), 'OSM source');
  const none = basemapStyle('none', cells);
  assert(!none.sources.osm && !none.sources.lightBase && none.layers.some(x => x.id === 'country-borders'), 'blank country map');
});

test('ramp choice changes painted pixels and Reverse exchanges endpoints', () => {
  const { rampAt, paintCells, mapRampColors } = load(['rampAt', 'paintCells', 'mapRampColors']);
  const bounds = { lo: 0, hi: 10 };
  const blues = paintCells([0, 10], [1, 2], bounds, mapRampColors('Blues', false), false).buf;
  const hot = paintCells([0, 10], [1, 2], bounds, mapRampColors('YlOrRd', false), false).buf;
  const reversed = paintCells([0, 10], [1, 2], bounds, mapRampColors('Blues', true), false).buf;
  assert(String(blues.slice(0, 3)) !== String(hot.slice(0, 3)), 'picker did not repaint');
  assert(String(blues.slice(0, 3)) === String(reversed.slice(4, 7)), 'reverse high endpoint');
  assert(String(blues.slice(4, 7)) === String(reversed.slice(0, 3)), 'reverse low endpoint');
});

test('legend names precipitation units, prints five ticks and marks a clipped cap', () => {
  const { mapLegendMarkup } = load(['mapUnits', 'mapTickValues', 'mapLegendMarkup'], {
    SUGGESTION_MEASURES: { APCP: 'precipitation' }, esc: x => x, fmtNum: String,
  });
  const markup = mapLegendMarkup({ units: 'kg/m^2' }, { variable: 'APCP', reduce: { op: 'sum' } },
    { lo: 1, hi: 9, clipped: true, clippedHigh: true });
  assert(markup.includes('Total precipitation (mm)'), 'title or units missing');
  assert((markup.match(/class="maptick"/g) || []).length >= 4, 'too few ticks');
  assert(markup.includes('class="mapcap high"') && markup.includes('▶') &&
    markup.includes('98th percentile'), 'high-end clipped cap missing');
  const both = mapLegendMarkup({ units: 'mm' }, { variable: 'APCP' },
    { lo: 1, hi: 9, clipped: true, clippedHigh: true, clippedLow: true });
  assert(both.includes('2nd and 98th percentiles') && both.includes('◀'), 'both-end cap note');
});

test('a K map is drawn and labelled in °C', () => {
  const { mapDisplay, mapLegendMarkup } = load(['mapDisplay', 'mapUnits', 'mapTickValues', 'mapLegendMarkup'],
    { SUGGESTION_MEASURES: { TMP: 'temperature' }, esc: x => x, fmtNum: String });
  const d = { units: 'K', values: [271.15, 288.15] }, query = { variable: 'TMP', reduce: { op: 'mean' } };
  const display = mapDisplay(d, query);
  assert(display.units === '°C' && Math.abs(display.value(d.values[0]) + 2) < 1e-9, 'K was not converted');
  const markup = mapLegendMarkup(d, query, { lo: -2, hi: 15, clipped: false });
  assert(markup.includes('temperature (°C)') && markup.includes('>0</span>'), markup);
});
test('a native Kelvin cell reads as Celsius in the hover and popup', () => {
  const { mapCellValueText } = load(['mapDisplay', 'mapCellValueText'], { esc: x => x });
  assert(mapCellValueText({ units: 'K' }, { variable: 'TMP' }, 273.15) === '0.00 °C', 'Kelvin popup');
  assert(mapCellValueText({ units: 'K' }, { variable: 'TMP' }, null) === 'No data', 'missing cell');
});

test('an event-days map is titled as event days with whole-number ticks', () => {
  const { mapTickValues, mapLegendMarkup } = load(['mapUnits', 'mapTickValues', 'mapLegendMarkup'],
    { SUGGESTION_MEASURES: { GUST: 'wind gust' }, esc: x => x, fmtNum: String });
  assert(String(mapTickValues(0, 2, { integer: true })) === '0,1,2', `ticks ${mapTickValues(0, 2, { integer: true })}`);
  const markup = mapLegendMarkup({ units: 'days' }, { variable: 'GUST', reduce: { op: 'max' } }, { lo: 0, hi: 2, clipped: false });
  assert(markup.includes('Event days') && !markup.includes('wind gust'), 'title borrows the first measure');
  assert(!/>0\.5</.test(markup), 'half-day tick');
});

test('ticks are round numbers placed where they fall on the bar', () => {
  const { mapTickValues, mapLegendMarkup } = load(['mapUnits', 'mapTickValues', 'mapLegendMarkup'],
    { SUGGESTION_MEASURES: {}, esc: x => x, fmtNum: String });
  assert(String(mapTickValues(1.1, 16.6)) === '5,10,15', `ticks ${mapTickValues(1.1, 16.6)}`);
  assert(String(mapTickValues(-2, 10)) === '0,5,10', `signed ticks ${mapTickValues(-2, 10)}`);
  const markup = mapLegendMarkup({ units: 'mm' }, {}, { lo: 0, hi: 20, clipped: false });
  assert(markup.includes('style="left:50.0%">10<'), 'tick not placed at its value');
});

test('RdBu labels zero at the middle of an asymmetric signed range', () => {
  const { mapLegendMarkup } = load(['mapUnits', 'mapTickValues', 'mapLegendMarkup'],
    { SUGGESTION_MEASURES: {}, esc: x => x, fmtNum: String });
  const markup = mapLegendMarkup({ units: '°C' }, { variable: 'TMP' },
    { lo: -2, hi: 10, clipped: false }, 'RdBu');
  assert(markup.includes('style="left:50.0%">0</span>'), 'zero tick not at the middle');
});

test('no-data note ignores missing cells outside the place', () => {
  const { noDataNote } = load(['noDataNote'], { fmtNum: String });
  assert(noDataNote([NaN, 4, NaN], [0, 1, 0], 'Phoenix') === '', 'outside cells counted');
  assert(noDataNote([NaN, 4, NaN], [1, 1, 0], 'Phoenix') ===
    '1 cell in Phoenix has no data', 'inside cell not counted');
});

test('display mask counts buffered cells using the answer outline', () => {
  const { mapInsideRing, mapInsideGeometry, mapDisplayMask, noDataNote } = load(
    ['mapInsideRing', 'mapInsideGeometry', 'mapDisplayMask', 'noDataNote'], { fmtNum: String });
  const geometry = { type: 'Buffer', km: 20, geometry: { type: 'Polygon',
    coordinates: [[[0,0],[1,0],[1,1],[0,1],[0,0]]] } };
  const grid = { lats: [0.5], lons: [0.5, 1.1, 2], values: [1, NaN, NaN] };
  const mask = mapDisplayMask(grid, { geometry });
  assert(String(mask) === '1,1,0', `wrong buffer mask ${mask}`);
  assert(noDataNote(grid.values, mask, 'the place') ===
    '1 cell in the place has no data', 'buffered missing cell lost');
});

test('a curvilinear grid with a coordinate per cell is masked cell by cell', () => {
  const { mapDisplayMask } = load(['mapInsideRing', 'mapInsideGeometry', 'mapDisplayMask']);
  const geometry = { type: 'Polygon', coordinates: [[[0,0],[1,0],[1,1],[0,1],[0,0]]] };
  /* Lambert cells: lats[i], lons[i] is cell i, not an axis. */
  const grid = { shape: [2, 2], lats: [0.5, 0.5, 1.5, 1.5], lons: [0.5, 1.5, 0.5, 1.5], values: [1, 2, 3, 4] };
  const mask = mapDisplayMask(grid, { geometry });
  assert(mask && mask.length === 4, `mask length ${mask?.length}, wanted one per cell`);
  assert(String(mask) === '1,0,0,0', `wrong mask ${mask}`);
});

test('north-up flips per-cell coordinates by row, with their cells', () => {
  const { northUp } = load(['northUp']);
  /* 2 rows x 3 cols, south row first; cell i sits at (lats[i], lons[i]). */
  const d = { shape: [2, 3], values: [1, 2, 3, 4, 5, 6],
    lats: [10, 10.1, 10.2, 11, 11.1, 11.2], lons: [0, 1, 2, 0.3, 1.3, 2.3] };
  const u = northUp(d);
  assert(String(u.values) === '4,5,6,1,2,3', `values ${u.values}`);
  assert(String(u.lats) === '11,11.1,11.2,10,10.1,10.2', `lats ${u.lats}`);
  assert(String(u.lons) === '0.3,1.3,2.3,0,1,2', `lons ${u.lons}`);
});

const curved = { shape: [3, 3], lats: [2,2,2, 1,1,1, 0,0,0],
  lons: [0,1,2, 0.2,1.2,2.2, 0.4,1.4,2.4], values: [1,2,3,4,5,6,7,8,9] };
test('regridForDisplay leaves a regular grid untouched', () => {
  const { regridForDisplay } = load(['regridForDisplay']);
  const regular = { shape: [2,2], lats: [1,0], lons: [0,1], values: [1,2,3,4] };
  assert(regridForDisplay(regular) === regular, 'regular grid was copied');
});
test('a 3×3 Lambert-like grid becomes a regular grid whose pixels carry their native cell', () => {
  const { regridForDisplay } = load(['regridForDisplay']);
  const got = regridForDisplay(curved);
  assert(got.lats.length === got.shape[0] && got.lons.length === got.shape[1], 'axes are not regular');
  assert(got.native.index.some(i => i >= 0), 'no native cells carried');
  got.native.index.forEach((i, k) => { if (i >= 0) assert(got.values[k] === curved.values[i], `pixel ${k}`); });
});
test('pixels beyond 0.75 of the spacing from any centre are empty', () => {
  const { regridForDisplay } = load(['regridForDisplay']);
  const got = regridForDisplay({ shape: [2,2], lats: [0,0,4,4], lons: [0,1,0,1], values: [1,2,3,4] });
  const k = got.lats.findIndex(x => Math.abs(x - 2) < 0.5) * got.shape[1];
  assert(k >= 0 && got.native.index[k] === -1 && got.values[k] === null, 'gap was smeared');
});
test('the mask follows the native cell', () => {
  const { regridForDisplay } = load(['regridForDisplay']);
  const got = regridForDisplay({ ...curved, mask: [1,0,0,0,0,0,0,0,0] });
  got.native.index.forEach((i, k) => assert(got.mask[k] === (i < 0 ? 0 : Number(i === 0)), `mask pixel ${k}`));
});
test('a click on a regridded map reads the native cell', () => {
  const { regridForDisplay, mapCellAtLngLat } = load(['regridForDisplay', 'mapCellAt', 'mapCellAtLngLat']);
  const got = regridForDisplay(curved);
  const edges = { w: got.lons[0] - 0.5, e: got.lons.at(-1) + 0.5,
    n: got.lats[0] + 0.5, s: got.lats.at(-1) - 0.5 };
  const found = mapCellAtLngLat(got, edges, 1.2, 1);
  assert(found.value === 5 && found.lat === 1 && found.lon === 1.2, `native click ${JSON.stringify(found)}`);
});

test('a regular grid whose source names the archive reads and zooms without a native index', () => {
  const { mapCellAt, subGrid } = load(['mapCellAt', 'subGrid']);
  const grid = { shape: [2, 2], lats: [11, 10], lons: [20, 21], values: [1, 2, 3, 4], source: 'https://example/2023.zarr' };
  const found = mapCellAt(grid, 0.9, 0.9);
  assert(found.value === 4 && found.lat === 10 && found.lon === 21, `regular click ${JSON.stringify(found)}`);
  const block = subGrid(grid, { r0: 1, r1: 1, c0: 0, c1: 1 });
  assert(block.source === grid.source && block.values.join() === '3,4', 'zoom lost the archive or the cells');
});
test('regridding keeps the archive name and carries the native cells apart from it', () => {
  const { regridForDisplay } = load(['regridForDisplay']);
  const got = regridForDisplay({ ...curved, source: 'https://example/hrrr.grib2' });
  assert(got.source === 'https://example/hrrr.grib2', 'archive name overwritten');
  assert(got.native?.index?.some(i => i >= 0), 'native index missing');
});

test('the clip canvas is fine on both sides, however narrow the grid', () => {
  const { clipSize } = load(['clipSize']);
  const narrow = clipSize(4, 64);
  assert(narrow.width >= 1000 && narrow.height >= 1000, `narrow grid clipped at ${narrow.width}x${narrow.height}`);
  const pow2 = (n) => n > 1 && (n & (n - 1)) === 0;
  for (const [w, h] of [[4, 64], [1024, 1024], [512, 2048], [1468, 483]]) {
    const got = clipSize(w, h);
    assert(!pow2(got.width) && !pow2(got.height), `power-of-two side ${got.width}x${got.height} blacks out MapLibre`);
  }
  const big = clipSize(3000, 1500);
  assert(big.width <= 2048 && big.height >= 1000 && big.height <= 2048, `large grid ${big.width}x${big.height}`);
});
test('a place outline that keeps no grid cell follows the reader mask fallback', () => {
  const { mapInsideRing, mapInsideGeometry, mapDisplayMask } = load(
    ['mapInsideRing', 'mapInsideGeometry', 'mapDisplayMask']);
  const geometry = { type: 'Polygon', coordinates: [[[10,10],[11,10],[11,11],[10,11],[10,10]]] };
  assert(mapDisplayMask({ lats: [0], lons: [0] }, { geometry }) === null,
    'display applied a mask the answer reader dropped');
});

test('drawing outline drops holes and polygons below one percent of the largest', () => {
  const { drawingOutline } = load(['drawingOutline']);
  const large = [[0,0],[10,0],[10,10],[0,10],[0,0]];
  const hole = [[2,2],[3,2],[3,3],[2,3],[2,2]];
  const sliver = [[20,0],[20.1,0],[20.1,0.1],[20,0.1],[20,0]];
  const result = drawingOutline({ type: 'MultiPolygon', coordinates: [[large, hole], [sliver]] });
  assert(result.type === 'Polygon' && result.coordinates.length === 1 &&
    JSON.stringify(result.coordinates[0]) === JSON.stringify(large), 'drawing rings changed');
});

test('an outline projects centre and north edge to Mercator image pixels', () => {
  const { outlinePixels } = load(['outlinePixels']);
  const edges = { w: -1, e: 1, n: 2, s: -2 };
  const square = { type: 'Polygon', coordinates: [[[-0.5, -0.5], [0.5, -0.5],
    [0.5, 0.5], [-0.5, 0.5], [-0.5, -0.5]]] };
  const ring = outlinePixels(square, edges, 100, 100)[0];
  assert(ring.length === 5 && ring[0][0] === 25 && Math.abs(ring[0][1] - 62.5) < 0.1,
    JSON.stringify(ring[0]));
  const north = outlinePixels({ type: 'Polygon', coordinates: [[[-1, 2], [0, 2], [0, 1], [-1, 2]]] },
    edges, 100, 100)[0];
  assert(Math.abs(north[0][1]) < 1e-8, JSON.stringify(north[0]));
});

test('popup cell is absent outside the outline even inside a kept cell', () => {
  const { mapInsideRing, mapInsideGeometry, mapCellAt, mapPopupCell } = load(
    ['mapInsideRing', 'mapInsideGeometry', 'mapCellAt', 'mapPopupCell']);
  const grid = { shape: [1, 1], lats: [0], lons: [0], values: [5] };
  const edges = { w: -0.5, e: 0.5, n: 0.5, s: -0.5 };
  const outline = { type: 'Polygon', coordinates: [[[-0.1, -0.1], [0.1, -0.1],
    [0.1, 0.1], [-0.1, 0.1], [-0.1, -0.1]]] };
  assert(mapPopupCell(grid, edges, outline, 0, 0)?.value === 5, 'inside cell missing');
  assert(mapPopupCell(grid, edges, outline, 0.4, 0.4) === null, 'outside popup');
});

test('grid summary uses the legend display units', () => {
  const { mapDisplay, viewHead } = load(['mapDisplay', 'viewHead'], { esc: x => x, fmtNum: String });
  const html = viewHead({ values: [290, 292], summary: { min: 290, mean: 291, max: 292,
    count: 2 }, units: 'K', shape: [1, 2] }, { variable: 'TMP' });
  assert(html.includes('°C') && html.includes('16.85') && !html.includes('290.00'), html);
});

test('a clicked longitude and latitude reads the containing cell', () => {
  const { mapCellAt, mapCellAtLngLat } = load(['mapCellAt', 'mapCellAtLngLat']);
  const grid = { shape: [2, 2], lats: [11, 10], lons: [20, 21], values: [1, 2, 3, 4] };
  const edges = { w: 19.5, e: 21.5, n: 11.5, s: 9.5 };
  const found = mapCellAtLngLat(grid, edges, 21, 10);
  assert(found.row === 1 && found.col === 1 && found.value === 4, 'wrong click cell');
  assert(mapCellAtLngLat(grid, edges, 22, 10) === null, 'outside click returned a cell');
});

test('a small whole-number count keeps every step on the ramp', () => {
  const { rampBounds } = load(['rampBounds']);
  /* Phoenix storm days per cell, 2026-12-09: 2,948 zeros, 490 ones, 65 twos.
     Capped at the 98th percentile, the twos took the ones' colour. */
  const values = [...Array(2948).fill(0), ...Array(490).fill(1), ...Array(65).fill(2), null];
  const b = rampBounds(values);
  assert(b.lo === 0 && b.hi === 2 && !b.clipped, JSON.stringify(b));
  const smooth = Array.from({ length: 1000 }, (_, i) => i / 10);
  assert(rampBounds(smooth).clipped, 'a continuous field is still clipped');
});

test('a Kelvin series is shown in degrees Celsius, and only a Kelvin one', () => {
  const { seriesDisplay } = load(['seriesDisplay']);
  const k = seriesDisplay([{ label: '1980', value: 303.29, cells: 4 }, { label: '1981', failed: true, why: 'x' }], 'K', true);
  assert(k.units === '°C' && Math.abs(k.series[0].value - 30.14) < 1e-9 && k.series[0].cells === 4, JSON.stringify(k));
  assert(k.series[1].failed && k.zeroBaseline === false, 'a failed period or the baseline changed wrongly');
  const mm = seriesDisplay([{ label: '1980', value: 12 }], 'mm', true);
  assert(mm.units === 'mm' && mm.series[0].value === 12 && mm.zeroBaseline === true, JSON.stringify(mm));
});

test('an elapsed time reads in seconds and minutes, not milliseconds', () => {
  const { fmtElapsed } = load(['fmtElapsed']);
  assert(fmtElapsed(95069) === '1 min 35 s', fmtElapsed(95069));
  assert(fmtElapsed(36000) === '36 s', fmtElapsed(36000));
  assert(fmtElapsed(420) === '0.4 s', fmtElapsed(420));
  assert(fmtElapsed(3725000) === '1 h 2 min', fmtElapsed(3725000));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
