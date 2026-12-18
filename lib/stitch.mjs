// lib/stitch.mjs
//
// Answer a window from as many archives as it takes.
//
// The old path shrank the question to fit one archive: discovery kept the first
// source that could answer, and whatever part of the window that source missed
// went unmentioned. Ask about Iowa from 1990 to 2025 and no single archive holds
// it -- AORC stops in 2023, HRRR starts in 2014, GFS in 2021. The answer came
// back over whichever slice one archive happened to cover, presented as the
// answer to the question asked.
//
// So the window is tiled instead. Each part is served by the best archive that
// reaches it, the parts are read separately, and their accumulators are merged
// (see mergeAcc in ./fold.mjs) rather than their answers. Merging accumulators
// is what keeps a percentile a percentile across the seam.

import { familiesFor, seriesFor, seriesLengthFor, readAs, candidatesFor,
  SOURCE_FAMILIES, coverageEnd } from './source-templates.mjs';
import { profileFor } from './effort.mjs';
import { mergeAcc, scaleAcc, finish, summarise, countOf } from './fold.mjs';
import { discover } from './discovery.mjs';
import { recordRead } from './reuse.mjs';
import { unitInfo, convert, accumulationToRate, UnitError } from './units.mjs';
import { fullyMissingDays } from './gapfill.mjs';
import { assertEventCellDays } from './buckets.mjs';

/* Statistics a gap biases. A mean over the cycles that exist is still an
   unbiased mean, and repairing it with a coarser archive would trade a
   small hole for cross-instrument error. A sum and a count are short by
   every file that was not there, so for those the hole is the error. */
const BIASED_BY_GAPS = new Set(['sum', 'count']);

const DAY_MS = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const day = (s) => Date.parse(`${String(s).slice(0, 10)}T00:00:00Z`);

/**
 * Which archives a period-by-period series may use.
 *
 * One, at normal effort: a change between two bars should be the weather, not
 * the instrument. But a series longer than any one archive then cannot be
 * answered -- "Phoenix summers 1979-2024" pinned AORC to all 46, including the
 * 2024 it does not hold. Extra hard switches where the archive stops reaching,
 * among all of them; a scientist who picked more than one archive has already
 * accepted each, so the switch is among those. The answer says when it
 * happened (seriesSourceWarning in server.mjs).
 *
 * @returns { stitch, families } -- families is null for "any", or the ids.
 */
export function seriesArchives(query, mode) {
  if (mode?.segment) return { stitch: true, families: null };
  if (Array.isArray(query?.families) && query.families.length > 1)
    return { stitch: true, families: [...query.families] };
  return { stitch: false, families: null };
}

/**
 * What a switching series will read, for the plan card: each period planned
 * as the run plans it (runWindow in server.mjs), neighbouring periods from one
 * archive merged into one line. Tiling the whole span once instead showed NAM
 * to a scientist who had picked AORC and HRRR, and the run read neither NAM
 * nor the one span.
 *
 * @returns a planSegments-shaped plan, or null when the series cannot switch
 *          and the single-archive preview stands.
 */
export function planSeries(query, mode) {
  const switching = seriesArchives(query, mode);
  if (!switching.stitch || !(query.windows?.length > 1)) return null;
  const families = switching.families
    ? SOURCE_FAMILIES.filter((f) => switching.families.includes(f.id)) : null;
  const segments = [], gaps = [], notes = [];
  for (const w of query.windows) {
    const p = planSegments({ ...query, time: timeForWindow(query, w) },
      { effort: mode.name, ...(families ? { families } : {}) });
    for (const s of p.segments) {
      const last = segments[segments.length - 1];
      if (last && last.family === s.family &&
          day(last.time.end) + DAY_MS === day(s.time.start)) {
        last.time = { start: last.time.start, end: s.time.end };
        last.urls = [...new Set([...last.urls, ...s.urls])];
      } else segments.push({ ...s, time: { ...s.time } });
    }
    gaps.push(...p.gaps);
    for (const n of p.notes) if (!notes.includes(n)) notes.push(n);
  }
  return { effort: mode.name, segments, gaps, clamped: null, notes };
}

