// lib/pilot.mjs
// What a small sample of days says about how many days the answer needs.
//
// Pure arithmetic lets synthetic series check the interval without a store or
// model. Real data cannot reveal whether sigma or rho was estimated correctly.

/* A caller choosing another confidence level changes one argument, rather
   than a hidden multiplier in the day calculation. */
export const Z95 = 1.96;

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

/** Measure one contiguous run, where adjacent values are consecutive days. */
export function pilotStats(values) {
  const finite = Array.prototype.filter.call(values, Number.isFinite);
  return poolStats([finite]);
}

/** Pool spread and tail across blocks, but measure lag-1 only inside each block. */
export function poolStats(blocks) {
  const runs = blocks
    .map((block) => Array.prototype.filter.call(block, Number.isFinite))
    .filter((block) => block.length > 0);
  const all = runs.flat();
  const n = all.length;
  if (n === 0) return { n: 0, sigma: 0, rho: 0, nEff: 0, tailRatio: 0 };

  const m = mean(all);
  const ss = all.reduce((sum, value) => sum + (value - m) ** 2, 0);
  const sigma = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;

  /* Counting a pair across a gap between scattered blocks would invent a
     one-day relationship between unrelated observations. */
  let lagProduct = 0;
  for (const run of runs) {
    for (let i = 0; i < run.length - 1; i++)
      lagProduct += (run[i] - m) * (run[i + 1] - m);
  }
  /* Short-run estimates can reach a limit; keeping rho inside (-1, 1)
     prevents an infinite or negative decorrelation time downstream. */
  const rho = ss > 0 ? Math.max(-0.999, Math.min(0.999, lagProduct / ss)) : 0;

  /* The AR(1) correction avoids claiming the precision of n independent
     samples when consecutive days are correlated. Negative rho is floored
     at n, so an alternating run does not promise extra precision. */
  const nEff = rho <= 0 ? n : Math.max(1, n * (1 - rho) / (1 + rho));

  /* p95 misses a field with 95% zeros: its percentile stays at zero while
     spikes inflate sigma, rating that field below a normal one. p99 puts the
     rare spikes in the numerator, where this measure can detect them. */
  const sorted = [...all].sort((a, b) => a - b);
  const p99 = sorted[Math.min(n - 1, Math.floor(0.99 * (n - 1)))];
  const tailRatio = sigma > 0 ? Math.abs(p99 - m) / sigma : 0;

  return { n, sigma, rho, nEff, tailRatio };
}

/** Days of separation needed for correlation to decay to 1/e. */
export function decorrelationDays(rho) {
  if (!(rho > 0)) return 0;
  return -1 / Math.log(Math.min(rho, 0.999));
}

/** Independent days needed for a two-sided interval of +/- tolerance. */
export function daysFor({ sigma, tolerance, z = Z95 }) {
  if (!(tolerance > 0)) return Infinity;
  /* Zero spread needs one observation; zero days cannot establish a mean. */
  if (!(sigma > 0)) return 1;
  return Math.max(1, Math.ceil((z * sigma / tolerance) ** 2));
}

/** Maximum independent samples available inside the requested window. */
export function maxIndependent({ windowDays, rho }) {
  const tau = decorrelationDays(rho);
  if (tau <= 0) return Math.max(1, Math.floor(windowDays));
  /* At one tau, correlation is still 1/e. Requiring two avoids calling
     those nearby days independent. */
  return Math.max(1, Math.floor(windowDays / (2 * tau)));
}

const DAY = 86400000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Where the pilot's blocks go.
 *
 * Pure, and separated from the reading for one reason: this is the part that
 * was wrong. A block placed on calendar days alone can land in a month the
 * question filtered out -- ask for June to August and a block in January reads
 * nothing, and the pilot then reported "found no daily value" for a day it had
 * no business asking for.
 *
 * So the window is first cut into CONTIGUOUS RUNS of eligible days. With no
 * month filter that is one run. With months, it is one run per season, and a
 * block never straddles the join between two: 31 August and the following
 * 1 June are adjacent in a filtered list and ten months apart in reality, and
 * a block spanning them would measure lag-1 autocorrelation between unrelated
 * instants -- the same mistake poolStats avoids by never measuring rho across
 * the gap between blocks.
 *
 * Blocks are spread evenly and never overlap, because two blocks sharing days
 * would count them twice in a spread that is supposed to be independent.
 */
export function pilotSpans({ start, end, months = null, blocks = 10, blockDays = 5 }) {
  const from = Date.parse(`${String(start).slice(0, 10)}T00:00:00Z`);
  const to = Date.parse(`${String(end ?? start).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return [];
  if (!(blocks >= 1) || !(blockDays >= 1)) return [];

  const wanted = months?.length ? new Set(months) : null;
  const eligible = (ms) => !wanted || wanted.has(new Date(ms).getUTCMonth() + 1);

  /* Contiguous runs of eligible days. */
  const runs = [];
  let open = null;
  for (let d = from; d <= to; d += DAY) {
    if (eligible(d)) { if (open === null) open = d; }
    else if (open !== null) { runs.push([open, d - DAY]); open = null; }
  }
  if (open !== null) runs.push([open, to]);
  if (runs.length === 0) return [];

  /* Share the blocks out by how much of the eligible time each run holds, so a
     window of three equal summers gets them spread across all three rather
     than piled into the first. */
  const lengths = runs.map(([a, b]) => Math.round((b - a) / DAY) + 1);
  const total = lengths.reduce((x, y) => x + y, 0);

  const spans = [];
  for (let r = 0; r < runs.length; r++) {
    const [a, b] = runs[r];
    const runDays = lengths[r];
    /* This run's share, at least one block if it can hold one at all. */
    let want = Math.max(1, Math.round(blocks * lengths[r] / total));
    const perBlock = Math.min(blockDays, runDays);
    /* Room for `want` blocks with a block-length gap between them. */
    const fits = Math.floor((runDays + perBlock) / (2 * perBlock));
    want = Math.min(want, Math.max(0, fits));
    for (let i = 0; i < want; i++) {
      const offset = want === 1 ? 0
        : Math.floor(i * (runDays - perBlock) / (want - 1));
      spans.push({ start: isoDay(a + offset * DAY),
                   end: isoDay(a + (offset + perBlock - 1) * DAY) });
    }
  }
  return spans;
}
