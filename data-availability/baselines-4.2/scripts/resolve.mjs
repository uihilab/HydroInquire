#!/usr/bin/env node
// resolve.mjs - resolve each fixed draft in queries.json into
// raw/resolved-<id>.json, with no model call.
//
//   node resolve.mjs                       # all Table 3 queries
//   node resolve.mjs q3 q5                 # some
//   node resolve.mjs --spec scaling.json   # the 20 Figure 8 queries
//   node resolve.mjs s-hrrr-1w             # ids starting "s-" read scaling.json
//
// It makes the same verify() call /api/reverify makes (lib/planner.mjs), then
// discovers the source and reads only what is needed to say, in plain
// coordinates, which cells and hours HydroInquire reads. The baselines read the
// resolved file and select exactly the same cells and hours.
//
// Reads lib/ only through its exports; nothing in lib/ is modified.

process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';
process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';   // any model call fails loudly

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.HYDROINQUIRE_REPO || path.resolve(HERE, '..', '..', '..');
const lib = (p) => import(pathToFileURL(path.join(REPO, 'lib', p)).href);

const { preParse, verify } = await lib('planner.mjs');
const { discover } = await lib('discovery.mjs');
const { polygonMask, axisOrder } = await lib('reduce.mjs');
const { rateFactor, rateTargetFor } = await lib('stitch.mjs');
const { costFromIndex } = await lib('sources/grib2-index.mjs');
const { selectCells } = await lib('sources/grid-select.mjs');
const { decodeTime } = await import('sciwrid-toolkit');

const RAW_DIR = process.env.BENCH_RAW_DIR ||
  path.resolve(HERE, '..', 'rerun', 'raw');

const args = process.argv.slice(2);
const specFlag = args.indexOf('--spec');
let specFile = null;
if (specFlag >= 0) { specFile = args[specFlag + 1]; args.splice(specFlag, 2); }
const want = args;
// queries.json stays the default; ids that start with "s-" (or --spec) read scaling.json.
if (!specFile) specFile = want.length && want.every((x) => x.startsWith('s-')) ? 'scaling.json' : 'queries.json';
const spec = JSON.parse(fs.readFileSync(path.resolve(HERE, specFile), 'utf8'));
const queries = spec.queries.filter((q) => !want.length || want.includes(q.id));
fs.mkdirSync(RAW_DIR, { recursive: true });

const iso = (ms) => new Date(ms).toISOString();

function unitsPlan(family, variable, op, nativeUnits) {
  const rateTarget = rateTargetFor(variable, [family]);
  const target = op === 'sum' && rateTarget ? 'mm' : rateTarget;
  let factor = 1, why = null;
  if (nativeUnits && target && nativeUnits !== target) {
    try { factor = rateFactor(family, variable, nativeUnits, target); }
    catch (e) { why = e.message; }      // HydroInquire then keeps native units
  }
  return {
    native: nativeUnits ?? null,
    target: why ? nativeUnits : (target ?? nativeUnits ?? null),
    factor: why ? 1 : factor, note: why,
  };
}