/** Narrow a read to one window without dropping the selected rung's stride. */
export function timeForWindow(query, window) {
  return { ...query.time, ...window };
}

/** The part of a family's coverage that falls inside the window, or null. */
function overlap(family, from, to) {
  const c = family.coverage;
  const lo = Math.max(from, day(c.start));
  const hi = Math.min(to, day(coverageEnd(c)));
  return hi < lo ? null : { lo, hi };
}

/**
 * How many days of a span a family can actually deliver under the file ceiling.
 *
 * MAX_SERIES caps the URL list, and a capped list is not a shorter answer -- it
 * is the same answer over a shorter window, reported as though it were the
 * whole one. Asked for Iowa rainfall from January to mid-September, HRRR needs
 * 6,168 hourly cycles, got 4,000, and the segment still claimed all 257 days
 * while holding about 166. verify() already refuses that trade; this is the
 * same check for the path that actually drives the read.
 *
 * Returns null when the family covers the span completely.
 */
function ceilingCut(family, query, lo, hi) {
  const time = { start: iso(lo), end: iso(hi) };
  const urls = seriesFor(family, { ...query, time }).length;
  const wanted = seriesLengthFor(family, { ...query, time });
  if (urls >= wanted) return null;
  const perDay = Math.max(1, Math.ceil(urls / (Math.round((hi - lo) / DAY_MS) + 1)));
  const days = Math.max(1, Math.floor(urls / perDay));
  return { urls, wanted, days, reach: lo + (days - 1) * DAY_MS };
}

/** One family over one sub-window, with the URLs that cover it. */
function segmentFor(family, query, lo, hi) {
  const time = { start: iso(lo), end: iso(hi) };
  return {
    family: family.id,
    title: family.title,
    resolutionDeg: family.coverage.resolutionDeg,
    grid: family.grid ?? null,
    ...readAs(family, query.variable),
    urls: seriesFor(family, { ...query, time }),
    time,
  };
}

/**
 * The other archives that could serve a segment's own window, best first.
 *
 * A segment is a claim that one family should be able to answer a sub-window,
 * made from declared coverage alone. Coverage is not availability: a cycle S3
 * never published, an index that 404s, a file that will not decode all leave a
 * family that covers the window holding nothing for it. GFS declares the whole
 * globe and was picked for a question about Vietnam yesterday; when its files
 * could not be read the answer was lost, while ERA5 -- equally eligible, same
 * grid -- sat unread.
 *
 * familiesFor already ranks by resolution and then by product, so "next best"
 * needs no policy of its own here.
 */
function alternativesFor(segment, query, families) {
  const time = segment.time;
  return familiesFor({ bbox: query.bbox, variable: query.variable, time }, { families })
    .filter((f) => f.id !== segment.family)
    .map((f) => ({
      ...segmentFor(f, query, day(time.start), day(time.end)),
      fellBackFrom: segment.family,
    }))
    .filter((s) => s.urls.length > 0);
}

/**
 * Tile a window across the families that can serve it.
 *
 * Finest first, each family claiming only the days no finer one already covers.
 * That ordering is the whole policy: where AORC's 1 km and NAM's 12 km both
 * reach, the answer should come from the 1 km one, and the coarse archive
 * should pick up only where the fine one stops.
 *
 * @param opts.families injectable so the suite can assert against fixed
 *        coverage dates rather than against whatever NOAA published today.
 * @returns { effort, segments, gaps, clamped, notes }
 */
