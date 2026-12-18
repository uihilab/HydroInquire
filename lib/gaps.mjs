// lib/gaps.mjs
//
// What the analysis could not work out, as questions with hints.
//
// The rule: analysis never guesses. lib/planner.mjs:978 already refuses to
// guess at "last decade" and answers with a worked example instead -- "Name the
// years, for example 'in 2015' or 'from 2010 to 2020'". This file generalises
// that one message into a list of typed slots.
//
// Four properties make this a feature rather than a chat loop:
//   1. A gap is a slot, not a sentence. It carries a machine-readable `slot`
//      and `input` type, so the browser renders a control and never parses prose.
//   2. Every gap carries a hint: not only what is missing, but what a good
//      answer looks like and, where it decides the bill, what it costs.
//   3. Gaps terminate. Filling the slots ends the loop. The model does not get
//      to decide when it is satisfied.
//   4. Gaps are the exception. preParse and the place resolver handle a
//      well-formed question with none at all.
//
// Adding a detector later (a baseline period, an ensemble member, an elevation
// covariate) means adding a function to DETECTORS. The contract does not move.

import { SOURCE_FAMILIES } from './source-templates.mjs';

const OPS = ['mean', 'min', 'max', 'sum', 'count', 'std', 'percentile'];

const OP_LABEL = {
  mean: 'the average', min: 'the lowest', max: 'the highest',
  sum: 'the total', count: 'how many', std: 'how much it varies',
  percentile: 'a percentile, such as the 95th',
};

const familyById = (id) => SOURCE_FAMILIES.find((f) => f.id === id);

/** The families in play, as records. Unknown ids are dropped, not thrown on. */
function chosen(families) {
  return (families ?? []).map(familyById).filter(Boolean);
}

/** The union of variables the chosen families hold. */
function variablesOf(fams) {
  return [...new Set(fams.flatMap((f) => f.variables ?? []))];
}

/** The widest window the chosen families cover, as [startYear, endYear]. */
function windowOf(fams) {
  if (!fams.length) return null;
  const starts = fams.map((f) => Number(String(f.coverage.start).slice(0, 4)));
  const ends = fams.map((f) => {
    const e = f.coverage.end;
    return e ? Number(String(e).slice(0, 4)) : new Date().getUTCFullYear();
  });
  return [Math.min(...starts), Math.max(...ends)];
}

const DETECTORS = {
  /* A place is where guessing costs most: an urban footprint and a country
     outline differ by a factor of five for Paris, and reading the wrong one is
     not an error anybody notices in the number. */
  place(ctx) {
    const p = ctx.place;
    if (p && p.ambiguous && Array.isArray(p.candidates)) {
      return {
        slot: 'place',
        why: `"${p.label}" could be the built-up area or the wider outline`,
        hint: 'These are different places, often by a factor of five. Pick the ' +
          'one you mean -- the size is shown so you can tell them apart',
        input: 'choice',
        options: p.candidates.map((c) => ({
          label: c.km
            ? `${c.extent.replace('-', ' ')} - ${c.km.width}x${c.km.height} km`
            : c.extent.replace('-', ' '),
          value: { bbox: c.bbox, extent: c.extent },
        })),
      };
    }
    if (!p || !p.bbox) {
      return {
        slot: 'place',
        why: 'I could not work out which place the question is about',
        hint: 'Name a city, a country or a region -- "Paris", "Iowa", ' +
          '"South East Asia". A bounding box works too: west, south, east, north',
        input: 'text',
      };
    }
    return null;
  },

  /* A window, and whether the chosen families actually reach it. */
  window(ctx) {
    const fams = chosen(ctx.families);
    const cover = windowOf(fams);
    const years = ctx.hints?.years;

    if (ctx.hints?.relativeDate) {
      return {
        slot: 'window',
        why: `I cannot resolve "${ctx.hints.relativeDate}" to dates`,
        hint: 'Name the years, for example "in 2015" or "from 2010 to 2020"',
        input: 'year-range',
      };
    }

    if (!years || (years[0] == null && years[1] == null)) {
      const reach = cover ? `${fams.map((f) => f.title).join(' and ')} reaches ` +
        `back to ${cover[0]}. ` : '';
      return {
        slot: 'window',
        why: 'The question names no years',
        hint: `${reach}A thirty-year question about one city is a large read -- ` +
          'ERA5 at 0.25 degrees is roughly 457 GB and about ten hours. A shorter ' +
          'window costs proportionally less',
        input: 'year-range',
      };
    }

    if (cover) {
      const lo = years[0] ?? cover[0], hi = years[1] ?? cover[1];
      if (hi < cover[0] || lo > cover[1]) {
        return {
          slot: 'window',
          why: `${fams.map((f) => f.title).join(' and ')} does not cover ` +
            `${lo === hi ? lo : `${lo}-${hi}`}`,
          hint: `It covers ${cover[0]} to ${cover[1]}. Choose a window inside ` +
            'that, or go back and add a family that reaches further',
          input: 'year-range',
        };
      }
    }
    return null;
  },

  /* A variable the chosen families do not hold. AORC carries only APCP and TMP,
     so a wind question over Iowa must fall to HRRR -- and saying so here is far
     better than a failed run. */
  variable(ctx) {
    const fams = chosen(ctx.families);
    if (!fams.length) return null;
    const held = variablesOf(fams);
    const want = ctx.draft?.variable;

    if (!want) {
      return {
        slot: 'variable',
        why: 'The question does not say which measurement to read',
        hint: `These families hold ${held.join(', ')}`,
        input: 'choice',
        options: held.map((v) => ({ label: v, value: v })),
      };
    }
    if (held.length && !held.includes(want)) {
      return {
        slot: 'variable',
        why: `${fams.map((f) => f.title).join(' and ')} does not hold "${want}"`,
        hint: `What it holds is ${held.join(', ')}. Pick one of those, or go ` +
          'back and choose a family that carries the measurement you want',
        input: 'choice',
        options: held.map((v) => ({ label: v, value: v })),
      };
    }
    return null;
  },

  /* Which single calculation. Mirrors the critic's vocabulary. */
  statistic(ctx) {
    if (ctx.draft?.op) return null;
    return {
      slot: 'statistic',
      why: 'The question does not imply one calculation',
      hint: '"how much does it rain" is an average; "the wettest" is a maximum; ' +
        '"the 95th percentile" is a percentile',
      input: 'choice',
      options: OPS.map((op) => ({ label: OP_LABEL[op], value: op })),
    };
  },
};

/**
 * Everything the analysis could not resolve, in the order a person would
 * naturally fill it: where, when, what, how.
 *
 * @param ctx { question, hints, draft, families, place }
 * @returns Gap[] -- empty when nothing needs asking, which is the common case
 */
export function findGaps(ctx = {}, { only = null } = {}) {
  const order = ['place', 'window', 'variable', 'statistic'];
  const wanted = only ? order.filter((k) => only.includes(k)) : order;
  return wanted.map((k) => DETECTORS[k](ctx)).filter(Boolean);
}

/**
 * The detectors that need nothing but preParse and the catalog.
 *
 * These are the questions worth asking BEFORE a model call. A question with no
 * years is answerable in microseconds -- the window is missing whatever the
 * model would have said -- and making someone wait two rounds of a queueing lab
 * service to be told "name the years" spends the exact budget this route
 * exists to protect. `variable` and `statistic` are not here: both read the
 * model's draft, so they can only be asked afterwards.
 */
export const DETERMINISTIC = ['window'];
