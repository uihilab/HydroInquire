// lib/events.mjs
//
// An event is a rule over retained daily cell distributions. The model
// names the rule; these functions validate, count and describe it. Profiles are
// derived data, never source bytes, so editing a threshold does not fetch.

import './env.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SOURCE_FAMILIES, answerable } from './source-templates.mjs';
import { DERIVED } from './derived.mjs';
import { assertEventCellDays } from './buckets.mjs';

export function knownMeasures() {
  return new Set([...SOURCE_FAMILIES.flatMap(f => answerable(f)), ...Object.keys(DERIVED)]);
}

export const BANDS = {
  GUST: { step: 0.5, lo: 0, hi: 80, unit: 'm/s', daily: ['max', 'mean'] },
  WIND: { step: 0.5, lo: 0, hi: 80, unit: 'm/s', daily: ['max', 'mean'] },
  APCP: { step: 0.5, lo: 0, hi: 300, rangeHi: 500, unit: 'mm/day', daily: ['sum'] },
  TMP: { step: 0.5, lo: -60, hi: 60, nativeLo: 213.15, nativeHi: 333.15,
    unit: '°C', daily: ['max', 'min', 'mean'] },
  DPT: { step: 0.5, lo: -60, hi: 60, nativeLo: 213.15, nativeHi: 333.15,
    unit: '°C', daily: ['max', 'min', 'mean'] },
  HINDEX: { step: 0.5, lo: -60, hi: 60, nativeLo: 213.15, nativeHi: 333.15,
    unit: '°C', daily: ['max', 'min', 'mean'] },
  WCHILL: { step: 0.5, lo: -60, hi: 60, nativeLo: 213.15, nativeHi: 333.15,
    unit: '°C', daily: ['min'] },
  RH: { step: 1, lo: 0, hi: 100, unit: '%', daily: ['min', 'mean', 'max'] },
  VIS: { step: 100, lo: 0, hi: 20000, unit: 'm', daily: ['min'] },
  SNOD: { step: 0.01, lo: 0, hi: 5, rangeHi: 10, unit: 'm', daily: ['max', 'mean'] },
  TCDC: { step: 1, lo: 0, hi: 100, unit: '%', daily: ['mean'] },
};

export const EVENT_SCHEMA = {
  type: 'object',
  properties: {
    parts: { type: 'array', minItems: 1, maxItems: 3, items: {
      type: 'object', properties: {
        measure: { type: 'string' }, daily: { type: 'string' },
        above: { type: 'number' }, below: { type: 'number' },
      }, required: ['measure', 'daily'], additionalProperties: false,
    } },
    where: { type: 'object', properties: {
      kind: { type: 'string', enum: ['whole', 'share', 'any'] },
      share: { type: 'number' },
    }, required: ['kind'], additionalProperties: false },
    unit: { type: 'string', enum: ['day'] },
    minDays: { type: 'integer', minimum: 1, maximum: 14 },
  }, required: ['parts', 'where', 'unit'], additionalProperties: false,
};

export function validateEvent(event) {
  const errors = [];
  if (!event || typeof event !== 'object') return ['event must be an object'];
  if (!Array.isArray(event.parts) || event.parts.length < 1 || event.parts.length > 3)
    errors.push('parts must contain one to three measurements');
  else {
    const seen = new Set();
    for (const [i, part] of event.parts.entries()) {
      if (!part || !knownMeasures().has(part.measure)) {
        errors.push(`parts[${i}].measure must name a known measurement`); continue;
      }
      const band = BANDS[part.measure];
      if (!band) {
        errors.push(`parts[${i}].measure ${part.measure} has no event profile in v1`); continue;
      }
      if (seen.has(part.measure)) errors.push(`parts[${i}].measure repeats ${part.measure}`);
      seen.add(part.measure);
      if (!band.daily.includes(part.daily))
        errors.push(`parts[${i}].daily for ${part.measure} must be ${band.daily.join(' or ')}`);
      const field = part.above !== undefined ? 'above' : 'below';
      const threshold = part[field];
      if ((part.above !== undefined && part.below !== undefined) ||
          typeof threshold !== 'number' || !Number.isFinite(threshold) ||
          threshold < band.lo || threshold > (band.rangeHi ?? band.hi))
        errors.push(`parts[${i}].${field} for ${part.measure} must be one number from ` +
          `${band.lo} to ${band.rangeHi ?? band.hi} ${band.unit}`);
      if (Object.keys(part).some(k => !['measure', 'daily', 'above', 'below'].includes(k)))
        errors.push(`parts[${i}] contains an unsupported field`);
    }
  }
  if (!event.where || !['whole', 'share', 'any'].includes(event.where.kind))
    errors.push('where.kind must be whole, share or any');
  else if (event.where.kind === 'share' &&
    (typeof event.where.share !== 'number' || !Number.isFinite(event.where.share) ||
      event.where.share < 0.01 || event.where.share > 1))
    errors.push('where.share must be a number from 0.01 to 1');
  if (event.unit !== 'day') errors.push('unit must be day in v1');
  if (event.minDays !== undefined &&
    (!Number.isInteger(event.minDays) || event.minDays < 1 || event.minDays > 14))
    errors.push('minDays must be an integer from 1 to 14');
  if (Object.keys(event).some(k => !['parts', 'where', 'unit', 'minDays'].includes(k)))
    errors.push('event contains an unsupported field');
  return errors;
}

