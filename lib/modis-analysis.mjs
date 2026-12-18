import { polygonMask } from './reduce.mjs';

const DEG = Math.PI / 180;
const EARTH_RADIUS_M = 6371007.181;
function areaForCell(lat) {
  const half = 0.25 * DEG;
  return EARTH_RADIUS_M ** 2 * (0.5 * DEG) *
    (Math.sin((lat * DEG) + half) - Math.sin((lat * DEG) - half));
}

function slope(points) {
  const mx = points.reduce((s, p) => s + p.year, 0) / points.length;
  const my = points.reduce((s, p) => s + p.meanK, 0) / points.length;
  const xx = points.reduce((s, p) => s + (p.year - mx) ** 2, 0);
  if (!xx) return 0;
  return points.reduce((s, p) => s + (p.year - mx) * (p.meanK - my), 0) / xx;
}

/* Each day repeats its 8-day composite's temperature. Count distinct source
   composites, not the repeated days, when the requested operation is count. */
function compositeKey(date) {
  const year = Number(date.slice(0, 4));
  const day = Math.floor((Date.parse(`${date}T00:00:00Z`) - Date.UTC(year, 0, 1)) / 86400000);
  return `${year}:${Math.floor(day / 8)}`;
}

function accumulator() {
  return { sum: 0, sum2: 0, weight: 0, min: Infinity, max: -Infinity,
    count: 0, lastComposite: null, countArea: 0, samples: [], years: new Map() };
}

function add(acc, date, value, weight, op) {
  acc.sum += value * weight;
  acc.sum2 += value * value * weight;
  acc.weight += weight;
  acc.min = Math.min(acc.min, value);
  acc.max = Math.max(acc.max, value);
  if (op === 'count') {
    const composite = compositeKey(date);
    if (composite !== acc.lastComposite) { acc.count += 1; acc.lastComposite = composite; }
  }
  if (op === 'percentile') acc.samples.push(value, weight);
  if (op === 'trend') {
    const year = Number(date.slice(0, 4));
    const yearly = acc.years.get(year) ?? { sum: 0, weight: 0 };
    yearly.sum += value * weight;
    yearly.weight += weight;
    acc.years.set(year, yearly);
  }
}

function merge(target, source, factor) {
  target.sum += source.sum * factor;
  target.sum2 += source.sum2 * factor;
  target.weight += source.weight * factor;
  target.min = Math.min(target.min, source.min);
  target.max = Math.max(target.max, source.max);
  target.count += source.count * factor;
  target.countArea += factor;
  for (let i = 0; i < source.samples.length; i += 2)
    target.samples.push(source.samples[i], source.samples[i + 1] * factor);
  for (const [year, row] of source.years) {
    const held = target.years.get(year) ?? { sum: 0, weight: 0 };
    held.sum += row.sum * factor;
    held.weight += row.weight * factor;
    target.years.set(year, held);
  }
}

function finishValue(acc, op, q) {
  if (!acc || !acc.weight) return null;
  if (op === 'mean') return acc.sum / acc.weight;
  if (op === 'std') return Math.sqrt(Math.max(0, acc.sum2 / acc.weight - (acc.sum / acc.weight) ** 2));
  if (op === 'min') return acc.min;
  if (op === 'max') return acc.max;
  if (op === 'count') return acc.countArea ? acc.count / acc.countArea : acc.count;
  if (op === 'percentile') {
    const threshold = acc.weight * q / 100;
    const ordered = acc.samples;
    /* Sort value/weight pairs in place. The pair array holds 16 bytes per
       daily value; copying objects to sort would double percentile memory. */
    const swap = (a, b) => {
      [ordered[2 * a], ordered[2 * b]] = [ordered[2 * b], ordered[2 * a]];
      [ordered[2 * a + 1], ordered[2 * b + 1]] = [ordered[2 * b + 1], ordered[2 * a + 1]];
    };
    const sink = (root, size) => {
      for (;;) {
        const left = 2 * root + 1;
        if (left >= size) return;
        const right = left + 1;
        const child = right < size && ordered[2 * right] > ordered[2 * left] ? right : left;
        if (ordered[2 * root] >= ordered[2 * child]) return;
        swap(root, child);
        root = child;
      }
    };
    const size = ordered.length / 2;
    for (let i = Math.floor(size / 2) - 1; i >= 0; i--) sink(i, size);
    for (let end = size - 1; end > 0; end--) { swap(0, end); sink(0, end); }
    let seen = 0;
    for (let i = 0; i < ordered.length; i += 2) {
      seen += ordered[i + 1];
      if (seen >= threshold) return ordered[i];
    }
    return ordered.at(-2);
  }
  if (op === 'trend') {
    const points = [...acc.years].filter(([, row]) => row.weight > 0)
      .map(([year, row]) => ({ year, meanK: row.sum / row.weight }));
    return points.length < 2 ? null : slope(points);
  }
  throw new Error(`unsupported MODIS operation ${op}`);
}

/** One accumulator per cell and requested period, built once from the plan. */
export function makeModisFold(plan) {
  const { time, months, windows, geometry } = plan;
  const { op, q } = plan.reduce;
  const periods = windows?.length ? windows : [{ label: `${time.start}–${time.end}`, ...time }];
  const allowedMonths = months?.length ? new Set(months) : null;
  const wholeArea = plan.reduce.over?.includes('lat');
  function fold(cell, date, valueK, coverage) {
    if (date < time.start || date > time.end ||
        (allowedMonths && !allowedMonths.has(Number(date.slice(5, 7))))) return;
    const period = periods.findIndex((p) => date >= p.start && date <= p.end);
    if (period < 0 || !Number.isFinite(valueK) || !(coverage > 0)) return;
    cell.accumulators ??= new Map();
    const acc = cell.accumulators.get(period) ?? accumulator();
    add(acc, date, valueK, Math.min(1, coverage), op);
    cell.accumulators.set(period, acc);
  }
  function finish(cells) {
    const kept = [...cells].filter(([, cell]) =>
      !geometry || polygonMask(geometry, [cell.lat], [cell.lon])[0]);
    if (!wholeArea) return {
      periods: periods.map((p) => ({ ...p })),
      cells: new Map(kept.map(([key, cell]) => [key, {
        lat: cell.lat, lon: cell.lon,
        values: periods.map((_, i) => finishValue(cell.accumulators?.get(i), op, q)),
      }])),
    };
    const pooled = periods.map(() => accumulator());
    const counts = periods.map(() => 0);
    for (const [, cell] of kept) for (const [index, acc] of cell.accumulators ?? []) {
      if (!(acc.weight > 0)) continue;
      merge(pooled[index], acc, areaForCell(cell.lat));
      counts[index] += 1;
    }
    return { periods: periods.map((p, i) => ({ ...p, value: finishValue(pooled[i], op, q), cells: counts[i] })),
      cells: new Map() };
  }
  return { fold, finish };
}
