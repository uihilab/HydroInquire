// lib/fidelity.mjs
//
// What would make THIS question cheaper, and what that costs in accuracy.
//
// Three authorities, deliberately separated:
//
//   viableAxes()    code  - which trades could reduce bytes at all. BINDING.
//   proposeTrades() model - which of those still answer the question. ADVISORY.
//   measureTrade()  code  - the error, in the variable's units. BINDING.
//
// The model never produces a quantity. It produces a judgement and a sentence.
// Savings come from here; errors come from the probe.
//
// The reason this split is not negotiable: on AORC one chunk holds 144
// consecutive hours and zstd cannot be partially decompressed, so reading
// every 6th hour fetches the same bytes as reading every hour. Measured on
// 2026-10-03 over Miami-Dade: 122 chunks and 768 MB at strides 1, 6, 24 and
// 144 alike; 106 chunks at 168; 54 at 336. A model reasoning about cadence
// without the chunk shape in hand proposes savings that do not exist, and
// code that prices against the real geometry drops them before anyone sees
// them.
import { selectChunks } from './chunkstats.mjs';
import { makeAcc, fold, finish } from './fold.mjs';
import { infer, STRONG_MODEL } from './infer.mjs';
import { poolStats } from './pilot.mjs';
import { sampleable, offerFor } from './sampleable.mjs';

/** The trades code can execute. Closed, because something has to run them. */
export const AXES = ['time-stride', 'window', 'source', 'space-stride'];

/**
 * Strides worth pricing, in whole days.
 *
 * Whole days because that is how a person says a cadence, and because the
 * series store holds whole days -- df22816 is the defect where partial-day
 * values reached it.
 *
 * Only a stride that clears the chunk's time span can drop a chunk, and the
 * pricing below enforces that; these are the candidates offered to it.
 * Measured on AORC over Miami-Dade, 2026-10-03, one year and one spatial
 * chunk: 61 chunks at every 6th day (a 144-hour chunk, so nothing is skipped),
 * 53 at every 7th (-13.1%), 27 at every 14th (-55.7%), 14 at every 28th
 * (-77.0%).
 *
 * Multiples of the chunk width were tried first and offered 12, 24 and 48
 * days on this store -- arithmetically fine, but it skipped the 7- and 14-day
 * strides a person would actually reach for, and left the design's own worked
 * numbers unreachable.
 */
const STRIDE_DAYS = [1, 7, 14, 28, 56];

/**
 * Sub-daily candidates, for stores fine-grained enough to honour them.
 *
 * Whole days alone were tried and they silently dropped a real capability: a
 * GRIB2 family holds one hour per file, so every 6th hour there reads a sixth
 * of the files, and ERA5 ships a 6-hourly rung whose `cheaperBy: 6` in
 * source-templates.mjs was measured rather than assumed. Offering only days
 * would have refused to price the one trade those stores are best at.
 *
 * On AORC every one of these prices at zero saving and is dropped before
 * anybody sees it, which is the division this module exists for: the
 * candidates are generous, the pricing is strict.
 */
const STRIDE_HOURS = [3, 6, 12];

/** At most this many stride rows, so the table stays readable. */
const MAX_STRIDE_ROWS = 4;

const statsFor = (meta, ranges) => selectChunks(meta, ranges).stats;

/** Replace one axis's range, leaving the others alone. */
function withAxis(ranges, axis, range) {
  const out = ranges.slice();
  out[axis] = range;
  return out;
}