export function snap(measure, value) {
  const band = BANDS[measure];
  if (!band) throw new Error(`no event bands for ${measure}`);
  const index = Math.floor((value - band.lo) / band.step + 1e-7);
  return Math.max(band.lo, Math.min(band.hi,
    Number((band.lo + index * band.step).toFixed(2))));
}

/* How a day with missing archive files is judged. NOAA's HRRR archive lacks
   a few hourly files on many 2015-2018 days (2016-08-15 has 20 of 24), and
   dropping any such day left 132 of 153 days in 2016 unjudged (2026-12-03).
   A maximum, minimum or mean from at least 20 of 24 hours stands for the day.
   With fewer hours the day is partial: a value it did see past the threshold
   still holds, anything else is not judged. A daily sum with a gap would read
   low, so it stays missing. */
const MIN_HOURS = 20;
export function dayCoverage({ perDay, missing, daily }) {
  if (!missing) return 'full';
  if (daily === 'sum' || missing >= perDay) return 'missing';
  return perDay - missing >= Math.ceil(perDay * MIN_HOURS / 24) ? 'full' : 'partial';
}

export function buildProfile({ days, cellDays, cells, mask, partial }, measure) {
  const band = BANDS[measure];
  if (!band) throw new Error(`no event bands for ${measure}`);
  if (cellDays.length !== days.length * cells)
    throw new Error('event cell grid does not match days and cells');
  const lo = band.nativeLo ?? band.lo, hi = band.nativeHi ?? band.hi;
  const nBands = Math.round((hi - lo) / band.step) + 1;
  const kept = mask ? Array.from(mask).reduce((n, v) => n + !!v, 0) : cells;
  const out = { days: [], mean: [], bands: [], cells: kept, missing: [], partial: [] };
  for (let d = 0; d < days.length; d++) {
    const date = new Date(days[d]).toISOString().slice(0, 10);
    const counts = Array(nBands).fill(0);
    let sum = 0, finite = 0;
    for (let c = 0; c < cells; c++) {
      if (mask && !mask[c]) continue;
      const value = cellDays[d * cells + c];
      if (!Number.isFinite(value)) continue;
      sum += value; finite++;
      const index = Math.max(0, Math.min(nBands - 1,
        Math.floor((value - lo) / band.step + 1e-4)));
      counts[index]++;
    }
    out.days.push(date);
    out.mean.push(finite ? sum / finite : NaN);
    out.bands.push(counts);
    if (!finite) out.missing.push(date);
    else if (partial?.has(date)) out.partial.push(date);
  }
  return out;
}

export function profileKey(query, measure, daily) {
  /* Unlike the resumable series key, an event profile belongs to this exact
     window and outline: a recut must never mix days from another question. */
  /* 'gaps-20of24': profiles built before dayCoverage dropped any day with a
     missing file, so they must not be reused. */
  const material = JSON.stringify(['gaps-20of24',
    query.family ?? query.source ?? null, measure, daily,
    (query.bbox ?? []).map(v => Number(v).toFixed(4)),
    query.geometry ? createHash('sha256').update(JSON.stringify(query.geometry)).digest('hex') : null,
    query.time?.start ?? null, query.time?.end ?? null,
    query.windows ?? null, query.months ?? null,
  ]);
  return createHash('sha256').update(material).digest('hex').slice(0, 24);
}