async function zarrLike(discovered, Q) {
  const { adapter, probe, query } = discovered;
  const geom = await adapter.geometryOf(probe, query);
  if (!geom) throw new Error('the query selects no cells');
  const { meta, ranges, axes } = geom;
  const dims = meta.attrs._ARRAY_DIMENSIONS ?? ['time', 'lat', 'lon'];
  const [tDim, yDim, xDim] = axisOrder(dims);
  const [tc, yc, xc] = await Promise.all([tDim, yDim, xDim].map((d) => probe.store.coord(d)));
  const times = decodeTime(tc.values, tc.attrs);
  const tR = ranges[axes.t], yR = ranges[axes.y], xR = ranges[axes.x];
  const lonsAll = xc.values;
  const wrap360 = Array.prototype.some.call(lonsAll, (v) => v > 180);
  const lats = []; for (let i = yR.i0; i <= yR.i1; i++) lats.push(Number(yc.values[i]));
  const runs = xR.runs ?? [{ i0: xR.i0, i1: xR.i1 }];
  const lonIdx = [];
  for (const r of runs) for (let i = r.i0; i <= r.i1; i++) lonIdx.push(i);
  const lons = lonIdx.map((i) => { const v = Number(lonsAll[i]); return wrap360 && v > 180 ? v - 360 : v; });
  // The same mask reduceWithStore applies: cell centre inside the outline.
  let mask = polygonMask(Q.geometry ?? null, lats, lons), maskDropped = false;
  if (mask && !mask.some((m) => m)) { mask = null; maskDropped = true; }
  const kept = [];
  if (mask) for (let y = 0; y < lats.length; y++) for (let x = 0; x < lons.length; x++)
    if (mask[y * lons.length + x]) kept.push([y, x]);
  const step = tR.step ?? 1;
  const tIdx = []; for (let i = tR.i0; i <= tR.i1; i += step) tIdx.push(i);
  return {
    kind: probe.format,
    store: discovered.source,
    array: query.variable,
    dims, axis_order_in_store: { time: tDim, lat: yDim, lon: xDim },
    shape: meta.shape, chunks: meta.chunks, dtype: meta.dtype,
    fill_value: meta.fillValue ?? null,
    scale_factor: meta.attrs.scale_factor ?? null, add_offset: meta.attrs.add_offset ?? null,
    time: {
      first_index: tR.i0, last_index: tR.i1, step,
      first: iso(times[tR.i0]), last: iso(times[tR.i1]), count: tIdx.length,
      hours_utc: tIdx.map((i) => iso(times[i])),
      rule: 'every timestep whose instant lies in [start 00:00Z, end 23:59:59.999Z]',
    },
    lat: { first_index: yR.i0, last_index: yR.i1, values: lats },
    lon: {
      index_runs: runs, values_signed: lons, stored_as_0_360: wrap360,
    },
    sub_cell_snap: !!(yR.subCell || xR.subCell),
    cells_in_rectangle: lats.length * lons.length,
    polygon_mask: mask
      ? { applied: true, rule: 'cell centre inside the outline (ray casting, holes excluded)',
        cells_kept: kept.length, kept_yx: kept }
      : { applied: false, dropped_because_it_kept_no_cell: maskDropped,
        cells_kept: lats.length * lons.length },
    cells_kept: mask ? kept.length : lats.length * lons.length,
    native_units: meta.attrs.units ?? null,
  };
}

async function gribSelection(discovered, Q) {
  const { probe, query } = discovered;
  const urls = query.urls ?? [discovered.source];
  const { selected } = costFromIndex(probe.messages, {
    variable: query.variable, level: query.level, grid: { nx: 0, ny: 0, itemsize: 4 },
  });
  if (!selected.length) throw new Error('no GRIB message matches');
  const m0 = selected[0];
  const end = m0.length === null ? '' : m0.offset + m0.length - 1;
  const res = await fetch(urls[0], { headers: { Range: `bytes=${m0.offset}-${end}` } });
  const bytes = new Uint8Array(await res.arrayBuffer());
  const { SciWridToolkit } = await import('sciwrid-toolkit');
  const tk = new SciWridToolkit();
  await tk.read(bytes);
  const v = tk.vars[0];
  const a = typeof tk.extractNative === 'function' ? await tk.extractNative(v, 0) : await tk._extractArrays(v, 0);
  const sel = selectCells(a, Q.bbox);
  if (!sel) throw new Error('bbox selects no GRIB cell');
  const kept = [];
  const runs = sel.xR.runs ?? [{ i0: sel.xR.i0, i1: sel.xR.i1 }];
  for (let y = sel.yR.i0; y <= sel.yR.i1; y++) {
    let col = 0;
    for (const r of runs) for (let x = r.i0; x <= r.i1; x++, col++)
      if (!sel.mask || sel.mask[(y - sel.yR.i0) * sel.nx + col]) kept.push(y * a.nx + x);
  }
  const curv = !!sel.curvilinear;
  const keptLat = kept.map((g) => Number(curv ? a.lats[g] : a.lats[Math.floor(g / a.nx)]));
  const keptLon = kept.map((g) => {
    const x = Number(curv ? a.lons[g] : a.lons[g % a.nx]);
    return x > 180 ? x - 360 : x;
  });
  return {
    kind: 'grib2',
    files: urls,
    idx_url_pattern: '<file url>.idx',
    message_rule: 'in each file, the .idx records with variable == `variable` and level == ' +
      '`level` (longest accumulation span kept, first duplicate kept); see message_example',
    variable: query.variable, level: query.level,
    messages_per_file: selected.length,
    message_example: { file: urls[0], n: m0.n, offset: m0.offset, length: m0.length,
      date: m0.date, variable: m0.variable, level: m0.level, kind: m0.kind },
    messages_total: selected.length * urls.length,
    grid: { nx: a.nx, ny: a.ny, curvilinear: curv },
    cell_rule: curv
      ? 'a cell is kept when its own (lat, lon) lies in bbox [minLon,minLat,maxLon,maxLat], inclusive'
      : 'cells whose lat and lon centres lie in bbox, inclusive (a bbox smaller than one cell snaps to the nearest centre)',
    cells_kept: kept.length,
    kept_grid_index_rowmajor: kept,   // y * nx + x on the native grid
    kept_lat: keptLat, kept_lon: keptLon,
    native_units: a.units || null,
  };
}