export function viableAxes({ meta, ranges, timeAxis, hoursPerStep = 1 }) {
  const exact = statsFor(meta, ranges);

  if (timeAxis == null || meta.chunks[timeAxis] == null)
    return { chunkHours: null, exact, trades: [],
      why: 'This store has no time axis to read less of.' };

  const chunkSteps = meta.chunks[timeAxis];
  const chunkHours = chunkSteps * hoursPerStep;
  const tR = ranges[timeAxis];
  const steps = tR.i1 - tR.i0 + 1;

  const trades = [];

  /* Every candidate, in index units, smallest first and deduplicated: a
     12-hour stride and a 1-day stride collide on a 12-hourly store. */
  const candidates = [...new Set([
    ...STRIDE_HOURS.map((h) => Math.round(h / hoursPerStep)),
    ...STRIDE_DAYS.map((d) => Math.round(d * 24 / hoursPerStep)),
  ])].filter((s) => s > 1).sort((a, b) => a - b);

  for (const step of candidates) {
    if (trades.length >= MAX_STRIDE_ROWS) break;
    if (step >= steps) continue;
    /* A stride inside a chunk cannot drop one: every chunk still holds a
       selected index, which is what chunksOnAxis walks to find out. Priced
       anyway rather than ruled out by arithmetic here -- the price is the one
       authority, and a second rule beside it is a second thing to keep in
       agreement. */
    const s = statsFor(meta, withAxis(ranges, timeAxis, { ...tR, step }));
    if (s.bytesCompressed >= exact.bytesCompressed) continue;
    trades.push({
      axis: 'time-stride', step,
      label: `every ${fmtSpan(step * hoursPerStep)}`,
      bytes: s.bytesCompressed,
      savedFraction: 1 - s.bytesCompressed / exact.bytesCompressed,
    });
  }

  /* Half the window, which is not an approximation of the answer but a
     different question. Priced here so the card can say what it saves; never
     probed, and never given an error. */
  if (steps > chunkSteps * 2) {
    const half = { ...tR, i0: tR.i0 + Math.floor(steps / 2) };
    const s = statsFor(meta, withAxis(ranges, timeAxis, half));
    if (s.bytesCompressed < exact.bytesCompressed)
      trades.push({
        axis: 'window', range: half,
        label: 'the later half of the window',
        bytes: s.bytesCompressed,
        savedFraction: 1 - s.bytesCompressed / exact.bytesCompressed,
      });
  }

  return {
    chunkHours, exact, trades,
    why: trades.length ? null
      : `This reads ${exact.chunksTouched === 1 ? 'one chunk' : `${exact.chunksTouched} chunks`}, the minimum this store serves for that place and window. Nothing here is cheaper.`,
  };
}