const profilePath = key => join(process.env.HYDROINQUIRE_CACHE_DIR || 'cache', 'events', `${key}.json`);
const cellsPath = key => join(process.env.HYDROINQUIRE_CACHE_DIR || 'cache', 'events', `${key}.cells.f32`);
const cellsMetaPath = key => join(process.env.HYDROINQUIRE_CACHE_DIR || 'cache', 'events', `${key}.cells.json`);

export function saveCellDays(key, grid) {
  const { days, cells, cellDays, shape, lats, lons, mask } = grid;
  try { assertEventCellDays(cells, days.length); }
  catch { return false; }
  if (cellDays.length !== cells * days.length || shape[0] * shape[1] !== cells)
    throw new Error('event cell grid does not match its shape');
  mkdirSync(join(process.env.HYDROINQUIRE_CACHE_DIR || 'cache', 'events'), { recursive: true });
  writeFileSync(cellsPath(key), Buffer.from(cellDays.buffer,
    cellDays.byteOffset, cellDays.byteLength));
  writeFileSync(cellsMetaPath(key), JSON.stringify({ days, cells, shape, lats, lons,
    mask: mask ? Array.from(mask) : null }));
  return true;
}

export function loadCellDays(key) {
  try {
    const meta = JSON.parse(readFileSync(cellsMetaPath(key), 'utf8'));
    assertEventCellDays(meta.cells, meta.days.length);
    if (!Array.isArray(meta.shape) || meta.shape[0] * meta.shape[1] !== meta.cells ||
        !Array.isArray(meta.lats) || !Array.isArray(meta.lons) ||
        !((meta.lats.length === meta.shape[0] && meta.lons.length === meta.shape[1]) ||
          (meta.lats.length === meta.cells && meta.lons.length === meta.cells))) return null;
    const bytes = readFileSync(cellsPath(key));
    if (bytes.length !== meta.cells * meta.days.length * 4) return null;
    const cellDays = new Float32Array(meta.cells * meta.days.length);
    for (let i = 0; i < cellDays.length; i++) cellDays[i] = bytes.readFloatLE(i * 4);
    return { ...meta, cellDays };
  } catch { return null; }
}

const perCell = grid => grid.lats.length === grid.cells && grid.lons.length === grid.cells;
const centre = (grid, index) => {
  const row = Math.floor(index / grid.shape[1]), col = index % grid.shape[1];
  return perCell(grid) ? [grid.lats[index], grid.lons[index]]
    : [grid.lats[row], grid.lons[col]];
};

export function alignSeasonGrids(seasons, { toleranceKm = 0.5, minShared = 0.9 } = {}) {
  const reference = seasons[0];
  const { cells, shape, lats, lons } = reference;
  const mask = new Uint8Array(cells);
  const allowed = Array.from({ length: cells }, (_, c) => c)
    .filter(c => !reference.mask || reference.mask[c]);
  const centres = seasons.map(grid => Array.from({ length: grid.cells }, (_, c) => centre(grid, c)));
  const km = ([latA, lonA], [latB, lonB]) => 111.32 * Math.hypot(latA - latB,
    (lonA - lonB) * Math.cos((latA + latB) * Math.PI / 360));
  /* A cell moves by tens of metres between file versions, never by rows, and
     the two rectangles differ by an edge row or column. So the match is sought
     within two rows and columns of the same position, not across the whole
     grid: a state on the 1 km grid is 1e5 cells, and all against all would be
     1e10 comparisons a season. */
  const WINDOW = 2;
  const indices = seasons.map((grid, s) => allowed.map(c => {
    if (s === 0) return c;
    const row = Math.floor(c / shape[1]), col = c % shape[1];
    let nearest = -1, best = toleranceKm;
    for (let r = Math.max(0, row - WINDOW); r <= Math.min(grid.shape[0] - 1, row + WINDOW); r++)
      for (let k = Math.max(0, col - WINDOW); k <= Math.min(grid.shape[1] - 1, col + WINDOW); k++) {
        const i = r * grid.shape[1] + k;
        if (grid.mask && !grid.mask[i]) continue;
        const distance = km(centres[0][c], centres[s][i]);
        if (distance <= best) { nearest = i; best = distance; }
      }
    return nearest;
  }));
  let kept = 0;
  for (let i = 0; i < allowed.length; i++) {
    if (indices.every(row => row[i] >= 0)) { mask[allowed[i]] = 1; kept++; }
  }
  if (kept < minShared * allowed.length)
    throw new Error('the archive grid changed between seasons');
  const cellDays = new Float32Array(seasons.reduce((n, grid) => n + grid.days.length, 0) * cells);
  cellDays.fill(NaN);
  let dayOffset = 0;
  for (let s = 0; s < seasons.length; s++) {
    const grid = seasons[s];
    for (let d = 0; d < grid.days.length; d++)
      for (let i = 0; i < allowed.length; i++) {
        const c = allowed[i];
        if (mask[c]) cellDays[(dayOffset + d) * cells + c] =
          grid.cellDays[d * grid.cells + indices[s][i]];
      }
    dayOffset += grid.days.length;
  }
  return { cells, shape, lats, lons, mask, cellDays,
    edgeCellsDropped: allowed.length - kept };
}

