// lib/followup.mjs
//
// A question about a result that already exists, in English.
//
// The division of labour is the same one AI.md states for the whole project:
// the model makes the semantic judgement -- which statistic, over which axis,
// drawn how -- and code does everything that can be got wrong by arithmetic.
// So the model's whole output is the object below, and no number in any answer
// comes from it.
//
// The important asymmetry is `needs`. A model is asked where it thinks the
// answer can come from, and that answer is CHECKED rather than followed. Asked
// for a trend over a grid whose time axis was already reduced into one value
// per cell, a model says `needs: 'digest'` with complete confidence; there is no
// time axis there, and a slope fitted to one point is a number that means
// nothing. `sourceFor` is the authority. This mirrors rule 4 -- a model-supplied
// URL is the last candidate probed, never the first trusted.

import './env.mjs';
import { SOURCE_FAMILIES, VARIABLE_INFO, answerable, familiesFor } from './source-templates.mjs';
import { preParse, monthWindow, expandCadence } from './planner.mjs';
import { DERIVED } from './derived.mjs';
import { MEASUREMENT_PHRASES, measurementsIn } from './measurements.mjs';
import { BANDS, validateEvent, describeEvent, knownMeasures,
  profileKey, loadCellDays, eventMap, eventMapNote } from './events.mjs';
import { asksForMap } from './map-words.mjs';
import { mapCells, MIN_MAP_CELLS, widerMapQuery, overlapMapQuery } from './map-cells.mjs';
import { loadMonthly, monthlyKey, mapFromMonthly, seriesFromMonthly } from './monthly-store.mjs';
export { knownMeasures } from './events.mjs';

/** Ops a follow-up may ask for. A superset of stages.mjs OPS by two. */
export const OPS_FOLLOWUP = [
  'max', 'min', 'mean', 'trend', 'count', 'std', 'percentile',
  /* The steepest step between adjacent days of the day-of-year curve, with the
     date it falls on. Distinct from `trend`, and the distinction is the point:
     `trend` fits one line across the whole record and has no date in it, while
     this is a gradient along the seasonal curve and is nothing but dates.

     They were one word once. Asked "the steepest positive change in the
     day-of-year 95th-percentile curve, and on what date", the model reached for
     `trend` -- the only word available -- and got a record-wide slope with a
     point count where the date belonged. Two meanings in one enum value is the
     same disease as `describe` carrying both "summarise this" and "I cannot". */
  'curveSlope',
  /* Two scopes against each other -- two sub-boxes, or two month ranges. */
  'compare',
  /* Say what is here. Needs no computation beyond the digest it is handed, and
     is the honest landing place for "what am I looking at". */
  'describe',
];

const SCOPE = {
  type: 'object',
  properties: {
    bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
    place: { type: 'string' },
    months: { type: 'string' },
  },
  additionalProperties: false,
};

export const INTENT_SCHEMA = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: OPS_FOLLOWUP },
    over: { type: 'string', enum: ['space', 'time', 'none'] },
    scope: SCOPE,
    against: SCOPE,
    rank: { type: 'string', enum: ['desc', 'asc'] },
    limit: { type: 'number' },
    /* How to group the time axis before reducing it. Without this the only
       thing a question about months could become was `over: 'time'` -- collapse
       the axis to one number -- so "a bar per month" came back as a single
       mean. 'none' reduces the whole axis, which is the old behaviour. */
    by: { type: 'string', enum: ['month', 'monthday', 'none'] },
    viz: { type: 'string', enum: ['map', 'bars', 'curve', 'table', 'none'] },
    needs: { type: 'string', enum: ['digest', 'series', 'new-run'] },
    measure: { type: 'string' },
    q: { type: 'number' },
    compound: { type: 'boolean' },
    why: { type: 'string' },
  },
  required: ['op', 'over', 'viz', 'needs', 'why'],
  additionalProperties: false,
};

/**
 * Where an intent can actually be answered from.
 *
 * Three sources, and the difference between them is what the person pays:
 *
 *   'digest'   the few kilobytes posted back with the question. Free, instant.
 *   'series'   the daily values already on disk, loaded by key. Free, exact,
 *              and never travels -- see lib/series-store.mjs.
 *   'new-run'  data this run did not read. Costed, and the person confirms.
 *
 * `intent.needs` is ignored. It is read only so the prompt can ask for it and
 * the disagreement can be logged; the decision is here.
 */
export function newMeasure(intent, digest) {
  return intent.measure && intent.measure !== digest?.variable ? intent.measure : null;
}

export function sourceFor(intent, kind, shownVariable, shownOp) {
  if (newMeasure(intent, { variable: shownVariable })) return 'new-run';
  const { op, over, scope, against, needs } = intent;

  /* A map needs cells. Only an existing grid can give them without a read,
     and changing its statistic needs the time axis it no longer holds. */
  if (intent.viz === 'map')
    return kind === 'grid' && !scope?.place && !scope?.bbox && !against &&
      (!shownOp || op === shownOp) ? 'digest' : 'new-run';

  /* The table decides which source serves an op, because it knows exactly
     which ops each shape can answer and a model does not. `needs` is therefore
     ignored -- with one narrow exception.

     `describe` requests no computation. A model that pairs it with
     `needs: 'new-run'` is not costing a statistic, it is saying "I have no op
     for this question against this data". That is the one thing the table
     cannot work out for itself, because it sees the intent and never the
     question.

     Found by running the feature. Asked "show me the biggest trend" about a
     time-collapsed grid, the live model reasoned correctly -- "the time axis is
     collapsed into a single monthly total, so it cannot show trends over time;
     a new run with time-series data is required" -- and said exactly that with
     `op: 'describe', needs: 'new-run'`. The table short-circuited describe to
     'digest', so the turn ANSWERED with summary statistics that had nothing to
     do with the question, and charged a question for it.

     Deliberately narrow. Honouring every `new-run` claim would introduce the
     opposite bug: a model saying a 99th-percentile re-cut needs a new run would
     spend bytes on days already sitting in the series store, which is the exact
     cost that store exists to avoid. */
  if (needs === 'new-run' && op === 'describe') return 'new-run';

  /* A named place is a box nobody here has. data/places.json carries 252
     country bounding boxes and 34,144 cities -- no states, no polygons. A real
     outline comes from the geocoder, lands on query.geometry, and is applied by
     polygonMask (reduce.mjs:67), which means reading pixels under a polygon
     rather than reslicing a summary. */
  if (scope?.place || against?.place) return 'new-run';

  /* Nothing to compute that the digest does not already hold. */
  if (op === 'describe') return 'digest';

  /* The day-of-year curve travels in a climatology digest and exists nowhere
     else: a grid has no curve, and a comparison has one number per period. */
  if (op === 'curveSlope') return kind === 'climatology' ? 'digest' : 'new-run';

  if (over === 'time') {
    /* One value per period is already in the series digest, and there are at
       most a handful of them. */
    if (kind === 'series') return 'digest';
    /* One value per day, on disk, keyed and window-independent. A percentile
       re-cut from the 95th to the 99th reads nothing -- which is the entire
       reason that store exists. */
    if (kind === 'climatology') return 'series';
    /* A grid's time axis was reduced away before the response was built. There
       is no series here, at any resolution, and no amount of reslicing makes
       one. */
    return 'new-run';
  }

  if (over === 'space') {
    /* runClimatology refuses a per-cell map outright -- one accumulator per day
       per cell would be gigabytes (runner.mjs:243) -- so a climatology is one
       number per day for the whole box and holds no space at all. */
    if (kind === 'climatology') return 'new-run';
    /* A comparison has one number per period and no cells either. */
    if (kind === 'series') return 'new-run';
    /* And one number for the whole area has no cells at all -- the fall
       through below assumes a grid's topN and coarse grid, which a single
       value does not have. */
    if (kind === 'value') return 'new-run';
    /* A grid. Extremes are exact from topN/bottomN; a distribution or a sub-box
       is answered from the coarse grid at its own declared resolution. */
    return 'digest';
  }

  /* over === 'none': a statement about the whole thing, which the summary and
     the quantiles already cover. */
  return 'digest';
}

/**
 * The renderer that fits the answer this intent will actually produce.
 *
 * Same principle as `sourceFor`: the model proposes `viz` and this decides. A
 * model that asks for a map of a single number is not making a stylistic
 * choice, it is wrong about the shape of its own answer, and drawing an
 * eight-pixel canvas is a worse response than a table.
 */
export function vizFor(intent, source, kind) {
  if (intent.viz === 'map') return 'map';
  /* Twelve numbers are not one number, whatever picture the model asked for.
     This sits first because a grouped answer has a shape the other rules,
     written when every time answer was scalar, cannot describe. */
  if (intent.by && intent.by !== 'none') return 'bars';
  const { op, over, scope, limit } = intent;

  if (op === 'describe') return 'none';

  /* A gradient along the seasonal curve is read against that curve. */
  if (op === 'curveSlope') return 'curve';

  /* A new run over a grid has not happened yet, so its shape is whatever is
     about to be asked for -- and per-cell against area is the one thing the
     model genuinely decides here rather than guesses. A per-cell trend over
     Iowa is a grid of slopes and belongs on a map; the same trend reduced over
     the area is one number. Honoured only for a run that has yet to happen:
     against a digest the shape is already fixed and the rules below decide. */
  if (kind === 'grid' && source === 'new-run' && intent.viz === 'map') return 'map';

  /* A month axis reads as a year, and the annual curve is the renderer that
     already knows how to close it. */
  if (scope?.months && over === 'time') return 'curve';

  if (kind === 'climatology' && over === 'time') return 'curve';

  /* One number per labelled period. */
  if (kind === 'series') return 'bars';

  if (over === 'space') {
    /* Ranked cells are places, and a map is the only honest drawing of a place.
       A single aggregate over the area is one number and gets a table. */
    const many = (op === 'max' || op === 'min' || op === 'trend')
      && (limit ?? 1) > 1;
    if (many) return 'map';
    return 'table';
  }

  if (over === 'time') return 'bars';

  return 'table';
}

/* ── drafting ─────────────────────────────────────────────────────────────── */

import { infer, validate, extractJSON, FAST_MODEL, STRONG_MODEL } from './infer.mjs';

/** Drafting attempts. Two, for the reason scientist-guided spends two. */
const ROUNDS = 2;

/**
 * What the model is told about the result it is being asked about.
 *
 * Everything here is a measurement. The model is given the shape of what
 * exists, the unit it is in, and -- explicitly -- what this result does NOT
 * hold, because the commonest wrong draft is a time-axis question against a
 * grid whose time axis was reduced away before the response was built. Telling
 * it costs a sentence; rejecting the draft costs forty seconds.
 */
