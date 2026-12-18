// lib/critic.mjs
//
// The second model. Its job is NOT to check that the query is well-formed:
// the deterministic verifier already does that, and does it better. Its job is
// to judge whether a well-formed query actually answers the question that was
// asked.
//
// That is the gap a schema cannot close. "Rain in Texas before 1995" resolving
// to `min` is a perfectly valid query that returns a useless answer, and no
// amount of validation catches it.
//
// It runs a DIFFERENT model family from the proposer on purpose. A critic
// sharing the proposer's weights tends to endorse the proposer's mistakes,
// which turns the whole stage into theatre.

import './env.mjs';
import { infer, STRONG_MODEL } from './infer.mjs';
import { componentsOf, isDerived, DERIVED } from './derived.mjs';

const OP_ENGLISH = {
  mean: 'the average',
  min: 'the lowest value',
  max: 'the highest value',
  sum: 'the total',
  count: 'the number of readings',
  std: 'the variability (standard deviation)',
  percentile: 'a percentile',
};
const MONTH_NAMES = ['', 'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

/** Render the plan as a sentence, so the critic judges meaning, not JSON. */
export function planInEnglish(query, dataset) {
  const v = dataset.variables?.find((x) => x.name === query.variable)
    ?? (dataset.title ? { long_name: dataset.title, units: dataset.units } : null);
  const what = query.reduce.op === 'percentile'
    ? `the ${query.reduce.q}th percentile`
    : OP_ENGLISH[query.reduce.op] || query.reduce.op;
  const where = query.region ? query.region : 'the whole covered area';
  const when = query.time
    ? `${query.time.start.slice(0, 4)} to ${query.time.end.slice(0, 4)}`
    : 'the selected period';
  const months = query.months
    ? `, but only counting ${query.months.map((m) => MONTH_NAMES[m]).join(', ')}`
    : '';
  const shape = query.reduce.over.includes('lat')
    ? 'reported as a single number for the whole region'
    : 'reported as a separate value for every grid cell, so it can be drawn as a map';

  return `Take ${v ? v.long_name : query.variable} (${v ? v.units : ''}) ` +
    `over ${where}, across ${when}${months}, and compute ${what}, ${shape}.`;
}

/* The critic is asked what the QUESTION implies, never whether the plan is
   good. Asked to judge directly, a small model reasons its way to "ok" and
   will happily write "technically valid" in the same breath as approving. The
   comparison against the plan is done in code below, where it cannot be
   talked out of a mismatch. */
const SCHEMA = {
  type: 'object',
  properties: {
    expected_statistic: {
      type: 'string',
      enum: ['mean', 'min', 'max', 'sum', 'count', 'std', 'percentile', 'trend'],
    },
    expected_scope: { type: 'string', enum: ['one-number', 'map'] },
    expected_quantity: { type: 'string' },
    /* Optional, like expected_quantity: a model that leaves it out is not
       penalised, and nothing is compared. */
    expected_grouping: { type: 'string', enum: ['none', 'month', 'monthday'] },
    reason: { type: 'string' },
  },
  /* `reason` is deliberately NOT required. The verdict is the two enums --
     the reason shown on the card is composed from them below, and the
     model's own prose only ever feeds modelReason. Requiring it measured
     badly: qwen3:32b returned both enums correctly and omitted the prose on
     three runs out of three, so a complete, correct review was discarded
     every single time and every plan silently reported itself unreviewed. */
  required: ['expected_statistic', 'expected_scope'],
  additionalProperties: false,
};

function buildPrompt(question) {
  return `Read a person's question about weather data and say what they are asking for.
Do not evaluate anything. Do not mention any plan. Answer these things.

expected_statistic: which single calculation the question is asking for.
  mean       "how much does it rain", "typical", "average", "normally"
  max        "wettest", "worst", "heaviest", "how bad does it get", "record"
  min        "driest", "lowest"
  sum        "total", "how much altogether", "accumulated over the period"
  count      ONLY when counting occurrences: "how many days", "number of times"
  std        "variability", "how much does it vary", "consistency"
  percentile "95th percentile", "median", "typical high end"

expected_scope: what shape of answer the person wants.
  one-number  a single figure for the whole place
  map         a value per location, something they could look at as a map
              ("show me across", "where is it worst", "per cell", "map of")

expected_quantity: which measured quantity the question is about, as a GRIB
  short name.
  The quantity planned must be the quantity asked for; never substitute a different variable.
  TMP temperature, APCP precipitation, DPT dew point, RH humidity,
  SPFH specific humidity, HINDEX heat index ("feels like" in heat),
  WCHILL wind chill ("feels like" in cold), PRES pressure,
  WIND wind speed, GUST wind gust, UGRD or VGRD a single wind component.
  "wind gust", "gusts", "gusty" are GUST. "wind speed", "how windy" and
  "wind" are WIND, the magnitude of both components, unless they name a gust.
  Answer UGRD or VGRD only when the question names that component.
  Omit this field if the question names no measurable quantity.

expected_grouping: whether the person wants the answer laid out across the
  calendar year -- a seasonal cycle, a climatology.
  monthday  one value for each date of the year: "throughout the year",
            "how it changes over the year", "by date", "for each day of the
            year", "day by day across the year", a daily climatology
  month     one value for each month: "each month", "monthly", "by month",
            "January to December"
  none      no cycle across the year: one figure, or one value per year or
            per season ("each summer", "every year from 2000 to 2024")
  Omit this field if you are not sure.

A bare question naming a place with no other qualifier, like "rain in Texas",
is asking how much it rains there: that is mean, one-number.

Question: "${question}"

JSON:`;
}

/** How a plan lays the year out, read from its group stage. */
function groupingOf(query) {
  const stage = (query.stages ?? []).find((st) => st.kind === 'group');
  const by = stage?.by ?? query.group?.by ?? null;
  return by === 'month' || by === 'monthday' ? by : 'none';
}
const GROUPING_WORDS = {
  monthday: 'a value for each calendar date across the year',
  month: 'a value for each month',
  none: 'no cycle across the year',
};

/** Statistics close enough that swapping them is not worth a round trip. */
const NEAR = [new Set(['mean', 'sum']), new Set(['percentile', 'median', 'mean'])];
function statMismatch(expected, actual) {
  if (expected === actual) return false;
  return !NEAR.some((g) => g.has(expected) && g.has(actual));
}

/* The reviewer behind "Plan quickly". qwen3.6:27b reviewing took 251 s of
   thinking on one Phoenix plan (2026-10-30), against 76 s for the draft. The
   quick reviewer is small AND not the drafter: gemma4:e4b drafts, and a critic
   that shares the drafter's weights endorses the drafter's mistakes. */
export const QUICK_REVIEW_MODEL = process.env.HYDROINQUIRE_REVIEW_QUICK || 'llama3.1:8b';

/**
 * The reviewer a person's choice asks for, or undefined for the default
 * strong one. Extra hard is always reviewed by the strong model: a checked
 * answer is the whole of what it promises.
 */
export function reviewModelFor(choice, effortName) {
  if (choice !== 'quick' || effortName === 'extra-hard') return undefined;
  return QUICK_REVIEW_MODEL;
}

export async function critique(question, query, dataset, opts = {}) {
  /* The reviewer reads the question on its own and must not share weights with
     the proposer -- a critic built from the same model endorses the proposer's
     mistakes. The proposer drafts on the small lookup model, so the reviewer
     takes the reasoning one -- which also means the second opinion is the
     better-informed of the two. Reading a plan back and saying whether it
     answers the question is judgement, and judgement is what the 27B is for. */
  const model = opts.criticModel || process.env.HYDROINQUIRE_CRITIC_MODEL || STRONG_MODEL;
  const english = planInEnglish(query, dataset);

  const t0 = performance.now();
  try {
    /* Injectable for the same reason the planner's is: the suite asserts what
       the reviewer was asked, without needing the lab service to be reachable. */
    const ask = opts.inferImpl ?? infer;
    const reply = await ask(buildPrompt(question),
      { model, schema: SCHEMA, signal: opts.signal, timeoutMs: opts.timeoutMs });
    /* tools/test-effort.mjs injects JSON text, while infer() ordinarily
       returns a parsed object. Both carry the same reviewer fields. */
    const out = typeof reply === 'string' ? JSON.parse(reply) : reply;

    /* The verdict is computed, not asked for. */
    const actualStat = query.reduce.op;
    const actualScope = query.reduce.over.includes('lat') ? 'one-number' : 'map';
    const statBad = statMismatch(out.expected_statistic, actualStat);
    const scopeBad = out.expected_scope !== actualScope;
    /* A wind-speed question answered with UGRD passed because the verdict
       checked only statistic and scope. The derived id itself is the correct
       quantity; a component alone is a mismatch. */
    const wanted = out.expected_quantity ?? null;
    const quantityBad = wanted != null && wanted !== query.variable
      && !(isDerived(wanted) && query.variable === wanted);
    /* How the plan lays the year out: its group stage, or none. A month
       answer to a "throughout the year" question passed every other check --
       Paris 1991-2020, twelve values where one per date was asked for. */
    const actualGrouping = groupingOf(query);
    const expectedGrouping = out.expected_grouping ?? null;
    const groupingBad = expectedGrouping != null && expectedGrouping !== actualGrouping;

    let wrong_field = 'none';
    let detail = '';
    if (statBad) {
      wrong_field = 'statistic';
      detail = `the question asks for ${out.expected_statistic}, but the plan computes ${actualStat}`;
    } else if (quantityBad) {
      wrong_field = 'variable';
      detail = isDerived(wanted)
        ? `the question asks for ${DERIVED[wanted].title}, computed from ` +
          `${componentsOf(wanted).join(', ')}, but the plan reads ${query.variable}`
        : `the question asks for ${wanted}, but the plan reads ${query.variable}`;
    } else if (scopeBad) {
      wrong_field = 'scope';
      detail = `the question asks for ${out.expected_scope === 'map' ? 'a value per location' : 'a single figure'}, ` +
        `but the plan returns ${actualScope === 'map' ? 'a value per location' : 'a single figure'}`;
    } else if (groupingBad) {
      wrong_field = 'grouping';
      detail = `the question asks for ${GROUPING_WORDS[expectedGrouping]}, ` +
        `but the plan gives ${GROUPING_WORDS[actualGrouping]}`;
    }

    return {
      verdict: wrong_field === 'none' ? 'ok' : 'revise',
      wrong_field,
      reason: wrong_field === 'none'
        ? `reads the question as ${out.expected_statistic}, ${out.expected_scope}, which matches the plan`
        : detail,
      expected: { statistic: out.expected_statistic, scope: out.expected_scope,
        variable: wanted, grouping: expectedGrouping },
      actual: { statistic: actualStat, scope: actualScope,
        variable: query.variable, grouping: actualGrouping },
      modelReason: out.reason,
      english,
      model,
      ms: performance.now() - t0,
      available: true,
    };
  } catch (e) {
    /* A missing critic must not block an answer. Say it was skipped, plainly,
       rather than pretending the plan was reviewed -- and say WHICH way it
       was missing. "The service could not be reached" and "it answered, but
       not in a shape I could read" are different situations, and only the
       first suggests something is wrong with the setup; reporting both the
       same way is what hides a review that is actually working. */
    const answered = !!e.validation || /no JSON object|JSON/i.test(e.message);
    return {
      verdict: 'ok', wrong_field: 'none',
      reason: answered
        ? `the reviewer answered but its reply could not be read: ${e.message}`
        : `the reviewer could not be reached: ${e.message}`,
      unavailableBecause: answered ? 'malformed' : 'unreachable',
      english, model, ms: performance.now() - t0, available: false,
    };
  }
}