/** 2 -> "2nd", 3 -> "3rd", 11 -> "11th", 21 -> "21st". */
function ordinal(n) {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] ?? 'th'}`;
}

/** Hours as the span a person would say. */
function fmtSpan(hours) {
  if (hours % 24 === 0) {
    const d = hours / 24;
    return d === 1 ? 'day' : `${ordinal(d)} day`;
  }
  return hours === 1 ? 'hour' : `${ordinal(hours)} hour`;
}

/**
 * Five of its own periods, or the trade is not being measured so much as
 * sampled once. A 14-day stride judged on an 18-day window has one sample a
 * phase, and the wide spread that follows is the probe's artifact, not the
 * trade's instability.
 */
export const MIN_PERIODS = 5;

/**
 * A probe may spend at most this fraction of what its trade would save.
 *
 * Budgeted against the SAVING and not against the read, because that is the
 * quantity the measurement protects: measuring a trade that saves 214 MB can
 * be worth 75 MB, and measuring one that saves 50 MB is not worth 38 MB.
 *
 * Half, so that taking the trade still saves at least half of what it
 * promised. This began at a fifth and that was measured, on the live store, to
 * make the feature never fire at all: discovery resolves ONE yearly AORC store
 * per candidate, so the geometry the route sees for the reported two-year
 * question is 61 chunks and 384 MB -- not the 122 and 768 MB the design's
 * worked table assumed. At a fifth, the 14-day stride's allowance was 43 MB
 * against a 75 MB probe, so every row on that card came back `unmeasured` and
 * no probe ever ran. Verified end to end on 2026-10-04.
 *
 * The looser bound that was rejected: a probe is worth it whenever
 * `trade.bytes + probe < exactBytes`, which is a fraction of 1.0. True, and
 * useless -- it permits spending the entire saving to learn that the saving
 * exists.
 */
export const PROBE_BUDGET_FRACTION = 0.5;

/**
 * What a sampling-only probe may spend, as a share of the whole read.
 *
 * Budgeted differently from a stride probe, and it has to be: how much
 * day-sampling saves depends on sigma, which is the thing the probe is being
 * read to measure. There is no saving to take a fraction of yet, so this one
 * is bounded against the read instead.
 *
 * A quarter. Fifteen days is about the least that estimates a sigma and a rho
 * worth quoting, so on a short window the probe is a large share of the read
 * and on a long one it is a rounding error: 5% of a year of AORC, 20% of
 * ninety days, and above the bound below ninety -- which is the right place to
 * stop, because by then reading the window outright costs barely more than
 * deciding whether to.
 */
const SAMPLE_PROBE_SHARE = 0.25;

export function probePlan({ trade, exactBytes, chunkSteps, totalSteps, bytesPerChunk }) {
  const nothing = (why) => ({ ok: false, windows: 0, steps: 0, bytes: 0,
    allowance: 0, why });

  if (trade.axis === 'window')
    return nothing('Narrowing the window is a different question, not an approximation of this one, so there is no error to measure.');
  if (trade.axis !== 'time-stride')
    return nothing(`"${trade.axis}" has no probe yet, so its error is unmeasured.`);

  const saved = exactBytes - trade.bytes;
  const allowance = Math.round(saved * PROBE_BUDGET_FRACTION);

  /* Whole chunks: a chunk is the atom of fetch, so a window of 4.2 chunks
     costs 5. Rounding down would price a read that does not happen. */
  const want = MIN_PERIODS * trade.step;
  const steps = Math.ceil(Math.max(want, chunkSteps) / chunkSteps) * chunkSteps;
  if (steps > totalSteps)
    return nothing(`Measuring this needs ${Math.round(steps / 24)} days and the question covers ${Math.round(totalSteps / 24)}.`);

  const perWindow = Math.round((steps / chunkSteps) * bytesPerChunk);

  /* Three windows when the budget allows, so seasons disagree visibly instead
     of being averaged; fewer when it does not.

     There was a gate here refusing a single window unless the span it needed
     already covered a quarter of the question's own window -- the idea being
     that one probe is one season and should not pass for the whole. It was
     wrong, and its own worked example proved it: the 14-day stride over two
     years needs 72 days, which is 10%, so the gate refused the one trade most
     worth measuring and fell back to offering it UNMEASURED. A measurement on
     one window, labelled as one window, is strictly more than no measurement.
     The label is what prevents the misreading; a refusal to measure is not.
     Coverage is reported -- `windows` and `steps` travel with the row -- and
     the card states both. */
  for (const windows of [3, 2, 1]) {
    const bytes = perWindow * windows;
    if (bytes <= allowance)
      return { ok: true, windows, steps, bytes, allowance, why: null };
  }

  return { ...nothing(`Measuring this would cost ${(perWindow / 1e6).toFixed(0)} MB against a budget of ${(allowance / 1e6).toFixed(0)} MB -- more than it saves is worth. Its error is unmeasured.`),
    allowance };
}

/** A phase holding fewer than this many timesteps is the probe's artifact. */
const MIN_SAMPLES_PER_PHASE = 5;

/** The op over a selection, however the selection was chosen. */
function reduceValues(values, reduce) {
  const acc = makeAcc(reduce.op, 1);
  let n = 0;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    fold(acc, 0, v);
    n++;
  }
  return n === 0 ? null : finish(acc, reduce.q)[0];
}

/**
 * What a trade costs, measured rather than modelled.
 *
 * Every subset trade is a subset of the same values, so one read measures all
 * of them: the exact answer is the op over everything collected, and the
 * trade's answer is the op over each phase offset of its stride. The spread
 * across phases is the error, and it assumes nothing about the estimator --
 * which is why a percentile, a mean and an op nobody has written yet are all
 * measured the same way.
 *
 * Samples are counted in TIMESTEPS, not values. A phase of one hour over
 * 5,041 cells holds 5,041 values and one sample; counting values would pass
 * the floor on a window that cannot support an estimate.
 */
export function measureTrade({ collected, trade, reduce }) {
  const no = (why) => ({ ok: false, exact: null, phases: [], low: null,
    high: null, samplesPerPhase: 0, why });

  if (trade.axis !== 'time-stride')
    return no(`"${trade.axis}" has no probe, so its error is unmeasured.`);

  const { values, hours } = collected;
  if (!values?.length) return no('The probe read no values.');

  const step = Math.floor(trade.step);
  if (!(step > 1)) return no('A stride of one is the exact read.');

  const base = hours[0];
  /* Bucket by phase once, carrying each phase's distinct timesteps so the
     sample count is in timesteps rather than in values. */
  const buckets = new Map();
  for (let i = 0; i < values.length; i++) {
    const phase = (hours[i] - base) % step;
    let b = buckets.get(phase);
    if (!b) buckets.set(phase, b = { values: [], steps: new Set() });
    b.values.push(values[i]);
    b.steps.add(hours[i]);
  }

  const phases = [], counts = [];
  for (let p = 0; p < step; p++) {
    const b = buckets.get(p);
    if (!b) continue;
    const v = reduceValues(b.values, reduce);
    if (v == null) continue;
    phases.push(v);
    counts.push(b.steps.size);
  }

  const samplesPerPhase = counts.length ? Math.min(...counts) : 0;
  const exact = reduceValues(values, reduce);

  if (samplesPerPhase < MIN_SAMPLES_PER_PHASE)
    return { ...no(`Each phase of this stride holds ${samplesPerPhase} reading${samplesPerPhase === 1 ? '' : 's'} on a window this size, which is too few to call a spread a measurement.`),
      exact, phases };

  return {
    ok: true, exact, phases,
    low: Math.min(...phases), high: Math.max(...phases),
    samplesPerPhase, why: null,
  };
}

/**
 * The model's answer, constrained.
 *
 * `valid` carries an enum because infer.validate checks enums but not boolean
 * types, so a reply of the string "true" would otherwise pass as a decision --
 * the gap lib/character.mjs:9 closes the same way.
 */
export const TRADES_SCHEMA = {
  type: 'object',
  required: ['trades'],
  properties: {
    trades: {
      type: 'array',
      items: {
        type: 'object',
        required: ['axis', 'valid', 'why'],
        properties: {
          axis: { type: 'string', enum: AXES },
          step: { type: 'number' },
          months: { type: 'array', items: { type: 'number' } },
          family: { type: 'string' },
          valid: { type: 'boolean', enum: [true, false] },
          why: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

const opPhrase = (reduce) => reduce?.op === 'percentile'
  ? `a ${reduce.q}th percentile` : `a ${reduce?.op ?? 'reduction'}`;

export function tradesPrompt({ question, query, ruledOut, viable }) {
  const over = (query.reduce?.over ?? []).join(', ') || 'time';
  return [
    `The question: "${question}"`,
    `It computes ${opPhrase(query.reduce)} of ${query.variable}` +
      `${query.region ? ` over ${query.region}` : ''}, pooled over ${over}, ` +
      `${query.time?.start} to ${query.time?.end}.`,
    '',
    ruledOut.length
      ? `The store's geometry already rules these out -- they fetch the same bytes: ${ruledOut.join(', ')}.`
      : 'The store\'s geometry rules nothing out.',
    '',
    'These do reduce the bytes fetched:',
    ...viable.map((t) => `  ${t.label}  ${Math.round(t.savedFraction * 100)}% fewer bytes`),
    '',
    'For each, say whether it still answers THIS question, and why, in one sentence.',
    'Consider whether the statistic depends on readings the trade would skip,',
    'the diurnal cycle, the seasonality of the quantity, and whether a coarser',
    'grid changes what the value means.',
    'You may also name a trade not listed, using the same axes.',
    'Do not calculate. Do not invent quantities. Return only JSON with a trades array.',
  ].join('\n');
}