export function eventMap(grids, event) {
  const errors = validateEvent(event);
  if (errors.length) throw new Error(errors.join('; '));
  const parts = event.parts.map(part => grids[part.measure]);
  if (parts.some(grid => !grid)) return null;
  const distance = ([latA, lonA], [latB, lonB]) =>
    Math.hypot(latA - latB, (lonA - lonB) * Math.cos((latA + latB) * Math.PI / 360));
  const spacing = grid => {
    const steps = [];
    for (let c = 0; c < grid.cells; c++) {
      const col = c % grid.shape[1];
      if (col + 1 < grid.shape[1]) steps.push(distance(centre(grid, c), centre(grid, c + 1)));
      if (c + grid.shape[1] < grid.cells)
        steps.push(distance(centre(grid, c), centre(grid, c + grid.shape[1])));
    }
    const finite = steps.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
    return finite.length ? finite[Math.floor(finite.length / 2)] : Infinity;
  };
  const fine = parts.reduce((best, grid) => spacing(grid) < spacing(best) ? grid : best);
  const { cells, shape, lats, lons, mask } = fine;
  const dates = fine.days.map(d => new Date(d).toISOString().slice(0, 10));
  const containing = (axis, coordinate) => {
    if (axis.length === 1) return Math.abs(coordinate - axis[0]) < 0.125 ? 0 : -1;
    for (let i = 0; i < axis.length; i++) {
      const before = i ? (axis[i - 1] + axis[i]) / 2 : axis[i] - (axis[i + 1] - axis[i]) / 2;
      const after = i < axis.length - 1 ? (axis[i] + axis[i + 1]) / 2
        : axis[i] + (axis[i] - axis[i - 1]) / 2;
      if (coordinate >= Math.min(before, after) && coordinate < Math.max(before, after)) return i;
    }
    return -1;
  };
  const byPart = parts.map(grid => {
    const same = String(grid.shape) === String(shape) &&
      String(grid.lats) === String(lats) && String(grid.lons) === String(lons);
    const curved = perCell(grid);
    const coarseSpacing = curved && !same ? spacing(grid) : null;
    const coarseCentres = curved && !same
      ? Array.from({ length: grid.cells }, (_, i) => centre(grid, i)) : null;
    const indices = same ? Array.from({ length: cells }, (_, i) => i)
      : Array.from({ length: cells }, (_, c) => {
        const [lat, lon] = centre(fine, c);
        if (!curved) {
          const row = containing(grid.lats, lat), col = containing(grid.lons, lon);
          return row < 0 || col < 0 ? -1 : row * grid.shape[1] + col;
        }
        let nearest = -1, bestDistance = Infinity;
        for (let i = 0; i < grid.cells; i++) {
          const d = distance([lat, lon], coarseCentres[i]);
          if (d < bestDistance) { nearest = i; bestDistance = d; }
        }
        /* A nearest point across a gap is not a containing coarse cell. */
        return bestDistance <= 0.75 * coarseSpacing ? nearest : -1;
      });
    return { grid, indices, dates: new Map(grid.days.map((d, i) =>
      [new Date(d).toISOString().slice(0, 10), i])) };
  });
  const matchedFrom = event.parts.filter((_, i) => byPart[i].grid !== fine)
    .map(part => part.measure);
  const values = Array(cells).fill(0);
  for (let c = 0; c < cells; c++) {
    if ((mask && !mask[c]) || byPart.some(part => part.indices[c] < 0)) {
      values[c] = null; continue;
    }
    let run = [];
    const finish = () => {
      if (run.length >= (event.minDays ?? 1)) values[c] += run.length;
      run = [];
    };
    for (let d = 0; d < dates.length; d++) {
      const date = dates[d];
      const holds = event.parts.every((part, i) => {
        const index = byPart[i].dates.get(date);
        if (index === undefined) return false;
        const v = byPart[i].grid.cellDays[index * byPart[i].grid.cells + byPart[i].indices[c]];
        if (!Number.isFinite(v)) return false;
        const band = BANDS[part.measure];
        const threshold = snap(part.measure, part.above ?? part.below) +
          (band.nativeLo === undefined ? 0 : 273.15);
        return part.below !== undefined ? v < threshold : v >= threshold;
      });
      if (run.length && (Date.parse(date) - Date.parse(dates[run.at(-1)]) !== 86400000 ||
          date.slice(0, 7) !== dates[run.at(-1)].slice(0, 7))) finish();
      if (holds) run.push(d); else finish();
    }
    finish();
  }
  return { shape, values, lats, lons, units: 'days', ...(matchedFrom.length ? { matchedFrom } : {}) };
}

