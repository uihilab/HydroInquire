// lib/agent-api.mjs
//
// The caller's AI chooses the draft and supplies explicit dates. The parser
// and verifier settle places, coverage and the runnable query.
//
// The draft gets the planner's own contract before verify() sees it: the
// planner runs stripEmpty + validate on its model's reply (lib/infer.mjs), and
// verify() trusts what passed. Skipped, a value verify() does not expect is not
// an error but a different query -- `over: "banana"` reads as a per-cell map.
// validate is the only thing taken from infer.mjs; nothing here calls a model.

import { DRAFT_SCHEMA, POINT_DRAFT_SCHEMA, preParse, verify, coverageRules } from './planner.mjs';
import { stripEmpty, validate } from './infer.mjs';
import { stagesPrompt } from './stages.mjs';
import { SOURCE_FAMILIES, coverageEnd } from './source-templates.mjs';
import { checkPeriod } from './period.mjs';

const datePart = {
  type: 'object', additionalProperties: false, required: ['day', 'month', 'year'],
  properties: {
    day: { type: 'integer', minimum: 1, maximum: 31 },
    month: { type: 'integer', minimum: 1, maximum: 12 },
    year: { type: 'integer', minimum: 1850, maximum: 2100 },
  },
};
const PERIOD_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['start', 'end'],
  properties: {
    start: structuredClone(datePart), end: structuredClone(datePart),
    months: { type: 'array', minItems: 1, uniqueItems: true,
      items: { type: 'integer', minimum: 1, maximum: 12 } },
  },
};
const PERIOD_RULES = [
  'period is required and must be an object',
  'start and end must each be an object',
  'each end requires day, month and year',
  'day, month and year must be whole numbers',
  'years from 0 through 99 are refused as two-digit years',
  'years must be between 1850 and 2100',
  'months must be between 1 and 12',
  'days must exist in their Gregorian month, including leap-year rules',
  'end must not precede start',
  'start must not be after today in UTC',
  'end may be after today; verification clamps it to archive coverage',
  'months, when given, must be a non-empty array of distinct whole numbers 1 through 12',
  'at least one day of the window must fall in months, when given',
  'period, start and end allow no unknown fields',
];

export function describeForAgent() {
  return {
    /* Copies: a caller in this process must not reach the planner's own schema. */
    schema: structuredClone(DRAFT_SCHEMA),
    point_schema: structuredClone(POINT_DRAFT_SCHEMA),
    stages: stagesPrompt(),
    coverage: coverageRules(),
    period: { schema: structuredClone(PERIOD_SCHEMA), rules: [...PERIOD_RULES] },
    /* Keep this projection identical to /api/sources so an AI sees the same
       archive limits as the scientist form. */
    families: SOURCE_FAMILIES.map((f) => ({
      id: f.id,
      title: f.title,
      provider: f.provider,
      format: f.format,
      resolutionDeg: f.coverage.resolutionDeg,
      cadenceHours: f.cadenceHours,
      coverage: {
        start: f.coverage.start,
        end: coverageEnd(f.coverage),
        bbox: f.coverage.bbox,
        lagDays: f.coverage.lagDays ?? 0,
      },
      variables: f.variables,
      tiled: f.chunking ? !!f.chunking.tiled : true,
      note: f.note,
    })),
  };
}