/** A parameter code can actually execute, or the trade is dropped. */
function usable(t) {
  if (!AXES.includes(t.axis)) return false;
  if (t.axis === 'time-stride')
    return Number.isFinite(t.step) && Math.floor(t.step) > 1;
  if (t.axis === 'window')
    return Array.isArray(t.months) ? t.months.every((m) => m >= 1 && m <= 12) : true;
  return true;
}

/**
 * Which viable trades still answer the question, and why.
 *
 * ADVISORY, and that is the whole point: it chooses what is worth spending
 * probe bytes on and supplies the sentence a person reads. The savings come
 * from viableAxes and the error comes from measureTrade, so a wrong judgement
 * here costs a probe, not a number.
 *
 * STRONG_MODEL because this is judgement, which lib/infer.mjs:42 reserves for
 * it, and with an explicit timeout because infer's default of 0 means no
 * deadline at all -- the defect in 0b503cf.
 *
 * Fails soft to an empty list. The offers still render, priced and probed,
 * with their reason reading "not judged": the success bar for this feature is
 * that no card is ever a dead end, so the model cannot be load-bearing for the
 * page.
 */
export async function proposeTrades(ask, opts = {}) {
  const ask_ = opts.inferImpl ?? infer;
  try {
    const answer = await ask_(tradesPrompt(ask), {
      model: opts.model ?? STRONG_MODEL,
      schema: TRADES_SCHEMA,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? 30_000,
    });
    const parsed = typeof answer === 'string' ? JSON.parse(answer) : answer;
    const trades = parsed?.trades;
    if (!Array.isArray(trades)) return [];
    return trades.filter((t) => t && typeof t.why === 'string'
      && typeof t.valid === 'boolean' && usable(t));
  } catch {
    return [];
  }
}

