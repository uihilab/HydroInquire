// lib/crosscheck.mjs
//
// Is the number right? Ask a different archive.
//
// This is the half of extra effort that is not about coverage. Normal effort
// validates the *translation*: the critic model reads the plan back in English
// and says whether it answers the question asked. That says nothing about
// whether the figure is correct. Reading a bounded slice from an independent
// archive does.
//
// It reports whether two archives agree rather than averaging them, and that is
// deliberate. When NAM sees New Orleans in 12 cells and GFS in 2, they differ by
// 76% -- and they are not disagreeing about the weather. One of them cannot see
// the place. An ensemble mean there launders that gap into one confident number
// and destroys exactly the signal worth surfacing. So the cell counts travel
// with the verdict, and an archive that resolves the region in zero cells does
// not get a vote.

import './env.mjs';
import { familiesFor, seriesFor, readAs, SOURCE_FAMILIES } from './source-templates.mjs';
import { discover } from './discovery.mjs';
import { finish, summarise } from './fold.mjs';
import { convert } from './units.mjs';
import { infer, FAST_MODEL } from './infer.mjs';

/** Within this relative difference, two archives are called agreeing. */
export const AGREE_TOLERANCE =
  Number(process.env.HYDROINQUIRE_AGREE_TOLERANCE) || 0.10;

/**
 * Files read per archive during a check.
 *
 * A cross-check that costs as much as the answer is not a check, it is a second
 * answer. Both archives are read over the same bounded slice so the comparison
 * is like for like -- comparing a slice of B against the full-window figure from
 * A would compare two different questions and call the difference disagreement.
 */
export const CROSSCHECK_MAX_FILES =
  Number(process.env.HYDROINQUIRE_CROSSCHECK_FILES) || 8;

const DAY_MS = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const day = (s) => Date.parse(`${String(s).slice(0, 10)}T00:00:00Z`);

/** Read one family over one window, as a single area figure and a cell count. */
async function readOne(family, query, time, opts) {
  /* Both components when the variable is computed: a cross-check that read one
     component would compare a wind speed against an east-west component and
     report a disagreement that is not one. */
  const read = readAs(family, query.variable);
  const urls = seriesFor(family, { ...query, time }).slice(0, CROSSCHECK_MAX_FILES);
  if (urls.length === 0)
    throw new Error(`no files for ${family.id} over ${time.start}..${time.end}`);

  const q = {
    ...query, ...read, time, urls, grid: family.grid ?? null, raw: true,
    /* Always an area figure: two archives on different grids have no per-cell
       correspondence, so the only honest comparison is the collapsed one. */
    reduce: { ...query.reduce, over: ['time', 'lat', 'lon'] },
  };
  /* `...read`, the variable as this archive names it (and the components of a
     derived one). It was a bare `variable`, which is not defined here, so
     every live cross-check failed before reading anything. */
  const found = await (opts.discoverImpl ?? discover)(
    [{ url: urls[0], urls, grid: family.grid ?? null, ...read, family: family.id }],
    q, opts);
  const r = await found.adapter.reduce(found.probe, found.query);
  const values = r.acc ? finish(r.acc, q.reduce.q) : r.values;
  const s = summarise(values);
  return {
    value: s ? s.mean : NaN,
    cells: r.acc ? Number(r.acc.count[0]) : (s ? s.count : 0),
    /* Carried so the comparison can harmonise: two archives holding the same
       weather may publish it in different units. */
    units: r.units ?? null,
  };
}

/**
 * Why two archives disagreed, in the model's words.
 *
 * Measured over New Orleans in September 2024, NAM and GFS differed by 76%
 * -- which looks like a bug and is not one. NAM resolves a 50 km city in
 * twelve cells at 12 km; GFS in two at 0.25 degrees. The same pair over
 * Iowa, large and inland, agreed to 2.4%. One of them could not see the
 * place. The measurements (cells, resolution, cadence) are ours; the model
 * is handed them and asked what accounts for the gap, which is judgement
 * rather than arithmetic and the half of this a model is good at. Nothing
 * about the cause is hardcoded -- the reasons two archives differ are
 * open-ended, and a list of canned explanations would go stale.
 *
 * Never fatal: a model that cannot be reached costs the explanation, not
 * the verdict, which already stands on its own numbers.
 *
 * @param primaryFamily the family id the checked answer actually used.
 * @returns { available: true, model, text } | { available: false, model, why } | null
 */
export async function explainDisagreement(question, primaryFamily, check, opts = {}) {
  if (!check || check.status !== 'differ') return null;

  const model = opts.model || FAST_MODEL;
  const factsFor = (id) => {
    const fam = SOURCE_FAMILIES.find((f) => f.id === id);
    return { resolutionDeg: fam?.coverage?.resolutionDeg ?? null, cadenceHours: fam?.cadenceHours ?? null };
  };
  const line = (id, value, cells, facts) =>
    `  ${id}: ${value} ${check.units ?? ''}` +
    (cells != null ? `, sampled over ${cells} grid cell${cells === 1 ? '' : 's'}` : '') +
    (facts.resolutionDeg != null ? ` at ${facts.resolutionDeg} degree resolution` : '') +
    (facts.cadenceHours != null ? `, reporting every ${facts.cadenceHours} h` : '');
  const lines = [
    line(primaryFamily, check.a, check.cellsA, factsFor(primaryFamily)),
    line(check.family, check.bRaw, check.cellsB, factsFor(check.family)),
  ].join('\n');

  const prompt =
    `Two weather archives were read over the same window and disagree.\n\n` +
    `Question asked: ${question}\n` +
    `Window: ${check.window?.start} to ${check.window?.end}\n` +
    `Difference: ${(check.relDiff * 100).toFixed(1)}%\n\n` +
    `What each one measured:\n${lines}\n\n` +
    `In one or two plain sentences, what most likely accounts for the ` +
    `difference? Consider how many cells each had for the area, their ` +
    `resolutions, and how each model works. Do not restate the numbers.`;

  try {
    const text = await (opts.inferWith ?? infer)(prompt, { model, timeoutMs: opts.timeoutMs });
    const clean = String(text ?? '').trim();
    if (!clean) return { available: false, model, why: 'the model returned nothing' };
    return { available: true, model, text: clean };
  } catch (e) {
    return { available: false, model, why: e.message };
  }
}