export function eventMapNote(grid, parts) {
  return (grid?.matchedFrom ?? []).map(measure => {
    const part = parts.find(p => p.measure === measure);
    const family = SOURCE_FAMILIES.find(f => f.id === part?.source);
    const km = family?.coverage?.resolutionDeg
      ? `${Math.round(family.coverage.resolutionDeg * 111)} km ` : '';
    const name = measure === 'GUST' ? 'Gust' : measure.toLowerCase();
    return `${name} was matched cell-by-cell from the ${km}grid.`;
  }).join(' ');
}

export function saveProfile(key, profile) {
  const path = profilePath(key);
  mkdirSync(join(process.env.HYDROINQUIRE_CACHE_DIR || 'cache', 'events'), { recursive: true });
  writeFileSync(path, JSON.stringify(profile));
}

export function loadProfile(key) {
  try {
    const profile = JSON.parse(readFileSync(profilePath(key), 'utf8'));
    if (!Array.isArray(profile.days) || !Array.isArray(profile.mean) ||
        !Array.isArray(profile.bands) || !Array.isArray(profile.missing) ||
        !Number.isInteger(profile.cells) || profile.cells < 0 ||
        profile.days.length !== profile.bands.length ||
        profile.days.length !== profile.mean.length ||
        !profile.bands.every(row => Array.isArray(row))) return null;
    return profile;
  } catch { return null; }
}

function partHolds(profile, index, part, where, threshold) {
  if (index < 0 || profile.missing?.includes(profile.days[index])) return null;
  if (profile.partial?.includes(profile.days[index])) {
    /* Only an extreme the hours did show: a max above, or a min below. */
    const seen = (part.daily === 'max' && part.above !== undefined) ||
      (part.daily === 'min' && part.below !== undefined);
    if (!seen || where.kind !== 'any') return null;
    return partHolds({ ...profile, partial: [] }, index, part, where, threshold) ? true : null;
  }
  const band = BANDS[part.measure];
  const nativeThreshold = band.nativeLo === undefined ? threshold : threshold + 273.15;
  const start = Math.round((nativeThreshold - (band.nativeLo ?? band.lo)) / band.step);
  const count = (part.below !== undefined
    ? profile.bands[index].slice(0, start)
    : profile.bands[index].slice(start)).reduce((n, value) => n + value, 0);
  if (where.kind === 'whole') return part.below !== undefined
    ? Number(profile.mean[index]) < nativeThreshold : Number(profile.mean[index]) >= nativeThreshold;
  if (where.kind === 'any') return count > 0;
  return count / profile.cells >= where.share;
}