/** A phase spread this small, relative to the exact answer, is agreement. */
const AGREEMENT_FRACTION = 0.02;

const KIND = { 'time-stride': 'subset', 'space-stride': 'subset',
  window: 'window', source: 'source' };
const NOTE = { window: 'a different question', source: 'different grid',
  subset: '' };

/** An index range back into the dates a run needs. */
function windowTimeFor(time, tR, range) {
  const span = tR.i1 - tR.i0;
  if (!(span > 0) || !time?.start || !time?.end) return { ...time };
  const start = Date.parse(`${time.start}T00:00:00Z`);
  const end = Date.parse(`${time.end}T00:00:00Z`);
  const at = (i) => new Date(start + Math.round((end - start) * ((i - tR.i0) / span)))
    .toISOString().slice(0, 10);
  return { start: at(range.i0), end: at(range.i1) };
}

/**
 * The whole offer: what the geometry allows, what the model makes of it, and
 * what the probe measures.
 *
 * Order matters. Geometry first, so a trade that saves nothing never reaches
 * the model and never spends a probe byte. The model second, to choose what
 * is worth measuring and to write the reason. The probe last, because it is
 * the only thing here that costs bytes.
 */
export async function offerTrades(input, opts = {}) {
  const { question, query, meta, ranges, timeAxis, hoursPerStep = 1,
    bytesPerChunk } = input;

  const v = viableAxes({ meta, ranges, timeAxis, hoursPerStep });
  const verdict = { chunkHours: v.chunkHours, why: v.why, exact: v.exact };

  const ruledOut = v.chunkHours
    ? [`every ${ordinal(hoursPerStep)} hour`, 'every 24th hour']
        .filter(() => v.chunkHours > 24)
    : [];
  const judged = await proposeTrades(
    { question, query, ruledOut, viable: v.trades }, opts);

  /* Match a judgement to a trade by axis and parameter. A judgement naming a
     trade the enumerator never offered is kept and priced like any other. */
  const sameTrade = (a, b) => a.axis === b.axis
    && (a.axis !== 'time-stride' || Math.floor(a.step) === Math.floor(b.step));
  const judgementFor = (t) => judged.find((j) => sameTrade(j, t)) ?? null;

  const tR = ranges[timeAxis];
  const totalSteps = tR.i1 - tR.i0 + 1;
  const chunkSteps = meta.chunks[timeAxis];

  const rows = [];
  let probeBytes = 0;
  let lastCollected = null;

  for (const t of v.trades) {
    const j = judgementFor(t);
    const kind = KIND[t.axis] ?? 'subset';
    const plan = probePlan({ trade: t, exactBytes: v.exact.bytesCompressed,
      chunkSteps, totalSteps, bytesPerChunk });

    const row = {
      ...t, kind, note: NOTE[kind] ?? '',
      why: judged.length === 0 ? 'not judged' : (j?.why ?? 'not judged'),
      error: null, measured: false, disagreed: false,
      probe: plan.ok ? { windows: plan.windows, steps: plan.steps, bytes: plan.bytes } : null,
    };

    /* viableAxes works in index units because that is what selectChunks
       speaks; a run needs dates. Converted here, where the query's own window
       is in hand, so the row the client receives is directly runnable. */
    if (t.axis === 'window' && t.range)
      row.time = windowTimeFor(query.time, tR, t.range);

    if (!plan.ok) {
      /* Named, priced and runnable, with the error column saying it is
         unmeasured. Withholding it would put back the dead end this feature
         exists to remove; what is never done is presenting an unmeasured
         error as though it were small. */
      row.unmeasuredWhy = plan.why;
      rows.push(row);
      continue;
    }

    let collected = null;
    try {
      collected = await opts.readImpl?.({ trade: t, probe: plan });
    } catch (e) {
      row.unmeasuredWhy = `the probe could not read a sample: ${e.message}`;
      rows.push(row);
      continue;
    }
    if (!collected) { rows.push(row); continue; }
    lastCollected = collected;

    probeBytes += plan.bytes;
    const m = measureTrade({ collected, trade: t, reduce: query.reduce });
    if (!m.ok) {
      row.unmeasuredWhy = m.why;
      rows.push(row);
      continue;
    }

    row.measured = true;
    row.error = { low: m.low, high: m.high, exact: m.exact,
      samplesPerPhase: m.samplesPerPhase };
    /* The model said this would not answer the question and the measurement
       found the phases agreeing. Neither side wins it silently. */
    const spread = m.high - m.low;
    const agrees = Math.abs(m.exact) > 0
      ? spread <= Math.abs(m.exact) * AGREEMENT_FRACTION
      : spread === 0;
    row.disagreed = !!j && j.valid === false && agrees;
    rows.push(row);
  }

  /* One table, not two. The geometry rows and the tolerance rows answer the
     same question -- how much less can this read -- and showing them in
     separate panels was what made the pilot look like the only answer. */
  const stepsPerDay = Math.max(1, Math.round(24 / hoursPerStep));
  const windowDays = Math.round(totalSteps / stepsPerDay);

  /* No stride probe ran, so read one for the sampling offer alone.
     Without this, a mean question whose geometry allows no stride got nothing
     at all -- a regression against the pilot this feature replaced, which
     always offered its tolerance rows. Day-sampling does not need a viable
     stride: it reads scattered whole days, and on a store whose chunk holds
     several days each scattered day costs its own chunk, so fewer days is
     fewer chunks however the time axis is laid out.

     Three windows of five days, which is pilotSpans' own block shape, and
     capped at a tenth of the full read: the saving is not known until sigma
     is measured, so this one is budgeted against the read rather than against
     a saving it cannot yet see. */
  if (!lastCollected && query.reduce?.op === 'mean') {
    const steps = Math.ceil(Math.max(5 * stepsPerDay, chunkSteps) / chunkSteps) * chunkSteps;
    const plan = { windows: 3, steps,
      bytes: Math.round((steps / chunkSteps) * bytesPerChunk) * 3 };
    if (plan.steps <= totalSteps
      && plan.bytes <= v.exact.bytesCompressed * SAMPLE_PROBE_SHARE) {
      try {
        const collected = await opts.readImpl?.({
          trade: { axis: 'day-sample' }, probe: plan });
        if (collected) { lastCollected = collected; probeBytes += plan.bytes; }
      } catch { /* The rows already on the card stand; this one is extra. */ }
    }
  }

  let sample = [];
  if (lastCollected) {
    sample = sampleRows({ collected: lastCollected, stepsPerDay, query,
      windowDays, exactBytes: v.exact.bytesCompressed, bytesPerChunk, chunkSteps });
  }

  return { verdict, rows: [...rows, ...sample], probeBytes };
}