const unverified = (why, extra = {}) => ({
  status: 'unverified', a: null, b: null, relDiff: null,
  cellsA: null, cellsB: null, family: null, why, ...extra,
});

/**
 * Check a question's answer against a second archive.
 *
 * @param primaryFamily the family id that produced the answer being checked.
 * @param opts.reduceImpl injectable read step, for tests.
 * @returns a verdict: 'agree', 'differ' or 'unverified'.
 *
 * Never throws. A check that cannot run must degrade to "unverified", never
 * destroy an otherwise good answer -- the answer did not become wrong because
 * the second archive was down.
 */
export async function crosscheck(query, primaryFamily, opts = {}) {
  try {
    const all = opts.families ?? SOURCE_FAMILIES;
    const eligible = familiesFor(query, { families: all });

    const primary = eligible.find((f) => f.id === primaryFamily);
    const second = eligible.find((f) => f.id !== primaryFamily);
    if (!primary)
      return unverified(`${primaryFamily} is not among the archives that cover this question`);
    if (!second)
      return unverified('no other archive covers this region, variable and window');

    /* A bounded slice at the start of the window, sized by the file ceiling
       rather than by the window, so the check costs the same whether the
       question spans a week or thirty years. */
    const from = day(query.time.start);
    const time = {
      start: iso(from),
      end: iso(from + (CROSSCHECK_MAX_FILES - 1) * DAY_MS),
    };

    const read = opts.reduceImpl
      ?? ((segment) => readOne(
        segment.family === primary.id ? primary : second, query, time, opts));

    let a, b;
    try {
      a = await read({ family: primary.id }, query);
    } catch (e) {
      return unverified(`the primary archive could not be re-read: ${e.message}`);
    }
    try {
      b = await read({ family: second.id }, query);
    } catch (e) {
      return unverified(`${second.id} could not be read: ${e.message}`, { family: second.id });
    }

    if (!b.cells)
      return unverified(
        `${second.id} resolves this region in 0 cells, so it has no opinion worth counting`,
        { family: second.id, cellsA: a.cells, cellsB: b.cells });

    if (!Number.isFinite(a.value) || !Number.isFinite(b.value))
      return unverified('one of the archives returned no finite value',
        { family: second.id, cellsA: a.cells, cellsB: b.cells });

    /* Harmonise before comparing. Two archives can hold the same weather and
       publish it differently: ERA5 gives precipitation in metres and GFS in
       kg/m2, which is millimetres, so 0.000037 and 0.037 are the same answer
       and the raw numbers differ by 99.9%. Left alone that false alarm fires
       on every cross-check outside North America, because ERA5 is the default
       there and the only source using metres.

       A unit neither side declares is left alone -- not every source declares
       one, and refusing to compare then would make the check useless for the
       ones that do not. */
    let bValue = b.value, converted = null;
    if (a.units && b.units && a.units !== b.units) {
      try {
        const c = convert(b.value, b.units, a.units);
        bValue = c.value;
        converted = `${b.units} -> ${a.units}`;
      } catch (e) {
        /* units.mjs refuses a conversion that needs context the unit string
           does not carry -- an amount against a rate needs the accumulation
           interval. Declining is the honest answer; inventing a factor here is
           exactly the quiet error this project exists to avoid. */
        return unverified(
          `${primaryFamily} reports "${a.units}" and ${second.id} reports ` +
          `"${b.units}", and they cannot be reconciled: ${e.message}`,
          { family: second.id, cellsA: a.cells, cellsB: b.cells });
      }
    }

    const denom = Math.max(Math.abs(a.value), Math.abs(bValue));
    const relDiff = denom === 0 ? 0 : Math.abs(a.value - bValue) / denom;

    return {
      status: relDiff <= AGREE_TOLERANCE ? 'agree' : 'differ',
      a: a.value, b: bValue, bRaw: b.value, relDiff,
      units: a.units ?? null, converted,
      cellsA: a.cells, cellsB: b.cells,
      family: second.id,
      window: time,
      why: relDiff <= AGREE_TOLERANCE
        ? `${second.id} agrees within ${(relDiff * 100).toFixed(1)}% over ${time.start}..${time.end}`
        : `${second.id} differs by ${(relDiff * 100).toFixed(1)}% over ${time.start}..${time.end}; ` +
          `${primaryFamily} resolves the region in ${a.cells} cells and ${second.id} in ${b.cells}`,
    };
  } catch (e) {
    /* Belt and braces. Whatever went wrong, an answer that exists must survive a
       check that did not. */
    return unverified(`the cross-check could not run: ${e.message}`);
  }
}
