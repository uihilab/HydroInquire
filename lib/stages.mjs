// lib/stages.mjs
//
// The vocabulary a model needs to draft a staged query.
//
// lib/effort.mjs:47 records why this file exists: "a three-stage climatology
// has no correct draft in a one-stage schema, and the planner spent minutes at
// 30 tokens a second discovering that". verify() builds one flat query and the
// form's resample/group stages ride past validation untouched
// (lib/planner.mjs:1167). So the form can express a climatology and the model
// cannot, which is the whole reason scientist spends no model rounds.
//
// A stage list fixes that. It is the INTERCHANGE representation -- the model
// drafts it, this file validates and describes it -- and toLegacy() converts it
// back to query.resample / query.group at the execution boundary. The runner,
// the folder and the climatology grouper never learn this file exists.
//
// Three things are generated from this registry rather than written beside it:
// the model's prompt section, the cost card's English, and the validator. A new
// stage kind therefore teaches every layer at once, which is the point.

/** Reductions this reader can compute. Mirrors lib/critic.mjs:59. */
export const OPS = ['mean', 'min', 'max', 'sum', 'count', 'std', 'percentile', 'trend'];

/** How an op reads in a sentence, for describeStages. */
const OP_WORD = {
  mean: 'mean', min: 'minimum', max: 'maximum', sum: 'total',
  count: 'count', std: 'standard deviation', percentile: 'percentile',
  trend: 'change per year',
};

const EVERY = ['hour', 'day', 'month'];
const BY = ['monthday', 'month'];

function checkOp(stage, where, errors) {
  if (!stage.op) { errors.push(`${where} needs an op, one of ${OPS.join(', ')}`); return; }
  if (!OPS.includes(stage.op)) {
    errors.push(`${where} has op "${stage.op}", which is not one this reader can ` +
      `compute. Use one of ${OPS.join(', ')}`);
    return;
  }
  if (stage.op === 'percentile') {
    if (typeof stage.q !== 'number')
      errors.push(`${where} asks for a percentile but names no q. Give q, for ` +
        `example q: 95 for the 95th percentile`);
    else if (!(stage.q > 0 && stage.q < 100))
      errors.push(`${where} has q: ${stage.q}. A percentile lies between 0 and 100`);
  }
}

export const STAGE_KINDS = {
  /* Collapse a fine series into a coarse one: hourly readings into a daily
     maximum. lib/buckets.mjs:6 states the constraint this exists to honour --
     a day's maximum must be COMPLETE before it can feed a percentile of daily
     maxima, and the percentile of the hourly values is a different number. */
  resample: {
    kind: 'resample',
    prompt: 'resample  collapse the series into buckets first.\n' +
      `          every: ${EVERY.join(' | ')}    op: ${OPS.join(' | ')}\n` +
      '          "daily maximum temperature" is\n' +
      '          {"kind":"resample", "every":"day", "op":"max"}',
    validate(stage, _ctx, errors) {
      if (!EVERY.includes(stage.every))
        errors.push(`resample has every: "${stage.every}". Use one of ${EVERY.join(', ')}`);
      checkOp(stage, 'resample', errors);
    },
    describe(stage) {
      return `take each ${stage.every}'s ${OP_WORD[stage.op]}`;
    },
  },

  /* Fold a series onto the calendar: thirty years of daily maxima onto 366
     dates, so each date carries its own threshold. lib/climatology.mjs. */
  group: {
    kind: 'group',
    prompt: 'group     fold the series onto the calendar, after resampling.\n' +
      `          by: ${BY.join(' | ')}    op: ${OPS.join(' | ')}    q: number, for percentile\n` +
      '          "95th percentile for each day of the year" is\n' +
      '          {"kind":"group", "by":"monthday", "op":"percentile", "q":95}',
    validate(stage, _ctx, errors) {
      if (!BY.includes(stage.by)) {
        /* Not a typo to be corrected silently. lib/climatology.mjs:41 refuses
           the ordinal on purpose and this message carries that reason forward,
           because a model told only "invalid" will try it again next round. */
        errors.push(`group has by: "${stage.by}". Use monthday or month. ` +
          `An ordinal day-of-year is deliberately not offered: a leap year ` +
          `shifts it, so 1 March is a different ordinal in 2020 than in 2021 ` +
          `and a thirty-year threshold built on it smears two dates together`);
      }
      checkOp(stage, 'group', errors);
    },
    describe(stage) {
      const each = stage.by === 'month' ? 'each month of the year' : 'each date in the year';
      return stage.op === 'percentile'
        ? `then the ${stage.q}th percentile for ${each}`
        : `then the ${OP_WORD[stage.op]} for ${each}`;
    },
  },
};

/**
 * Every error in a stage list, as sentences a model can act on.
 *
 * Returns [] when the list is valid. An empty list is valid: not every question
 * is staged, and "rain in Iowa in 2015" has no stages at all.
 */
export function validateStages(stages, ctx = {}) {
  const errors = [];
  if (!Array.isArray(stages)) return ['stages must be a list'];

  let seenResample = false, seenGroup = false;
  for (const stage of stages) {
    const def = STAGE_KINDS[stage?.kind];
    if (!def) {
      errors.push(`"${stage?.kind}" is not a stage this reader knows. ` +
        `Available: ${Object.keys(STAGE_KINDS).join(', ')}`);
      continue;
    }
    /* Ordering is a correctness constraint, not a style rule: grouping before
       resampling takes the percentile of the hourly values, which is a
       different and wrong number. See lib/buckets.mjs:6. */
    if (stage.kind === 'resample') {
      if (seenResample) errors.push('a query resamples at most once');
      if (seenGroup) errors.push('resample must come before group: a day\'s ' +
        'maximum must be complete before it can contribute to a percentile of ' +
        'daily maxima');
      seenResample = true;
    }
    if (stage.kind === 'group') {
      if (seenGroup) errors.push('a query groups at most once');
      seenGroup = true;
    }
    def.validate(stage, ctx, errors);
  }
  return errors;
}

/** The stage list as one English clause, for the cost card. '' when empty. */
export function describeStages(stages) {
  if (!Array.isArray(stages) || stages.length === 0) return '';
  return stages.map((s) => STAGE_KINDS[s.kind]?.describe(s) ?? '').filter(Boolean).join(', ');
}

/** The vocabulary section of the model prompt, generated from the registry. */
export function stagesPrompt() {
  return 'stages: an ordered list of transformations applied to the series, ' +
    'after the spatial reduce. Omit it entirely for a plain question.\n' +
    /* Said outright, because it was learned the hard way: the examples below
       once omitted "kind" and qwen3.5:4b copied them exactly, producing two
       stages the validator could only call "undefined". A model reproduces the
       shape it is shown, so the shape it is shown must be complete. */
    'EVERY stage object MUST carry a "kind" field naming which stage it is.\n\n' +
    Object.values(STAGE_KINDS).map((d) => d.prompt).join('\n\n');
}

/** The form's loose resample/group fields as a stage list. */
export function fromLegacy(query = {}) {
  const stages = [];
  if (query.resample) stages.push({ kind: 'resample', ...query.resample });
  if (query.group) stages.push({ kind: 'group', ...query.group });
  return stages;
}

/** A stage list as the fields the runner already understands. */
export function toLegacy(stages = []) {
  const out = {};
  for (const s of stages) {
    const { kind, ...rest } = s;
    if (kind === 'resample') out.resample = rest;
    if (kind === 'group') out.group = rest;
  }
  return out;
}