/** The bounds the pilot has always offered, in the variable's own units. */
export const TOLERANCES = [0.1, 0.25, 0.5, 1.0];

/**
 * The probe's values as daily means, in contiguous runs.
 *
 * One block per probe window, split wherever the time index jumps more than a
 * day: the windows are deliberately far apart, and letting a seam look like
 * two adjacent days would have poolStats measure a lag-1 autocorrelation
 * across a gap of months and understate rho -- which understates the days a
 * tolerance needs, in the dangerous direction.
 */
export function dailyBlocks({ collected, stepsPerDay }) {
  const { values, hours } = collected;

  /* Grouped by the hour's VALUE, never by walking the array in order.
     `collected` is not sorted by time: the reader walks chunk by chunk -- every
     time-chunk, then every y-chunk, then every x-chunk -- so time ascends
     within one spatial chunk and restarts at the next. Measured on the demo
     store in tools/test-collect.mjs: hour 30 is followed by hour 0 at index
     3224.

     Walking sequentially therefore averaged one day's cells separately per
     spatial chunk and invented a block boundary at every chunk seam, which
     would have handed poolStats a lag-1 autocorrelation measured across a
     seam. That understates rho, which understates the days a tolerance needs
     -- an error in the dangerous direction, since it promises precision the
     sample cannot support. */
  const perDay = new Map();
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) continue;
    const d = Math.floor(hours[i] / stepsPerDay);
    const e = perDay.get(d);
    if (e) { e.sum += values[i]; e.n++; } else perDay.set(d, { sum: values[i], n: 1 });
  }

  /* One block per contiguous run of days. The probe reads several windows far
     apart on purpose, and only days that are genuinely adjacent may contribute
     to a lag-1 estimate -- the rule lib/pilot.mjs already keeps between its
     own blocks. */
  const blocks = [];
  let block = null, prev = null;
  for (const d of [...perDay.keys()].sort((a, b) => a - b)) {
    if (prev === null || d !== prev + 1) { block = []; blocks.push(block); }
    const e = perDay.get(d);
    block.push(e.sum / e.n);
    prev = d;
  }
  return blocks.filter((b) => b.length > 0);
}