export function planSegments(query, opts = {}) {
  const effort = profileFor(opts.effort);
  const all = opts.families ?? SOURCE_FAMILIES;
  const from = day(query.time.start);
  const to = day(query.time.end ?? query.time.start);

  /* familiesFor already filters on region, variable and window, and sorts
     finest first. Passing the injected list through it keeps the test and the
     production path on exactly one selection rule. */
  const eligible = familiesFor(query, { families: all });
  const notes = [];

  if (!effort.segment) {
    /* Normal effort reads one source. Which one is decided by how much of the
       window it covers, with resolution as the tie-break -- not by resolution
       alone, because the sharpest archive may reach one day of a thirty-year
       question, and clamping to that would answer something else entirely. */
    /* A complete answer from a coarser archive beats a silently short one from
       a finer, which is the trade verify() already makes: a year is 8,784
       hourly HRRR files but only 1,460 six-hourly NAM ones, and losing
       resolution to cover the whole period is the right way round. A family
       the ceiling would cut is held back and only used if nothing else
       reaches, in which case the window is clamped to what it can deliver so
       the answer stops claiming days it never read. */
    let best = null, short = null;
    for (const f of eligible) {
      const o = overlap(f, from, to);
      if (!o) continue;
      const span = o.hi - o.lo;
      const cut = ceilingCut(f, query, o.lo, o.hi);
      if (!cut) { if (!best || span > best.span) best = { family: f, span, ...o }; }
      else if (!short || span > short.span) short = { family: f, span, cut, ...o };
    }
    if (!best && short) {
      notes.push(
        `${short.family.title} would need ${short.cut.wanted.toLocaleString()} files ` +
        `for that window and I will not read more than ${short.cut.urls.toLocaleString()} ` +
        `at once, and no coarser archive here covers the whole period. Answered over ` +
        `the first ${short.cut.days} days only.`);
      best = { family: short.family, span: short.span, lo: short.lo, hi: short.cut.reach };
    }
    if (!best)
      return {
        effort: effort.name, segments: [],
        gaps: [{ start: iso(from), end: iso(to) }],
        clamped: null, notes: ['no archive here covers that question'],
      };

    const clamped = (best.lo > from || best.hi < to)
      ? { from: iso(best.lo), to: iso(best.hi) } : null;
    if (clamped)
      notes.push(
        `${best.family.title} covers ${clamped.from} to ${clamped.to}; the question ` +
        `asked for ${iso(from)} to ${iso(to)}. Answered over the covered part ` +
        `only. Run at extra effort to read the whole range.`);

    return {
      effort: effort.name,
      segments: [segmentFor(best.family, query, best.lo, best.hi)],
      gaps: [], clamped, notes,
    };
  }

  /* Extra effort: claim day-ranges finest-first, then read back what is left. */
  const claims = [];
  let free = [{ lo: from, hi: to }];

  for (const f of eligible) {
    if (free.length === 0) break;
    const next = [];
    for (const span of free) {
      const o = overlap(f, span.lo, span.hi);
      if (!o) { next.push(span); continue; }
      /* Same rule as the single-source branch: a family the file ceiling would
         cut short does not get to claim the span. It stays free for a coarser
         archive, which is the whole point of tiling finest-first. */
      if (ceilingCut(f, query, o.lo, o.hi)) { next.push(span); continue; }
      claims.push({ family: f, lo: o.lo, hi: o.hi });
      if (span.lo < o.lo) next.push({ lo: span.lo, hi: o.lo - DAY_MS });
      if (o.hi < span.hi) next.push({ lo: o.hi + DAY_MS, hi: span.hi });
    }
    free = next;
  }

  claims.sort((a, b) => a.lo - b.lo);

  /* Adjacent claims by the same family are one read, not two. */
  const merged = [];
  for (const c of claims) {
    const last = merged[merged.length - 1];
    if (last && last.family.id === c.family.id && c.lo - last.hi <= DAY_MS) last.hi = c.hi;
    else merged.push({ ...c });
  }

  const gaps = free.sort((a, b) => a.lo - b.lo)
    .map((g) => ({ start: iso(g.lo), end: iso(g.hi) }));
  if (gaps.length)
    notes.push(
      `no archive here covers ${gaps.map((g) => `${g.start}..${g.end}`).join(', ')}. ` +
      `The answer is over the rest of the window.`);

  return {
    effort: effort.name,
    segments: merged.map((c) => segmentFor(c.family, query, c.lo, c.hi)),
    gaps, clamped: null, notes,
  };
}

