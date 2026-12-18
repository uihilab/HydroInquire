import { validateEvent } from './events.mjs';
import { matchDays, NOAA_TYPES } from './storm-reports.mjs';
import { convert, unitInfo } from './units.mjs';

export const STEP_KINDS = ['place', 'points', 'station-fetch', 'fetch', 'elevation', 'model-runs', 'observations', 'anomaly', 'ensemble', 'relate', 'compare', 'difference-map', 'event', 'reports'];
export const MAX_STEPS = 12;
// IPCC AR6 WG1 SPM central observed warming, 1850–1900 to 1995–2014.
export const AR6_WARMING_1995_2014 = 0.85;

const fields = {
  place: ['name', 'widenKm', 'aroundKm'], points: ['area', 'measure', 'years', 'minYears', 'source'],
  'station-fetch': ['of', 'per', 'months'], fetch: ['ask', 'area', 'source'], elevation: ['of'],
  'model-runs': ['experiment', 'variable', 'years', 'models'], observations: ['dataset', 'source'],
  anomaly: ['of', 'baseline'], ensemble: ['of', 'spread'], relate: ['x', 'y'], compare: ['of', 'reference'],
  'difference-map': ['of', 'reference'],
  event: ['area', 'parts', 'where', 'years', 'months', 'minDays'], reports: ['of', 'types'],
};

export function outputOf(step, query, inputShape) {
  if (step.kind === 'station-fetch' && step.per === 'year') return 'series';
  if (step.kind === 'anomaly') return inputShape === 'runs' ? 'runs' : 'series';
  if (step.kind === 'fetch') {
    if (!query) return 'pending';
    if (query.windows?.length || query.per) return 'series';
    return query.reduce?.over?.length === 3 ? 'number' : 'map';
  }
  return { place: 'area', points: 'points', 'station-fetch': 'map', elevation: 'map',
    'model-runs': 'runs', observations: 'series',
    ensemble: 'series',
    relate: 'fit', compare: 'comparison', 'difference-map': 'map', event: 'days', reports: 'reports' }[step.kind];
}