/**
 * How many days a tolerance needs, and what those days cost.
 *
 * The statistics are the pilot's, unchanged -- poolStats for sigma and rho,
 * offerFor and daysFor to invert the standard error -- but the values come
 * from the probe this route already paid for rather than from a second
 * fifty-day read.
 *
 * The price is geometric rather than extrapolated, and that is a correction.
 * A scattered day lands in its own chunk, so N sampled days read N chunks;
 * pricing them at measured-bytes-per-day over a 144-hour chunk under-counted
 * by a factor of six.
 */
export function sampleRows({ collected, stepsPerDay, query, windowDays,
  exactBytes, bytesPerChunk, chunkSteps, character = null }) {
  const blocks = dailyBlocks({ collected, stepsPerDay });
  if (blocks.length === 0) return [];
  const stats = poolStats(blocks);

  /* Still the gate. A sampled answer is the mean of the days read, so the ops
     that are not a mean are refused here rather than answered wrongly -- and
     the geometry rows above already gave this question somewhere to go. */
  const verdict = sampleable({ query, stats, character, windowDays });
  if (!verdict.ok) return [];

  /* A chunk holding a day or more means one chunk per sampled day; a day
     needing several chunks costs several. */
  const perDay = chunkSteps >= stepsPerDay
    ? bytesPerChunk
    : bytesPerChunk * (stepsPerDay / chunkSteps);

  return offerFor({ stats, windowDays, tolerances: TOLERANCES })
    .filter((o) => o.ok && Number.isFinite(o.days))
    .map((o) => {
      const bytes = Math.round(perDay * o.days);
      return {
        axis: 'day-sample', kind: 'sample', days: o.days,
        tolerance: o.tolerance,
        label: `±${o.tolerance}`,
        bytes,
        savedFraction: exactBytes > 0 ? 1 - bytes / exactBytes : 0,
        note: '', why: `${o.days} of ${windowDays} days, scattered`,
        error: { low: null, high: null, exact: null,
          tolerance: o.tolerance, samplesPerPhase: stats.n },
        measured: true, disagreed: false, probe: null,
      };
    })
    .filter((r) => r.bytes < exactBytes);
}