export function intentPrompt(question, digest, priorTurns = [], complaints = null) {
  const d = digest;
  const lines = [];

  lines.push(`A person is looking at a computed climate result and has asked a`,
    `question about it. Choose what to compute and how to draw it. Do not`,
    `compute anything yourself and do not state any number.`, '',
    `The result in front of them:`,
    `  kind: ${d.kind}`,
    `  variable: ${d.variable ?? 'unknown'}`,
    `  units: ${d.units ?? 'UNKNOWN -- give no unit at all'}`,
    `  window: ${d.window ? `${d.window.start} to ${d.window.end}` : 'unknown'}`);

  if (d.kind === 'grid') {
    lines.push(`  a ${d.shape?.[0]} by ${d.shape?.[1]} grid: ONE value per cell,`,
      `    with the time axis already collapsed. It has no time axis. A`,
      `    question about change over time cannot be answered from it and`,
      `    needs a new run.`,
      `  exact: the 10 highest and 10 lowest cells, with coordinates, and`,
      `    quantiles over every cell`,
      `  coarse: a ${d.coarse?.shape?.[0]} by ${d.coarse?.shape?.[1]} downsample at`,
      `    ${d.coarse?.degreesPerCell} degrees per cell, for distribution and`,
      `    sub-box questions`);
  } else if (d.kind === 'series') {
    lines.push(`  ${d.series?.length ?? 0} labelled periods, one value each:`,
      `    ${(d.series ?? []).map((w) => w.label).join(', ')}`,
      `  it has no cells, so it holds no space`);
  } else if (d.kind === 'value') {
    /* One number for the whole area and the whole window: a reduction over
       time, lat and lon. It holds neither space nor time, so every question
       about either needs a new run. Said explicitly because the alternative
       was describing it as a grid -- "a 1 by undefined grid" -- which invited
       the model to propose per-cell answers from a single value. */
    lines.push(`  ONE value for the whole area over the whole window, with`,
      `    both the time axis and the cells already collapsed. It holds no`,
      `    space and no time: a per-cell question and a question about change`,
      `    over time each need a new run.`);
  } else {
    lines.push(`  one value per day for the whole area, kept on disk. It holds`,
      `    time in full and no space at all -- a per-cell question needs a`,
      `    new run.`);
    if (d.curve?.keys?.length)
      lines.push(
        `  a day-of-year curve of ${d.curve.keys.length} calendar keys (MMDD), each`,
        /* Stated because it was once absent: the model concluded the curve was a
           mean when it was a 95th percentile, and proposed a paid re-run of data
           already in hand. */
        `    the ${d.curve.stat?.label ?? 'statistic is not declared, so do not assume one'}`,
        `    across the years in the window. This is a SEASON, not a record: it`,
        `    says what a typical 3 March looks like.`,
        ...(d.curve.stat
          ? [`  the curve IS that statistic already -- it does not need recomputing`]
          : []),
        `  two DIFFERENT questions live here and they need different ops:`,
        `    "is it getting warmer over the years"       -> op "trend"`,
        `      one line fitted across the whole record. Returns a slope per`,
        `      year and NO date.`,
        `    "where does the curve rise or fall fastest" -> op "curveSlope"`,
        `      the step between adjacent days of the year, ranked. Returns a`,
        `      change per day WITH the date it falls on.`,
        `  if the question asks for a date, a month, or when something happens,`,
        `    "trend" cannot answer it and "curveSlope" can.`);
  }

  lines.push(`  coverage: ${d.coverage?.finite} of ${d.coverage?.total} present`, '');

  if (priorTurns.length) {
    lines.push(`Earlier in this conversation, with the choice each one produced:`);
    for (const t of priorTurns)
      lines.push(`  asked: ${t.question}`,
        `  chose: ${t.intent ? JSON.stringify(t.intent) : 'nothing -- it was refused'}`);
    lines.push('');
  }

  lines.push(`The question: "${question}"`, '',
    `Answer with one JSON object and nothing else:`,
    `  op       one of ${OPS_FOLLOWUP.join(', ')}`,
    `  over     "space", "time" or "none"`,
    `  scope    optional { bbox: [w,s,e,n] } or { place: "name" } or { months: "..." }`,
    `  against  optional, same shape, for op "compare"`,
    `  rank     "desc" or "asc"`,
    `  limit    how many cells or periods to name, 1 to 10`,
    `  by       "month" for one value per calendar month, "monthday" for one per`,
    `           calendar date, "none" to reduce the whole window to a single`,
    `           number. Asked for a value PER month, per season or per date --`,
    `           "a bar chart of each month", "the monthly averages" -- set this`,
    `           and leave over as "time". Without it the answer is one figure`,
    `           for the whole window, which is not what was asked.`,
    `  viz      "map", "bars", "curve", "table" or "none"`,
    `  needs    "digest" if the summary above suffices, "series" if it needs the`,
    `           daily values, "new-run" if it needs data this run did not read`,
    `  measure  optional short name from ${[...knownMeasures()].join(', ')}, only`,
    `           when it differs from the result's variable`,
    `  compound true when the question asks whether a weather event happened, including a one-part heatwave or frost, a storm (wind AND rain), or dry heat (heat AND low humidity); otherwise leave it out`,
    `  why      one sentence, in plain English, on why this answers the question`,
    '',
    `Two different "I cannot" answers, and they are not interchangeable:`,
    `  * The question needs data this run did not read -- a trend when the`,
    `    result has no time axis, a different variable, a wider window. For a`,
    `    different variable set measure and needs "new-run". Answer`,
    `    with the op the QUESTION actually asks for, and needs "new-run". Say`,
    `    in "why" what is missing. Do NOT answer "describe": the person will be`,
    `    shown the cost of reading it and can decide.`,
    `  * The question is not about this data at all -- a cause, an attribution,`,
    `    a forecast, a place outside the box. Only then answer op "describe"`,
    `    with needs "digest", and say in "why" that it cannot be answered.`);

  if (complaints) lines.push('',
    `Your previous answer was rejected:`,
    ...complaints.map((c) => `  - ${c}`),
    `Answer again, correcting exactly those.`);

  return lines.join('\n');
}

/**
 * The model's proposal, validated.
 *
 * Two rounds with the validator's complaints fed back, then a refusal. The same
 * budget scientist-guided spends, for the same reason: with the dataset pinned
 * there is nothing to deliberate about, only to translate, so a second attempt
 * carrying the rejection is worth more than a third blind one.
 *
 * FAST_MODEL drafts the reading. An optional reviewer can check a fetch
 * proposal when HYDROINQUIRE_FOLLOWUP_REVIEW is enabled.
 */
/**
 * A draft that left out only `viz`, given it from the question's own words.
 * The shape is the one field the person usually spells out ("on a map",
 * "plot it"), and a small model drops it: "show that trend on a map" was
 * refused twice live with '"viz" is required and was missing' (2026-12-09).
 * No shape word means no fill -- the complaint goes back to the model.
 */
function withAskedViz(draft, question) {
  if (!draft || typeof draft !== 'object' || draft.viz !== undefined) return draft;
  const viz = asksForMap(question) ? 'map'
    : /\b(?:line chart|chart|graph|plot|curve|over time|each year|per year|by year)\b/i.test(question) ? 'curve'
    : /\bbar(?:s| chart)?\b/i.test(question) ? 'bars'
    : /\btable\b/i.test(question) ? 'table' : null;
  return viz ? { ...draft, viz } : draft;
}

export async function draftIntent(question, digest, priorTurns = [], opts = {}) {
  const ask = opts.inferImpl ?? infer;
  const rounds = opts.rounds ?? ROUNDS;
  let complaints = opts.complaints ?? null;

  for (let round = 1; round <= rounds; round++) {
    let draft;
    try {
      draft = await ask(intentPrompt(question, digest, priorTurns, complaints) +
        (opts.proposal ? `\nCurrent suggestion: ${JSON.stringify(opts.proposal.intent ?? opts.proposal.query)}.` : '') +
        (opts.instruction ? `\nThe person asked for this change: ${opts.instruction}. Keep everything else unless the change requires it.` : ''), {
        model: FAST_MODEL,
        schema: INTENT_SCHEMA,
        timeoutMs: opts.timeoutMs ?? 240_000,
        think: true,
      });
    } catch (e) {
      /* Two different failures wearing one exception type, and they need
         opposite handling. infer() enforces the schema after the fact and
         throws with `.validation` attached when the model answered something
         malformed -- ordinary, and the reason to try again with the complaints
         fed back. Anything else is the service not answering, and retrying it
         two more times only spends the person's patience.
         This is lib/planner.mjs:1285 exactly. Collapsing the two was a real bug
         caught reviewing this file's own plan: every malformed draft refused on
         round one, so the retry budget existed on paper and never ran. */
      if (e.validation) {
        const filled = withAskedViz(e.draft, question);
        if (filled !== e.draft && validate(filled, INTENT_SCHEMA).length === 0)
          return { ok: true, intent: filled, rounds: round };
        complaints = e.validation; continue;
      }
      return { ok: false, error: e.message, rounds: round, unavailable: true,
        /* Carried so a caller can tell "we stopped waiting" from "nothing
           answered", without matching on message text. */
        timedOut: !!e.timedOut, jobId: e.jobId ?? null };
    }

    /* Belt and braces: `ask` may be an injected stub that does not enforce the
       schema, and a draft that reached here unchecked must still not pass. */
    draft = withAskedViz(draft, question);
    const errors = validate(draft, INTENT_SCHEMA);
    if (draft?.compound !== undefined && typeof draft.compound !== 'boolean')
      errors.push('compound must be a boolean');
    if (errors.length === 0) return { ok: true, intent: draft, rounds: round };
    complaints = errors;
  }

  return { ok: false, error: complaints.join('; '), rounds };
}

const NUM = { type: 'string', pattern: '^-?[0-9]{1,3}(\\.[0-9])?$', maxLength: 6 };
const PCT = { type: 'string', pattern: '^[0-9]{1,3}$', maxLength: 3 };
const DAYS = { type: 'string', pattern: '^[0-9]{1,2}$', maxLength: 2 };

export const EVENT_DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    parts: { type: 'array', minItems: 1, maxItems: 3, items: {
      type: 'object', properties: {
        measure: { type: 'string', enum: Object.keys(BANDS) },
        daily: { type: 'string', enum: ['max', 'sum', 'min', 'mean'] },
        above: NUM, below: NUM,
      }, required: ['measure', 'daily'], additionalProperties: false,
    } },
    where: { type: 'object', properties: {
      kind: { type: 'string', enum: ['whole', 'share', 'any'] },
      sharePercent: PCT,
    }, required: ['kind'], additionalProperties: false },
    unit: { type: 'string', enum: ['day'] },
    minDays: DAYS,
    why: { type: 'string', maxLength: 300 },
  }, required: ['parts', 'where', 'unit', 'why'], additionalProperties: false,
};

