// lib/character.mjs - ask only for the field behavior the catalog cannot know.
import { infer, FAST_MODEL, validate } from './infer.mjs';

export const CHARACTER_SCHEMA = {
  type: 'object',
  required: ['character', 'sampleable', 'unit', 'why'],
  properties: {
    character: { type: 'string', enum: ['smooth', 'intermittent', 'spiky', 'synoptic'] },
    // infer.validate checks enums but not boolean types. The enum closes that
    // gap so a model reply of "true" cannot be mistaken for a real decision.
    sampleable: { type: 'boolean', enum: [true, false] },
    unit: { type: 'string', enum: ['day', 'week'] },
    why: { type: 'string' },
  },
  additionalProperties: false,
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

export function characterPrompt(variable, region, months) {
  const season = months?.length ? months.map((month) => MONTHS[month - 1]).join(', ')
    : 'all seasons';
  /* Both are optional on a query. Interpolating them unguarded produced
     "in null during all seasons", which still gets a confident answer from the
     model -- an answer about nowhere. A missing place is said as a missing
     place. */
  const where = region ? ` in ${region}` : '';
  // The catalog knows the variable's name and whether it accumulates
  // (accumulated: ['APCP'], used in stitch.mjs). It does not know whether
  // the field is smooth, intermittent, spiky, or correlated across days.
  // Asking for that character fills the catalog's gap without asking the
  // model to repeat settled facts or invent arithmetic.
  return [
    `Classify the behaviour of the weather variable ${variable}${where} during ${season}.`,
    'Is the field smooth, intermittent, spiky, or synoptic?',
    'Consider persistence, diurnal variation, zero days, and rare tails.',
    'Would a mean from scattered days be stable for this field?',
    'Choose sampleable true only when that mean would be stable.',
    'Choose day or week as the qualitative time unit for its persistence.',
    'Give a brief qualitative why. Do not calculate or include quantities.',
    'Return only a JSON object with character, sampleable, unit, and why.',
  ].join('\n');
}

export async function characterOf(variable, region, months, opts = {}) {
  const ask = opts.inferImpl ?? infer;
  try {
    const answer = await ask(characterPrompt(variable, region, months), {
      /* The lookup model, and no thinking. Naming what kind of field
         precipitation is, is the semantic lookup AI.md says a small model is
         reliable at -- not a reasoning task. The strong model's queue is the
         slow one, and this call sits between a person clicking a button and a
         table appearing; the narration picks the fast model for the same
         reason. Thinking is worse than useless here: effort.mjs records a
         reasoning model taking 183 seconds on a one-shot draft. */
      model: opts.model ?? FAST_MODEL,
      schema: CHARACTER_SCHEMA,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      think: false,
    });
    // infer validates service replies. Check again here because a supplied
    // inference implementation can otherwise bypass the same boundary.
    return validate(answer, CHARACTER_SCHEMA).length ? null : answer;
  } catch {
    // A lab outage, timeout, or malformed answer cannot stop the pilot.
    return null;
  }
}