/**
 * What one stored value of this source must be multiplied by to become the
 * target unit.
 *
 * The correctness trap of merging archives: AORC accumulates precipitation
 * over one hour and GFS over six, and both report kg m-2, so the units alone
 * look compatible. Merge them raw and every GFS sample carries six hours of
 * rain with the same weight as AORC's one -- the mean comes out about six
 * times too large, with no error and nothing a single-source test can see.
 * So an accumulated variable is resampled to a rate using the interval the
 * family declares, and a source that declares none is refused rather than
 * assumed to be hourly.
 */
export function rateFactor(familyId, variable, fromUnits, toUnits) {
  const from = unitInfo(fromUnits), to = unitInfo(toUnits);
  if (!from || !to)
    throw new UnitError(
      `cannot merge a source with no declared units (${fromUnits} -> ${toUnits})`,
      'no-units');
  if (from.canonical === to.canonical) return 1;

  /* Not an accumulation: an ordinary conversion, and one without an offset,
     because an offset does not survive scaling an accumulator. */
  if (from.kind !== 'depth' || to.kind !== 'rate') {
    const c = convert(1, fromUnits, toUnits);
    if (c.offset)
      throw new UnitError(
        `converting "${from.canonical}" to "${to.canonical}" needs an offset, ` +
        `which cannot be applied to an accumulator. Ask in ${from.canonical}.`,
        'needs-offset');
    return c.factor;
  }

  const fam = SOURCE_FAMILIES.find((f) => f.id === familyId);
  const hours = fam?.accumulated?.includes(variable) ? fam.accumulationHour : null;
  if (!Number.isFinite(hours) || hours <= 0)
    throw new UnitError(
      `${familyId} does not declare the accumulation interval for ${variable}, ` +
      `so it cannot be resampled to ${to.canonical}. Refusing rather than ` +
      `assuming one.`,
      'needs-interval');

  return accumulationToRate(1, fromUnits, toUnits, hours * 3600).value;
}

/**
 * The unit two or more sources must be brought onto before they are merged.
 *
 * `mm/day` whenever any participating family declares the variable an
 * accumulation, because that is the only way two archives with different
 * accumulation intervals mean the same thing. A family that declares no
 * interval then makes rateFactor refuse, which is the intended outcome.
 *
 * Null for everything else -- temperature and the rest are already
 * comparable, and a single-source answer keeps the units its source
 * reported.
 */
export function rateTargetFor(variable, familyIds) {
  const accumulated = familyIds.some((id) => {
    const fam = SOURCE_FAMILIES.find((f) => f.id === id);
    return fam?.accumulated?.includes(variable);
  });
  return accumulated ? 'mm/day' : null;
}

function emptyStats() {
  return {
    chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesNeeded: 0,
    valuesDecoded: 0, readAmplification: 0, bytesCompressed: 0,
    bytesCompressedIsEstimate: false, filesRead: 0, filesMissing: 0, missing: [],
    decodeThreads: 0,
  };
}

export function addStats(a, b) {
  const valuesNeeded = a.valuesNeeded + (b.valuesNeeded ?? 0);
  const valuesDecoded = a.valuesDecoded + (b.valuesDecoded ?? 0);
  return {
    chunksTouched: a.chunksTouched + (b.chunksTouched ?? 0),
    requests: a.requests + (b.requests ?? 0),
    ...(a.bytesDownloaded !== undefined || b.bytesDownloaded !== undefined
      ? { bytesDownloaded: (a.bytesDownloaded ?? 0) + (b.bytesDownloaded ?? 0) } : {}),
    bytesDecoded: a.bytesDecoded + (b.bytesDecoded ?? 0),
    valuesNeeded, valuesDecoded,
    readAmplification: valuesNeeded === 0 ? 0 : valuesDecoded / valuesNeeded,
    bytesCompressed: a.bytesCompressed + (b.bytesCompressed ?? 0),
    bytesReused: (a.bytesReused ?? 0) + (b.bytesReused ?? 0),
    bytesKept: (a.bytesKept ?? 0) + (b.bytesKept ?? 0),
    capReached: !!a.capReached || !!b.capReached,
    reuseComplete: a.reuseComplete !== false && b.reuseComplete !== false,
    bytesCompressedIsEstimate:
      a.bytesCompressedIsEstimate || !!b.bytesCompressedIsEstimate,
    filesRead: (a.filesRead ?? 0) + (b.filesRead ?? 0),
    /* Max, not a sum: segments run one after another, so this is how wide the
       pool was, not how many threads existed at once. */
    decodeThreads: Math.max(a.decodeThreads ?? 0, b.decodeThreads ?? 0),
    filesMissing: (a.filesMissing ?? 0) + (b.filesMissing ?? 0),
    missing: [...(a.missing ?? []), ...(b.missing ?? [])],
  };
}