export function checkSteps(steps) {
  const errors = [];
  if (!Array.isArray(steps) || !steps.length) return { ok: false, errors: ['s1: the step list is empty'] };
  if (steps.length > MAX_STEPS) errors.push(`s${MAX_STEPS + 1}: at most ${MAX_STEPS} steps are allowed`);
  const seen = new Map();
  let gapUsed = false, priorNumber = 0;
  for (const [index, step] of steps.entries()) {
    const id = step?.id ?? `s${index + 1}`;
    const number = /^s(\d+)$/.exec(id)?.[1] * 1;
    if (!number || index === 0 && number !== 1 ||
        number !== priorNumber + 1 && (gapUsed || number !== priorNumber + 2))
      errors.push(`${id}: ids must be s1, s2, … in order`);
    if (number === priorNumber + 2) gapUsed = true;
    priorNumber = number;
    if (seen.has(id)) errors.push(`${id}: duplicate step id`);
    if (!STEP_KINDS.includes(step?.kind)) { errors.push(`${id}: unknown kind ${step?.kind}`); continue; }
    for (const key of Object.keys(step))
      if (!['id', 'kind', 'title', ...fields[step.kind]].includes(key)) errors.push(`${id}: unknown field "${key}"`);
    if (!String(step.title ?? '').trim()) errors.push(`${id}: title is required`);
    const ref = (value, name, shape) => {
      const previous = seen.get(value);
      if (!previous) {
        const later = steps.findIndex((s, i) => i >= index && s?.id === value);
        errors.push(`${id}: "${name}" refers to ${value}, which ${later >= 0 ? 'comes later' : 'does not exist'}`);
      } else if (previous.output !== shape && previous.output !== 'pending')
        errors.push(`${id}: "${name}" needs ${shape}, but ${value} gives ${previous.output}`);
    };
    if (step.kind === 'place') {
      if (!String(step.name ?? '').trim()) errors.push(`${id}: name is required`);
      if (step.widenKm !== undefined && !(Number.isFinite(step.widenKm) && step.widenKm >= 0))
        errors.push(`${id}: widenKm must be non-negative`);
      if (step.aroundKm !== undefined && !(typeof step.aroundKm === 'number' &&
          Number.isFinite(step.aroundKm) && step.aroundKm > 0 && step.aroundKm <= 200))
        errors.push(`${id}: aroundKm must be a positive number no greater than 200`);
      if (step.aroundKm !== undefined && step.widenKm !== undefined && step.widenKm !== 0)
        errors.push(`${id}: aroundKm cannot be combined with non-zero widenKm`);
    } else if (step.kind === 'fetch') {
      if (!String(step.ask ?? '').trim()) errors.push(`${id}: ask is required`);
      if (step.area !== 'globe') ref(step.area, 'area', 'area');
    } else if (step.kind === 'points') {
      ref(step.area, 'area', 'area');
      if (step.measure !== 'temperature') errors.push(`${id}: measure must be temperature`);
      if (step.source != null && step.source !== 'ghcn') errors.push(`${id}: GHCN is the only station source`);
      if (!Array.isArray(step.years) || step.years.length !== 2 ||
          !step.years.every(Number.isInteger) || step.years[0] > step.years[1])
        errors.push(`${id}: years needs two ordered years`);
      if (step.minYears !== undefined && !(step.minYears > 0 && step.minYears <= 1))
        errors.push(`${id}: minYears must be between 0 and 1`);
    } else if (step.kind === 'event') {
      ref(step.area, 'area', 'area');
      for (const error of validateEvent({ parts: step.parts, where: step.where,
        unit: 'day', ...(step.minDays === undefined ? {} : { minDays: step.minDays }) }))
        errors.push(`${id}: ${error}`);
      if (!Array.isArray(step.years) || step.years.length !== 2 ||
          !step.years.every(Number.isInteger) || step.years[0] > step.years[1])
        errors.push(`${id}: years needs two ordered years`);
      if (!Array.isArray(step.months) || !step.months.length ||
          !step.months.every((month) => Number.isInteger(month) && month >= 1 && month <= 12) ||
          new Set(step.months).size !== step.months.length)
        errors.push(`${id}: months must be distinct calendar months`);
    } else if (step.kind === 'reports') {
      ref(step.of, 'of', 'days');
      if (step.types !== undefined && (!Array.isArray(step.types) ||
          step.types.some((type) => !NOAA_TYPES.includes(type))))
        errors.push(`${id}: reports types must be NOAA types; invalid: ${
          (step.types ?? []).filter((type) => !NOAA_TYPES.includes(type)).join(', ')}`);
    } else if (step.kind === 'station-fetch') {
      ref(step.of, 'of', 'points');
      if (step.per !== undefined && step.per !== 'year') errors.push(`${id}: per must be year`);
      if (step.per === 'year' && (!Array.isArray(step.months) || !step.months.length ||
          !step.months.every((m) => Number.isInteger(m) && m >= 1 && m <= 12) ||
          new Set(step.months).size !== step.months.length))
        errors.push(`${id}: months must be distinct calendar months`);
    }
    else if (step.kind === 'elevation') {
      const previous = seen.get(step.of);
      if (previous?.output !== 'points' && previous?.output !== 'map' && previous?.output !== 'pending')
        ref(step.of, 'of', 'map');
      else if (!previous) ref(step.of, 'of', 'map');
    }
    else if (step.kind === 'model-runs') {
      if (step.experiment !== 'historical' || step.variable !== 'tas') errors.push(`${id}: CMIP6 needs historical tas`);
      if (!Array.isArray(step.years) || step.years.length !== 2 || !step.years.every(Number.isInteger) || step.years[0] > step.years[1])
        errors.push(`${id}: years needs two ordered years`);
      if (step.models !== undefined && (!Array.isArray(step.models) || !step.models.every((m) => typeof m === 'string')))
        errors.push(`${id}: models must be names`);
    } else if (step.kind === 'observations') {
      if (step.dataset !== 'hadcrut5' && !/^https?:\/\//.test(step.source ?? ''))
        errors.push(`${id}: choose HadCRUT5 or a CSV link`);
    } else if (step.kind === 'anomaly') {
      const previous = seen.get(step.of);
      if (previous?.output !== 'runs' && previous?.output !== 'series' && previous?.output !== 'pending')
        ref(step.of, 'of', 'series');
      else if (!previous) ref(step.of, 'of', 'series');
      if (!Array.isArray(step.baseline) || step.baseline.length !== 2 ||
          !step.baseline.every(Number.isInteger) || step.baseline[0] > step.baseline[1])
        errors.push(`${id}: baseline needs two ordered years`);
    } else if (step.kind === 'ensemble') {
      ref(step.of, 'of', 'runs');
      if (!Array.isArray(step.spread) || step.spread.length !== 2 ||
          !step.spread.every((n) => Number.isFinite(n) && n >= 0 && n <= 100) || step.spread[0] >= step.spread[1])
        errors.push(`${id}: spread needs two ordered percentiles`);
    } else if (step.kind === 'relate') { ref(step.x, 'x', 'map'); ref(step.y, 'y', 'map'); }
    else if (step.kind === 'difference-map') {
      if (step.reference !== undefined && step.reference !== 0 && step.reference !== 1)
        errors.push(`${id}: reference must be 0 or 1`);
      if (!Array.isArray(step.of) || step.of.length !== 2)
        errors.push(`${id}: difference-map needs exactly two maps`);
      for (const value of step.of ?? []) ref(value, 'of', 'map');
    }
    else {
      if (step.reference !== undefined && (step.reference !== 0 && step.reference !== 1))
        errors.push(`${id}: reference must be 0 or 1`);
      const shapes = (step.of ?? []).map((value) => seen.get(value)?.output);
      const stormPair = step.of?.length === 2 && shapes.includes('days') && shapes.includes('reports');
      if (!Array.isArray(step.of) || step.of.length < 2) errors.push(`${id}: compare needs at least two series`);
      for (const value of step.of ?? []) ref(value, 'of', stormPair ? seen.get(value)?.output : 'series');
    }
    seen.set(id, { output: outputOf(step, undefined, seen.get(step.of)?.output) });
  }
  if (steps.at(-1)?.kind === 'place') errors.push(`${steps.at(-1).id}: the list cannot end on a place`);
  return { ok: errors.length === 0, errors };
}

const GRAVITY = 9.80665;
export function elevationFrom(map) {
  return { ...map, values: map.values.map((v) => v == null ? null : v / GRAVITY), units: 'm' };
}

export function stationElevation(input) {
  const source = input.stations ?? input.points ?? [];
  const stations = source.filter((s) => Number.isFinite(s.elevation) && s.elevation !== -999.9);
  return { values: stations.map((s) => s.elevation), lats: stations.map((s) => s.lat),
    lons: stations.map((s) => s.lon), ids: stations.map((s) => s.id), units: 'm', stations };
}

export function fallbackSteps(steps, pointsId, reason, counts = {}) {
  const points = steps.find((s) => s.id === pointsId);
  const station = steps.find((s) => s.kind === 'station-fetch' && s.of === pointsId);
  if (!points || !station) throw new Error(`${pointsId}: station steps are missing`);
  const fetch = { id: pointsId, kind: 'fetch', title: 'Read ERA5 temperature in each grid cell',
    ask: `${points.years[0]}–${points.years[1]} mean 2 m temperature, one value per grid cell`,
    area: points.area, source: 'era5' };
  const rewritten = steps.filter((s) => s.id !== station.id).map((s) => {
    if (s.id === pointsId) return fetch;
    if (s.kind === 'elevation' && [pointsId, station.id].includes(s.of))
      return { ...s, title: 'Read ERA5 cell elevations', of: pointsId };
    if (s.kind === 'relate') return { ...s, x: s.x === station.id ? pointsId : s.x,
      y: s.y === station.id ? pointsId : s.y };
    return s;
  });
  const found = counts.found ?? 0;
  const area = counts.area ?? 'the requested area';
  const finding = found === 0
    ? `We found no GHCN stations with ${points.years[0]}–${points.years[1]} temperature records ${area}.`
    : `We found ${found} GHCN stations ${area}, but ${reason}.`;
  return { notice: `Using ERA5 grid cells instead of stations. ${finding} ` +
    "That's not enough to tell how temperature changes with elevation. " +
    'So this answer uses ERA5 grid cells, whose size the read card states. Their terrain ' +
    'is smoothed over each cell, so the highest peaks are under-represented.', steps: rewritten };
}

function cells(map) {
  const { values, lats, lons, ids } = map;
  if (!Array.isArray(values) || !Array.isArray(lats) || !Array.isArray(lons))
    throw new Error('A map needs values, lats and lons');
  if (values.length === lats.length * lons.length)
    return values.map((value, i) => ({ value, lat: lats[Math.floor(i / lons.length)], lon: lons[i % lons.length], id: ids?.[i] }));
  if (values.length === lats.length && values.length === lons.length)
    return values.map((value, i) => ({ value, lat: lats[i], lon: lons[i], id: ids?.[i] }));
  throw new Error('Map values and coordinates have different lengths');
}

function spacing(coords) {
  const sorted = [...new Set(coords)].sort((a, b) => a - b);
  return Math.min(...sorted.slice(1).map((v, i) => v - sorted[i]));
}

export function relate(xMap, yMap) {
  const xs = cells(xMap), ys = cells(yMap);
  if (xMap.ids?.length && yMap.ids?.length) {
    const yById = new Map(ys.map((p) => [p.id, p]));
    return fitPoints(xs.flatMap((x) => {
      const y = yById.get(x.id);
      return y && Number.isFinite(x.value) && Number.isFinite(y.value) &&
        x.lat === y.lat && x.lon === y.lon
        ? [{ x: x.value, y: y.value, lat: x.lat, lon: x.lon }] : [];
    }), xMap, yMap);
  }
  const xLat = spacing(xs.map((p) => p.lat)), xLon = spacing(xs.map((p) => p.lon));
  const yLat = spacing(ys.map((p) => p.lat)), yLon = spacing(ys.map((p) => p.lon));
  const xArea = xLat * xLon, yArea = yLat * yLon;
  const xCoarse = xArea >= yArea;
  const coarse = xCoarse ? xs : ys, fine = xCoarse ? ys : xs;
  const latStep = xCoarse ? xLat : yLat, lonStep = xCoarse ? xLon : yLon;
  const points = [];
  for (const cell of coarse) {
    if (!Number.isFinite(cell.value)) continue;
    const matches = fine.filter((p) => Number.isFinite(p.value) &&
      Math.abs(p.lat - cell.lat) <= latStep / 2 + 1e-9 &&
      Math.abs(p.lon - cell.lon) <= lonStep / 2 + 1e-9);
    if (!matches.length) continue;
    const mean = matches.reduce((sum, p) => sum + p.value, 0) / matches.length;
    points.push({ x: xCoarse ? cell.value : mean, y: xCoarse ? mean : cell.value,
      lat: cell.lat, lon: cell.lon });
  }
  return fitPoints(points, xMap, yMap);
}

function fitPoints(points, xMap, yMap) {
  if (points.length < 2) throw new Error('A fit needs at least two shared, finite cells');
  const n = points.length;
  const mx = points.reduce((sum, p) => sum + p.x, 0) / n;
  const my = points.reduce((sum, p) => sum + p.y, 0) / n;
  let xx = 0, yy = 0, xy = 0;
  for (const p of points) { const dx = p.x - mx, dy = p.y - my; xx += dx * dx; yy += dy * dy; xy += dx * dy; }
  if (!xx || !yy) throw new Error('A fit needs variation in both maps');
  const slope = xy / xx;
  return { slope, intercept: my - slope * mx, r: xy / Math.sqrt(xx * yy), n,
    xRange: [Math.min(...points.map((p) => p.x)), Math.max(...points.map((p) => p.x))],
    points, xUnits: xMap.units, yUnits: yMap.units,
    basis: xMap.ids?.length && yMap.ids?.length ? 'stations' : 'cells',
    slopeUnits: `${yMap.units}/${xMap.units}`,
    ...(xMap.units === 'm' ? { perKm: slope * 1000 } : {}) };
}

export function anomaly(result, [startYear, endYear]) {
  if (Array.isArray(result.runs)) return { ...result, runs: result.runs.map((run) => ({
    ...run, ...anomaly(run, [startYear, endYear]),
  })), baseline: [startYear, endYear], units: 'degC' };
  const baseline = result.series.filter((p) => {
    const year = new Date((Date.parse(p.start) + Date.parse(p.end)) / 2).getUTCFullYear();
    return year >= startYear && year <= endYear && Number.isFinite(p.value);
  });
  if (!baseline.length) throw new Error(`No periods fall inside the ${startYear}–${endYear} baseline`);
  const mean = baseline.reduce((sum, p) => sum + p.value, 0) / baseline.length;
  return { ...result, series: result.series.map((p) => ({ ...p, value: p.value - mean })),
    baseline: [startYear, endYear], units: 'degC' };
}

function percentile(sorted, p) {
  const index = (sorted.length - 1) * p / 100, low = Math.floor(index);
  return sorted[low] + (sorted[Math.ceil(index)] - sorted[low]) * (index - low);
}

export function ensemble(result, spread = [5, 95]) {
  if (!result.runs?.length) throw new Error('No usable model runs remain for the ensemble');
  const years = new Map();
  for (const run of result.runs) for (const point of run.series) {
    if (!Number.isFinite(point.value)) continue;
    const values = years.get(point.start) ?? [];
    values.push(point); years.set(point.start, values);
  }
  const ordered = [...years].sort(([a], [b]) => a.localeCompare(b));
  const series = ordered.map(([, points]) => ({ start: points[0].start, end: points[0].end,
    value: points.reduce((sum, p) => sum + p.value, 0) / points.length }));
  const band = ordered.map(([, points]) => {
    const values = points.map((p) => p.value).sort((a, b) => a - b);
    return { start: points[0].start, end: points[0].end,
      lo: percentile(values, spread[0]), hi: percentile(values, spread[1]) };
  });
  return { series, band, n: result.runs.length, units: result.units ?? 'degC', baseline: result.baseline };
}

const DAY_MS = 86400000;
const minuteStart = (point) => Math.floor(Date.parse(point.start) / 60000) * 60000;
const periodEnd = (point, step, start = minuteStart(point)) => /^\d{4}-\d{2}-\d{2}$/.test(point?.end ?? '')
  ? Date.parse(point.end) + DAY_MS : start + step;

function seriesStep(series) {
  const starts = [...new Set(series.map(minuteStart).filter(Number.isFinite))].sort((a, b) => a - b);
  const gaps = starts.slice(1).map((start, i) => start - starts[i]).sort((a, b) => a - b);
  if (gaps.length) return gaps[Math.floor(gaps.length / 2)];
  const point = series[0];
  if (!point) return DAY_MS;
  const duration = Date.parse(point.end) - Date.parse(point.start);
  return Number.isFinite(duration) && duration > 0 ? duration + DAY_MS : DAY_MS;
}

function stepName(ms) {
  if (ms >= 300 * DAY_MS) return 'year';
  if (ms === DAY_MS) return 'day';
  if (ms % 3600000 === 0) return ms === 3600000 ? 'hour' : `${ms / 3600000}-hour period`;
  return `${ms / 60000}-minute period`;
}

function correlation(rows) {
  if (rows.length < 3) return null;
  const aMean = rows.reduce((sum, row) => sum + row.a, 0) / rows.length;
  const bMean = rows.reduce((sum, row) => sum + row.b, 0) / rows.length;
  let aa = 0, bb = 0, ab = 0;
  for (const row of rows) {
    const a = row.a - aMean, b = row.b - bMean;
    aa += a * a; bb += b * b; ab += a * b;
  }
  return aa && bb ? ab / Math.sqrt(aa * bb) : null;
}

function comparisonStats(rows) {
  const diffs = rows.map((row) => row.diff);
  const mean = diffs.length ? diffs.reduce((sum, diff) => sum + diff, 0) / diffs.length : null;
  return { mean, bias: mean, rmse: diffs.length
    ? Math.sqrt(diffs.reduce((sum, diff) => sum + diff * diff, 0) / diffs.length) : null,
  r: correlation(rows), min: diffs.length ? Math.min(...diffs) : null,
  max: diffs.length ? Math.max(...diffs) : null, n: diffs.length };
}

const radians = (degrees) => degrees * Math.PI / 180;
function axisEdges(centres, fallback = .25) {
  if (centres.length === 1) return [centres[0] - fallback / 2, centres[0] + fallback / 2];
  return centres.map((value, i) => i ? (centres[i - 1] + value) / 2
    : value - (centres[1] - value) / 2).concat(centres.at(-1) +
      (centres.at(-1) - centres.at(-2)) / 2);
}
function area(south, north, west, east) {
  return Math.max(0, east - west) * Math.max(0, Math.sin(radians(north)) - Math.sin(radians(south)));
}
function mapGrid(map) {
  const { values, lats, lons } = map;
  cells(map); // Reuse the existing coordinate-shape check.
  const regular = values.length === lats.length * lons.length;
  if (regular) {
    const latFallback = lons.length > 1 ? Math.abs(lons[1] - lons[0]) : .25;
    const lonFallback = lats.length > 1 ? Math.abs(lats[1] - lats[0]) : .25;
    const latEdges = axisEdges(lats, latFallback), lonEdges = axisEdges(lons, lonFallback);
    const boxes = values.map((_, i) => {
      const row = Math.floor(i / lons.length), col = i % lons.length;
      return { south: Math.min(latEdges[row], latEdges[row + 1]),
        north: Math.max(latEdges[row], latEdges[row + 1]),
        west: Math.min(lonEdges[col], lonEdges[col + 1]),
        east: Math.max(lonEdges[col], lonEdges[col + 1]) };
    });
    const areas = boxes.map((box) => area(box.south, box.north, box.west, box.east));
    return { regular, boxes, areas, resolution: Math.max(
      Math.abs(latEdges[1] - latEdges[0]), Math.abs(lonEdges[1] - lonEdges[0])) };
  }
  const sorted = (numbers) => [...new Set(numbers)].sort((a, b) => a - b);
  const medianGap = (numbers) => {
    const values = sorted(numbers);
    const gaps = values.slice(1).map((value, i) => value - values[i]).filter((gap) => gap > 1e-6)
      .sort((a, b) => a - b);
    return gaps.length ? gaps[Math.floor(gaps.length / 2)] : .25;
  };
  const [ny, nx] = map.shape?.length === 2 ? map.shape : [0, 0];
  const shapeGap = (axis) => {
    if (ny * nx !== values.length) return null;
    const gaps = [];
    if (axis === 'lat') for (let row = 1; row < ny; row++) for (let col = 0; col < nx; col++)
      gaps.push(Math.abs(lats[row * nx + col] - lats[(row - 1) * nx + col]));
    if (axis === 'lon') for (let row = 0; row < ny; row++) for (let col = 1; col < nx; col++)
      gaps.push(Math.abs(lons[row * nx + col] - lons[row * nx + col - 1]));
    const positive = gaps.filter((gap) => gap > 1e-6).sort((a, b) => a - b);
    return positive.length ? positive[Math.floor(positive.length / 2)] : null;
  };
  const latStep = shapeGap('lat') ?? medianGap(lats);
  const lonStep = shapeGap('lon') ?? medianGap(lons);
  return { regular, boxes: values.map((_, i) => ({
    south: lats[i] - latStep / 2, north: lats[i] + latStep / 2,
    west: lons[i] - lonStep / 2, east: lons[i] + lonStep / 2 })),
  areas: values.map((_, i) => area(lats[i] - latStep / 2, lats[i] + latStep / 2,
    lons[i] - lonStep / 2, lons[i] + lonStep / 2)),
  resolution: Math.max(latStep, lonStep) };
}

export function differenceMap(a, b, { reference: referenceIndex } = {}) {
  if (referenceIndex !== undefined && referenceIndex !== 0 && referenceIndex !== 1)
    throw new Error('The archive reference must be map 0 or 1.');
  const maps = [a, b];
  const names = { TMP: 'temperature', DPT: 'dew point', APCP: 'precipitation' };
  const variables = maps.map((map) => map.facts?.variable ?? map.variable);
  if (!variables.every(Boolean))
    throw new Error('A measurement is missing from one map. Read both maps with a stated measurement.');
  if (variables[0] !== variables[1])
    throw new Error(`Cannot compare ${names[variables[0]] ?? variables[0]} with ` +
      `${names[variables[1]] ?? variables[1]}. Choose the same measurement in both reads.`);
  const windows = maps.map((map) => map.facts?.window);
  if (!windows.every((window) => window?.start && window?.end))
    throw new Error('A period is missing from one map. Read both maps for the same dates.');
  /* Each read is planned on its own, so one may say 2022-07-01 and the other
     2022-07-01T00:00:00Z for the same day: a map is a per-day field, so days decide. */
  const day = (value) => String(value).slice(0, 10);
  if (windows.some((window) =>
    day(window.start) !== day(windows[0].start) || day(window.end) !== day(windows[0].end)))
    throw new Error('The two maps need the same period. Read both for the same dates.');
  const bboxes = maps.map((map) => map.facts?.bbox);
  if (bboxes.every(Array.isArray) && (bboxes[0].length !== bboxes[1].length ||
      bboxes[0].some((value, i) => Math.abs(value - bboxes[1][i]) > 1e-5)))
    throw new Error('The two maps need the same place. Read both for one chosen area.');
  const { displayResults, converted, target } = harmonizeSeries(maps.map((map) => ({
    units: map.units, series: map.values.map((value) => ({ value })) })), variables, true);
  const grids = maps.map(mapGrid);
  const meanArea = (grid) => grid.areas.reduce((sum, value) => sum + value, 0) / grid.areas.length;
  const coarseSide = meanArea(grids[0]) >= meanArea(grids[1]) ? 0 : 1;
  const fineSide = 1 - coarseSide, coarse = grids[coarseSide], fine = grids[fineSide];
  const coarseValues = displayResults[coarseSide].series.map((point) => point.value);
  const fineValues = displayResults[fineSide].series.map((point) => point.value);
  const rows = [], values = coarse.boxes.map((box, i) => {
    if (!Number.isFinite(coarseValues[i])) return null;
    let covered = 0, weighted = 0;
    for (let j = 0; j < fine.boxes.length; j++) {
      if (!Number.isFinite(fineValues[j])) continue;
      const other = fine.boxes[j];
      const weight = fine.regular && coarse.regular
        ? area(Math.max(box.south, other.south), Math.min(box.north, other.north),
          Math.max(box.west, other.west), Math.min(box.east, other.east))
        : other.south + (other.north - other.south) / 2 >= box.south &&
          other.south + (other.north - other.south) / 2 < box.north &&
          other.west + (other.east - other.west) / 2 >= box.west &&
          other.west + (other.east - other.west) / 2 < box.east ? fine.areas[j] : 0;
      if (weight > 0) { covered += weight; weighted += fineValues[j] * weight; }
    }
    if (covered < coarse.areas[i] * .5 || !covered) return null;
    const fineMean = weighted / covered;
    const pair = coarseSide === 0 ? [coarseValues[i], fineMean] : [fineMean, coarseValues[i]];
    const [first, second] = pair;
    const diff = referenceIndex === 1 ? first - second : second - first;
    rows.push({ a: first, b: second, diff });
    return diff;
  });
  if (!rows.length) throw new Error('The two maps share no finite cells with enough coverage. Read a larger shared area.');
  const source = maps[coarseSide];
  const sameGrid = grids[0].regular && grids[1].regular &&
    a.lats.length === b.lats.length && a.lons.length === b.lons.length &&
    a.lats.every((value, i) => value === b.lats[i]) &&
    a.lons.every((value, i) => value === b.lons[i]);
  const method = sameGrid
    ? 'matched cells on the same grid' : fine.regular && coarse.regular
      ? 'area-weighted average of finer cells onto the coarser grid'
      : 'fine curvilinear cells assigned to the coarser grid by centre';
  const { n, bias, rmse, r } = comparisonStats(rows);
  return { values, lats: source.lats, lons: source.lons, shape: source.shape,
    ...(source.mask ? { mask: source.mask } : {}),
    units: target, difference: true,
    facts: { variable: variables[0] ?? null, window: windows[0] ?? null },
    sign: referenceIndex == null ? 'second-minus-first' : 'file-minus-reference',
    method, grid: source.id ?? (coarseSide === 0 ? 'first' : 'second'),
    coarseSide, cellSize: Number(coarse.resolution.toFixed(5)), converted,
    stats: { n, bias, rmse, r } };
}

/* What compares did before units were checked: K shown as °C, anything else as it
   came. Kept for compares that use no upload, so none of them starts refusing. */
function legacyUnits(results) {
  const kelvin = results.some((r) => r.units === 'K');
  return { converted: results.filter((r) => r.units === 'K').map(() => 'K→°C'),
    displayResults: results.map((r) => r.units === 'K' ? { ...r, units: 'degC',
      series: r.series.map((p) => ({ ...p, value: Number.isFinite(p.value) ? p.value - 273.15 : p.value })) } : r),
    target: kelvin || !results[0].units ? 'degC' : results[0].units, accumulated: false };
}

function harmonizeSeries(results, variables, strict = true) {
  if (!strict) {
    try { return harmonizeSeries(results, variables, true); }
    catch { return legacyUnits(results); }
  }
  const units = results.map((r) => unitInfo(r.units));
  /* The same unit on both sides needs no table, whatever it is (%, a ratio). */
  if (units.every(Boolean) && units[0].canonical === units[1].canonical && units[0].kind !== 'temp')
    return { displayResults: results.map((r) => ({ ...r, units: units[0].canonical })),
      converted: [], target: units[0].canonical,
      accumulated: variables.includes('APCP') && units[0].kind === 'depth' };
  if (units.some((unit) => !unit?.kind))
    throw new Error('The two reads need known units before comparison. Choose reads with stated, convertible units.');
  const accumulated = variables.includes('APCP') && units.every((unit) => unit.kind === 'depth');
  const target = units.every((unit) => unit.kind === 'temp') ? 'degC'
    : accumulated ? 'mm'
    : units[0].canonical;
  let displayResults;
  try {
    displayResults = results.map((result) => ({ ...result, units: target,
      series: result.series.map((point) => ({ ...point,
        value: Number.isFinite(point.value) ? convert(point.value, result.units, target).value : point.value })) }));
    for (const result of results) convert(0, result.units, target);
  } catch {
    throw new Error(`The two reads use units ${results[0].units} and ${results[1].units} ` +
      'that cannot be compared. Choose the same measurement in compatible units.');
  }
  const converted = units.filter((unit) => unit.canonical !== target)
    .map((unit) => `${unit.canonical}→${target === 'degC' ? '°C' : target}`);
  return { displayResults, converted, target, accumulated };
}

function compareTimedSeries(results, steps, referenceIndex, variables) {
  const { displayResults, converted, target, accumulated } =
    harmonizeSeries(results, variables, referenceIndex != null);
  const coarseStep = Math.max(...steps), fineStep = Math.min(...steps);
  const coarseSide = steps[0] >= steps[1] ? 0 : 1;
  const fineSide = 1 - coarseSide;
  const series = displayResults.map((result) => new Map(result.series.map((point) => [minuteStart(point), point])));
  const starts = displayResults.map((result) => result.series.map(minuteStart)
    .filter(Number.isFinite).sort((a, b) => a - b));
  if (starts.some((list) => !list.length)) throw new Error('The two reads share no periods. Read both for the same dates.');
  const overlapStart = Math.max(starts[0][0], starts[1][0]);
  const overlapEnd = Math.min(...starts.map((list, i) =>
    periodEnd(series[i].get(list.at(-1)), steps[i])));
  const name = stepName(coarseStep);
  const plural = name === 'day' ? 'days' : name === 'year' ? 'years' : 'periods';
  if (overlapStart >= overlapEnd)
    throw new Error(`The two reads share no ${plural}. Read both for the same period.`);
  if (coarseStep !== fineStep && (coarseStep % fineStep !== 0))
    throw new Error('The time steps cannot be matched exactly. Read both at compatible intervals.');
  const keys = coarseStep === fineStep
    ? [...new Set([...series[0].keys(), ...series[1].keys()])].sort((a, b) => a - b)
    : [...series[coarseSide].keys()].sort((a, b) => a - b);
  const rows = [], missing = [];
  for (const start of keys) {
    if (start >= overlapEnd || periodEnd(series[coarseSide].get(start), coarseStep, start) <= overlapStart) continue;
    const coarsePoint = series[coarseSide].get(start);
    const label = coarsePoint?.label ?? (coarseStep < DAY_MS
      ? coarsePoint?.start ?? new Date(start).toISOString()
      : new Date(start).toISOString().slice(0, 10));
    let pair;
    if (coarseStep === fineStep) pair = [series[0].get(start)?.value, series[1].get(start)?.value];
    else {
      const values = [];
      for (let time = start; time < periodEnd(coarsePoint, coarseStep); time += fineStep)
        values.push(series[fineSide].get(time)?.value);
      const complete = values.every(Number.isFinite);
      const folded = complete ? values.reduce((sum, value) => sum + value, 0) /
        (accumulated ? 1 : values.length) : null;
      pair = coarseSide === 0 ? [coarsePoint?.value, folded] : [folded, coarsePoint?.value];
    }
    if (!pair.every(Number.isFinite)) { missing.push(label); continue; }
    const [a, b] = pair;
    rows.push({ label, start: coarsePoint?.start ?? new Date(start).toISOString(), a, b,
      diff: referenceIndex === 1 ? a - b : b - a });
  }
  if (!rows.length)
    throw new Error(`The two reads have no complete shared ${plural}. Read both for the same period ` +
      'and include every required finer step.');
  const fineName = stepName(fineStep), coarseName = stepName(coarseStep);
  const method = coarseStep === fineStep ? `matched ${coarseName === 'day' ? 'daily' :
    coarseName === 'year' ? 'yearly' : coarseName} values by start`
    : `${fineName === 'hour' ? 'hourly' : fineName} ${accumulated ?
      'totals summed' : 'values averaged'} to ${coarseName === 'day' ? 'days' : coarseName + 's'}`;
  return { displayResults, converted, difference: { of: [0, 1], units: target, rows, missing,
    step: coarseName, method, sign: referenceIndex == null ? 'second-minus-first' : 'file-minus-reference',
    ...comparisonStats(rows) } };
}

export function compare(results, { reference: referenceIndex } = {}) {
  if (referenceIndex !== undefined && referenceIndex !== 0 && referenceIndex !== 1)
    throw new Error('The archive reference must be series 0 or 1.');
  let difference, converted = [], displayResults = results;
  if (results.length === 2 && results.every((r) => !r.baseline && Array.isArray(r.series))) {
    const names = { TMP: 'temperature', DPT: 'dew point', APCP: 'precipitation' };
    const variables = results.map((r) => r.facts?.variable ?? r.variable);
    if (variables.every(Boolean) && variables[0] !== variables[1])
      throw new Error(`Cannot compare ${names[variables[0]] ?? variables[0]} with ` +
        `${names[variables[1]] ?? variables[1]}. Choose the same measurement in both reads.`);
    const steps = results.map((r) => seriesStep(r.series));
    if (steps.some((step) => step < 300 * DAY_MS)) {
      ({ displayResults, converted, difference } = compareTimedSeries(results, steps, referenceIndex, variables));
    } else {
    let target = 'degC';
    if (results.every((r) => r.units)) {
      ({ displayResults, converted, target } = harmonizeSeries(results, variables, referenceIndex != null));
    } else {
      if (referenceIndex != null)
        throw new Error('The two reads need known units before comparison. Choose reads with stated units.');
      converted = results.filter((r) => r.units === 'K').map(() => 'K→°C');
      displayResults = results.map((r) => r.units === 'K' ? { ...r, units: 'degC',
        series: r.series.map((p) => ({ ...p, value: Number.isFinite(p.value) ? p.value - 273.15 : p.value })) } : r);
    }
    const label = (p) => p.label ?? String(new Date((Date.parse(p.start) + Date.parse(p.end)) / 2).getUTCFullYear());
    const first = new Map(displayResults[0].series.map((p) => [label(p), p.value]));
    const second = new Map(displayResults[1].series.map((p) => [label(p), p.value]));
    const years = [], missing = [];
    for (const year of new Set([...first.keys(), ...second.keys()])) {
      const a = first.get(year), b = second.get(year);
      if (!Number.isFinite(a) || !Number.isFinite(b)) { missing.push(year); continue; }
      years.push({ label: year, a, b, diff: referenceIndex === 1 ? a - b : b - a });
    }
    if (referenceIndex != null && !years.length)
      throw new Error('The two reads share no complete years. Read both for the same period.');
    const rows = years.map((row) => ({ ...row,
      start: displayResults[0].series.find((point) => label(point) === row.label)?.start }));
    difference = { of: [0, 1], units: target, years,
      rows, step: 'year', method: 'matched yearly values by start',
      sign: referenceIndex == null ? 'second-minus-first' : 'file-minus-reference',
      ...comparisonStats(rows), missing };
    }
  }
  const windows = [[1850, 1900], [1961, 1990], [1995, 2014]];
  const reference = results.every((r) => r.baseline?.[0] === 1850 && r.baseline?.[1] === 1900)
    ? [{ window: '1995–2014', ar6: AR6_WARMING_1995_2014 }] : [];
  const table = windows.map(([start, end]) => ({
    window: `${start}–${end}`,
    values: displayResults.map((r) => {
      const bounds = r.series.filter((p) => Number.isFinite(p.value));
      if (!bounds.length ||
          Math.min(...bounds.map((p) => Date.parse(p.start))) > Date.parse(`${start}-01-01`) ||
          Math.max(...bounds.map((p) => Date.parse(p.end))) < Date.parse(`${end}-12-31`)) return null;
      const selected = r.series.filter((p) => {
        const year = new Date((Date.parse(p.start) + Date.parse(p.end)) / 2).getUTCFullYear();
        return year >= start && year <= end && Number.isFinite(p.value);
      });
      const selectedYears = new Set(selected.map((p) =>
        new Date((Date.parse(p.start) + Date.parse(p.end)) / 2).getUTCFullYear()));
      return selected.length === end - start + 1 && selectedYears.size === selected.length
        ? selected.reduce((sum, p) => sum + p.value, 0) / selected.length : null;
    }),
  })).filter((row) => row.values.every((v) => v !== null));
  return { series: displayResults, reference, table, ...(difference ? { difference, converted } : {}) };
}

/* The same count the station route asks for (stationsCanAnswer in ghcn.mjs):
   a line through a handful of cells reports a slope and r = -1 that say nothing.
   Stations are counted by that rule before they reach the fit. */
export const MIN_FIT_CELLS = 10;

function fitEnoughCells(fit) {
  if (fit.basis === 'cells' && fit.n < MIN_FIT_CELLS)
    throw new Error(`only ${fit.n} grid cells fall inside the area, too few to tell how ` +
      `one changes with the other (at least ${MIN_FIT_CELLS} are needed). Widen the area or read a finer grid.`);
  return fit;
}

export function computeStep(step, inputs) {
  const required = step.kind === 'elevation' ? [inputs?.[step.id] ? step.id : step.of]
    : step.kind === 'relate' ? [step.x, step.y]
    : step.kind === 'compare' || step.kind === 'difference-map' ? step.of : [step.of];
  for (const id of required) if (!inputs?.[id]) throw new Error(`${step.id}: missing input ${id}`);
  if (step.kind === 'elevation') return inputs[step.of]?.stations || inputs[step.of]?.points
    ? stationElevation(inputs[step.of]) : elevationFrom(inputs[step.id]);
  if (step.kind === 'relate') return fitEnoughCells(relate(inputs[step.x], inputs[step.y]));
  if (step.kind === 'anomaly') return anomaly(inputs[step.of], step.baseline);
  if (step.kind === 'ensemble') return ensemble(inputs[step.of], step.spread);
  if (step.kind === 'difference-map') {
    const result = differenceMap(inputs[step.of[0]], inputs[step.of[1]], { reference: step.reference });
    return { ...result, grid: step.of[result.coarseSide] };
  }
  if (step.kind === 'compare') {
    const results = step.of.map((id) => inputs[id]);
    const days = results.find((result) => Array.isArray(result.days) || Array.isArray(result.result?.days));
    const reports = results.find((result) => Array.isArray(result.reports) || Array.isArray(result.result?.reports));
    return days && reports ? matchDays(days, reports) : compare(results, { reference: step.reference });
  }
  throw new Error(`${step.id}: ${step.kind} is not a calculation step`);
}