export function eventDraftPrompt(question, digest, complaints) {
  const lines = [
    `Draft one weather event rule for: "${question}"`,
    `Result: ${digest.variable ?? 'unknown'} ${digest.units ?? 'unknown units'}; window ${digest.window ? `${digest.window.start} to ${digest.window.end}` : 'unknown'}.`,
    `Physical scale decides where before any threshold:`,
    `  Organised and large (hurricane, tropical storm, derecho, winter storm, heatwave, cold snap, tropical night): whole or sharePercent at least 50.`,
    `  Local and convective (monsoon or summer thunderstorm, microburst, hail, flash flood, heavy-rain day): any or sharePercent 5–20.`,
    `  Patchy surface conditions (frost, fog, fire weather, dust, dry heat, humid heat): sharePercent 10–30.`,
    `The why sentence must explain the event's physical scale and the chosen where.`,
    `Rule fields: one to three parts, each with measure, daily and exactly one of above or below; unit day; optional minDays 1–14 for consecutive days.`,
    `Measures (units, daily ops): ${Object.entries(BANDS).map(([name, b]) =>
      `${name} (${b.unit}; ${b.daily.join('/')})`).join(', ')}.`,
    `Where kinds: whole, share (sharePercent 1–100), any.`,
    `Temperature thresholds are °C, never K or °F. All thresholds, sharePercent and minDays are strings.`,
    `Examples only, not a lookup; adjust to the question, place and window:`,
    `event | parts (daily op threshold) | scope`,
    `storm | GUST max ≥ 17 m/s; APCP sum ≥ 5 mm/day | any or share 10`,
    `dust storm/dry wind | GUST max ≥ 15 m/s; RH mean < 30 %; APCP sum < 0.5 mm/day | share 20`,
    `heatwave | TMP max ≥ 38 °C | whole; minDays 3`,
    `dry heat | TMP max ≥ 38 °C; RH mean < 30 % | share 20`,
    `humid heat | HINDEX max ≥ 40 °C; RH mean ≥ 60 % | share 20`,
    `tropical night | TMP min ≥ 25 °C | whole`,
    `frost | TMP min < 0 °C | share 20`,
    `cold snap | TMP min < -10 °C | whole; minDays 3`,
    `heavy rain | APCP sum ≥ 25 mm/day | any or share 10`,
    `fire weather | GUST max ≥ 12 m/s; RH min < 20 %; APCP sum < 0.5 mm/day | share 20`,
    `fog | VIS min < 1000 m | share 20`,
    `Copy this exact JSON shape (one filled example):`,
    `{ "parts": [{ "measure": "TMP", "daily": "max", "above": "38" }], "where": { "kind": "whole" }, "unit": "day", "minDays": "3", "why": "A heatwave spans much of the city, so the whole-place daily temperature is appropriate." }`,
    `Reply with only that JSON object.`,
  ];
  if (complaints) lines.push('Your previous answer was rejected:',
    ...complaints.map(c => `- ${c}`), 'Answer again, correcting those errors.');
  return lines.join('\n');
}

function eventForPrompt(proposal) {
  const event = proposal.event;
  return { parts: event.parts.map(p => ({ measure: p.measure, daily: p.daily,
    ...(p.above !== undefined ? { above: String(p.above) } : { below: String(p.below) }) })),
  where: { kind: event.where.kind,
    ...(event.where.kind === 'share' ? { sharePercent: String(event.where.share * 100) } : {}) },
  unit: event.unit,
  ...(event.minDays !== undefined ? { minDays: String(event.minDays) } : {}),
  why: proposal.why ?? '' };
}

function convertEventDraft(draft) {
  if (typeof draft === 'string') {
    try { draft = extractJSON(draft); }
    catch (e) { return { errors: [e.message] }; }
  }
  const errors = validate(draft, EVENT_DRAFT_SCHEMA);
  const parts = draft?.parts;
  if (Array.isArray(parts)) for (const [i, part] of parts.entries()) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      errors.push(`parts[${i}] must be an object`); continue;
    }
    if (!BANDS[part.measure]) errors.push(`parts[${i}].measure must name an event measurement`);
    if (!['max', 'sum', 'min', 'mean'].includes(part.daily)) errors.push(`parts[${i}].daily must be max, sum, min or mean`);
    for (const field of ['above', 'below']) if (part[field] !== undefined &&
      (typeof part[field] !== 'string' || !new RegExp(NUM.pattern).test(part[field]) ||
        part[field].length > NUM.maxLength))
      errors.push(`parts[${i}].${field} must be a numeric string`);
    for (const key of Object.keys(part)) if (!['measure', 'daily', 'above', 'below'].includes(key))
      errors.push(`parts[${i}].${key} is not an event field`);
  }
  const where = draft?.where;
  if (!where || typeof where !== 'object' || Array.isArray(where))
    errors.push('where must be an object');
  else {
    if (!['whole', 'share', 'any'].includes(where.kind)) errors.push('where.kind must be whole, share or any');
    if (where.sharePercent !== undefined &&
      (typeof where.sharePercent !== 'string' || !new RegExp(PCT.pattern).test(where.sharePercent) ||
        where.sharePercent.length > PCT.maxLength))
      errors.push('where.sharePercent must be a numeric string');
    for (const key of Object.keys(where)) if (!['kind', 'sharePercent'].includes(key))
      errors.push(`where.${key} is not an event field`);
  }
  if (typeof draft?.why !== 'string' || draft.why.length > 300)
    errors.push('why must be a string of at most 300 characters');
  if (draft?.minDays !== undefined &&
    (typeof draft.minDays !== 'string' || !new RegExp(DAYS.pattern).test(draft.minDays)))
    errors.push('minDays must be a string from 1 to 14');
  if (errors.length) return { errors };
  const event = { parts: parts.map(p => ({ measure: p.measure, daily: p.daily,
    ...(p.above !== undefined ? { above: Number(p.above) } : {}),
    ...(p.below !== undefined ? { below: Number(p.below) } : {}) })),
    where: { kind: where.kind,
      ...(where.sharePercent !== undefined ? { share: Number(where.sharePercent) / 100 } : {}) },
    unit: draft.unit,
    ...(draft.minDays !== undefined ? { minDays: Number(draft.minDays) } : {}) };
  return { event, why: draft.why, errors: validateEvent(event) };
}

export async function draftEvent(question, digest, opts = {}) {
  const ask = opts.inferImpl ?? infer;
  const rounds = opts.rounds ?? ROUNDS;
  let complaints = opts.complaints ?? null;
  for (let round = 1; round <= rounds; round++) {
    let draft;
    try {
      draft = await ask(eventDraftPrompt(question, digest, complaints) +
        (opts.proposal ? `\nCurrent suggestion: ${JSON.stringify(eventForPrompt(opts.proposal))}.` : '') +
        (opts.instruction ? `\nThe person asked for this change: ${opts.instruction}. Keep everything else unless the change requires it.` : ''), {
        model: FAST_MODEL, schema: EVENT_DRAFT_SCHEMA,
        timeoutMs: opts.timeoutMs ?? 240_000, think: true,
      });
    } catch (e) {
      if (e.validation) { complaints = e.validation; continue; }
      return { ok: false, error: e.message, rounds: round, unavailable: true,
        timedOut: !!e.timedOut, jobId: e.jobId ?? null };
    }
    const converted = convertEventDraft(draft);
    if (!converted.errors.length)
      return { ok: true, event: converted.event, why: converted.why, rounds: round };
    complaints = converted.errors;
  }
  return { ok: false, error: complaints.join('; '), rounds };
}

export const REVIEW_SCHEMA = {
  type: 'object', properties: {
    verdict: { type: 'string', enum: ['ok', 'revise'] },
    problem: { type: 'string', maxLength: 300 },
    field: { type: 'string', enum: ['measure', 'compound', 'where', 'threshold', 'minDays', 'parts'] },
  }, required: ['verdict', 'problem', 'field'], additionalProperties: false,
};

function reviewPrompt(question, digest, proposal) {
  const reading = proposal.kind === 'event'
    ? `Event parts: ${proposal.event.parts.map(p =>
      `${p.measure} daily ${p.daily} ${p.below !== undefined ? '<' : '≥'} ${p.above ?? p.below} ${BANDS[p.measure].unit}`).join('; ')}. ` +
      `where: ${proposal.event.where.kind}${proposal.event.where.share ? ` ${proposal.event.where.share * 100}%` : ''}; ` +
      `minDays: ${proposal.event.minDays ?? 1}; drafter why: ${proposal.why}.`
    : `Proposed measure: ${proposal.measure ?? proposal.query?.variable}; ` +
      `op: ${proposal.intent?.op}; drafter why: ${proposal.why}.`;
  return `Review this proposed weather reading for the question: "${question}"\n` +
    `Result variable: ${digest.variable ?? 'unknown'}; window: ${digest.window?.start ?? 'unknown'} to ${digest.window?.end ?? 'unknown'}.\n` +
    `${reading}\n` +
    `Judge only: Is this the measurement the question needs? Is it a compound event? ` +
    `Does the scope fit the event's physical scale? Are the thresholds reasonable for this place?\n` +
    `Reply with this exact JSON object shape: { "verdict": "ok", "problem": "", "field": "measure" }. ` +
    `Use verdict "revise" with one sentence in problem and the field to fix when needed. ` +
    `Reply with only that JSON object.`;
}

export async function reviewProposal(question, digest, proposal, opts = {}) {
  const started = Date.now();
  let reply;
  try {
    reply = await (opts.inferImpl ?? infer)(reviewPrompt(question, digest, proposal), {
      model: STRONG_MODEL, schema: REVIEW_SCHEMA,
      timeoutMs: opts.reviewTimeoutMs ?? 300_000, think: true,
    });
    if (typeof reply === 'string') reply = extractJSON(reply);
    const errors = validate(reply, REVIEW_SCHEMA);
    if (errors.length) throw new Error(errors.join('; '));
    const review = { reviewed: true, verdict: reply.verdict,
      problem: reply.problem, field: reply.field, model: STRONG_MODEL,
      ms: Date.now() - started };
    opts.onReview?.(review);
    return review;
  } catch (e) {
    const review = { reviewed: false, model: STRONG_MODEL, ms: Date.now() - started,
      problem: e.message, field: null };
    opts.onReview?.(review);
    return review;
  }
}

/* ── computing, and describing what was computed ───────────────────────────── */

import { loadSeries } from './series-store.mjs';
import { groupSeries } from './climatology.mjs';

/** Mean Gregorian year in days, so a slope is per year. Mirrors reduce.mjs:49. */
const DAYS_PER_YEAR = 365.2425;

/**
 * Least-squares slope of y against t, or null when there is not enough to fit.
 *
 * Two points are the minimum, and one point is the case worth naming: a model
 * asked for a trend over a single period will happily ask for it, and a fitted
 * line through one point is 0 -- a number, correctly formatted, meaning
 * nothing. It returns null instead and the caveat says why.
 */