const summaryOf = (segment) => ({
  family: segment.family, title: segment.title,
  time: segment.time, files: segment.urls.length,
});

/**
 * Read one segment through discovery, as an unfinished accumulator.
 *
 * Discovery rather than a direct adapter call, so a segment's URLs still pass
 * the safety check, the probe and the coverage test. A segment is a claim that
 * a family *should* be able to answer; discovery is what confirms it.
 */
async function readSegment(segment, query, opts) {
  const q = {
    ...query,
    variable: segment.variable,
    /* Carried, not derivable here: the segment was built by planSegments from
       the family, and this function has only the segment. Dropping it asks the
       store for an array named after the derived variable. */
    ...(segment.derived ? { derived: segment.derived } : {}),
    time: segment.time,
    urls: segment.urls,
    grid: segment.grid,
    raw: true,
  };
  const candidates = [{
    url: segment.urls[0], urls: segment.urls,
    grid: segment.grid, variable: segment.variable, family: segment.family,
    ...(segment.derived ? { derived: segment.derived } : {}),
  }];
  const found = await discover(candidates, q, opts);
  const r = await found.adapter.reduce(found.probe, found.query);
  if (q.reuse && (r.stats?.filesMissing ?? 0) === 0) {
    const components = found.query.derived?.from ?? [found.query.variable];
    for (const variable of components) recordRead(q.reuse, {
      ...found.query, family: segment.family, variable,
      bytes: (r.stats.bytesCompressed ?? 0) / components.length,
      bytesKept: (r.stats.bytesKept ?? 0) / components.length,
      complete: !r.stats.capReached && r.stats.reuseComplete !== false,
    });
  }
  /* Region cells where the reader reports them: an area answer's accumulator
     holds one output cell whatever the region spans. */
  return { ...r, cells: r.regionCells ?? (r.acc ? r.acc.n : 0) };
}

/**
 * One absent day, read from the best archive that is not the one that lost
 * it.
 *
 * Returns null rather than throwing when nothing else holds the day: a gap
 * that cannot be filled is reported, and the answer it belongs to still
 * stands.
 */
async function fillDay(day, query, { exclude, targetUnits, opts }) {
  const time = { start: day, end: day };
  const others = familiesFor({ bbox: query.bbox, variable: query.variable, time })
    .filter((f) => !exclude.includes(f.id));

  for (const fam of others) {
    const candidates = candidatesFor({ bbox: query.bbox, variable: query.variable, time })
      .filter((c) => c.family === fam.id);
    if (candidates.length === 0) continue;
    try {
      const q = {
        ...query, variable: candidates[0].variable, time,
        ...(candidates[0].derived ? { derived: candidates[0].derived } : {}),
        urls: candidates[0].urls, grid: candidates[0].grid, raw: true,
      };
      const found = await discover(candidates, q, opts);
      const r = await found.adapter.reduce(found.probe, found.query);
      if (!r.acc) continue;
      let acc = r.acc;
      if (r.units && targetUnits && r.units !== targetUnits) {
        const factor = rateFactor(fam.id, query.variable, r.units, targetUnits);
        if (factor !== 1) acc = scaleAcc(r.acc, factor);
      }
      return { acc, family: fam.id, source: found.source, stats: r.stats };
    } catch { /* this archive cannot supply the day either; try the next */ }
  }
  return null;
}