export function judge(profiles, event) {
  const errors = validateEvent(event);
  if (errors.length) throw new Error(errors.join('; '));
  const snapped = Object.fromEntries(event.parts.map(p => [p.measure,
    snap(p.measure, p.above ?? p.below)]));
  const dates = new Set(event.parts.flatMap(p => profiles[p.measure]?.days ?? []));
  const days = [...dates].sort().map(date => {
    const parts = {};
    for (const part of event.parts) {
      const profile = profiles[part.measure];
      parts[part.measure] = profile
        ? partHolds(profile, profile.days.indexOf(date), part, event.where, snapped[part.measure])
        : null;
    }
    const statuses = event.parts.map(p => parts[p.measure]);
    return { date, parts, event: statuses.includes(null) ? null : false,
      allParts: !statuses.includes(null) && statuses.every(Boolean) };
  });
  const byYear = event.parts.some(p => profiles[p.measure]?.months?.length);
  const grouped = new Map();
  const zero = () => ({ episodes: 0, eventDays: 0, allParts: 0,
    partOnly: Object.fromEntries(event.parts.map(p => [p.measure, 0])),
    events: 0, onlyFirst: 0, onlySecond: 0, notJudged: 0 });
  const totals = zero();
  let run = [], runLabel = null;
  const finishRun = () => {
    if (run.length >= (event.minDays ?? 1)) {
      const season = grouped.get(runLabel);
      season.episodes++; totals.episodes++;
      season.eventDays += run.length; totals.eventDays += run.length;
      season.events += run.length; totals.events += run.length;
      for (const day of run) day.event = true;
    }
    run = [];
  };
  for (const day of days) {
    const label = byYear ? day.date.slice(0, 4) : day.date.slice(0, 7);
    if (!grouped.has(label)) grouped.set(label, { label, ...zero() });
    const season = grouped.get(label);
    const statuses = event.parts.map(p => day.parts[p.measure]);
    if (statuses.includes(null)) {
      season.notJudged++; totals.notJudged++;
    } else if (day.allParts) {
      season.allParts++; totals.allParts++;
    } else {
      for (const [i, part] of event.parts.entries()) {
        if (!statuses[i] || statuses.some((value, j) => j !== i && value)) continue;
        season.partOnly[part.measure]++; totals.partOnly[part.measure]++;
        if (event.parts.length === 2) {
          const alias = i === 0 ? 'onlyFirst' : 'onlySecond';
          season[alias]++; totals[alias]++;
        }
      }
    }
    if (day.allParts) {
      if (run.length && (runLabel !== label ||
        Date.parse(day.date) - Date.parse(run.at(-1).date) !== 86400000)) finishRun();
      run.push(day); runLabel = label;
    } else finishRun();
  }
  finishRun();
  return { snapped, days, perSeason: [...grouped.values()], totals };
}

const MEASURE_NAMES = { TMP: 'temperature', DPT: 'dew point', HINDEX: 'heat index',
  WCHILL: 'wind chill', APCP: 'precipitation', GUST: 'wind gust', WIND: 'wind speed',
  RH: 'relative humidity', VIS: 'visibility', SNOD: 'snow depth', TCDC: 'cloud cover' };
const DAILY_NAMES = { max: 'maximum', min: 'minimum', mean: 'mean', sum: 'total' };

export function describeEvent(event, snapped = {}, place = null) {
  const parts = event.parts.map(p => `daily ${DAILY_NAMES[p.daily]} ${MEASURE_NAMES[p.measure]} ` +
    `${p.below !== undefined ? '<' : '≥'} ` +
    `${Number((snapped[p.measure] ?? snap(p.measure, p.above ?? p.below)).toFixed(2))} ${BANDS[p.measure].unit}`);
  const scope = event.where.kind === 'share'
    ? `at least ${(event.where.share * 100).toFixed(0)}% of ${place ?? 'the place'}`
    : event.where.kind === 'whole' ? `the whole of ${place ?? 'the place'}`
      : `any cell in ${place ?? 'the place'}`;
  return `Met all of: ${parts.join(', ')}, for at least ${event.minDays ?? 1} ` +
    `day${(event.minDays ?? 1) === 1 ? '' : 's'} in a row, over ${scope}.`;
}

export function describeJudgement(result, event, place = null) {
  const t = result.totals;
  const solo = event.parts.map(p => `${t.partOnly[p.measure]} ${p.measure}-only days`).join('; ');
  return `${t.episodes} episode${t.episodes === 1 ? '' : 's'}, ${t.eventDays} days in total, ` +
    `${describeEvent(event, result.snapped, place)} ${solo}; ${t.notJudged} days not judged.`;
}
