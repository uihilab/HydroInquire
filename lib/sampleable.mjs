// lib/sampleable.mjs
// Refuse sampled answers when the interval would hide a different failure.
import { maxIndependent, daysFor } from './pilot.mjs';

// These are judgement calls awaiting measurement, not measured values. Task 7
// probes real fields before either cutoff can be defended as a data threshold.
const TAIL_THRESHOLD = 3.0;
const INDEPENDENCE_FLOOR = 10;

const opReasons = {
  max: 'A sampled maximum can only understate: it cannot overshoot a peak it did not read. budget.mjs:269 measured a daily maximum from 00Z alone at 6.82 K low on average, 12.82 K at worst, over Paris.',
  min: 'A sampled minimum can only overstate: it cannot include a low value it did not read.',
  percentile: 'A percentile measures the tail, and a sample of days thins it -- most of all when the tail is seasonal, as a rainfall tail is. The value would depend on which days were read, so it is not offered.',
  trend: 'A slope fitted to sampled days is a different estimator with a different variance, not a cheaper fit of the same trend.',
};

export function sampleable({ query, stats, character, windowDays }) {
  for (const op of [query.resample?.op, query.reduce?.op]) {
    if (opReasons[op]) return { ok: false, why: opReasons[op] };
  }

  /* The offer arithmetic is the standard error of a MEAN: daysFor inverts
     sigma/sqrt(n), and /api/sampled answers with the mean of the sampled days.
     sum, count and std passed the blacklist above and were answered with that
     mean -- a mean daily total presented as a window total. A whitelist cannot
     drift from the arithmetic the way a blacklist did. */
  const op = query.resample?.op ?? query.reduce?.op;
  if (op && op !== 'mean')
    return { ok: false, why: `A sampled answer is the mean of the days read, and "${op}" is not a mean. Sampling would answer a different question.` };

  /* Called twice per request, and the first time there is nothing measured
     yet. Whether a percentile can be sampled depends on the question and not
     on the data, so /api/pilot asks that before it reads a byte -- and a
     refusal that first spent bytes would be the opposite of the point. With no
     stats, the op rules above are the whole answer. */
  if (!stats) return { ok: true, why: null };

  const independent = maxIndependent({ windowDays, rho: stats.rho });
  if (independent < INDEPENDENCE_FLOOR) {
    return { ok: false, why: `The window holds only ${independent} independent sample${independent === 1 ? '' : 's'}; fewer than ${INDEPENDENCE_FLOOR} cannot support a sampled interval.` };
  }

  if (stats.tailRatio > TAIL_THRESHOLD) {
    if (character?.character === 'smooth') {
      return { ok: false, why: `The model calls this field smooth (${character.why}), but the measurement finds a heavy tail (p99 ratio ${stats.tailRatio}). They disagree, so sampling is refused.` };
    }
    return { ok: false, why: `The measured heavy tail (p99 ratio ${stats.tailRatio}) makes a sampled mean unstable.` };
  }

  if (character?.sampleable === false) {
    return { ok: false, why: `The model refuses sampling: "${character.why}"` };
  }

  return { ok: true, why: null };
}

export function offerFor({ stats, windowDays, tolerances }) {
  return tolerances.map((tolerance) => {
    const days = daysFor({ sigma: stats.sigma, tolerance });
    if (!(tolerance > 0)) {
      return { tolerance, days, ok: false, why: 'A tolerance must be positive.' };
    }
    if (days >= windowDays) {
      return { tolerance, days, ok: false, why: 'The whole window is needed; there is nothing to save.' };
    }
    return { tolerance, days, ok: true, why: null };
  });
}