export async function verifyDraft(input, { now } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { ok: false, errors: ['the body must be a JSON object: { question, draft, period, source? }'] };
  const { question, draft, period, source } = input;
  const checked = checkPeriod(period, { now });
  if (!checked.ok) return checked;
  if (typeof question !== 'string' || !question.trim())
    return { ok: false, errors: ['question must be a non-empty string'] };
  if (!draft || typeof draft !== 'object' || Array.isArray(draft))
    return { ok: false, errors: ['draft must be an object'] };
  if (source !== undefined && (typeof source !== 'string' || !source.trim()))
    return { ok: false, errors: ['source, when given, must be a non-empty string'] };

  const parsed = preParse(question, { now });
  const ignoredDates = questionDateDiffers(parsed, checked);
  const hints = { ...parsed, years: checked.years, months: checked.months,
    season: null, window: checked.window, windows: null, day: checked.day,
    relativeDate: null, boundMonths: null };

  const schema = hints.point ? POINT_DRAFT_SCHEMA : DRAFT_SCHEMA;
  const chosen = stripEmpty(source ? { ...draft, source } : draft, schema);
  const errors = validate(chosen, schema);
  /* validate's `key in properties` also accepts inherited names (constructor). */
  for (const key of Object.keys(chosen))
    if (!Object.hasOwn(schema.properties, key) && key in schema.properties)
      errors.push(`"${key}" is not a field I understand`);
  if (errors.length) return { ok: false, errors, hints };

  const result = await verify(chosen, hints, {
    question, pinned: !!source, families: source ? [source] : null, now,
  });
  if (result.errors) return { ok: false, errors: result.errors, hints };
  if (result.outcome === 'too-few-cells')
    return { ok: false, outcome: result.outcome, error: result.reason, offer: result.offer };
  return { ok: true, query: result.query, askedWindow: result.askedWindow,
    notes: ignoredDates
      ? [...result.notes, `dates in the question were ignored; period was used: ${checked.window.start} to ${checked.window.end}`]
      : result.notes, hints };
}

/* Whether the question names other days than the period. Compared as sets of
   days, not by rebuilding a window: "summer 2020" agrees with 2020 limited to
   June-August, and "in July" with a full year does not (the July was dropped).
   Open bounds ("since 2010", "before 1999") match whatever the period says on
   that side. Advisory only -- the period is used either way -- but a note that
   fires when nothing differs teaches agents to ignore it. */
function questionDateDiffers(parsed, period) {
  if (parsed.relativeDate) return true;
  if (parsed.windows?.length > 1) return true;
  const pDays = daysOf(period.window.start, period.window.end, period.months);
  if (parsed.window) return !sameDays(daysOf(parsed.window.start, parsed.window.end, null), pDays);
  if (parsed.day) {
    const one = iso(parsed.day.year, parsed.day.month, parsed.day.day);
    return !sameDays(new Set([one]), pDays);
  }
  const qMonths = parsed.months?.length ? new Set(parsed.months) : null;
  if (!parsed.years) {
    // A month or season with no year: every period day must fall in it.
    if (!qMonths) return false;
    return [...pDays].some((d) => !qMonths.has(Number(d.slice(5, 7))));
  }
  const [y0, y1] = parsed.years;
  const from = y0 === null ? period.window.start : `${y0}-01-01`;
  const to = y1 === null ? period.window.end : `${y1}-12-31`;
  if (!qMonths) return !sameDays(daysOf(from, to, null), pDays);
  /* Years with months or a season: the period's days lie in those months and
     years, and each of those months is there. A winter (Dec-Feb) crosses a year,
     so the question's own years are not cut to whole-year blocks of each month. */
  const qDays = daysOf(from, to, [...qMonths]);
  if ([...pDays].some((d) => !qDays.has(d))) return true;
  const present = new Set([...pDays].map((d) => Number(d.slice(5, 7))));
  return [...qMonths].some((m) => !present.has(m));
}

const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** Every UTC day from start to end (ISO dates, inclusive), kept when its month is in months. */
function daysOf(start, end, months) {
  const keep = months?.length ? new Set(months) : null;
  const out = new Set();
  for (let t = Date.parse(`${start}T00:00:00Z`), last = Date.parse(`${end}T00:00:00Z`); t <= last; t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (!keep || keep.has(Number(d.slice(5, 7)))) out.add(d);
  }
  return out;
}

function sameDays(a, b) {
  if (a.size !== b.size) return false;
  for (const d of a) if (!b.has(d)) return false;
  return true;
}