for (const q of queries) {
  process.stdout.write(`${q.id}  ${q.table3} ... `);
  // A cell may carry `hints` that replace fields of what preParse returns (scaling.json:
  // the question grammar has no day range, so the 1-week cells give hints.window directly).
  const hints = { ...preParse(q.question), ...(q.hints ?? {}) };
  const r = await verify({ ...q.draft }, hints, { pinned: true, question: q.question });
  if (r.errors && q.scaling) {
    // A Figure 8 query HydroInquire's planner refuses is data, not a crash: record it, do not force it.
    fs.writeFileSync(path.join(RAW_DIR, `refused-${q.id}.json`), JSON.stringify({
      schema: 'bench-compare/refused/1', id: q.id, scaling: q.scaling, question: q.question,
      stage: 'planner.verify', errors: r.errors }));
    console.log(`REFUSED by the planner: ${r.errors.join('; ')}`);
    continue;
  }
  if (r.errors) throw new Error(`${q.id}: verify refused: ${r.errors.join('; ')}`);
  const Q = r.query;
  const family = Q.source;
  const discovered = await discover(Q.candidates, Q);
  const kind = discovered.probe.format;
  const selection = kind === 'grib2'
    ? await gribSelection(discovered, Q)
    : await zarrLike(discovered, Q);
  const op = Q.reduce.op, over = Q.reduce.over ?? [];
  const perCell = !over.includes('lat');
  const units = unitsPlan(family, Q.variable, op, selection.native_units);

  const resolved = {
    schema: 'bench-compare/resolved/1',
    id: q.id, table3_row: q.table3, archive: q.archive,
    ...(q.scaling ? { scaling: q.scaling } : {}),
    question: q.question, draft: q.draft, hints,
    family, format: kind, adapter: discovered.adapter.id,
    place: {
      name: Q.region ?? q.draft.region, bbox: Q.bbox,
      bbox_order: '[minLon, minLat, maxLon, maxLat]',
      bbox_source: Q.bboxSource, outline_geojson: Q.geometry ?? null,
      outline_note: 'applied as a cell-centre mask only by the Zarr/NetCDF4 reader ' +
        '(selection.polygon_mask); the GRIB2 reader uses the bbox only',
    },
    time_window: { start: Q.time.start, end: Q.time.end, inclusive: true, tz: 'UTC', whole_days: true },
    variable: { hydroinquire: Q.variable, level: Q.level ?? null,
      array_or_message: selection.array ?? selection.variable },
    source: { urls: discovered.query.urls ?? [discovered.source], primary: discovered.source },
    selection,
    units,
    aggregation: {
      op, per_cell_map: perCell,
      definition: perCell
        ? (op === 'sum' ? 'per kept cell: sum over time of the finite values'
          : `per kept cell: ${op} over time of the finite values`)
        : (op === 'sum'
          ? 'for each timestep/message take the MEAN over the kept cells (finite values only), then SUM over timesteps/messages'
          : `${op} over every finite (timestep, kept cell) value`),
      nan_policy: 'non-finite and fill values are skipped',
      weights: 'none (unweighted; no cos-latitude weighting)',
      then: 'multiply the result by units.factor to get the units.target figure',
    },
    // Everything hydroinquire_run.mjs needs, so the timed HydroInquire run does no geocoding.
    hydroinquire: { query: Q, askedWindow: r.askedWindow, pinnedSource: family, notes: r.notes },
  };
  const file = path.join(RAW_DIR, `resolved-${q.id}.json`);
  fs.writeFileSync(file, JSON.stringify(resolved));
  console.log(`${kind}, ${selection.cells_kept} cells, ` +
    `${selection.time?.count ?? selection.messages_total} steps/messages`);
}
process.exit(0);