function slope(ts, ys) {
  const pts = [];
  for (let i = 0; i < ys.length; i++)
    if (Number.isFinite(ys[i]) && Number.isFinite(ts[i])) pts.push([ts[i], ys[i]]);
  if (pts.length < 2) return null;
  const n = pts.length;
  const mt = pts.reduce((s, p) => s + p[0], 0) / n;
  const my = pts.reduce((s, p) => s + p[1], 0) / n;
  let num = 0, den = 0;
  for (const [t, y] of pts) { num += (t - mt) * (y - my); den += (t - mt) ** 2; }
  return den === 0 ? null : num / den;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

/** An MMDD key as something a person reads. Nothing here is a year. */
function labelFor(key) {
  const m = Number(String(key).slice(0, 2)), d = Number(String(key).slice(2, 4));
  if (!(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null;
  return { month: MONTHS[m - 1], date: `${d} ${MONTHS[m - 1]}` };
}

/** Whether two MMDD keys are consecutive calendar days. Year-agnostic. */
function adjacent(a, b) {
  /* 2004 because it is a leap year: 29 February is a real key in a day-of-year
     curve and differencing across it must not be skipped every fourth run. */
  const day = 86400000;
  const at = Date.parse(`2004-${String(a).slice(0, 2)}-${String(a).slice(2, 4)}T00:00:00Z`);
  const bt = Date.parse(`2004-${String(b).slice(0, 2)}-${String(b).slice(2, 4)}T00:00:00Z`);
  return Number.isFinite(at) && Number.isFinite(bt) && bt - at === day;
}

/** Keys resting on fewer years than this are noise, not season. Matches the
    threshold the answer card already uses to warn about thin dates. */
const MIN_YEARS_PER_KEY = 5;

/**
 * The steepest steps along the day-of-year curve, each with its date.
 *
 * Adjacent differences, not a fitted line: the curve is one value per calendar
 * date and the question "where does it rise fastest" is about the step from one
 * date to the next. A step is only computed between keys that really are
 * consecutive days and that both rest on enough years to mean anything -- a
 * +24 K jump into a key holding two observations is an artefact of those two
 * observations, and ranking it first would make the noisiest date the answer.
 */
function curveSteps(curve, { rank = 'desc', limit = 1 } = {}) {
  const keys = curve?.keys ?? [], vals = curve?.values ?? [], counts = curve?.counts ?? [];
  const steps = [];
  let skippedHole = 0, skippedThin = 0, skippedGap = 0;

  for (let i = 0; i + 1 < keys.length; i++) {
    const a = vals[i], b = vals[i + 1];
    if (!Number.isFinite(a) || !Number.isFinite(b)) { skippedHole++; continue; }
    if (!adjacent(keys[i], keys[i + 1])) { skippedGap++; continue; }
    const ca = counts[i] ?? 0, cb = counts[i + 1] ?? 0;
    if (ca < MIN_YEARS_PER_KEY || cb < MIN_YEARS_PER_KEY) { skippedThin++; continue; }
    const label = labelFor(keys[i + 1]);
    steps.push({
      from: keys[i], to: keys[i + 1],
      change: b - a,
      date: label?.date ?? null, month: label?.month ?? null,
      years: Math.min(ca, cb),
    });
  }

  steps.sort((x, y) => (rank === 'asc' ? x.change - y.change : y.change - x.change));
  const caveats = [];
  if (skippedHole) caveats.push(
    `${skippedHole} step${skippedHole === 1 ? '' : 's'} could not be computed because ` +
    `a day either side of it has no data`);
  if (skippedGap) caveats.push(
    `${skippedGap} pair${skippedGap === 1 ? '' : 's'} of keys are not consecutive days, ` +
    `so the change between them is not a daily step`);
  if (skippedThin) caveats.push(
    `${skippedThin} step${skippedThin === 1 ? '' : 's'} were skipped because a day rests ` +
    `on fewer than ${MIN_YEARS_PER_KEY} years, which is noise rather than a season`);
  return { steps: steps.slice(0, Math.max(1, Math.min(limit ?? 1, 10))), caveats };
}

/** Cells of the coarse grid whose centre falls inside a box. */
function coarseIn(coarse, bbox) {
  const [w, s, e, n] = bbox;
  const out = [];
  for (let r = 0; r < coarse.shape[0]; r++)
    for (let c = 0; c < coarse.shape[1]; c++) {
      const lat = coarse.lats[r], lon = coarse.lons[c];
      if (lat < s || lat > n || lon < w || lon > e) continue;
      const v = coarse.values[r * coarse.shape[1] + c];
      if (Number.isFinite(v)) out.push({ lat, lon, value: v });
    }
  return out;
}

/** One number out of a list. Nothing here is streaming: the list is in hand. */
function reduceList(op, xs, q) {
  if (xs.length === 0) return { value: null };
  const n = xs.length;
  switch (op) {
    case 'mean': return { value: xs.reduce((a, b) => a + b, 0) / n };
    /* Sliced before spreading: engines cap function arguments somewhere between
       65,000 and 125,000, which is the bug summarise() in fold.mjs was written
       as a loop to avoid. */
    case 'max': return { value: Math.max(...xs.slice(0, 60_000)) };
    case 'min': return { value: Math.min(...xs.slice(0, 60_000)) };
    case 'count': return { value: n };
    case 'std': {
      const m = xs.reduce((a, b) => a + b, 0) / n;
      return { value: Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / n) };
    }
    case 'percentile': {
      const s = [...xs].sort((a, b) => a - b);
      const pos = ((q ?? 95) / 100) * (s.length - 1);
      const lo = Math.floor(pos), hi = Math.ceil(pos);
      return { value: lo === hi ? s[lo] : s[lo] + (pos - lo) * (s[hi] - s[lo]), q: q ?? 95 };
    }
    default: return { value: null };
  }
}

/**
 * The answer, computed here and nowhere else.
 *
 * `resolution` is 'native' or 'coarse', and it is not decoration: a value taken
 * from the coarse grid is a block mean, and presenting it as a measurement at a
 * point is the unit-confusion bug with a coordinate instead of a unit. Every
 * coarse answer carries a caveat naming its degrees per cell, and the narration
 * prompt is handed both.
 */
export function answerFrom(intent, digest, source, opts = {}) {
  const { op, over, scope, rank, limit, q } = intent;
  const units = digest.units ?? null;
  const caveats = [];

  if (op === 'describe')
    return {
      numbers: { summary: digest.summary, quantiles: digest.quantiles, units,
        coverage: digest.coverage },
      resolution: 'native', caveats,
    };

  /* The seasonal curve, which is in the digest and needs no series at all. */
  if (op === 'curveSlope') {
    const { steps, caveats: cc } = curveSteps(digest.curve, { rank, limit });
    caveats.push(...cc);
    if (steps.length === 0) caveats.push(
      'no pair of consecutive days on this curve has data on both sides');
    return {
      numbers: {
        steepest: steps,
        /* A change per day along the curve, so the unit is the reading's own --
           not a rate per year. Naming that wrong is how a correct number becomes
           a wrong statement. */
        units, perDay: true,
        keys: (digest.curve?.keys ?? []).length,
      },
      resolution: 'native', caveats,
    };
  }

  if (over === 'time') {
    /* Where the time axis actually is. A comparison carries it in the digest; a
       climatology has it on disk and it never travelled. */
    const ts = [], ys = [];
    if (digest.kind === 'series') {
      for (const w of digest.series ?? []) {
        const t = Date.parse(w.start ?? w.label);
        if (Number.isFinite(t) && w.value != null) { ts.push(t / 86400000); ys.push(w.value); }
      }
    } else {
      const held = (opts.loadImpl ?? loadSeries)(digest.key);
      if (!held) return { numbers: { perYear: null, units }, resolution: 'native',
        caveats: ['the daily values for this dataset are no longer on disk'] };

      /* Clipped to the window on the card, and this is not a nicety.
         `seriesKey` excludes the window on purpose, so two halves of one
         question extend one series -- which is right for READING and wrong for
         ANSWERING. Unclipped, a question about 2010-2020 was answered with a
         slope fitted over 5,844 days beginning 2005-01-01, because an earlier
         run had left those days in the store. The number was real and it
         described a period nobody had asked about. */
      const W = digest.window ?? null;
      const lo = W?.start ? Date.parse(`${W.start}T00:00:00Z`) : -Infinity;
      const hi = W?.end ? Date.parse(`${W.end}T00:00:00Z`) : Infinity;
      let outside = 0;
      for (const [day, v] of held.buckets) {
        if (day < lo || day > hi) { outside++; continue; }
        ts.push(day / 86400000); ys.push(v);
      }
      if (outside) caveats.push(
        `${outside} day${outside === 1 ? '' : 's'} held for this dataset fall outside ` +
        `${W.start} to ${W.end} and were left out, so this describes the window on ` +
        `screen and not everything on disk`);
    }

    /* Grouped before reduced. The days are already clipped to the window
       above, so this pools exactly what is on screen: twelve bars, each the
       mean of every January in the window rather than one number for all of
       it. groupSeries is the same function the climatology card uses, so a
       monthly follow-up and a monthly climatology cannot disagree. */
    const by = intent.by && intent.by !== 'none' ? intent.by : null;
    if (by) {
      const g = groupSeries({ starts: ts.map((d) => d * 86400000), values: ys },
        { by, op, q });
      return {
        numbers: {
          months: g.keys.map((k, i) => ({
            month: k, value: g.values[i], count: g.counts[i],
          })),
          units,
          /* Named so the renderer and the sentence agree about what a bar is. */
          grouping: by,
        },
        resolution: 'native', caveats,
      };
    }

    if (op === 'trend') {
      const perDay = slope(ts, ys);
      if (perDay === null)
        caveats.push(ys.length < 2
          ? `a trend needs at least two points and this has ${ys.length}`
          : 'every point shares one date, so no slope is defined');
      return {
        numbers: {
          perYear: perDay === null ? null : perDay * DAYS_PER_YEAR,
          /* The /year suffix, exactly as reduce.mjs:545 reports it. Ten units
             per decade is one per year, and naming the period wrong is how a
             correct slope becomes a wrong statement. */
          units: units ? `${units}/year` : null,
          points: ys.length,
          /* Stated in the answer, so a reader can see which days it describes
             rather than having to trust that they match the card. */
          window: digest.window ?? null,
        },
        resolution: 'native', caveats,
      };
    }

    const finite = ys.filter(Number.isFinite);
    return {
      numbers: { ...reduceList(op, finite, q), units, points: finite.length },
      resolution: 'native', caveats,
    };
  }

  /* over === 'space' or 'none', against a grid digest. */
  if (op === 'max' || op === 'min') {
    const from = (op === 'max' ? digest.topN : digest.bottomN) ?? [];
    const cells = (rank === 'asc' && op === 'max' ? [...from].reverse() : from)
      .slice(0, Math.max(1, Math.min(limit ?? 1, 10)));
    return { numbers: { cells, units }, resolution: 'native', caveats };
  }

  if (scope?.bbox && digest.coarse) {
    const cells = coarseIn(digest.coarse, scope.bbox);
    const deg = digest.coarse.degreesPerCell;
    caveats.push(`computed from a ${deg} degree downsample of the grid, not from ` +
      `its native cells, so this is a block average rather than a measurement ` +
      `at a point`);
    if (cells.length === 0) caveats.push('no downsampled cell centre falls inside that box');
    return {
      numbers: { ...reduceList(op, cells.map((c) => c.value), q), units,
        cells: cells.length, degreesPerCell: deg },
      resolution: 'coarse', caveats,
    };
  }

  return {
    numbers: { summary: digest.summary, quantiles: digest.quantiles, units },
    resolution: 'native', caveats,
  };
}

/**
 * The query a 'new-run' intent would run.
 *
 * Built from the query that produced the result. The source stays pinned only
 * when it can answer a newly named measurement over the same place and time.
 * It is returned and not run:
 * the person sees the bill from /api/cost first, which is the one rule this
 * whole feature is arranged around.
 */
export function sourceForMeasure(baseQuery, measure) {
  const from = baseQuery?.source ?? null;
  const eligible = familiesFor({ bbox: baseQuery?.bbox, time: baseQuery?.time,
    variable: measure });
  const current = SOURCE_FAMILIES.find((f) => f.id === from);
  const chosen = current && answerable(current).includes(measure)
    && eligible.some((f) => f.id === from) ? current : eligible[0];
  if (!chosen)
    return { ok: false, reason: `No archive covers ${measure} at ${JSON.stringify(baseQuery?.bbox)} ` +
      `from ${baseQuery?.time?.start ?? 'unknown'} to ${baseQuery?.time?.end ?? 'unknown'}.` };
  const switched = Boolean(from && from !== chosen.id);
  const missing = current && !answerable(current).includes(measure);
  return { ok: true, source: chosen.id, switched,
    reason: switched
      ? `${from} ${missing ? `does not store ${measure}` : `does not cover ${measure} for this place and window`}; ` +
        `${chosen.id} does, so this reads ${chosen.id}`
      : `${chosen.id} can read ${measure} for this place and window` };
}

export function eventParts(event, baseQuery, { pinned = [], readSources = [] } = {}) {
  const base = baseForFollowup(baseQuery, readSources, event.parts[0].measure);
  const parts = [], reasons = {};
  for (const part of event.parts) {
    // A person's archive choice wins only when it stores this measure over this window.
    const pinnedChoice = pinned.map((source) => sourceForMeasure({ ...base, source }, part.measure))
      .find((choice, i) => choice.ok && choice.source === pinned[i]);
    const picked = pinnedChoice ?? sourceForMeasure(part.measure === base?.variable
      ? base : { ...base, source: null }, part.measure);
    if (!picked.ok) return { ok: false, reason: picked.reason };
    reasons[part.measure] = picked.reason;
    const query = JSON.parse(JSON.stringify(base ?? {}));
    for (const field of ['level', 'derived', 'candidates', 'family', 'families', 'pinnedSource'])
      delete query[field];
    Object.assign(query, { variable: part.measure, source: picked.source,
      resample: { every: 'day', op: part.daily },
      reduce: { op: part.daily, over: ['time'] }, event: true });
    parts.push({ measure: part.measure, daily: part.daily, source: picked.source, query });
  }
  return { ok: true, parts, reasons };
}

export function measureWords(id) {
  return DERIVED[id]?.title ?? VARIABLE_INFO[id]?.long_name ??
    Object.keys(MEASUREMENT_PHRASES).find(phrase => MEASUREMENT_PHRASES[phrase] === id)
    ?? id;
}

export function alternativesFor(query, measure, suggested) {
  const eligible = familiesFor({ bbox: query?.bbox, time: query?.time, variable: measure });
  const ordered = [...eligible].sort((a, b) =>
    a.id === suggested ? -1 : b.id === suggested ? 1 : 0);
  return ordered.map(f => ({ source: f.id, title: f.title,
    format: f.format, resolutionDeg: f.coverage.resolutionDeg }));
}

function suggestionFor(question, digest, proposal, reasons) {
  const measures = proposal.kind === 'event'
    ? proposal.event.parts.map(p => p.measure) : [proposal.measure ?? proposal.query.variable];
  const fetched = proposal.kind === 'event' ? proposal.parts
    : [{ measure: measures[0], source: proposal.query.source, query: proposal.query }];
  const missing = measures.filter(m => m !== digest.variable).map(measureWords);
  const shown = measureWords(digest.variable);
  const names = missing.join(missing.length === 2 ? ' and ' : ', ');
  const needs = proposal.kind === 'event'
    ? `To answer “${question}”, HydroInquire needs ${names || `daily ${shown} values`}${missing.length ? ` as well as the ${shown} it already has` : ' beyond the result it already has'}.`
    : measures[0] === digest.variable
      ? `To answer “${question}”, HydroInquire needs a new read of ${shown} beyond the result it already has.`
      : `To answer “${question}”, HydroInquire needs ${measureWords(measures[0])} instead of ${shown}.`;
  return { needs,
    rule: proposal.kind === 'event' ? proposal.rule
      : `read ${measureWords(measures[0])} from ${SOURCE_FAMILIES.find(f => f.id === proposal.query.source)?.title ?? proposal.query.source}`,
    fetch: fetched.map(p => { const f = SOURCE_FAMILIES.find(f => f.id === p.source);
      return { measure: p.measure, source: p.source, title: f?.title ?? p.source,
        format: f?.format ?? null, reason: reasons[p.measure] ?? '',
        alternatives: alternativesFor(p.query, p.measure, p.source) }; }) };
}

/**
 * The window a follow-up names for itself, read the way the planner reads a
 * question.
 *
 * The intent has no field for dates, so "highest gust each monsoon (July to
 * September), 2021 to 2023" asked after a 2000-2023 summer series kept the
 * old window: HRRR, which starts in 2014, was priced for 2000 and refused.
 * Dates in words are a fact about the sentence, not a judgement, so preParse
 * reads them here as it does for a first question. Named years replace the
 * years; named months replace the season; a follow-up that names neither
 * keeps the window it was asked in.
 */
export function withAskedWindow(query, question) {
  if (!query?.time || !question) return query;
  const h = preParse(String(question));
  const months = h.months ?? null;
  if (!h.years && !months) return query;
  const years = [h.years?.[0] ?? Number(query.time.start.slice(0, 4)),
    h.years?.[1] ?? Number(String(query.time.end ?? query.time.start).slice(0, 4))];
  const keptMonths = months ?? query.months ?? null;
  const q = { ...query, time: monthWindow(years, keptMonths) };
  if (months) { q.months = months; q.season = h.season ?? null; }
  if (query.windows) {
    const spread = expandCadence(q.time, 'year', { months: keptMonths });
    if (spread.error) delete q.windows; else q.windows = spread.windows;
  }
  /* Both name files for the old dates; /api/cost rebuilds them. */
  delete q.candidates; delete q.families;
  return q;
}

/** Use the families the last run read when choosing a follow-up's starting source. */
export function baseForFollowup(query, readSources, measure) {
  const known = Array.isArray(readSources)
    ? readSources.filter((id) => SOURCE_FAMILIES.some((f) => f.id === id)) : [];
  if (known.length === 0) return query;
  const source = known.length === 1 ? known[0]
    : known.findLast((id) => answerable(SOURCE_FAMILIES.find((f) => f.id === id))
      .includes(measure));
  return source ? { ...query, source } : query;
}

export function queryFor(intent, digest, baseQuery) {
  const q = JSON.parse(JSON.stringify(baseQuery ?? {}));
  /* Keep a source only when it covers the new measurement. Clear the old
     candidate and recipe so /api/cost rebuilds both for the new variable. */
  const measure = newMeasure(intent, digest);
  if (measure) {
    q.variable = measure;
    delete q.level;
    q.bbox = intent.scope?.bbox ?? q.bbox ?? digest.bbox;
    q.source = sourceForMeasure(q, measure).source;
    for (const field of ['derived', 'candidates', 'families', 'pinnedSource']) delete q[field];
  }
  q.variable = q.variable ?? digest.variable ?? undefined;
  q.bbox = intent.scope?.bbox ?? q.bbox ?? digest.bbox ?? undefined;
  if (intent.scope?.bbox && q.cover === 'overlap') {
    delete q.cover;
    delete q.askedBbox;
  }
  q.time = q.time ?? digest.window ?? undefined;

  q.reduce = q.reduce ?? {};
  q.reduce.op = intent.op === 'compare' || intent.op === 'describe'
    ? (q.reduce.op ?? 'mean') : intent.op;
  if (intent.op === 'percentile') q.reduce.q = intent.q ?? 95;
  else delete q.reduce.q;

  /* A per-cell answer reduces time away and keeps lat and lon. An area answer
     reduces all three. `viz` is what says which was asked for, and it has
     already been corrected by vizFor. */
  q.reduce.over = intent.viz === 'map' ? ['time'] : ['time', 'lat', 'lon'];

  if (intent.viz !== 'map' && q.cover === 'overlap') {
    q.bbox = intent.scope?.bbox ?? q.askedBbox;
    delete q.cover;
    delete q.askedBbox;
  }

  if (intent.viz === 'map') {
    /* A labelled series or calendar curve has already collapsed its cells.
       Their grouping instructions cannot be carried into a fresh per-cell
       read: the runner refuses those combinations. */
    for (const field of ['windows', 'stages', 'group', 'resample']) delete q[field];
  }

  /* An area trend needs daily values; a per-cell trend fits raw values
     against their absolute times without allocating a grid for each day. */
  if (intent.op === 'trend' && intent.viz !== 'map')
    q.resample = q.resample ?? { every: 'day', op: 'mean' };

  return q;
}

/**
 * Questions this data cannot answer however it is sliced.
 *
 * A cause, an attribution or a forecast is not a harder version of "where is it
 * highest" -- it is a different kind of claim, and no reduction over these
 * numbers produces one. The model is told to answer `describe` and say so; this
 * is the second reading of the same judgement, because a model that forgets the
 * instruction should still not get a confident answer past.
 */
/* ── the sentence ──────────────────────────────────────────────────────────
   Built, not generated.

   This was two model calls ago a second `infer`, and before that a call to the
   small model. Both were wrong, in instructive ways. llama3.1:8b, handed
   {"perYear":0.098,"points":5844} beside a question asking "on what date",
   answered "this occurs on a date that corresponds to 5844 points" -- it
   manufactured a date out of an observation count. Escalating to qwen3.6:27b
   stopped the fabrication and cost 40-90 seconds a question, and then two
   independent runs produced the same sentence byte for byte:

     "The steepest positive change ... occurs on 29 April. The slope of this
      change is 0.75 K per day. This result is based on data spanning 11 years."

   Which is a template. Every value in it is a field of `numbers`. The right
   answer to "a model invented a date" was never a bigger model -- it was to
   stop asking a model for a sentence that is pure data. A builder cannot
   invent a month it was not given, takes microseconds, and needs no queue.

   The place a model still earns a sentence is where there is judgement to
   express: /api/narrate weighs whether a percentile over four values per date
   is a threshold at all, and says so in prose. Nothing here is like that. */

const fmt = (n, dp = 3) => {
  if (!Number.isFinite(n)) return null;
  /* Trailing zeros dropped, so 0.75 is not "0.750" and 8 is not "8.000". */
  return String(Number(n.toFixed(dp)));
};
const signed = (n, dp = 3) => (n >= 0 ? `+${fmt(n, dp)}` : fmt(n, dp));
const count = (n) => Number(n).toLocaleString('en-US');

/**
 * The cells holding the most (op 'max') or fewest ('min') event days on an
 * event map, as the sentence that answers "where is it highest?".
 * Coordinates are cell centres: per-cell lats/lons on a curvilinear grid,
 * row and column axes on a regular one.
 */
function extremeEventCells(grid, op) {
  const { values, shape, lats, lons } = grid;
  const perCell = lats.length === values.length && lons.length === values.length;
  const at = (i) => perCell ? [lats[i], lons[i]]
    : [lats[Math.floor(i / shape[1])], lons[i % shape[1]]];
  const withData = values.map((value, i) => ({ value, i }))
    .filter(({ value }) => value !== null && Number.isFinite(value));
  if (!withData.length) return null;
  const extreme = op === 'max' ? Math.max(...withData.map((c) => c.value))
    : Math.min(...withData.map((c) => c.value));
  const hits = withData.filter((c) => c.value === extreme);
  const shown = hits.slice(0, 5).map(({ value, i }) => {
    const [lat, lon] = at(i);
    return { value, lat, lon };
  });
  const days = `${fmt(extreme, 0)} event day${extreme === 1 ? '' : 's'}`;
  const where = shown.map((c) => coord(c.lat, c.lon)).join('; ') +
    (hits.length > shown.length ? `; and ${count(hits.length - shown.length)} more` : '');
  return { cells: shown,
    sentence: `The ${op === 'max' ? 'most' : 'fewest'} in one cell is ${days}, ` +
      `in ${count(hits.length)} of ${count(withData.length)} cells with data: ${where}.` };
}

/** A coordinate a reader can find on a map, with its hemisphere. */
const coord = (lat, lon) =>
  `${Math.abs(lat).toFixed(3)}°${lat >= 0 ? 'N' : 'S'}, ` +
  `${Math.abs(lon).toFixed(3)}°${lon >= 0 ? 'E' : 'W'}`;

/** " in mm", or nothing at all. Never a guessed unit. */
const inUnit = (u) => (u ? ` ${u}` : '');

/**
 * What the computed answer says, in sentences.
 *
 * Deterministic and total: every op in RETURNS has a branch, and an answer whose
 * headline field is null says it could not be computed rather than reporting the
 * zero a formula would hand back. Caveats are appended verbatim, because they
 * were written as sentences for exactly this.
 */
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

export function describeAnswer(intent, answer, digest) {
  const n = answer?.numbers ?? {};
  const u = n.units ?? null;
  const out = [];

  /* A grouped answer is twelve numbers, and every sentence below is written
     for one. Said here, before the op switch, because what makes it a monthly
     answer is the grouping and not which reduction was applied inside it. */
  if (n.months?.length) {
    const unit = u ? ` ${u}` : '';
    const hi = n.months.reduce((a, b) => (b.value > a.value ? b : a));
    const lo = n.months.reduce((a, b) => (b.value < a.value ? b : a));
    const period = n.grouping === 'monthday' ? 'calendar date' : 'calendar month';
    out.push(`One ${intent.op} per ${period}, over the window on screen.`);
    if (n.grouping === 'month')
      out.push(`${MONTH_NAMES[hi.month - 1]} is the highest at `
        + `${hi.value.toFixed(2)}${unit} and ${MONTH_NAMES[lo.month - 1]} the lowest at `
        + `${lo.value.toFixed(2)}${unit}.`);
    /* The pooling is the thing a reader can misjudge: a January bar is every
       January in the window, not one. */
    const days = n.months.reduce((a, b) => a + b.count, 0);
    out.push(`Each bar pools the days that fall in it, ${days.toLocaleString()} in all.`);
    return out.join(' ');
  }

  switch (intent.op) {
    case 'curveSlope': {
      const steps = n.steepest ?? [];
      if (steps.length === 0) {
        out.push('No step along this curve could be measured.');
        break;
      }
      const top = steps[0];
      /* Asked for the steepest fall, a sentence that says "rise" is wrong even
         when the number is right. */
      const falling = (intent.rank === 'asc') || top.change < 0;
      const word = falling ? 'fall' : 'rise';
      out.push(
        `The steepest ${word} along the day-of-year curve is ` +
        `${signed(top.change)}${inUnit(u)} per day, between ${top.from} and ` +
        `${top.to}${top.date ? ` (${top.date})` : ''}, from ${count(top.years)} ` +
        `years of observations at each date.`);
      if (steps.length > 1)
        out.push(`The next ${steps.length - 1} ` +
          `${steps.length - 1 === 1 ? 'is' : 'are'} ` +
          steps.slice(1).map((s) =>
            `${signed(s.change)} at ${s.date ?? s.to}`).join(', ') + '.');
      break;
    }

    case 'trend': {
      if (n.perYear == null) {
        out.push('No trend could be fitted to these values.');
        break;
      }
      const w = n.window;
      out.push(
        `The trend is ${signed(n.perYear)}${inUnit(u)}, fitted over ` +
        `${count(n.points)} days` +
        (w?.start && w?.end ? ` from ${w.start} to ${w.end}` : '') + '.');
      break;
    }

    case 'max':
    case 'min': {
      const cells = n.cells ?? [];
      if (cells.length === 0) {
        out.push('No cell in this result has a value.');
        break;
      }
      const c = cells[0];
      out.push(
        `The ${intent.op === 'max' ? 'highest' : 'lowest'} value is ` +
        `${fmt(c.value, 2)}${inUnit(u)} at ${coord(c.lat, c.lon)}.`);
      if (cells.length > 1)
        out.push(`The next ${cells.length - 1} ` +
          `${cells.length - 1 === 1 ? 'is' : 'are'} ` +
          cells.slice(1).map((x) =>
            `${fmt(x.value, 2)} at ${coord(x.lat, x.lon)}`).join('; ') + '.');
      break;
    }

    case 'describe': {
      const s = n.summary;
      if (!s) { out.push('This result holds no values at all.'); break; }

      /* One number has no distribution of its own, and describing it as one
         said "values run from 7.86 to 7.86, averaging 7.86, over 1 readings" --
         where the one reading IS the answer. What a person is actually asking
         is how the number was MADE, so that is what this says: the statistic,
         how many readings it was computed from, and -- when the variable is
         computed rather than stored -- the arrays each reading came from. */
      if (digest?.kind === 'value' || (s.count === 1 && digest?.shape == null)) {
        const op = digest?.reduce?.op ?? 'reduction';
        const what = op === 'percentile'
          ? `the ${digest?.reduce?.q ?? 95}th percentile`
          : `the ${op}`;
        const from = digest?.folded
          ? ` over ${count(digest.folded)} readings`
          : '';
        const made = digest?.reads?.length > 1
          ? `, each one computed from ${digest.reads.join(' and ')}`
          : '';
        out.push(
          `${fmt(s.mean, 2)}${inUnit(u)} is ${what}${from}${made}. ` +
          `It is one number for the whole area and the whole window, so it ` +
          `holds no distribution of its own.`);
        break;
      }

      out.push(
        `Values run from ${fmt(s.min, 2)} to ${fmt(s.max, 2)}${inUnit(u)}, ` +
        `averaging ${fmt(s.mean, 2)}, over ${count(s.count)} readings.`);
      const cov = n.coverage;
      if (cov && cov.total && cov.finite < cov.total)
        out.push(`${count(cov.total - cov.finite)} of ${count(cov.total)} are empty.`);
      break;
    }

    default: {
      /* mean, count, std, percentile, compare -- all headline a single figure. */
      if (n.value == null) {
        out.push(`The ${intent.op} could not be computed from this result.`);
        break;
      }
      const what = intent.op === 'percentile'
        ? `The ${n.q ?? intent.q ?? 95}th percentile`
        : `The ${intent.op}`;
      out.push(`${what} is ${fmt(n.value, 3)}${inUnit(u)}` +
        (n.points ? `, over ${count(n.points)} values` : '') +
        (n.cells ? `, over ${count(n.cells)} cells` : '') + '.');
      break;
    }
  }

  /* Stated, not implied. A block mean presented as a measurement at a point is
     the unit-confusion bug wearing a coordinate. */
  if (answer.resolution === 'coarse' && n.degreesPerCell)
    out.push(`This is a block average from a ${n.degreesPerCell} degree ` +
      `downsample of the grid, not a measurement at a point.`);

  /* Verbatim. They were written as sentences precisely so nothing has to
     rephrase them, and rephrasing is where meaning goes missing. */
  for (const c of answer.caveats ?? [])
    out.push(c.endsWith('.') ? c : `${c}.`);

  return out.join(' ');
}

/**
 * The field each op promises to put in `numbers`.
 *
 * Drift insurance. If a computation stops producing its own headline field, the
 * turn must refuse rather than hand a narration model an object with a hole in
 * it -- a model given numbers that do not answer the question will answer it
 * anyway, from whatever is lying around. That is not hypothetical: asked for a
 * date, one was manufactured out of an observation count.
 */
const RETURNS = {
  max: 'cells', min: 'cells',
  trend: 'perYear',
  curveSlope: 'steepest',
  mean: 'value', count: 'value', std: 'value', percentile: 'value',
  compare: 'value',
  describe: 'summary',
};

/**
 * Questions that demand a point in time.
 *
 * A regex on the question, which is something this file refuses to do when
 * CHOOSING an op -- inferring intent from words is the model's job. It is
 * acceptable here because the asymmetry is safe: this only ever causes a
 * refusal. A false positive costs a person one answer they could have had; a
 * false negative simply leaves the guard off. Neither fabricates anything, which
 * is the failure it exists to prevent.
 */
const ASKS_WHEN = /\bwhen\b|\bwhat date\b|\bwhich date\b|\bwhat month\b|\bwhich month\b|\bwhat day\b|\bwhich day\b|\bdate\/month\b|\bwhat time of year\b/i;

/** Fields that constitute a date in an answer. */
const DATEY = ['steepest', 'date', 'month', 'key', 'keys_at'];

const OUT_OF_SCOPE = /\bcause[ds]?\b|\bwhy\b|\bforecast\b|\bpredict\b|\battribut/i;

const COMPOUND_CUE = /\b(?:storms?|heatwave|heat wave|frost|freeze|cold snap|heavy rain|flash flood|fire weather|dust storm|haboob|fog|tropical night|humid heat|dry heat)\b/i;

function monthlyRequest(question, intent) {
  if (intent.op === 'percentile' || /\b(?:percentile|hourly|daily maximum|daily minimum|daily max|daily min)\b/i.test(question))
    return null;
  const decades = question.match(/\b(?:between|from)\s+(\d{4})s\s+(?:and|to|vs\.?|versus)\s+(\d{4})s\b/i);
  if (decades) return { kind: 'difference',
    first: [Number(decades[1]) * 100 + 1, (Number(decades[1]) + 9) * 100 + 12],
    second: [Number(decades[2]) * 100 + 1, (Number(decades[2]) + 9) * 100 + 12] };
  const years = question.match(/\b(?:between|from)\s+(\d{4})\s+(?:and|to|vs\.?|versus)\s+(\d{4})\b/i);
  if (years && /\b(?:difference|change|compare)\b/i.test(question))
    return { kind: 'difference', first: [Number(years[1]) * 100 + 1, Number(years[1]) * 100 + 12],
      second: [Number(years[2]) * 100 + 1, Number(years[2]) * 100 + 12] };
  if (/\b(?:hottest|warmest) month\b/i.test(question)) return { kind: 'hottest' };
  if (/\b(?:coldest|coolest) month\b/i.test(question)) return { kind: 'coldest' };
  if (/\b(?:trend|change|changed|warming|warmed|rising|falling|since)\b/i.test(question))
    return { kind: 'trend' };
  const months = preParse(question).months;
  if (months?.length === 1 && /\b(?:mean|average)\b/i.test(question))
    return { kind: 'month', month: months[0] };
  return null;
}

async function checkedProposal(question, digest, proposal, opts, redraft) {
  const named = { ...proposal, drafter: FAST_MODEL, reviewer: STRONG_MODEL };
  if (opts.skipReview || process.env.HYDROINQUIRE_FOLLOWUP_REVIEW !== '1')
    return { ...named, reviewed: null, disputed: false };
  const first = await reviewProposal(question, digest, named, opts);
  if (!first.reviewed) return { ...named, reviewed: false, disputed: false };
  if (first.verdict === 'ok') return { ...named, reviewed: true, disputed: false };
  const corrected = await redraft(first.problem);
  if (corrected.outcome !== 'proposed')
    return { ...named, reviewed: true, disputed: true,
      review: { problem: first.problem, field: first.field } };
  const second = await reviewProposal(question, digest, corrected, opts);
  if (!second.reviewed) return { ...corrected, reviewed: false, disputed: false };
  return second.verdict === 'ok'
    ? { ...corrected, reviewed: true, disputed: false }
    : { ...corrected, reviewed: true, disputed: true,
      review: { problem: second.problem, field: second.field } };
}

/**
 * One whole turn: draft, place, compute, describe -- or propose, or refuse.
 *
 * The three outcomes are not three code paths for the same thing. 'answered'
 * spent nothing and describes what was already read. 'proposed' returns a
 * runnable query and a reason, and stops: costing and confirming happen through
 * the routes that already do that, so no new path to the network exists here.
 * 'refused' names what is missing.
 */
export async function respond(question, digest, baseQuery, opts = {}) {
  const cued = !opts.intentOverride && COMPOUND_CUE.test(question);
  const firstEvent = cued ? (opts.eventDraftOverride ?? await draftEvent(question, digest, opts)) : null;
  if (firstEvent?.unavailable)
    return { outcome: 'refused', reason: firstEvent.error, intent: null,
      modelUnavailable: true,
      ...(firstEvent.timedOut ? { timedOut: true, jobId: firstEvent.jobId } : {}) };
  const drafted = cued && firstEvent?.ok
    ? { ok: true, intent: { op: 'count', over: 'time', viz: 'bars',
      needs: 'new-run', compound: true, why: firstEvent.why } }
    : opts.intentOverride
    ? { ok: true, intent: opts.intentOverride }
    : await draftIntent(question, digest, opts.priorTurns ?? [], opts);
  if (!drafted.ok)
    return { outcome: 'refused', reason: drafted.error, intent: null,
      /* Read off the flag draftIntent set, not matched out of the message text.
         The card shows the typed menu on this rather than a spinner, which is
         the wrong response to a question it simply could not parse. */
      modelUnavailable: drafted.unavailable === true,
      ...(drafted.timedOut ? { timedOut: true, jobId: drafted.jobId } : {}) };

  let intent = drafted.intent;
  /* A place the answer is already about is not a new place. Asked "…in
     Phoenix for each year" after a Phoenix map, the live model wrote
     scope.place "Phoenix", and a named place always meant a new read -- so
     every follow-up that said its own place's name skipped the saved values
     (2026-11-01). Matched on the first part of the name against the place the
     shown query was read for; a different place keeps its scope. */
  const shownPlace = String(baseQuery?.region ?? baseQuery?.place ?? digest?.place ?? '').toLowerCase();
  const namedPlace = String(intent.scope?.place ?? '').split(',')[0].trim().toLowerCase();
  if (namedPlace && shownPlace && (shownPlace === namedPlace ||
      shownPlace.split(',')[0].trim() === namedPlace || shownPlace.startsWith(`${namedPlace},`))) {
    const { place: _same, ...rest } = intent.scope;
    intent = { ...intent, scope: Object.keys(rest).length ? rest : undefined };
  }
  const chartAsked = !/\bbar chart\b/i.test(question) &&
    (/\b(?:line chart|chart|graph|plot|trend line|over time|each year|per year)\b/i.test(question)
      || /^\s*(?:the\s+)?trend\s*$/i.test(question)
      || (/\b(?:show|draw|display|give me)\b.*\btrend\b/i.test(question)
        && !/\b(?:biggest|highest|most|least|smallest|steepest|where)\b/i.test(question)));
  const mapAsked = asksForMap(question) || (!chartAsked && intent.viz === 'map');
  if (chartAsked && !mapAsked && baseQuery?.reduce?.op &&
      !/\b(?:mean|average|max(?:imum)?|min(?:imum)?|percentile|total|sum|count)\b/i.test(question))
    intent = { ...intent, op: baseQuery.reduce.op, q: baseQuery.reduce.q };
  const range = baseQuery?.time ?? digest.window;
  const span = range ? Date.parse(range.end) - Date.parse(range.start) : 0;
  const cadence = preParse(question).cadence ?? (chartAsked && !mapAsked
    ? span >= 730 * 86400000 ? 'year' : 'month' : null);
  if (cadence && mapAsked)
    return { outcome: 'refused', intent,
      reason: 'A map for each period is not built yet. Ask for a line by period instead.' };
  if (mapAsked && digest.kind === 'event') {
    const parts = digest.eventParts ?? [];
    const grids = Object.fromEntries(parts.map(part => [part.measure,
      loadCellDays(profileKey(part.query, part.measure, part.daily))]));
    const grid = parts.length && digest.event &&
      parts.every(part => grids[part.measure]) ? eventMap(grids, digest.event) : null;
    if (grid) {
      const note = eventMapNote(grid, parts);
      /* "Where is it highest?" on an event map is answered with the cells,
         not just the map again: the most (or fewest) event days in one cell
         and where those cells are. */
      if (intent.op === 'max' || intent.op === 'min') {
        const top = extremeEventCells(grid, intent.op);
        if (top) return { outcome: 'answered', intent, viz: 'map',
          source: 'event-cells', grid, cells: top.cells,
          narration: `${top.sentence} ${note}`.trim() };
      }
      return { outcome: 'answered', intent, viz: 'map',
        source: 'event-cells', grid,
        narration: `Event days per cell, counted from the saved daily values. ${note}`.trim() };
    }
    if (!parts.length || !digest.event)
      return { outcome: 'refused', intent,
        reason: 'This event result has no rule or source details for a cell map.' };
    return { outcome: 'proposed', kind: 'event', map: true, intent,
      event: digest.event, parts: parts.map(part => ({ ...part,
        query: { ...part.query, event: true } })),
      why: 'The per-cell event days were not saved, so this map needs a new read.',
      rule: describeEvent(digest.event) };
  }
  if (mapAsked && digest.kind !== 'event') {
    intent = { ...intent, viz: 'map' };
    /* "Map it" changes the shape of the displayed answer, not the statistic.
       A model can invent a mean for a prior maximum or percentile unless the
       existing query supplies the op. An explicitly named new statistic still
       belongs to the model's intent. */
    if (!/\b(?:mean|average|max(?:imum)?|min(?:imum)?|highest|lowest|most|least|percentile|p\d+|total|sum|count|trend|change|changed|warming|warmed|rising|falling|since)\b/i.test(question)
        && baseQuery?.reduce?.op) {
      intent.op = baseQuery.reduce.op;
      if (intent.op === 'percentile') intent.q = baseQuery.reduce.q;
    }
    /* A series contains one figure per period, so a change across those
       periods has to be fitted from fresh per-cell values across the full
       window, never from one already-reduced number per period. */
    if (digest.kind === 'series' && /\b(?:change|changed|trend|warming|warmed|rising|falling|since)\b/i.test(question))
      intent.op = 'trend';
  }
  if (intent.compound === true) {
    const eventDraft = firstEvent ?? opts.eventDraftOverride ?? await draftEvent(question, digest, opts);
    if (!eventDraft.ok)
      return { outcome: 'refused', intent, reason: eventDraft.error,
        modelUnavailable: eventDraft.unavailable === true,
        ...(eventDraft.timedOut ? { timedOut: true, jobId: eventDraft.jobId } : {}) };
    const event = eventDraft.event;
    const base = baseForFollowup(baseQuery, opts.readSources,
      event.parts[0].measure);
    const built = eventParts(event, { ...base,
      time: base?.time ?? digest.window, bbox: base?.bbox ?? digest.bbox });
    if (!built.ok) return { outcome: 'refused', intent, reason: built.reason };
    const { parts, reasons } = built;
    const proposal = { outcome: 'proposed', kind: 'event', intent, event,
      parts, fromSources: opts.readSources ?? [base?.source].filter(Boolean),
      why: eventDraft.why, rule: describeEvent(event) };
    proposal.suggestion = suggestionFor(question, digest, proposal, reasons);
    return checkedProposal(question, digest, proposal, opts, async problem => {
      const redraft = await draftEvent(question, digest,
        { ...opts, complaints: [problem], rounds: 1 });
      if (!redraft.ok) return { outcome: 'refused' };
      return respond(question, digest, baseQuery,
        { ...opts, intentOverride: intent, eventDraftOverride: redraft, skipReview: true });
    });
  }
  baseQuery = withAskedWindow(
    baseForFollowup(baseQuery, opts.readSources, intent.measure), question);

  if (cadence) {
    const range = baseQuery?.time ?? digest.window;
    const spread = range && expandCadence(range, cadence,
      { months: baseQuery?.months ?? null });
    if (!spread || spread.error)
      return { outcome: 'refused', intent,
        reason: spread?.error ?? 'There is no time window to break into periods.' };
    baseQuery = { ...baseQuery, time: range, windows: spread.windows };
    if (['mean', 'sum', 'min', 'max'].includes(intent.op) && !newMeasure(intent, digest) &&
        !intent.scope?.bbox && !intent.scope?.place) {
      const areaQuery = { ...baseQuery, reduce: { ...baseQuery.reduce,
        op: intent.op, over: ['time', 'lat', 'lon'] } };
      const cellsQuery = { ...baseQuery, reduce: { ...baseQuery.reduce,
        op: intent.op, over: ['time'] } };
      let stored = loadMonthly(monthlyKey(areaQuery));
      let series = stored && seriesFromMonthly(stored, spread.windows,
        baseQuery.months ?? null, intent.op);
      if (!series && intent.op !== 'sum') {
        stored = loadMonthly(monthlyKey(cellsQuery));
        series = stored && seriesFromMonthly(stored, spread.windows,
          baseQuery.months ?? null, intent.op);
      }
      if (series) return { outcome: 'answered', intent, viz: 'line',
        source: 'monthly-store', series, units: stored.units,
        narration: `One area ${intent.op} per period from saved monthly values; nothing was read.` };
    }
  }

  if (mapAsked && digest.kind === 'climatology') {
    const namedMonths = preParse(question).months;
    if (!namedMonths || namedMonths.length !== 1)
      return { outcome: 'refused', intent,
        reason: 'Which month should the map show? Name one month so I can make one map over that month.' };
    baseQuery = { ...baseQuery, months: namedMonths };
  }

  if (intent.measure && !knownMeasures().has(intent.measure))
    return { outcome: 'refused', intent,
      reason: `${intent.measure} is not a known measurement. Available: ${[...knownMeasures()].join(', ')}` };

  if (opts.outOfScope
      || (intent.op === 'describe' && intent.over === 'none' && OUT_OF_SCOPE.test(question)))
    return { outcome: 'refused', intent, reason: intent.why };

  let change = null;
  if (mapAsked && baseQuery && !newMeasure(intent, digest)) {
    const request = monthlyRequest(question, intent);
    change = request;
    const stored = request ? loadMonthly(monthlyKey(baseQuery)) : null;
    if (stored) {
      const grid = mapFromMonthly(stored, request);
      const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const which = grid?.months?.length && grid.months.length < 12
        ? ` (${grid.months.map((m) => names[m - 1]).join(', ')} of each year)` : '';
      if (grid && grid.values.some(value => value !== null))
        return { outcome: 'answered', intent, viz: 'map', source: 'monthly-store', grid,
          narration: (request.kind === 'difference'
            ? `The map shows the second period minus the first, using saved monthly means${which}.`
            : request.kind === 'trend'
              ? 'The map shows a trend fitted to saved monthly means, each taken against its own calendar month.'
              : 'The map uses saved monthly means.') + (grid.note ? ` ${grid.note}` : '') };
    }
  }

  /* A change the saved months could not answer is a read, and which read
     depends on the change. The digest holds one value per cell and no time,
     so none of them can come from it. */
  if (change) {
    if (change.kind === 'hottest' || change.kind === 'coldest')
      return { outcome: 'refused', intent, reason: `The ${change.kind} month for each cell ` +
        'needs every month of the window saved per cell, and the saved months do not cover ' +
        'it. Ask for a map of a single month, or a trend map, instead.' };
    if (change.kind === 'trend') intent = { ...intent, op: 'trend' };
    if (change.kind === 'month') baseQuery = { ...baseQuery, months: [change.month] };
    if (change.kind === 'difference') {
      /* One read of both periods, per cell. There is no read that answers
         with a difference map, but this one keeps every month it reads in
         the monthly store, so the same question afterwards is answered from
         there at no cost -- which the proposal says. */
      const iso = (k, last) => {
        const y = Math.floor(k / 100), m = k % 100;
        const d = last ? new Date(Date.UTC(y, m, 0)).getUTCDate() : 1;
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      };
      baseQuery = { ...baseQuery, time: { start: iso(change.first[0], false), end: iso(change.second[1], true) } };
      delete baseQuery.windows;
      intent = { ...intent, op: baseQuery.reduce?.op && baseQuery.reduce.op !== 'trend'
        ? baseQuery.reduce.op : 'mean',
        why: 'The saved months do not cover both periods. This reads them once, per cell, ' +
          'and keeps every month, so asking for the difference again draws it at no cost' };
    }
  }

  const source = change || cadence ? 'new-run'
    : sourceFor(intent, digest.kind, digest.variable, baseQuery?.reduce?.op);
  const viz = change ? 'map' : cadence ? 'line' : vizFor(intent, source, digest.kind);

  /* Only the same statistic is the map already on the page. A change -- a
     difference, a trend, a month -- that the monthly store could not answer
     above is a new read; re-showing the old map under that question answered
     "2000s against 2010s" with a July mean (2026-11-01). */
  if (asksForMap(question) && digest.kind === 'grid' && source === 'digest'
      && !monthlyRequest(question, intent))
    return { outcome: 'answered', intent, viz: 'map', source: 'digest', reuseMap: true,
      narration: 'The map uses the same statistic already shown above.' };

  if (source === 'new-run') {
    /* `describe` carries no op, so there is nothing honest to run. A model that
       says "this needs a new run" while choosing `describe` has told us what is
       missing but not what to read, and inferring the op from the words in the
       question would be the model's judgement done by a regex. Refuse, in the
       model's own words, and charge nothing. */
    if (intent.op === 'describe' && !newMeasure(intent, digest))
      return { outcome: 'refused', intent, reason: intent.why };
    const runIntent = newMeasure(intent, digest) && intent.op === 'describe'
      ? { ...intent, op: baseQuery?.reduce?.op ?? 'mean' } : intent;
    const measure = newMeasure(intent, digest);
    const picked = measure ? sourceForMeasure({ ...baseQuery,
      bbox: intent.scope?.bbox ?? baseQuery?.bbox ?? digest.bbox,
      time: baseQuery?.time ?? digest.window }, measure) : null;
    if (picked && !picked.ok)
      return { outcome: 'refused', intent, reason: picked.reason };
    const proposal = { outcome: 'proposed', intent, viz,
      ...(viz === 'map' ? { autoRunIfFree: true } : {}),
      why: [intent.why.replace(/[.\s]+$/, ''), picked?.reason].filter(Boolean).join('. '),
      fromSource: baseQuery?.source ?? null,
      toSource: picked?.source ?? baseQuery?.source ?? null,
      measure,
      query: queryFor({ ...runIntent, viz }, digest, baseQuery) };
    if (viz === 'map') proposal.query = overlapMapQuery(proposal.query);
    if (mapAsked) {
      const cells = mapCells(proposal.query);
      if (cells != null && cells < MIN_MAP_CELLS)
        return { outcome: 'too-few-cells', intent, cells,
          reason: `Only ${cells} grid cell${cells === 1 ? '' : 's'} ${cells === 1 ? 'covers' : 'cover'} that area; a map needs at least ${MIN_MAP_CELLS} to show a spatial pattern.`,
          offer: widerMapQuery(proposal.query) };
    }
    proposal.suggestion = suggestionFor(question, digest, proposal,
      { [measure ?? proposal.query.variable]: picked?.reason ?? 'same archive as before' });
    return checkedProposal(question, digest, proposal, opts, async problem => {
      const redraft = await draftIntent(question, digest, opts.priorTurns ?? [],
        { ...opts, complaints: [problem], rounds: 1 });
      if (!redraft.ok) return { outcome: 'refused' };
      return respond(question, digest, baseQuery,
        { ...opts, intentOverride: redraft.intent, skipReview: true });
    });
  }

  const answer = (opts.answerImpl ?? answerFrom)(intent, digest, source, opts);

  /* Does the answer contain what its own op promised?

     A grouped answer promises something else. RETURNS maps an op to the key a
     SCALAR answer carries -- mean to 'value' -- and twelve monthly means carry
     `months` and no `value` at all, so a correct bar chart was refused with
     "the mean computation returned no value". The guard was right; the contract
     had not been told that an op can be applied per group. */
  const promised = intent.by && intent.by !== 'none' ? 'months' : RETURNS[intent.op];
  if (promised && answer.numbers?.[promised] === undefined)
    return { outcome: 'refused', intent,
      reason: `the ${intent.op} computation returned no ${promised}, so there is ` +
        `nothing here to report`, shapeError: true };

  /* Did the question ask when, and can this answer say? Refusing is the whole
     point: an answer with a slope and no date, put in front of a language model
     alongside a question asking for a date, comes back with a date. */
  if (ASKS_WHEN.test(question) && !DATEY.some((k) => answer.numbers?.[k] !== undefined))
    return { outcome: 'refused', intent, shapeError: true,
      reason: `that asks which date or month, and a ${intent.op} over this ` +
        `result produces a single figure with no date in it. Ask for the ` +
        `steepest change along the day-of-year curve to get a date.` };

  /* Built, not generated. One model call a turn: the intent. */
  const narration = describeAnswer(intent, answer, digest);

  return { outcome: 'answered', intent, viz, answer, narration, source };
}

export async function reviseProposal(question, instruction, proposal, digest, baseQuery, opts = {}) {
  const refuse = reason => ({ outcome: 'refused', reason, proposal });
  if (!proposal || proposal.outcome !== 'proposed') return refuse('There is no suggestion to change.');
  if (!instruction?.trim()) return refuse('Say what you want to change.');
  if (/\bhourly\b/i.test(instruction))
    return refuse(proposal.kind === 'event'
      ? 'Event rules count days; this suggestion cannot judge hourly events.'
      : 'This follow-up suggestion cannot promise hourly output from its current read.');
  if (/\bradar\b/i.test(instruction))
    return refuse('No available archive exposes radar for this suggestion.');

  const archive = SOURCE_FAMILIES.find(f =>
    new RegExp(`(?<![A-Za-z0-9])${f.id}(?![A-Za-z0-9])`, 'i').test(instruction));
  const named = measurementsIn(instruction).map(m => m.variable);

  let redrafted;
  if (proposal.kind === 'event') {
    const draft = await draftEvent(question, digest, { ...opts, proposal, instruction });
    if (!draft.ok) return refuse(draft.error);
    redrafted = await respond(question, digest, baseQuery,
      { ...opts, intentOverride: proposal.intent, eventDraftOverride: draft, skipReview: true });
  } else {
    const draft = await draftIntent(question, digest, opts.priorTurns ?? [],
      { ...opts, proposal, instruction });
    if (!draft.ok) return refuse(draft.error);
    redrafted = await respond(question, digest, baseQuery,
      { ...opts, intentOverride: draft.intent, skipReview: true });
  }
  if (redrafted.outcome !== 'proposed')
    return refuse(redrafted.reason ?? 'The change no longer needs a fetch; ask it as a new question.');

  const celsius = /\buse\s+(-?\d+(?:\.\d+)?)\s*°?\s*C\b/i.exec(instruction);
  const archiveOnly = archive && redrafted.kind === proposal.kind &&
    !/\band\b|\balso\b|\bthreshold\b|°|\bdegrees?\b/i.test(instruction);
  if ((celsius && redrafted.kind === 'event' && proposal.kind === 'event') || archiveOnly) {
    if (proposal.kind === 'event') {
      const errors = validateEvent(proposal.event);
      if (errors.length) return refuse(errors.join('; '));
      redrafted = await respond(question, digest, baseQuery,
        { ...opts, intentOverride: proposal.intent, eventDraftOverride: {
          ok: true, event: structuredClone(proposal.event), why: proposal.why },
        skipReview: true });
    } else {
      redrafted = await respond(question, digest, baseQuery,
        { ...opts, intentOverride: proposal.intent, skipReview: true });
    }
    if (redrafted.outcome !== 'proposed')
      return refuse(redrafted.reason ?? 'The current suggestion could not be rebuilt.');
  }

  for (const old of proposal.suggestion?.fetch ?? []) {
    const fetch = redrafted.suggestion.fetch.find(f => f.measure === old.measure);
    if (!fetch || !fetch.alternatives.some(f => f.source === old.source)) continue;
    const family = SOURCE_FAMILIES.find(f => f.id === old.source);
    if (redrafted.kind === 'event') {
      const part = redrafted.parts.find(p => p.measure === old.measure);
      part.source = old.source;
      part.query.source = old.source;
    } else {
      redrafted.query.source = old.source;
      redrafted.toSource = old.source;
      redrafted.suggestion.rule = `read ${measureWords(old.measure)} from ${family.title}`;
    }
    Object.assign(fetch, { source: old.source, title: family.title,
      format: family.format, reason: old.reason });
    fetch.alternatives = alternativesFor(redrafted.kind === 'event'
      ? redrafted.parts.find(p => p.measure === old.measure).query : redrafted.query,
    old.measure, old.source);
  }

  if (archive) {
    const target = named.find(m => redrafted.suggestion.fetch.some(f => f.measure === m));
    if (!target && redrafted.suggestion.fetch.length > 1)
      return refuse(`Name which measurement should use ${archive.title}.`);
    const measure = target ?? redrafted.suggestion.fetch[0]?.measure;
    const fetch = redrafted.suggestion.fetch.find(f => f.measure === measure);
    if (!fetch) return refuse(`The revised suggestion does not read ${measure}.`);
    if (!fetch.alternatives.some(f => f.source === archive.id)) {
      const holds = answerable(archive).includes(measure);
      return refuse(holds
        ? `${archive.title} does not cover ${measure} for this place and window.`
        : `${archive.title} does not store ${measure}.`);
    }
    if (redrafted.kind === 'event') {
      const part = redrafted.parts.find(p => p.measure === measure);
      part.source = archive.id;
      part.query.source = archive.id;
    } else {
      redrafted.query.source = archive.id;
      for (const field of ['candidates', 'family', 'families', 'pinnedSource', 'level', 'derived'])
        delete redrafted.query[field];
      redrafted.toSource = archive.id;
    }
    const family = SOURCE_FAMILIES.find(f => f.id === archive.id);
    Object.assign(fetch, { source: archive.id, title: family.title, format: family.format,
      reason: `The person chose ${family.title} for ${measure}.` });
    fetch.alternatives = alternativesFor(redrafted.kind === 'event'
      ? redrafted.parts.find(p => p.measure === measure).query : redrafted.query,
    measure, archive.id);
    if (redrafted.kind !== 'event') redrafted.suggestion.rule =
      `read ${measureWords(measure)} from ${family.title}`;
  }
  if (celsius && redrafted.kind === 'event') {
    const temperatureParts = redrafted.event.parts.filter(p =>
      ['TMP', 'HINDEX', 'WCHILL'].includes(p.measure));
    if (temperatureParts.length !== 1)
      return refuse('Name which temperature threshold should change.');
    const part = temperatureParts[0];
    part[part.below !== undefined ? 'below' : 'above'] = Number(celsius[1]);
    const errors = validateEvent(redrafted.event);
    if (errors.length) return refuse(errors.join('; '));
    redrafted.rule = describeEvent(redrafted.event);
    redrafted.suggestion.rule = redrafted.rule;
  }
  if (redrafted.suggestion.rule === proposal.suggestion?.rule &&
      redrafted.suggestion.fetch.map(f => f.source).join(',') ===
      proposal.suggestion?.fetch.map(f => f.source).join(','))
    return refuse('The revised draft did not change the rule or archives. Try a more specific instruction.');
  return { ...redrafted, revisedFrom: proposal.proposalId ?? null };
}