/**
 * Execute a segment plan and merge it into one answer.
 *
 * Sequential on purpose. Segments are few -- at most one per family -- and each
 * already runs its own bounded pool internally, so overlapping them would
 * multiply peak memory against the budget gate's ceiling for no meaningful
 * latency win.
 *
 * The merge is of accumulators, not of answers, which is why every reduction
 * survives the seam. See mergeAcc in ./fold.mjs.
 *
 * @param opts.reduceImpl injectable read step, for tests.
 * @param opts.families the families a failed segment may fall back to. Defaults
 *        to all of them; a pinned source passes just that one, so "use this
 *        source" is not quietly undone by the fallback below.
 * @throws when no segment could be read, or when a per-cell map would have to be
 *         stitched across grids that do not correspond.
 */
export async function runSegments(segmentPlan, query, opts = {}) {
  const read = opts.reduceImpl ?? ((segment, q) => readSegment(segment, q, opts));
  if (query.resample) {
    let first = null, stats = emptyStats();
    const starts = [], values = [], days = [], cellDayParts = [];
    for (const segment of segmentPlan.segments) {
      const r = await read(segment, query);
      if (first && query.event && r.cells !== first.cells)
        throw new Error('cannot stitch event cell-days across different grids');
      first ??= r;
      stats = addStats(stats, r.stats ?? {});
      starts.push(...r.series.starts);
      values.push(...r.series.values);
      if (query.event) {
        days.push(...(r.days ?? []));
        cellDayParts.push(r.cellDays ?? new Float32Array(0));
      }
    }
    if (!first) throw new Error('no store could be read for this window');
    if (query.event) assertEventCellDays(first.cells, days.length);
    const cellDays = query.event
      ? new Float32Array(cellDayParts.reduce((n, part) => n + part.length, 0)) : null;
    if (cellDays) {
      let offset = 0;
      for (const part of cellDayParts) {
        cellDays.set(part, offset);
        offset += part.length;
      }
    }
    return { ...first, acc: null, values: null, stats,
      series: { starts, values },
      ...(query.event ? { days, cellDays } : {}) };
  }
  const perCell = !(query.reduce.over ?? []).includes('lat');
  const allowed = opts.families ?? SOURCE_FAMILIES;

  const familyIds = segmentPlan.segments.map((s) => s.family ?? null);
  const uniform = familyIds.every((f) => f === familyIds[0]);
  const families = [...new Set(familyIds.filter(Boolean))];
  /* A sum of accumulated readings is a depth. A mean, max or min describes
     each reading and still needs its declared cadence to become a daily rate. */
  const rateTarget = rateTargetFor(query.variable, families);
  const targetUnits = opts.targetUnits ??
    (query.reduce.op === 'sum' && rateTarget ? 'mm' : rateTarget);

  let acc = null, stats = emptyStats();
  let lats = null, lons = null, shape = null, units = null, rateUnavailable = null;
  let exact = true, timeStepSeconds = null, firstFamily = null;
  let missingHours = null;
  const reported = [];
  const notes = [...segmentPlan.notes];

  for (const planned of segmentPlan.segments) {
    /* The planned family first, then whatever else reaches the same window.
       Alternatives are built only after a failure: seriesFor over a wide
       window allocates thousands of URL strings per family, and a read that
       works should not pay for archives it never needs. */
    /* A read that folds nothing is a failure, not a measurement. An archive
       whose array is allocated wider than its data returns fill values for a
       window past the real record: no missing file, no error, and a finished
       answer of NaN. Treating it as a failure is what lets the fallback below
       reach an archive that actually holds the window. */
    const readOrFail = async (seg) => {
      const out = await read(seg, query);
      if (out.acc && !countOf(out.acc))
        throw new Error(
          `${seg.family ?? 'that source'} returned no values for ` +
          `${seg.time.start}..${seg.time.end}: every cell read back as fill or missing`);
      return out;
    };

    let segment = null, r = null, failure = null;
    try {
      r = await readOrFail(planned);
      segment = planned;
    } catch (e) {
      failure = planned.rung
        ? new Error(`${planned.rung.title} could not read its store ` +
          `${planned.rung.url} (coverage ${planned.rung.coverage.start} to ` +
          `${planned.rung.coverage.end}): ${e.message}`)
        : e;
      for (const alt of planned.rung ? [] : alternativesFor(planned, query, allowed)) {
        try { r = await readOrFail(alt); segment = alt; break; }
        catch { /* this archive cannot serve the window either; try the next */ }
      }
    }

    if (segment === null) {
      if (opts.strict)
        throw new Error(`${planned.urls[0]} could not be read: ${failure.message}`);
      /* One archive being unreachable must not lose the archives that answered.
         The failure is reported per segment rather than thrown away. */
      reported.push({ ...summaryOf(planned), failed: true, why: failure.message });
      continue;
    }
    if (Number.isFinite(r.gaps)) missingHours = (missingHours ?? 0) + r.gaps;
    /* The first segment sets the target unit unless targetUnits already
       named one, so a variable that is not an accumulation costs nothing
       extra. */
    const target = targetUnits ?? units ?? r.units;
    let segAcc = r.acc, keptNative = false;
    if (r.units && target && r.units !== target) {
      try {
        const factor = rateFactor(segment.family, query.variable, r.units, target);
        if (factor !== 1) segAcc = scaleAcc(r.acc, factor);
      } catch (e) {
        /* Nothing is being merged against a single, uniform source, so its
           own units are honest, just less readable -- refusing would throw
           away a good answer over a presentation problem. Merging several
           different families is different: there, an interval that cannot
           be established stays a refusal, because the alternative is the
           six-times-too-large mean this whole mechanism exists to prevent. */
        if (!uniform) throw e;
        keptNative = true;
        rateUnavailable = e.message;
      }
    }
    const segUnits = keptNative ? r.units : target;

    if (acc === null) {
      acc = segAcc;
      firstFamily = segment.family;
      lats = r.lats; lons = r.lons; shape = r.shape; units = segUnits;
      timeStepSeconds = r.timeStepSeconds;
    } else {
      /* A per-cell answer stitched across two grids would put one archive's cell
         where another's is. Resampling to make them line up would invent data,
         so this refuses instead. An area answer collapses to one number per
         segment and merges honestly -- with the cell counts reported, which is
         what lets a reader judge a 12-cell archive against a 2-cell one. */
      if (perCell && segAcc.n !== acc.n) {
        /* A substitute on a grid that cannot be stitched is worth less than the
           partial answer the other segments already give, so it is dropped and
           the read failure it was standing in for is reported. A *planned*
           segment on a mismatched grid is still a refusal: the plan promised a
           map the grids cannot produce, and answering part of it as though it
           were whole is the thing this file exists to prevent. */
        if (segment.fellBackFrom) {
          reported.push({ ...summaryOf(planned), failed: true, why: failure.message,
            fallbackRefused: `${segment.family} holds this window but resolves the ` +
              `region in ${segAcc.n} cells against ${acc.n}, and a map cannot be ` +
              `stitched across grids` });
          continue;
        }
        throw new Error(
          `cannot stitch a per-cell map across different grids: ${firstFamily} ` +
          `resolves this region in ${acc.n} cells and ${segment.family} in ` +
          `${segAcc.n}. Ask for a single figure over the area, or narrow the ` +
          `window to one archive.`);
      }
      mergeAcc(acc, segAcc);
      units = segUnits;
    }

    stats = addStats(stats, r.stats ?? {});
    exact = exact && r.exact !== false;
    /* Said here rather than when the substitute was read, because until the
       merge above accepted it the fallback might still have been dropped. */
    if (segment.fellBackFrom)
      notes.push(
        `${segment.fellBackFrom} covers ${segment.time.start} to ${segment.time.end} ` +
        `but could not be read (${failure.message}), so that part was answered ` +
        `from ${segment.title} instead`);
    reported.push({
      ...summaryOf(segment), cells: r.cells ?? r.acc.n,
      ...(segment.fellBackFrom
        ? { fellBackFrom: segment.fellBackFrom, why: failure.message } : {}),
    });
  }

  if (acc === null)
    throw new Error(
      'no archive could be read for this window. Tried: ' +
      reported.map((s) => `${s.family} (${s.why ?? 'no reason given'})`).join(', '));

  /* A source with no family declares no cadence, so rateTargetFor never even
     asks for a rate -- but the answer is still an accumulation, and a reader
     seeing "kg m-2" deserves to know why it is not per day. */
  if (query.reduce.op !== 'sum' && !rateUnavailable && units &&
      unitInfo(units)?.kind === 'depth')
    rateUnavailable =
      `this source does not declare how long each reading accumulates over, ` +
      `so the figure is per reading rather than per day`;

  /* Fill last, so it works from what was actually missed rather than what
     the coverage dates predicted. Whole-area only (acc.n === 1): a fill from
     another archive is another grid, and a map cannot be stitched across
     grids -- the same reason the per-cell check above refuses one. Distinct
     from segmentPlan.gaps (the date ranges no archive here covers at all):
     this is about individual files missing inside a segment that otherwise
     covers the day. */
  const fileGaps = { missing: stats.filesMissing ?? 0, filled: [], unfilled: [] };
  if (fileGaps.missing > 0) {
    const allUrls = segmentPlan.segments.flatMap((seg) => seg.urls ?? []);
    const days = fullyMissingDays(allUrls, stats.missing ?? []);
    const selectedRung = segmentPlan.segments.find((seg) => seg.rung);
    const fillable = BIASED_BY_GAPS.has(query.reduce.op) && acc.n === 1 &&
      !selectedRung;
    const excludeFamilies = [...new Set(segmentPlan.segments.map((seg) => seg.family))];
    const fill = opts.fillImpl
      ?? ((d, q, ctx) => fillDay(d, q, { ...ctx, opts }));

    for (const day of days) {
      if (!fillable) {
        fileGaps.unfilled.push({ day, why: selectedRung
          ? 'a selected rung reads one store and does not use another archive'
          : `${query.reduce.op} is not biased by a gap` });
        continue;
      }
      const filled = await fill(day, query, { exclude: excludeFamilies, targetUnits: units });
      if (filled) {
        mergeAcc(acc, filled.acc);
        stats = addStats(stats, filled.stats ?? {});
        fileGaps.filled.push({ day, family: filled.family, source: filled.source });
      } else {
        fileGaps.unfilled.push({ day, why: 'no other archive holds that day' });
      }
    }
    /* Days that were only partly missing cannot be asked for exactly: the
       hours that were read are already counted, and re-reading the day
       would count them twice. */
    const partial = fileGaps.missing - days.reduce((n, d) =>
      n + (stats.missing ?? []).filter((u) => u.includes(d.replace(/-/g, ''))).length, 0);
    if (partial > 0)
      fileGaps.unfilled.push({ cycles: partial, why: 'part of a day, which cannot be filled exactly' });
  }

  const values = query.raw ? null : finish(acc, query.reduce.q);
  return {
    values, ...(query.raw ? { acc } : {}),
    ...(acc.monthly ? { monthly: acc.monthly } : {}),
    shape, lats, lons, stats, units,
    method: 'exact', exact,
    timeStepSeconds,
    effort: segmentPlan.effort,
    segments: reported,
    gaps: segmentPlan.gaps,
    fileGaps,
    ...(missingHours !== null ? { missingHours } : {}),
    clamped: segmentPlan.clamped,
    notes,
    summary: query.raw ? null : summarise(values),
    /* Set when an accumulation could not be expressed as a rate, so the
       card can say why the number is not in mm/day. */
    rateUnavailable,
  };
}
