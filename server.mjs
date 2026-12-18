#!/usr/bin/env node
// server.mjs - HydroInquire demo server.
//
// Thin on purpose. It holds the Ollama call (which the shipped product will run
// in the browser via WebLLM) and reads the local store. Everything scientific
// happens in HydroSlice, called through its public API.
import './lib/env.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createReadStream, readFileSync, existsSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { plan, verify, validateQuery, preParse, narrowWindow, expandCadence } from './lib/planner.mjs';
import { describeForAgent, verifyDraft } from './lib/agent-api.mjs';
import { CATALOG } from './lib/catalog.mjs';
import { checkBudget } from './lib/budget.mjs';
import { summarise } from './lib/fold.mjs';
import { discover } from './lib/discovery.mjs';
import { infer, FAST_MODEL, STRONG_MODEL, parseModelSettings, withModelSettings,
  localFormat, chatUrl, localText, hasServerModel } from './lib/infer.mjs';
import { parseDataKeys, withDataKeys, dataKeys, checkCdsKey } from './lib/data-keys.mjs';
import {
  SOURCE_FAMILIES, sourceOverview, candidatesFor, coverageEnd, variantsFor, useVariant,
  dateOfUrl,
  subCellNote, validateFamily, keyedEstimate, cdsCell,
} from './lib/source-templates.mjs';
/* The form's own machinery: names offline, and a probe for a source the
   catalog does not know. */
import { suggest, resolvePlaces } from './lib/places.mjs';
import { regionBbox } from './lib/regions.mjs';
import { openSource, reduceSource } from './lib/sources/index.mjs';
import { runQuery, runClimatology, runPilot } from './lib/runner.mjs';
import { profileFor } from './lib/effort.mjs';
import { planSegments, runSegments, timeForWindow, seriesArchives, planSeries } from './lib/stitch.mjs';
import { crosscheck, explainDisagreement } from './lib/crosscheck.mjs';
import { zeroBaseline } from './lib/units.mjs';
import { resolveViews, askViews } from './lib/views.mjs';
import { findGaps, DETERMINISTIC } from './lib/gaps.mjs';
import { describeStages } from './lib/stages.mjs';
import { decodeThreads } from './lib/sources/pool.mjs';
import { CHUNK_CONCURRENCY } from './lib/reduce.mjs';
import { buildDigest } from './lib/digest.mjs';
import { respond, reviseProposal, baseForFollowup, eventParts, alternativesFor } from './lib/followup.mjs';
import { CAP, remaining, recordAsk, thread } from './lib/question-ledger.mjs';
import { sampleable, offerFor } from './lib/sampleable.mjs';
import { planFamilyQuestion, MODIS_FAMILY_INFO } from './lib/family-plan.mjs';
import { searchForSources, probeCandidates, overviewFor, deriveSearchHints } from './lib/source-search.mjs';
import { progressReport } from './lib/progress.mjs';
import { reviewModelFor } from './lib/critic.mjs';
import { periodConcurrency, mapInOrder } from './lib/series-read.mjs';
import { ModisJobs } from './lib/modis-run.mjs';
import { redactUrls } from './lib/stac.mjs';
import { characterOf } from './lib/character.mjs';
import { viableAxes, offerTrades } from './lib/fidelity.mjs';
import { newConversationId, isConversationId, appendEvent } from './lib/conversation-log.mjs';
import { openReuse, clearAllReuse, sweepReuse, reuseCapFrom, subtractReused } from './lib/reuse.mjs';
import { validateEvent, buildProfile, alignSeasonGrids, profileKey, saveProfile, loadProfile,
  saveCellDays, loadCellDays, eventMap, eventMapNote, judge, dayCoverage, describeEvent, describeJudgement } from './lib/events.mjs';
import { monthlyKey, saveMonthly, loadMonthly, yearlyFromMonthly } from './lib/monthly-store.mjs';
import { outputOf, computeStep, fallbackSteps } from './lib/steps.mjs';
import { defaultTypes, latestFiles, parseCsv, selectReports, NOAA_TYPES } from './lib/storm-reports.mjs';
import { reverseGeocode } from './lib/geocode.mjs';
import { stationIndex, stationsIn, stationCost, readStation, stationClimatology, stationSeasonSeries,
  stationsCanAnswer, GHCN_INFO } from './lib/ghcn.mjs';
import { draftSteps, reviseSteps } from './lib/step-plan.mjs';
import { needsSteps } from './lib/steps-gate.mjs';
import { catalog as cmipCatalog, runCost as cmipRunCost, readRuns as cmipReadRuns,
  UNREADABLE as cmipUnreadable, CMIP6_INFO } from './lib/cmip6.mjs';
import { HADCRUT5, HADCRUT5_INFO, readPublished } from './lib/published-series.mjs';
import { safeFetch } from './lib/sources/safety.mjs';
import { geocode } from './lib/geocode.mjs';
import { scan } from 'hydroslice';
import { writeUploadGribIndex } from './lib/sources/grib2-index.mjs';
import { saveUpload, getUpload, uploadsOf, removeUpload, setFamily, sweepUploads, UploadError } from './lib/uploads.mjs';
import { familyFromScan, applyMapping } from './lib/upload-family.mjs';
import { boxAround, widenBbox, widenGeometry, insideGeometry } from './lib/geometry.mjs';
export { reuseCapFrom } from './lib/reuse.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
/* An explicit PORT of 0 asks the OS for a spare one, which is what the suite
   uses so a running dev server does not collide with a test run. `|| 5178`
   would have turned that 0 back into 5178. */
const PORT = process.env.PORT !== undefined ? Number(process.env.PORT) : 5178;
const PUBLIC = resolve(__dirname, 'public');
const HYDROSLICE_DIST = resolve(__dirname, 'node_modules/hydroslice/dist');
const UPLOAD_REFUSAL = 'That uploaded file is not part of this conversation.';

export function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function ownedUpload(id, conversation) {
  if (!uploadsOf(conversation).some((entry) => entry.id === id)) return null;
  return activeUpload(getUpload(id));
}

function uploadUrl(entry) {
  const suffixes = { grib2: /\.(grb2?|grib2?)$/i, netcdf4: /\.(nc|nc4|h5|hdf5)$/i,
    netcdf3: /\.(nc3|cdf)$/i, tiff: /\.(tif|tiff)$/i };
  const canonical = { grib2: 'upload.grb2', netcdf4: 'upload.nc',
    netcdf3: 'upload.nc3', tiff: 'upload.tif' }[entry.format];
  const tail = entry.format === 'zarr-zip' ? 'store/'
    : encodeURIComponent(suffixes[entry.format]?.test(entry.name) ? entry.name : canonical);
  return `http://127.0.0.1:${server.address().port}/uploads/${entry.id}/${tail}`;
}

function activeUpload(entry) {
  if (!entry?.family || entry.family.url === uploadUrl(entry)) return entry;
  const family = { ...entry.family, url: uploadUrl(entry) };
  setFamily(entry.id, family);
  return { ...entry, family };
}

function uploadIdsIn(value, ids = new Set()) {
  if (typeof value === 'string') {
    if (/^upload-[0-9a-f]{32}$/.test(value)) ids.add(value.slice(7));
    for (const match of value.matchAll(/https?:\/\/[^\s"']*\/uploads\/([0-9a-f]{32})(?:\/|$)/g)) ids.add(match[1]);
  } else if (Array.isArray(value)) {
    for (const item of value) uploadIdsIn(item, ids);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) uploadIdsIn(item, ids);
  }
  return ids;
}

function queryOwnsUploads(query, conversation) {
  const ids = uploadIdsIn(query);
  if (typeof query?.source === 'string' && query.source.startsWith('upload-'))
    ids.add(query.source.slice(7));
  for (const id of ids) if (!ownedUpload(id, conversation)) return false;
  return true;
}

function refuseForeignPilotUpload(body, res) {
  if (queryOwnsUploads(body.query, conversationFor(body))) return false;
  json(res, 200, { ok: false, reason: UPLOAD_REFUSAL });
  return true;
}

clearAllReuse();
const conversationFor = (body) => {
  if (isConversationId(body?.conversation)) return body.conversation;
  sweepReuse();
  return newConversationId();
};
function logConversation(id, event) {
  try { appendEvent(id, event); }
  catch (e) { console.error('[conversation log]', e); }
}

export function archiveChangeWarning(fromSource, toSource) {
  if (!fromSource || !toSource || fromSource === toSource) return null;
  return `this answer reads ${toSource}; the earlier answer read ${fromSource}, ` +
    `so part of any difference between them is the archive changing rather than the weather.`;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/**
 * checkBudget was written against a catalog dataset. A discovered source has no
 * catalog entry, so this supplies the two fields the gate actually reads --
 * whether the store is local, and whether it is tiled -- from what the probe
 * knows. Every other field it takes is only used in refusal prose.
 */
const familyOf = (d) =>
  [...SOURCE_FAMILIES, ...(d.query?.extraFamilies ?? [])]
    .find((f) => f.id === (d.query && (d.query.family ?? d.query.source))) || null;

const sourceShim = (d) => ({
  id: d.adapter.id,
  title: (familyOf(d) && familyOf(d).title) || d.source,
  /* Read from the family rather than assumed. budget.mjs warns that an untiled
     store decodes a global field per timestep for a regional question, and that
     warning only fires on `tiled: false`. Hardcoding true here suppressed it --
     which mattered the moment ERA5 became reachable, since its chunks are
     [1, 721, 1440] and a regional read amplifies 2776x. */
  chunking: (familyOf(d) && familyOf(d).chunking) || { tiled: true, note: '' },
  store: { local: !!familyOf(d)?.upload },
  /* Empty on purpose: findVariable and selectionShape return nothing for a
     source with no catalog entry, which is how estimateCost and
     peakMemoryBytes bow out instead of throwing. */
  variables: [],
  axes: null,
});

const json = (res, code, body) => {
  const s = JSON.stringify(body);
  /* A streaming reply has already sent its headers, so a late failure -- the
     outer catch below, or anything that throws mid-read -- cannot set a status
     any more. It still has to reach the caller, so it goes out as one more
     newline-delimited object rather than killing the socket silently. */
  if (res.headersSent) { res.end(`${s}\n`); return; }
  res.writeHead(code, { 'content-type': MIME['.json'], 'content-length': Buffer.byteLength(s) });
  res.end(s);
};

/**
 * A reply that starts before the answer is ready.
 *
 * A long read used to send nothing at all until it finished, so the headers
 * never arrived and the request died in the client: measured 2026-10-04 on a
 * five-year wind question at the 0.70 degree rung, `UND_ERR_HEADERS_TIMEOUT`
 * after undici's 300-second default, with no result and nothing the page could
 * explain. The person saw a run that never came back.
 *
 * Newline-delimited JSON, headers flushed at once: every line is one object,
 * the last one is the answer. That keeps the server stateless -- no job id, no
 * polling endpoint, nothing kept between requests -- which is the same reason
 * the digest travels in the response rather than in a cache.
 */
function ndjson(res) {
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    /* Chunked, and flushed as written: a proxy that buffered this would put
       the timeout back. */
    'x-accel-buffering': 'no',
  });
  return {
    write(obj) { res.write(`${JSON.stringify(obj)}\n`); },
    end(obj) { if (obj) res.write(`${JSON.stringify(obj)}\n`); res.end(); },
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/** The reviewer's reading of the question, as a runnable query. */
function altQuery(query, review) {
  const q = JSON.parse(JSON.stringify(query));
  if (review.wrong_field === 'statistic') {
    q.reduce.op = review.expected.statistic;
    if (q.reduce.op !== 'percentile') delete q.reduce.q;
    else if (q.reduce.q == null) q.reduce.q = 95;
  } else if (review.wrong_field === 'scope') {
    q.reduce.over = review.expected.scope === 'map'
      ? ['time'] : ['time', 'lat', 'lon'];
  }
  return q;
}

/**
 * A per-cell map cannot be stitched across families whose grids disagree --
 * AORC is 1 km and NAM is 12 km, so the same box is 248,941 cells in one and
 * 1,730 in the other, and there is nothing to merge element-wise. Resampling
 * one grid onto the other is not something this project can do honestly:
 * the toolkit's resampled raster returns 8 distinct values where the native
 * grid holds 272. Returns a message naming both sources and what to ask
 * instead, or null when the plan is fine.
 */
/**
 * A place with the size of its box in kilometres.
 *
 * The form shows this because the number is the point: Paris is 102 x 77 km as
 * a built-up footprint and 18 x 10 as a commune, and a person choosing between
 * them cannot see that from two pairs of decimal degrees.
 */
function withSize(p) {
  if (!p.bbox) return { ...p, km: null };
  const [w, s, e, n] = p.bbox;
  const mid = (s + n) / 2;
  return {
    ...p,
    km: {
      width: Math.round((e - w) * 111 * Math.cos(mid * Math.PI / 180)),
      height: Math.round((n - s) * 111),
    },
  };
}

function gridMismatchError(query, segmentPlan) {
  const perCell = !query.reduce.over.includes('lat');
  const families = [...new Set(segmentPlan.segments.map((s) => s.title))];
  if (!perCell || families.length <= 1) return null;
  return `a per-cell map cannot be stitched across ${families.join(' and ')}, ` +
    `because their grids differ and a cell in one is not a cell in the other. ` +
    `Ask for one number for the whole area, or narrow the window to what a ` +
    `single source covers.`;
}

/**
 * One line per run, so an operator watching the terminal can see where the time
 * went without opening the browser console -- and in particular whether the
 * decode was threaded, which the pool decides for itself.
 */
function logRun(what, stats, ms) {
  const t = stats && stats.decodeThreads;

  /* Files or chunks, whichever this source actually reads. A Zarr store has no
     files and reported "0 files read" for every ERA5 run, which reads as a
     failed read rather than as the wrong vocabulary -- it cost an afternoon of
     looking for a bug in the thread pool before anyone noticed the run had
     never been file-based. */
  const read = !stats ? ''
    : stats.filesRead !== undefined && (stats.filesRead > 0 || stats.filesMissing > 0)
      ? ` · ${stats.filesRead} files read, ${stats.filesMissing} missing`
      : ` · ${(stats.chunksTouched ?? 0).toLocaleString()} chunks read`;

  console.log(`  run: ${what} in ${(ms / 1000).toFixed(1)}s` + read +
    (t === undefined ? '' : ` · decode ${t > 0 ? `on ${t} threads` : 'on the main thread'}`) +
    /* Only when the output had to be split, since one pass is the normal case
       and saying so every time would be noise. */
    (stats && stats.bands > 1 ? ` · in ${stats.bands} bands` : ''));
}

/**
 * Whether a comparison read its periods from more than one archive.
 *
 * If June came from ERA5 and July from GFS, part of the difference between
 * them is the instrument changing rather than the weather -- the same error
 * crosscheck.mjs exists to surface, where NAM saw New Orleans in twelve cells
 * and GFS in two and they "disagreed" by 76%. A comparison is only about the
 * weather when both periods were measured the same way, so this is said out
 * loud rather than left for the reader to notice in the segment list.
 */
function seriesSourceWarning(series) {
  const sources = [...new Set(series.filter((s) => !s.failed).map((s) => s.source))];
  if (sources.length <= 1) return null;
  return `this comparison read ${sources.join(' and ')}, so part of any ` +
    `difference between the periods is the archive changing rather than the ` +
    `weather. Compare periods a single archive covers for a like-for-like figure.`;
}

/**
 * The response shape shared by /api/plan and /api/reverify: given a plan()-
 * shaped result (`ok`, `query`, `hints`, `draft`, ... -- see plan()'s return
 * in lib/planner.mjs), resolve the source, cost it, and describe how the
 * window would be answered at this effort.
 *
 * Pulled out so /api/reverify -- swap the source, no model call -- can
 * produce the exact same response shape a fresh /api/plan would, from a
 * result verify() built directly instead of one plan() spent a model call
 * on.
 */
/* Fields of a cost that add across the periods of a series. Ratios and
   per-second rates do not, and are recomputed or kept from one period. */
const ADDITIVE_COST = ['chunksTouched', 'requests', 'bytesCompressed', 'bytesDecoded',
  'valuesNeeded', 'valuesDecoded', 'files'];

/**
 * What a series costs, priced the way /api/run reads it: one period at a time,
 * each narrowed to its months.
 *
 * Priced instead as one query, the card asked the adapter about the whole
 * span, and the Zarr adapter opens only the first yearly store: every
 * multi-year AORC series came out as June to December of its first year. The
 * 2000-2023 Phoenix summers were carded at 72 chunks and read 2,838.
 *
 * Periods of the same shape -- the same days of the year, from the same
 * archive -- cost the same, so one of each shape is priced and counted. Null
 * when no period can be priced, which leaves the caller's estimate standing.
 *
 * `segments`, for a series that may switch archives (planSeries), says which
 * archive reads each period, and each is priced from that archive. Without
 * them every period was re-resolved from query.source: the Phoenix summers at
 * extra hard read AORC to 2023 and HRRR for 2024, but were carded as 46 ERA5
 * summers of 2,208 hourly chunks, about 2 hours, and refused (2026-11-04).
 */
async function seriesEstimate(query, segments = null) {
  const shapes = new Map();
  for (const w of query.windows) {
    const read = narrowWindow(w, query.months);
    if (!read) continue;
    const on = (date) => Date.parse(String(date).slice(0, 10));
    const family = segments?.find((seg) => on(seg.time.start) <= on(read.start) &&
      on(read.start) <= on(seg.time.end))?.family ?? null;
    const key = `${read.start.slice(5)}|${read.end.slice(5)}|${family ?? ''}`;
    const shape = shapes.get(key) ?? { read, count: 0, family };
    shape.count++;
    shapes.set(key, shape);
  }
  const total = {}, parts = [];
  for (const { read, count, family } of shapes.values()) {
    const time = { ...query.time, start: read.start, end: read.end };
    const v = await validateQuery({ ...query, windows: undefined, families: undefined, time,
      ...(family ? { source: family, candidates: candidatesFor({ ...query, time }, { families: [family] }) }
        : { candidates: undefined }) });
    if (!v.ok) continue;
    let found;
    try { found = await discover(v.query.candidates, { ...v.query, reuse: query.reuse }); }
    catch { continue; }
    const one = (await found.adapter.costOf(found.probe,
      { ...found.query, reuse: null })).stats;
    parts.push({ one, count, found });
    for (const k of ADDITIVE_COST)
      if (Number.isFinite(one[k])) total[k] = (total[k] ?? 0) + one[k] * count;
  }
  if (!parts.length) return null;
  const first = parts[0].one;
  const stats = { ...first, ...total };
  stats.readAmplification = stats.valuesNeeded ? stats.valuesDecoded / stats.valuesNeeded : 0;
  if (first.efficiency) {
    const fetch = parts.reduce((n, p) => n + (p.one.efficiency?.bytesToFetch ?? 0) * p.count, 0);
    const whole = parts.reduce((n, p) => n + (p.one.efficiency?.bytesWhole ?? 0) * p.count, 0);
    stats.efficiency = { ...first.efficiency, bytesToFetch: fetch, bytesWhole: whole,
      saved: whole > 0 ? 1 - fetch / whole : 0 };
  }
  subtractReused(stats, query.reuse, query, { readWindows: query.windows
    .map((w) => narrowWindow(w, query.months)).filter(Boolean) });
  stats.periodsPriced = parts.reduce((n, p) => n + p.count, 0);
  /* Each shape's own price and source travel too, so a run can gate a period
     without opening its store a second time. */
  return { stats, selected: [],
    shapes: parts.map((p) => ({ found: p.found, est: { stats: p.one }, count: p.count })) };
}

/**
 * Whether every period of a single-archive series passes the gate, decided
 * once from its costliest period, and how big that period is. Not passing
 * is never a refusal: a period that cannot be judged here is judged by
 * runWindow as it always was.
 */
async function seriesGate(query, confirmed) {
  const no = { pass: false, unitsPerPeriod: null };
  let priced;
  try { priced = await seriesEstimate(query); } catch { return no; }
  if (!priced?.shapes?.length) return no;
  const worst = priced.shapes.reduce((a, b) =>
    (b.est.stats.bytesCompressed ?? 0) > (a.est.stats.bytesCompressed ?? 0) ? b : a);
  const gate = checkBudget(sourceShim(worst.found), worst.found.query, worst.est);
  /* The costliest period's size also says how many can be read at once. */
  return { pass: gate.ok || (!!gate.confirmable && !!confirmed),
    unitsPerPeriod: worst.est.stats.chunksTouched ?? null };
}

/** The overview with exactly the archives this plan reads marked as used. */
function usedArchives(overview, segments, source) {
  if (!overview) return overview;
  const ids = new Set((segments ?? []).map((s) => s.family).filter(Boolean));
  if (ids.size === 0 && source) ids.add(source);
  return overview.map(({ selected: _s, ...o }) => (ids.has(o.id) ? { ...o, selected: true } : o));
}

async function planResult(p, mode, planMs) {
  /* A question naming two measurements was narrowed to its first before the
     model was asked; the rest come back here so the answer can offer a button
     instead of making the person retype a question the server understood. On
     the failure path too: the second measurement is an independent question,
     and losing the button because the first one failed would be losing the
     part that might still work. See lib/measurements.mjs. */
  /* `asked` rides with `deferred`: together they are the whole set of
     measurements the question named, which is what lets the card offer a way
     BACK to the first one. */
  const deferred = p.deferred?.length
    ? { deferred: p.deferred, ...(p.asked ? { asked: p.asked } : {}) } : {};

  if (!p.ok) return {
    ok: false, error: p.error, hints: p.hints, planMs,
    ...(p.outcome === 'too-few-cells' ? { outcome: p.outcome,
      cells: p.cells, offer: p.offer } : {}),
    effort: mode.name, disputed: !!p.disputed, ...deferred,
  };

  /* Resolve the source before costing: the cost card is built from whatever
     answered, not from a catalog entry -- there may not be one. */
  let discovered = null, discoveryError = null;
  try {
    discovered = await discover(p.query.candidates, p.query);
  } catch (e) {
    discoveryError = { message: e.message, tried: e.tried ?? [] };
  }

  const keyed = !!p.query.variant?.keyed;
  const price = keyed ? keyedEstimate(p.query) : null;
  let est = discovered ? (keyed
    ? { stats: { ...price, bytesCompressed: 0, valuesNeeded: 0, valuesDecoded: 0 } }
    : await discovered.adapter.costOf(discovered.probe, discovered.query)) : null;
  if (est && !keyed && p.query.windows?.length > 1)
    est = await seriesEstimate(p.query, planSeries(p.query, mode)?.segments) ?? est;
  const gate = discovered
    ? keyed
      ? { ok: false, confirmable: true, seconds: price.seconds, stats: est.stats,
        memory: null, suggestions: [], narrower: null, reason: price.note }
      : checkBudget(sourceShim(discovered), discovered.query, est)
    : { ok: false, confirmable: false, reason: discoveryError.message, suggestions: [] };
  const uploadedFamily = p.query.extraFamilies?.find((f) =>
    f.id === p.query.source && f.singleFile);

  /* What cheaper even MEANS on this store, computed from the chunk shape the
     cost card already holds: pure arithmetic, no request and no model call.
     This is here rather than behind the button because a button that can
     refuse is the defect -- "Can this be cheaper?" could only ever say no to
     a percentile, and said it in statistics jargon after a click. */
  let fidelity = null, components = 1;
  try {
    const geom = discovered?.adapter.geometryOf
      ? await discovered.adapter.geometryOf(discovered.probe, discovered.query)
      : null;
    if (geom) {
      components = geom.components ?? 1;
      const v = viableAxes(geom);
      fidelity = { chunkHours: v.chunkHours, why: v.why,
        trades: v.trades.map(({ axis, step, label, bytes, savedFraction }) =>
          ({ axis, step, label, bytes, savedFraction })) };
    }
  } catch (e) {
    /* Never fails a plan. The card loses a paragraph; it does not lose the
       cost it was asked for. */
    fidelity = null;
  }

  /* How the window would be answered at this effort -- one archive clamped,
     or several tiled. Computed here so the notes the person reads before
     running are the ones the run will honour.

     Tiled against askedWindow, not p.query.time: verify() already
     clamped p.query.time down to whatever single family p.query.source
     names, so segmenting against it could only ever rediscover that one
     archive. askedWindow is the window as actually asked, real dates
     throughout, which is what lets a window wider than any single
     archive tile across several instead of silently narrowing.

     A pinned catalog source restricts planSegments to that one family:
     familiesFor (which planSegments calls internally) knows nothing about
     query.source, so without this it tiles or ranks across every eligible
     family regardless of what was pinned -- "use this source" only ever
     labelled the query, never actually governed what was read. A pinned
     free-form URL is not a catalog family and planSegments has no way to
     honour it; it falls back to the default (unpinned) behaviour there. */
  const planPin = p.pinnedSource ?? (p.query.extraFamilies?.find((f) =>
    f.upload && f.id === p.query.source)?.id ?? null);
  const pinnedFamily = planPin && [...SOURCE_FAMILIES, ...(p.query.extraFamilies ?? [])]
    .find((f) => f.id === planPin);
  /* A supplied link is not a catalog family, so planSegments has nothing to
     rank or tile it with and falls back to ranking the CATALOG instead. Left
     alone the card then advertises AORC for a question that will actually read
     the person's own URL -- the plan and the run disagreeing about which
     archive answers, which is exactly the quiet-wrong this project refuses
     elsewhere. One segment, named for what will really be read. */
  const suppliedLink = !!p.pinnedSource && !pinnedFamily;
  const segmentPlan = keyed
    ? { effort: mode.name,
      segments: [{ family: 'era5', title: 'ERA5 point time series (CDS)',
        time: p.query.time, urls: [p.query.source] }],
      gaps: [], clamped: null, notes: [] }
    : suppliedLink
    ? {
      effort: mode.name,
      segments: [{ family: null, title: p.pinnedSource, time: p.query.time,
        urls: [p.pinnedSource] }],
      gaps: [], clamped: null,
      notes: ['Reading the link you supplied. It declares no coverage, so ' +
        'nothing is ranked against it and the window is not tiled across ' +
        'archives -- what it holds is what you get.'],
    }
    /* A series that may switch archives previews exactly what the run reads,
       period by period (planSeries); anything else tiles the window once. */
    : pinnedFamily?.upload && pinnedFamily.coverage.start === null
    ? undatedUploadPlan(pinnedFamily, p.query)
    : planSeries(p.query, mode) ?? planSegments({ ...p.query, time: p.askedWindow },
      { effort: mode.name, ...(pinnedFamily ? { families: [pinnedFamily] } : {}) });

  /* lib/stitch.mjs already refuses a per-cell map across mismatched grids
     deep inside the fold, which is correct but late: the person only learns
     their question cannot run after clicking Run, past the cost estimate
     and the gate. Refusing here too says the same thing at plan time. */
  const gridError = gridMismatchError(p.query, segmentPlan);
  if (gridError) return {
    ok: false, hints: p.hints, planMs, effort: mode.name, error: gridError,
  };

  return {
    ok: true,
    planMs,
    effort: mode.name,
    ...deferred,
    segments: segmentPlan.segments.map((s) => ({
      family: s.family, title: s.title, time: s.time, files: s.urls.length,
    })),
    gaps: segmentPlan.gaps,
    clamped: segmentPlan.clamped,
    segmentNotes: segmentPlan.notes,
    modelCalls: p.attempts.length,
    query: p.query,
    /* The arrays this read actually opens. One for a stored variable, two for
       a magnitude -- and for wind speed the card must name both, because
       "WIND" alone does not tell anybody that two arrays were read and
       combined. Taken from the discovered query, so it is what was resolved
       rather than what was asked for. */
    reads: discovered?.query?.derived?.from ?? null,
    /* Sent back so a later /api/run can tile against the window as
       actually asked, not the one clamped to query.source's own
       coverage -- see the segmentPlan comment above. */
    askedWindow: p.askedWindow,
    /* Sent back so a later /api/run restricts to this one source too,
       instead of the pin only having applied to the preview. */
    pinnedSource: planPin,
    notes: uploadedFamily ? [...(p.notes ?? []), 'The file is already on this server.'] : p.notes,
    source: discovered && {
      url: discovered.source,
      format: discovered.probe.format,
      adapter: discovered.adapter.id,
      tried: discovered.tried,
    },
    discoveryError,
    bboxSource: p.query.bboxSource,
    estimate: est && (uploadedFamily ? { ...est.stats, bytesCompressed: 0,
      efficiency: est.stats.efficiency && { ...est.stats.efficiency, bytesToFetch: 0 } }
      : est.stats),
    components,
    budget: gate,
    fidelity,
    review: p.review,
    disputed: !!p.disputed,
    /* When the two models disagree, offer the reviewer's reading as a
       one-click alternative rather than silently picking a winner. */
    alt: p.disputed ? altQuery(p.query, p.review) : null,
    /* Marked from what the plan reads: a series that switches archives uses
       every segment's family, so one "used" mark (the query's own source) named
       ERA5 beside an AORC + HRRR read. */
    sourceOverview: usedArchives(p.sourceOverview, segmentPlan.segments, p.query.source),
    modelPreferredSource: p.modelPreferredSource,
    /* Sent back so a later /api/reverify can swap the source without a
       second model call: hints is preParse's deterministic reading of
       the question, draft is the winning round's raw model output
       (before verify() resolved it into query), and together they are
       everything verify() needs. */
    hints: p.hints,
    draft: p.draft,
  };
}

/** Choose candidates for a window, preserving a selected rung's store. */
function windowCandidates(query, time, pinnedFamily) {
  /* query.candidates were built by verify() for query.time, which is the
     first window. Every later period needs its own, or discovery probes one
     period's files while the read takes another's -- and the budget gate
     would clear ERA5's cost for a window only GFS can answer. */
  /* A rung is one store whose whole-span coverage was checked when offered.
     Rebuilding a period from family templates would replace that store. */
  let candidates = query.candidates;
  if (!query.variant && (time.start !== query.time.start || time.end !== query.time.end))
    candidates = candidatesFor({ bbox: query.bbox, variable: query.variable, time,
      extraFamilies: query.extraFamilies });
  /* Outside the rebuild, because the first window reuses verify()'s ranked
     list and that list is not narrowed to the pin. Without this the pin
     governed the tiling and the fallback while discovery still costed and
     gated whichever candidate ranked first -- ERA5's 3.1 GB for a window
     pinned to GFS. A free-form pin leaves pinnedFamily unset and is
     untouched here. */
  return pinnedFamily
    ? (candidates ?? []).filter((c) => c.family === pinnedFamily.id)
    : candidates;
}

function undatedUploadPlan(family, query) {
  const candidate = query.candidates?.find((item) => item.family === family.id);
  return { effort: 'scientist-guided', gaps: [], clamped: null, notes: [],
    segments: [{ family: family.id, title: family.title,
      resolutionDeg: family.coverage.resolutionDeg, grid: family.grid ?? null,
      variable: candidate?.variable ?? family.variableMap?.[query.variable] ?? query.variable,
      urls: [family.url], time: query.time }] };
}

/**
 * Run one window: segment it, discover a source, check the gate, read it.
 *
 * Pulled out of /api/run so a comparison can run several windows through
 * exactly the same path a single-window question takes. Returns the refusal
 * body rather than throwing, because every early exit here is a 200 with
 * `ok: false` -- a refused query is an answer, not an error.
 */
/* How many windows priced themselves before reading. For tests: a series
   gated up front should add none. */
export const runCounters = { windowGates: 0 };

/** One period's read: its own time, and none of the series' windows, which
 *  priced a GRIB2 period as the whole 46-summer series (fileCountForCost). */
export function periodQuery(query, time, candidates) {
  const { windows: _windows, ...rest } = query;
  return { ...rest, time, candidates };
}

async function runWindow(query, time, { mode, pinnedSource, confirmed, families = null,
  pregated = false }) {
  /* A pinned source restricts both the tiling and the fallback: familiesFor
     knows nothing about query.source, so without this the run ignores a pin
     just as the preview once did. `families` is the wider form of the same
     restriction, for a series allowed to switch among several archives
     (seriesArchives): each window takes the best of them that reaches it. */
  const pinnedFamily = pinnedSource && [...SOURCE_FAMILIES, ...(query.extraFamilies ?? [])]
    .find((f) => f.id === pinnedSource);
  const allowed = !pinnedFamily && families
    ? SOURCE_FAMILIES.filter((f) => families.includes(f.id)) : null;
  const opts = pinnedFamily ? { families: [pinnedFamily] } : allowed ? { families: allowed } : {};

  const readTime = timeForWindow(query, time);
  const candidates = allowed
    ? candidatesFor({ bbox: query.bbox, variable: query.variable, time: readTime,
      extraFamilies: query.extraFamilies }, { families })
    : windowCandidates(query, readTime, pinnedFamily);
  const q = periodQuery(query, readTime, candidates);

  /* A rung reads ONE store: the coarser one the card just priced.
     planSegments rebuilds the read from the family's own template -- seriesFor
     on the family, not on query.candidates -- so it hands back the
     full-resolution store and the rung is silently discarded. The cost card
     said 1,462 chunks and 4 GB for the 0.70 degree grid; the run then read
     43,824 chunks of the hourly store, 242 GB, about forty-five minutes.
     Measured 2026-10-04, and it is why a rung looked like a run that never
     came back.

     Built here rather than taught to planSegments because there is nothing to
     plan: a rung has one store, its coverage was already checked by
     variantsFor before the rung was offered, and tiling across families is
     exactly what must NOT happen once somebody has chosen which store to
     read. */
  const rungCandidate = query.variant ? (candidates ?? [])[0] : null;
  const segmentPlan = rungCandidate
    ? { effort: mode.name, gaps: [], clamped: null, notes: [],
        segments: [{
          family: query.variant.of ?? null,
          title: query.variant.title,
          grid: query.variant.grid ?? null,
          resolutionDeg: query.variant.resolutionDeg ?? null,
          variable: rungCandidate.variable,
          ...(rungCandidate.derived ? { derived: rungCandidate.derived } : {}),
          urls: rungCandidate.urls ?? [rungCandidate.url],
          time: readTime,
          rung: { title: query.variant.title, url: rungCandidate.url,
            coverage: query.variant.coverage },
        }] }
    : pinnedFamily?.upload && pinnedFamily.coverage.start === null
    ? undatedUploadPlan(pinnedFamily, q)
    : planSegments(q, { effort: mode.name, ...opts });
  if (segmentPlan.segments.length === 0)
    return { ok: false, body: {
      ok: false, refused: true, confirmable: false,
      reason: segmentPlan.notes[0] ?? 'no archive covers that question',
      suggestions: [], effort: mode.name, gaps: segmentPlan.gaps,
    } };

  let discovered;
  try {
    discovered = await discover(q.candidates, q);
  } catch (e) {
    return { ok: false, body: {
      ok: false, refused: true, confirmable: false,
      reason: e.message, effort: mode.name,
      suggestions: (e.tried ?? []).map((x) => `${x.source}: ${x.reason}`),
    } };
  }

  /* The gate is checked again here: a client can post a query directly, and
     "the UI would not have offered it" is not a safeguard. A gate the person
     has been shown and accepted is a different matter, so a confirmable one
     passes with `confirmed` -- and only a confirmable one. */
  const keyed = !!q.variant?.keyed;
  const price = keyed ? keyedEstimate(q) : null;
  /* A period of a series that was gated as a whole (seriesGate) has passed
     this check already, against its costliest period. */
  if (pregated && !keyed) {
    let r;
    try { r = await runSegments(segmentPlan, q, opts); }
    catch (e) {
      return { ok: false, body: { ok: false, refused: true, confirmable: false,
        reason: e.message, suggestions: [], effort: mode.name } };
    }
    return { ok: true, r, discovered, est: null, segmentPlan };
  }
  runCounters.windowGates++;
  const est = keyed ? { stats: { ...price, bytesCompressed: 0,
    valuesNeeded: 0, valuesDecoded: 0 } }
    : await discovered.adapter.costOf(discovered.probe, discovered.query);
  const gate = keyed
    ? { ok: false, confirmable: true, seconds: price.seconds,
      reason: price.note, suggestions: [] }
    : checkBudget(sourceShim(discovered), discovered.query, est);
  if (!gate.ok && !(gate.confirmable && confirmed))
    return { ok: false, body: {
      ok: false, refused: true,
      confirmable: !!gate.confirmable,
      seconds: gate.seconds ?? null,
      reason: gate.reason,
      suggestions: gate.suggestions,
      effort: mode.name,
    } };

  let r;
  try {
    r = await runSegments(segmentPlan, q, opts);
  } catch (e) {
    return { ok: false, body: {
      ok: false, refused: true, confirmable: false,
      reason: e.message, suggestions: [], effort: mode.name,
    } };
  }
  return { ok: true, r, discovered, est, segmentPlan };
}

/** Where the probe windows go: evenly spaced, inside the asked months. */
function probeSpans(time, probe) {
  const DAY = 86400000;
  const start = Date.parse(`${time.start}T00:00:00Z`);
  const end = Date.parse(`${time.end}T00:00:00Z`);
  const days = Math.round(probe.steps / 24) || 1;
  const out = [];
  for (let i = 0; i < probe.windows; i++) {
    /* Spread across the window rather than bunched at its start, so seasons
       disagree visibly instead of being averaged away. */
    const at = start + Math.round((end - start - days * DAY)
      * (probe.windows === 1 ? 0.5 : i / (probe.windows - 1)));
    out.push({
      start: new Date(Math.max(start, at)).toISOString().slice(0, 10),
      end: new Date(Math.min(end, at + (days - 1) * DAY)).toISOString().slice(0, 10),
    });
  }
  return out;
}

/** Several probe windows as one selection. */
function mergeCollected(parts) {
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  const n = parts.reduce((a, p) => a + p.values.length, 0);
  const values = new Float64Array(n), hours = new Int32Array(n);
  let at = 0;
  for (const p of parts) {
    values.set(p.values, at); hours.set(p.hours, at); at += p.values.length;
  }
  return { values, hours };
}

/**
 * The family query a rung was taken from.
 *
 * The cost card re-costs the query on screen, and after one rung click that
 * query IS the rung: its source is the rung's store URL and its window carries
 * the rung's stride. Choosing a second rung from it was refused, because the
 * store URL is not a family with rungs. Reported 2026-10-13 on "yearly mean
 * temperature in Paris, 1990-2020": 6h was taken, and then 12h said '"12h"
 * cannot answer this question'. Forced through, the swap kept the old stride,
 * so 12h then 6h would have read every 12th hour labelled as every 6th. Every
 * rung is priced from the question's own query, never stacked on the last.
 */
function queryBeforeRung(query) {
  if (!query?.variant?.of) return query;
  const { variant, candidates, ...rest } = query;
  const { step, ...time } = query.time ?? {};
  return { ...rest, source: variant.of, time };
}

/**
 * Apply a rung to a plan, or say why it cannot be.
 *
 * Lifted out of /api/prepare so /api/plan shares the one copy. It had lived
 * inside the guided route alone, which meant a typed question -- and therefore
 * every measurement reached through a deferred "Now <measurement>" button --
 * could not be read at a coarser rung at all. Reported 2026-10-04: a
 * three-variable question, the second measurement too expensive, and choosing
 * "every 6th hour" re-planned the FIRST measurement, because the only rung
 * buttons on screen belonged to the guided route's own stale output.
 *
 * Two things in here are easy to lose by reimplementing it, and both are why
 * this is shared rather than copied:
 *  - the `hints.cadenceHours` fallback, so "every 6th hour" written in the
 *    sentence selects the rung even when nothing was clicked;
 *  - dropping the stale sub-cell note for a SPACE rung, which otherwise claims
 *    a 28 km cell over a 167 km read.
 *
 * @returns { query, taken, refusal } -- `refusal` is a response body to send
 *          as-is when the rung cannot answer, and null otherwise.
 */
function applyRung(p, variant) {
  let query = p.query;
  let taken = null;

  const wantedRung = variant ?? (() => {
    const want = p.hints?.cadenceHours;
    if (!want) return null;
    const rung = variantsFor(p.query.source, p.query)
      .find((v) => v.canAnswer && v.cadenceHours === want);
    return rung ? rung.id : null;
  })();

  if (wantedRung) {
    const swapped = useVariant(p.query.source, p.query, wantedRung);
    if (!swapped)
      return { query, taken, refusal: {
        ok: false, state: 'refused',
        reason: `"${wantedRung}" cannot answer this question.`,
        suggestion: 'A coarser reading can be biased; it cannot be a ' +
          'different statistic. Ask something this rung can actually serve.',
      } };
    query = swapped;
    taken = swapped.variant;
    if (swapped.variant.kind === 'space') {
      const stale = /smaller than one .* cell/;
      p.notes = (p.notes ?? []).filter((n) => !stale.test(n));
      const restated = subCellNote(
        swapped.variant.resolutionDeg, p.query.bbox, swapped.variant.title);
      if (restated) p.notes.push(restated);
    }
  }
  return { query, taken, refusal: null };
}

/* A read past the hard ceiling starts on the finest spatial rung that fits. */
async function startOnGridThatFits(p, planned, result, planResultImpl) {
  const refused = (r) => r.budget && !r.budget.ok && !r.budget.confirmable;
  if (!refused(result)) return { p, result, taken: null };
  const grids = variantsFor(planned.source, planned)
    .filter((v) => v.canAnswer && v.kind === 'space')
    .sort((a, b) => (a.resolutionDeg ?? 0) - (b.resolutionDeg ?? 0));
  for (const grid of grids) {
    const candidate = { ...p, query: planned, notes: [...(p.notes ?? [])] };
    const swapped = applyRung(candidate, grid.id);
    if (swapped.refusal) continue;
    candidate.query = swapped.query;
    const costed = await planResultImpl(candidate, profileFor(result.effort ?? 'scientist'), 0);
    if (!costed.ok || !costed.estimate || refused(costed)) continue;
    costed.notes = [`Reading ${grid.title.replace(/^read /i, '')}: the full-resolution read would take ` +
      `${result.budget.reason?.match(/about [^,.]+/)?.[0] ?? 'longer than one answer allows'}. ` +
      'Pick another grid below to change it.', ...(costed.notes ?? [])];
    return { p: candidate, result: costed, taken: swapped.taken };
  }
  return { p, result, taken: null };
}

/* Route dependencies are replaceable in the route test, so it can verify the
   HTTP contract without reading a store or calling the lab model. */
export const stepRouteDeps = { draftSteps, reviseSteps, plan, planResult, askViews, validateQuery, geocode,
  reverseGeocode, stormFetch: globalThis.fetch,
  ghcnFetch: globalThis.fetch, cmipFetch: globalThis.fetch, publishedFetch: globalThis.fetch,
  cmipReadRuns };

/**
 * Whether a question becomes a step list, and the list if so. Shared by the
 * typed route (/api/plan) and the guided one (/api/prepare): there is one
 * planner, and a complex question gets steps wherever it is asked.
 *
 * Returns null when the question should plan as one query, as today: the gate
 * did not trip, or the draft came back as a single read with nothing to
 * compute. Returns { reply } with a steps reply, or with a refusal when the
 * draft cannot respect the archive the person set (never swapped for another).
 */
async function stepsFor(question, { pinned = [], conversation, uploads = [] } = {}) {
  const gate = needsSteps(question);
  if (!gate.steps) {
    logConversation(conversation, { type: 'steps-gate', cue: null, drafted: false });
    return null;
  }
  const t0 = performance.now();
  const drafted = await stepRouteDeps.draftSteps(question,
    pinned.length || uploads.length ? { ...(pinned.length ? { pinned } : {}),
      ...(uploads.length ? { uploads } : {}) } : undefined);
  logConversation(conversation, { type: 'steps-gate', cue: gate.cue, drafted: true,
    ok: drafted.ok, attempts: drafted.attempts, steps: drafted.steps, error: drafted.error ?? null });
  if (!drafted.ok) {
    /* The service failed (it kills a job at 600 s): the question is fine and
       nothing was read. Say so, in the shape both routes already show as
       "try again" -- never fall through to a single-query plan of a question
       that needs several reads. */
    if (drafted.unavailable)
      return { reply: { ok: false, state: 'refused', unavailable: true, question,
        error: 'The model service did not finish drafting the steps.',
        reason: 'The model service did not finish drafting the steps.',
        suggestion: 'Nothing is wrong with your question and nothing was read. The lab ' +
          `service stopped the job (${drafted.error}). Try again; it is often faster on a second try.` } };
    if (/which the person set/.test(drafted.error ?? ''))
      return { reply: { ok: false, state: 'refused', question,
        reason: `The archive you set cannot make the first read: ${drafted.error}.`,
        suggestion: 'Pick an archive that holds what the first step needs, or clear the pick.' } };
    if (uploads.length && /uploaded file needs/i.test(drafted.error ?? ''))
      return { reply: { ok: false, state: 'refused', question,
        reason: drafted.error, suggestion: 'Ask for one read of your file and one read of the archive.' } };
    /* Planned as one query, but never silently: the card says the step
       draft was tried and why it was set aside (a live run, 2026-11-02, fell
       through with no trace). */
    return { note: `This question looked like it needs several steps, but the step draft was ` +
      `rejected (${drafted.error ?? 'no reason given'}), so it is planned as one query instead. ` +
      `Rephrase it to try steps again.` };
  }
  const reading = drafted.steps.filter((s) => ['fetch', 'points', 'model-runs', 'observations'].includes(s.kind));
  const computing = drafted.steps.filter((s) => !['place', 'fetch', 'points', 'model-runs', 'observations'].includes(s.kind));
  if (reading.length <= 1 && computing.length === 0) return null;
  return { reply: { ok: true, state: 'steps', question, steps: drafted.steps,
    choices: drafted.choices, cue: gate.cue, pinned, planMs: performance.now() - t0 } };
}

/** Test seam for the steps-or-query decision. */
export const stepsForTest = (question, opts) => stepsFor(question, opts);

/* Seconds to read this many bytes from a public archive. Measured on the M3,
   2026-11-02: all CMIP6 models, 13.16 GB in 654 s (20 MB/s); 106 GHCN station
   CSVs, 375 MB in 16.5 s (23 MB/s). The slower figure, so the card does not
   promise more than it delivers. */
const READ_BYTES_PER_SECOND = 20_000_000;
function readSeconds(bytes) { return Math.max(1, Math.ceil(bytes / READ_BYTES_PER_SECOND)); }

const STORM_BASE = 'https://www.ncei.noaa.gov/pub/data/swdi/stormevents/csvfiles/';
function stormCache() {
  const dir = join(process.env.HYDROINQUIRE_CACHE_DIR ?? join(process.cwd(), 'cache'), 'storm-events');
  mkdirSync(dir, { recursive: true });
  return dir;
}
async function stormFiles(years) {
  const dir = stormCache(), listingPath = join(dir, 'listing.html');
  let listing;
  // Recheck the directory daily so revised NOAA files can supersede cached names.
  if (existsSync(listingPath) && Date.now() - statSync(listingPath).mtimeMs < 86400000)
    listing = readFileSync(listingPath, 'utf8');
  else {
    const response = await stepRouteDeps.stormFetch(STORM_BASE);
    if (!response.ok) throw new Error(`NOAA file listing returned HTTP ${response.status}`);
    listing = await response.text();
    writeFileSync(listingPath, listing);
  }
  return [...latestFiles(listing, years)].map(([year, name]) => ({ year, name }));
}
async function stormEstimate(files) {
  let bytesCompressed = 0, chunksTouched = 0;
  for (const file of files) {
    if (existsSync(join(stormCache(), file.name))) continue;
    const response = await stepRouteDeps.stormFetch(STORM_BASE + file.name, { method: 'HEAD' });
    if (!response.ok) throw new Error(`NOAA ${file.year} file could not be sized`);
    bytesCompressed += Number(response.headers.get('content-length')) || 0;
    chunksTouched++;
  }
  return { bytesCompressed, chunksTouched, seconds: readSeconds(bytesCompressed) };
}

async function selectedModels(step, choice) {
  const index = await cmipCatalog({ fetchImpl: stepRouteDeps.cmipFetch });
  let entries = index.entries;
  if (choice === 'quick') {
    /* Picked evenly from the models the reader can read, so a quick look of
       12 reads 12 rather than spending a slot on one it must exclude. */
    entries = entries.filter((entry) => !cmipUnreadable.has(entry.model));
    const count = Math.min(12, entries.length);
    entries = Array.from({ length: count }, (_, i) => entries[Math.round(i * (entries.length - 1) / Math.max(1, count - 1))]);
  } else if (choice !== 'all' && Array.isArray(step.models)) {
    const names = new Set(step.models);
    entries = entries.filter((entry) => names.has(entry.model));
  }
  if (!entries.length) throw new Error('No CMIP6 models match this selection.');
  return { entries, catalogBytes: index.bytes };
}

function stationConsumer(steps, pointsId) {
  const stationId = steps?.find((s) => s.kind === 'station-fetch' && s.of === pointsId)?.id;
  const elevationId = steps?.find((s) => s.kind === 'elevation' &&
    [pointsId, stationId].includes(s.of))?.id;
  return steps?.some((s) => s.kind === 'relate' &&
    [s.x, s.y].some((id) => [pointsId, stationId, elevationId].includes(id))) ? 'relate' : 'other';
}

function stationFallback(body, pointStep, found, reason) {
  const stationStep = body.steps?.find((s) => s.kind === 'station-fetch' && s.of === pointStep.id);
  if (stationStep?.per === 'year' && body.steps?.some((s) => s.kind === 'compare' && s.of?.includes(stationStep.id)))
    return { ok: false, state: 'refused', reason: `${reason}. Widen the area to find usable stations.` };
  if (pointStep.source === 'ghcn' ||
      !body.steps?.some((s) => s.kind === 'station-fetch' && s.of === pointStep.id))
    return { ok: false, state: 'refused', reason };
  const placeStep = body.steps?.find((s) => s.id === pointStep.area);
  const area = placeStep ? `within ${placeStep.widenKm ?? 0} km of ${placeStep.name}`
    : `in ${body.place?.label ?? 'the requested area'}`;
  return { ok: true, fallback: fallbackSteps(body.steps, pointStep.id, reason,
    { found, area }) };
}

async function selectedStations(step, place) {
  const index = await stationIndex({ fetchImpl: stepRouteDeps.ghcnFetch });
  const stations = stationsIn(index, place.geometry, place.bbox,
    { years: step.years, elements: ['TMAX', 'TMIN'] });
  const found = stationsIn(index, place.geometry, place.bbox,
    { years: step.years, elements: [] }).length;
  return { index, stations, found };
}

function stepOutputError(step, output, steps) {
  for (const later of steps ?? []) {
    const need = later.kind === 'elevation' && later.of === step.id ? 'map'
      : later.kind === 'relate' && [later.x, later.y].includes(step.id) ? 'map'
      : later.kind === 'anomaly' && later.of === step.id ? 'series'
      : later.kind === 'compare' && later.of?.includes(step.id) ? 'series'
      : later.kind === 'difference-map' && later.of?.includes(step.id) ? 'map' : null;
    if (need && need !== output)
      return `${step.id}: ${later.id} needs a ${need}, but this read plans a ${output}. Change this step's question.`;
  }
  return null;
}

/* Costed MODIS jobs, held between /api/modis/cost and /api/modis/run so the
   person confirms a price before anything is read -- the same two-step the
   climatology route already uses. */
const modisJobs = new ModisJobs();

/* A three-season HRRR event has more hourly files than one verified query may
   open. Each year's slice is independently validated and costed; the profile
   key still names the full requested window, so a recut uses all seasons. */
function eventSlices(query) {
  /* Narrowed to the season like a series period (narrowWindow): AORC's
     July-to-September slice used to read July to December. */
  if (query.windows?.length) return query.windows
    .map((w) => narrowWindow(w, query.months)).filter(Boolean)
    .map(w => ({
      ...query, windows: undefined,
      time: { ...query.time, start: w.start, end: w.end },
    }));
  const first = Number(query.time.start.slice(0, 4));
  const last = Number(query.time.end.slice(0, 4));
  return Array.from({ length: last - first + 1 }, (_, i) => {
    const year = first + i;
    return { ...query, windows: undefined, time: { ...query.time,
      start: year === first ? query.time.start : `${year}-01-01`,
      end: year === last ? query.time.end : `${year}-12-31` },
    };
  });
}

async function checkedEventSlices(part) {
  if (!part?.query || part.source !== part.query.source ||
      part.measure !== part.query.variable ||
      part.daily !== part.query.resample?.op ||
      part.daily !== part.query.reduce?.op ||
      String(part.query.reduce?.over) !== 'time' || !part.query.event)
    throw new Error(`${part?.measure ?? 'event part'} needs a per-cell daily event query`);
  const checked = [];
  for (const slice of eventSlices(part.query)) {
    const v = await validateQuery(slice);
    if (!v.ok) throw new Error(`${part.measure}: ${v.errors.join('; ')}`);
    /* validateQuery rebuilds a query, so keep the event flag the reader needs. */
    checked.push({ ...v.query, event: true, months: slice.months,
      geometry: slice.geometry, reuse: part.query.reuse });
  }
  return checked;
}

function eventProfiles(parts) {
  const profiles = {};
  for (const part of parts) {
    const profile = loadProfile(profileKey(part.query, part.measure, part.daily));
    if (!profile) return null;
    profiles[part.measure] = profile;
  }
  return profiles;
}

function eventAnswer(parts, event, profiles, metadata, map = false) {
  const result = judge(profiles, event);
  const place = typeof parts[0]?.query?.region === 'string' ? parts[0].query.region
    : typeof parts[0]?.query?.place === 'string' ? parts[0].query.place : null;
  const grids = map ? Object.fromEntries(parts.map(part => [part.measure,
    loadCellDays(profileKey(part.query, part.measure, part.daily))])) : null;
  const grid = map && parts.every(part => grids[part.measure])
    ? eventMap(grids, event) : null;
  return { ok: true, result, rule: describeEvent(event, result.snapped, place),
    snapped: result.snapped, sentence: describeJudgement(result, event, place),
    parts: metadata,
    facts: { key: profileKey(parts[0].query, parts[0].measure, parts[0].daily),
      kind: 'event', event, eventParts: parts, variable: parts[0].measure,
      bbox: parts[0].query.bbox, window: parts[0].query.time },
    ...(grid ? { grid, mapNote: eventMapNote(grid, parts) } : {}) };
}

const server = createServer(async (req, res) => {
  let settings, keys;
  try {
    settings = parseModelSettings(req.headers['x-hydroinquire-models'] ?? req.headers['x-irqsci-models']);
    keys = parseDataKeys(req.headers['x-hydroinquire-data-keys'] ?? req.headers['x-irqsci-data-keys']);
  }
  catch (e) { return json(res, 400, { error: e.message }); }
  return withModelSettings(settings, () => withDataKeys(keys, () => handleRequest(req, res)));
});

async function handleRequest(req, res) {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === '/api/upload' && req.method === 'POST') {
      const conversation = isConversationId(req.headers['x-conversation'])
        ? req.headers['x-conversation'] : newConversationId();
      let saved;
      try {
        saved = await saveUpload(req, { conversation,
          name: req.headers['x-file-name'] ?? 'upload' });
        const entry = ownedUpload(saved.id, conversation);
        const fileUrl = uploadUrl(entry);
        const result = await scan(saved.format === 'zarr-zip'
          ? readFileSync(join(saved.path, '..', entry.name)) : fileUrl);
        if (saved.format === 'grib2') await writeUploadGribIndex(saved.path, result);
        const family = familyFromScan(result, { id: saved.id, name: entry.name,
          url: fileUrl,
          format: saved.format === 'zarr-zip' ? 'zarr' : saved.format });
        if (!family.fileVariables.length || !family.coverage.bbox)
          throw new UploadError('unknown-type');
        setFamily(saved.id, family);
        return json(res, 200, { ok: true, id: saved.id, conversation, family });
      } catch (error) {
        if (saved) removeUpload(saved.id, conversation);
        const code = error instanceof UploadError ? error.code : 'unknown-type';
        const reason = code === 'too-big' ? 'The file is too large to upload.'
          : code === 'empty' ? 'Choose a file that contains data.'
          : 'This file is not a gridded GRIB2, NetCDF, GeoTIFF or zipped Zarr file I can read.';
        return json(res, 200, { ok: false, code, reason });
      }
    }

    if (url.pathname === '/api/uploads' && req.method === 'GET') {
      return json(res, 200, { uploads: uploadsOf(url.searchParams.get('conversation') ?? '')
        .map(activeUpload).map(({ id, name, bytes, family }) => ({ id, name, bytes, family })) });
    }

    const uploadApi = /^\/api\/upload\/([0-9a-f]{32})(?:\/(mapping))?$/.exec(url.pathname);
    if (uploadApi && req.method === 'DELETE' && !uploadApi[2]) {
      return json(res, 200, { ok: removeUpload(uploadApi[1], url.searchParams.get('conversation') ?? '') });
    }
    if (uploadApi && req.method === 'POST' && uploadApi[2] === 'mapping') {
      const body = await readBody(req);
      const entry = ownedUpload(uploadApi[1], body.conversation);
      if (!entry?.family) return json(res, 200, { ok: false, reason: UPLOAD_REFUSAL });
      try {
        const family = applyMapping(entry.family, body.mapping ?? {});
        setFamily(entry.id, family);
        return json(res, 200, { ok: true, family });
      } catch (error) { return json(res, 200, { ok: false, reason: error.message }); }
    }

    const uploadRead = /^\/uploads\/([0-9a-f]{32})\/(.+)$/.exec(url.pathname);
    if (uploadRead && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!isLoopback(req.socket.remoteAddress)) { res.writeHead(403); return res.end('forbidden'); }
      const entry = getUpload(uploadRead[1]);
      if (!entry) { res.writeHead(404); return res.end('not found'); }
      const name = decodeURIComponent(uploadRead[2]);
      const root = entry.format === 'zarr-zip' ? entry.path : resolve(entry.path, '..');
      const canonical = entry.format === 'zarr-zip' ? null : new URL(uploadUrl(entry)).pathname.split('/').at(-1);
      const relative = entry.format === 'zarr-zip'
        ? (name.startsWith('store/') ? name.slice(6) : null)
        : name === canonical ? entry.name
          : name === `${canonical}.idx` && entry.format === 'grib2' ? `${entry.name}.idx` : name;
      if (relative === null) { res.writeHead(403); return res.end('forbidden'); }
      const file = resolve(root, relative);
      if (!file.startsWith(root + sep) ||
          (entry.format !== 'zarr-zip' && relative !== entry.name &&
            !(entry.format === 'grib2' && relative === `${entry.name}.idx`)) ||
          relative.split('/').some(part => part === '..' || part === '.') || relative.includes('\\')) {
        res.writeHead(403); return res.end('forbidden');
      }
      let stats;
      try { stats = statSync(file); } catch { res.writeHead(404); return res.end('not found'); }
      if (!stats.isFile()) { res.writeHead(404); return res.end('not found'); }
      const size = stats.size;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range ? Math.min(size - 1, range[2] ? Number(range[2]) : size - 1) : size - 1;
      if (range && (start >= size || end < start)) {
        res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end();
      }
      res.writeHead(range ? 206 : 200, { 'accept-ranges': 'bytes',
        'content-type': MIME[extname(file)] || 'application/octet-stream',
        'content-length': range ? end - start + 1 : size,
        ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
      if (req.method === 'HEAD') return res.end();
      return createReadStream(file, { start, end }).pipe(res);
    }

    if (url.pathname === '/api/catalog') {
      return json(res, 200, { datasets: CATALOG });
    }

    if (url.pathname === '/api/describe' && req.method === 'GET') {
      return json(res, 200, describeForAgent());
    }

    if (url.pathname === '/api/models' && req.method === 'GET') {
      const serverModel = hasServerModel();
      return json(res, 200, { serverModel, fast: serverModel ? FAST_MODEL : null,
        careful: serverModel ? STRONG_MODEL : null,
        customAllowed: process.env.HYDROINQUIRE_ALLOW_CUSTOM_LLM !== '0' });
    }

    if (url.pathname === '/api/models/test' && req.method === 'POST') {
      if (process.env.HYDROINQUIRE_ALLOW_CUSTOM_LLM === '0')
        return json(res, 200, { ok: false,
          reason: 'This server does not allow custom model addresses.' });

      let body;
      try { body = await readBody(req); }
      catch { return json(res, 200, { ok: false, reason: 'Enter an address and both model names.' }); }
      const address = typeof body?.address === 'string' ? body.address.trim() : '';
      const fast = typeof body?.fast === 'string' ? body.fast.trim() : '';
      const careful = typeof body?.careful === 'string' ? body.careful.trim() : '';
      const key = typeof body?.key === 'string' ? body.key : '';
      let target;
      try { target = new URL(address); } catch { /* A plain validation message follows. */ }
      if (!target || !['http:', 'https:'].includes(target.protocol) || !fast || !careful)
        return json(res, 200, { ok: false, reason: 'Enter an HTTP address and both model names.' });

      const format = localFormat(address);
      const probe = async (model) => {
        try {
          const answer = await localText({ address, model, key,
            prompt: 'Reply with only the word OK.',
            signal: AbortSignal.timeout(30_000), deadline: Date.now() + 30_000 });
          return String(answer).trim() ? 'ok' : 'failed';
        } catch { return 'failed'; }
      };

      if (format === 'chat') {
        const modelsUrl = new URL(chatUrl(address));
        modelsUrl.pathname = modelsUrl.pathname.replace(/\/chat\/completions$/, '/models');
        let listing;
        try {
          listing = await fetch(modelsUrl, { headers: { accept: 'application/json',
            ...(key ? { authorization: `Bearer ${key}` } : {}) },
          signal: AbortSignal.timeout(10_000) });
        } catch {
          return json(res, 200, { ok: false, reason: 'Your local model could not be reached.' });
        }
        if (listing.ok) {
          let data;
          try { data = await listing.json(); } catch { /* Treat an invalid list as a failed check. */ }
          if (!Array.isArray(data?.data))
            return json(res, 200, { ok: true, format, fast: 'failed', careful: 'failed' });
          const names = new Set(data.data.map(item => item?.id).filter(name => typeof name === 'string'));
          return json(res, 200, { ok: true, format,
            fast: names.has(fast) ? 'ok' : 'missing',
            careful: names.has(careful) ? 'ok' : 'missing' });
        }
        if (listing.status !== 404 && listing.status !== 405)
          return json(res, 200, { ok: true, format, fast: 'failed', careful: 'failed' });
      }

      return json(res, 200, { ok: true, format,
        fast: await probe(fast), careful: await probe(careful) });
    }

    if (url.pathname === '/api/verify' && req.method === 'POST') {
      /* A body that is not JSON is the caller's mistake to correct, not a
         server error: it gets the same { ok: false, errors } as a bad draft. */
      let body;
      try { body = await readBody(req); }
      catch { return json(res, 200, { ok: false, errors: ['the body is not valid JSON'] }); }
      return json(res, 200, await verifyDraft(body));
    }

    if (url.pathname === '/api/data-keys/check' && req.method === 'POST') {
      const key = dataKeys()?.cds;
      return json(res, 200, { cds: key ? await checkCdsKey(key) : 'not set' });
    }

    /* ── the scientist form ───────────────────────────────────────────────
       Four endpoints, no model behind any of them. The form decides the
       query; these only report what the form needs to decide with. */

    /* What each archive is and what it holds, so step 1 is a choice made with
       the numbers in view rather than a name typed from memory. */
    if (url.pathname === '/api/sources') {
      return json(res, 200, {
        /* Families that are not templates: a question names one and it is
           planned directly, rather than discovery ranking six archives that do
           not hold the variable at all. */
        discoverableFamilies: [MODIS_FAMILY_INFO],
        /* Archives read by steps rather than by the single-query planner.
           They are tiles like any other: picking one binds a step list's
           first read to it (the person's rule, 2026-11-02). */
        stepFamilies: [GHCN_INFO, CMIP6_INFO, HADCRUT5_INFO],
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
          /* Said out loud because it decides the cost: an untiled store reads
             the whole globe for one city, however small the question. */
          tiled: f.chunking ? !!f.chunking.tiled : true,
          note: f.note,
        })),
      });
    }

    /* A source the catalog does not know. The variables come from the file
       itself -- a GRIB2 index lists them, a Zarr store names its arrays -- so
       the form can only ever offer what is really there. */
    if (url.pathname === '/api/source-probe' && req.method === 'POST') {
      const body = await readBody(req);
      const { url: src, csv } = body;
      if (!queryOwnsUploads({ url: src }, conversationFor(body)))
        return json(res, 200, { ok: false, error: UPLOAD_REFUSAL });
      if (!src || typeof src !== 'string')
        return json(res, 200, { ok: false, error: 'Give a link to a GRIB2 file or a Zarr store.' });
      if (csv === true && /^https?:\/\//.test(src)) {
        try {
          const head = await safeFetch(src, { fetchImpl: stepRouteDeps.publishedFetch, method: 'HEAD' });
          return json(res, 200, head.ok ? { ok: true, format: 'csv' } :
            { ok: false, error: `CSV link: HTTP ${head.status}` });
        } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
      }
      try {
        const probe = await openSource(src);
        const variables = probe.variables
          ?? Object.keys((await probe.store?.meta?.()) ?? {});
        return json(res, 200, {
          ok: true, format: probe.format, adapter: probe.adapter.id,
          variables: variables ?? [],
        });
      } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }

    /* Names to boxes. lib/places.mjs answers offline -- 34,144 cities and 252
       countries with measured extents -- and the geocoder is the fallback for
       anything it does not hold. The answer always says which extent it is,
       because an urban footprint and an administrative boundary differ by a
       factor of five for Paris and nobody should have to guess which arrived. */
    if (url.pathname === '/api/place' && req.method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const limit = Math.min(25, Number(url.searchParams.get('limit')) || 8);
      return json(res, 200, { suggestions: suggest(q, limit).map(withSize) });
    }

    /* A region name to a box. The one place Scientist asks a model anything,
       and the question is which countries a region contains -- never where they
       are. The coordinates come from data/places.json. Degrades to a message
       telling the person to type the countries themselves, because the lab
       service queues and a form that hangs is worse than one that asks. */
    if (url.pathname === '/api/region' && req.method === 'POST') {
      const { name } = await readBody(req);
      if (!name || !String(name).trim())
        return json(res, 200, { ok: false, error: 'name a region' });
      return json(res, 200, await regionBbox(String(name).trim()));
    }

    /* What a form-built query costs, before it runs. This is where the mode
       earns its name: ERA5 at 0.25 degrees is 457 GB and about ten hours for a
       thirty-year question about one city, and that conversation belongs here
       rather than at hour nine. planResult does the whole job already -- it
       just expects a plan() result, so the query is wrapped to look like one
       that came back with no model calls, because it did. */
    if (url.pathname === '/api/event/recut' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const errors = validateEvent(body.event);
      if (errors.length) return json(res, 400,
        { ok: false, reason: errors.join('; '), conversation });
      if (!Array.isArray(body.parts) || body.parts.length !== body.event.parts.length)
        return json(res, 400, { ok: false, reason: 'parts must match the event rule', conversation });
      if (body.parts.some((p, i) => p.measure !== body.event.parts[i].measure ||
          p.daily !== body.event.parts[i].daily))
        return json(res, 400, { ok: false, reason: 'parts must match the event rule', conversation });
      const profiles = eventProfiles(body.parts);
      if (!profiles) return json(res, 200, { ok: false, reason: 'run it first', conversation });
      const metadata = body.parts.map(p => ({ measure: p.measure, source: p.source,
        format: SOURCE_FAMILIES.find(f => f.id === p.source)?.format ?? null,
        bytesFetched: 0, bytesReused: 0, fromProfile: true }));
      const answer = eventAnswer(body.parts, body.event, profiles, metadata, body.map);
      logConversation(conversation, { type: 'recut', rule: body.event,
        result: answer.result.totals, bytesFetched: 0 });
      return json(res, 200, { ...answer, conversation });
    }

    if (url.pathname === '/api/event/cost' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      if (!queryOwnsUploads(body.parts, conversation))
        return json(res, 200, { ok: false, reason: UPLOAD_REFUSAL, conversation });
      const reuse = openReuse({ conversation, capBytes: reuseCapFrom(req.headers) });
      if (!Array.isArray(body.parts) || body.parts.length < 1 || body.parts.length > 3)
        return json(res, 400, { ok: false, reason: 'one to three event parts are required', conversation });
      const mode = profileFor(body.effort ?? 'scientist');
      const priced = [];
      try {
        for (const part of body.parts) {
          const slices = await checkedEventSlices({ ...part,
            query: { ...part.query, reuse } });
          let format = null;
          /* Seasons priced side by side; their size is what is being found. */
          const outs = await mapInOrder(slices, periodConcurrency({ periods: slices.length }),
            (query) => planResult({ ok: true, hints: null, query, notes: [],
              askedWindow: query.time, pinnedSource: query.source,
              attempts: [], review: null, disputed: false }, mode, 0));
          const estimates = [];
          for (const out of outs) {
            if (!out.ok || !out.estimate)
              throw new Error(`${part.measure}: ${out.error ?? out.discoveryError?.message ?? 'cannot cost this archive'}`);
            estimates.push(out.estimate);
            format = out.source?.format ?? format;
          }
          const estimate = {};
          for (const item of estimates) for (const [key, value] of Object.entries(item))
            if (typeof value === 'number' && Number.isFinite(value))
              estimate[key] = (estimate[key] ?? 0) + value;
          const reused = estimates.reduce((n, item) => n + (item.reused?.bytes ?? 0), 0);
          priced.push({ measure: part.measure, source: part.source,
            format, estimate, reused });
        }
      } catch (e) {
        return json(res, 200, { ok: false, reason: e.message, conversation });
      }
      const total = { bytesCompressed: priced.reduce((n, p) => n +
        (p.estimate.bytesCompressed ?? 0), 0),
        bytesReused: priced.reduce((n, p) => n + p.reused, 0) };
      logConversation(conversation, { type: 'event-cost', proposalId: body.proposal?.id ??
        body.proposal?.proposalId ?? null, parts: priced, total });
      return json(res, 200, { ok: true, parts: priced, total, conversation });
    }

    if (url.pathname === '/api/event/run' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      if (!queryOwnsUploads(body.parts, conversation))
        return json(res, 200, { ok: false, reason: UPLOAD_REFUSAL, conversation });
      if (!body.confirmed) return json(res, 200,
        { ok: false, reason: 'confirm the event read first', conversation });
      const errors = validateEvent(body.event);
      if (errors.length) return json(res, 400,
        { ok: false, reason: errors.join('; '), conversation });
      if (!Array.isArray(body.parts) || body.parts.length !== body.event.parts.length)
        return json(res, 400, { ok: false, reason: 'parts must match the event rule', conversation });
      if (body.parts.some((p, i) => p.measure !== body.event.parts[i].measure ||
          p.daily !== body.event.parts[i].daily))
        return json(res, 400, { ok: false, reason: 'parts must match the event rule', conversation });
      const reuse = openReuse({ conversation, capBytes: reuseCapFrom(req.headers) });
      const profiles = {}, metadata = [];
      /* Streamed like /api/run: a storm read is minutes of HRRR files, and
         before this the card said "Reading…" and nothing else. A part already
         profiled reads nothing, so only the others count toward the job. */
      const cached = body.parts.map((part) =>
        loadProfile(profileKey(part.query, part.measure, part.daily)));
      const progress = { done: 0, total: 0, startedAt: Date.now(),
        expected: body.parts.reduce((n, part, i) =>
          n + (cached[i] ? 0 : Number(part.expectedChunks) || 0), 0) || null };
      const streaming = body.stream === true;
      const out = streaming ? ndjson(res) : null;
      const ticker = streaming
        ? setInterval(() => out.write({ progress: progressReport(progress) }), 5000) : null;
      ticker?.unref?.();
      const finish = (b) => {
        if (ticker) clearInterval(ticker);
        return streaming ? out.end(b) : json(res, 200, b);
      };
      try {
        for (const [i, part] of body.parts.entries()) {
          const key = profileKey(part.query, part.measure, part.daily);
          let profile = cached[i];
          const meta = { measure: part.measure, source: part.source,
            format: SOURCE_FAMILIES.find(f => f.id === part.source)?.format ?? null,
            bytesFetched: 0, bytesReused: 0, fromProfile: !!profile };
          if (!profile) {
            const slices = await checkedEventSlices({ ...part,
              query: { ...part.query, reuse } });
            const days = [], seasons = [], partial = new Set();
            /* Seasons side by side, sized from the card's count for this part
               (lib/series-read.mjs); merged below in season order. */
            const lanes = periodConcurrency({ perCell: true, periods: slices.length,
              unitsPerPeriod: Number(part.expectedChunks) / slices.length });
            const read = await mapInOrder(slices, lanes, async (query) => {
              const found = await discover(query.candidates, query);
              const est = await found.adapter.costOf(found.probe, found.query);
              const gate = checkBudget(sourceShim(found), found.query, est);
              if (!gate.ok && !(gate.confirmable && body.confirmed))
                throw new Error(gate.reason);
              /* Readers already mark missing files and empty days in their
                 daily grid. A rejected budget or decode is a failed run, not a
                 weather day that could honestly be marked not judged. */
              return { query, found,
                r: await found.adapter.reduce(found.probe, { ...found.query, progress }) };
            });
            for (const { query, found, r } of read) {
              if (!r.cellDays || !r.days)
                throw new Error(`${part.measure}: the reader returned no daily cell grid`);
              meta.format = found.probe.format ?? meta.format;
              meta.bytesReused += r.stats?.bytesReused ?? 0;
              meta.bytesFetched += Math.max(0,
                (r.stats?.bytesCompressed ?? 0) - (r.stats?.bytesReused ?? 0));
              const family = SOURCE_FAMILIES.find(f => f.id === part.source);
              /* Missing files counted per day; dayCoverage decides whether the
                 hours that remain still stand for the day (lib/events.mjs). */
              const missingPerDay = new Map();
              for (const url of r.stats?.missing ?? []) {
                const date = dateOfUrl(family, url);
                if (date) missingPerDay.set(date, (missingPerDay.get(date) ?? 0) + 1);
              }
              const perDay = Math.max(1, Math.round(24 / (family?.cadenceHours ?? 24)));
              const seasonDays = [], seasonRows = [];
              for (let d = 0; d < r.days.length; d++) {
                const month = new Date(r.days[d]).getUTCMonth() + 1;
                if (query.months?.length && !query.months.includes(month)) continue;
                days.push(r.days[d]); seasonDays.push(r.days[d]);
                const date = new Date(r.days[d]).toISOString().slice(0, 10);
                const coverage = dayCoverage({ perDay, missing: missingPerDay.get(date) ?? 0,
                  daily: part.daily });
                if (coverage === 'partial') partial.add(date);
                const missing = coverage === 'missing';
                for (let c = 0; c < r.cells; c++)
                  seasonRows.push(missing ? NaN : r.cellDays[d * r.cells + c]);
              }
              seasons.push({ days: seasonDays, cells: r.cells, cellDays: Float32Array.from(seasonRows),
                shape: r.shape, lats: r.lats, lons: r.lons, mask: r.mask ?? null });
            }
            if (!seasons.length) throw new Error(`${part.measure}: no season could be read`);
            let aligned;
            try { aligned = alignSeasonGrids(seasons); }
            catch (e) { throw new Error(`${part.measure}: ${e.message}`); }
            const { cells, cellDays, shape, lats, lons, mask, edgeCellsDropped } = aligned;
            profile = buildProfile({ days, cellDays, cells, mask, partial }, part.measure);
            if (edgeCellsDropped > 0) profile.edgeCellsDropped = edgeCellsDropped;
            profile.months = part.query.months ?? null;
            saveCellDays(key, { days, cells, cellDays, shape, lats, lons, mask });
            saveProfile(key, profile);
          }
          if (profile.edgeCellsDropped > 0) meta.edgeCellsDropped = profile.edgeCellsDropped;
          profiles[part.measure] = profile;
          metadata.push(meta);
        }
      } catch (e) {
        return finish({ ok: false, reason: e.message, conversation });
      }
      let answer;
      /* Past this point the stream may be open, so a failure must leave
         through finish() rather than the outer handler's fresh headers. */
      try { answer = eventAnswer(body.parts, body.event, profiles, metadata, body.map); }
      catch (e) { return finish({ ok: false, reason: e.message, conversation }); }
      logConversation(conversation, { type: 'event-run', rule: body.event,
        parts: metadata, result: answer.result.totals,
        bytesFetched: metadata.reduce((n, p) => n + p.bytesFetched, 0) });
      return finish({ ...answer, conversation });
    }

    if (url.pathname === '/api/cost' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const reuse = openReuse({ conversation, capBytes: reuseCapFrom(req.headers) });
      const { query, effort } = body;
      const costReply = (answer) => {
        logConversation(conversation, { type: 'cost', source: answer.query?.source ?? query?.source,
          estimate: answer.estimate ?? null, proposalId: body.proposal?.id ?? null });
        const { reuse: _reuse, ...publicQuery } = answer.query ?? {};
        return json(res, 200, { ...answer,
          ...(answer.query ? { query: publicQuery } : {}), conversation });
      };
      if (!query) return costReply({ ok: false, error: 'no query to cost' });
      if (!queryOwnsUploads(query, conversation))
        return costReply({ ok: false, reason: UPLOAD_REFUSAL, error: UPLOAD_REFUSAL });
      const variant = typeof body.variant === 'string' && body.variant
        ? body.variant : null;

      const mode = profileFor(effort ?? 'scientist');
      const v = await validateQuery(queryBeforeRung(query));
      if (!v.ok)
        return costReply({ ok: false, error: v.errors.join('; '), effort: mode.name });

      /* A rung swap is arithmetic on a query already in hand: useVariant picks
         the coarser store and rewrites the candidates, and nothing about it
         needs a model. Doing it here rather than by re-planning the question is
         what makes a rung click cost seconds instead of a model round trip --
         and what makes a rung that cannot answer say so AT ONCE, rather than
         after the wait. Reported 2026-10-04: "click on the rung, wait for it to
         plan again and receive can't run". */
      const p = { ok: true, hints: null, query: v.query, notes: v.notes,
        askedWindow: v.askedWindow, pinnedSource: v.query.source,
        attempts: [], review: null, disputed: false };
      const rung = applyRung(p, variant);
      if (rung.refusal)
        return costReply({ ...rung.refusal, ok: false,
          error: rung.refusal.reason, effort: mode.name });

      /* The views the model chose at plan time ride on the posted query;
         validateQuery does not carry them, as with /api/climatology. Dropped,
         the Paris 1990-2020 question re-costed at the 1.5 degree rung drew the
         default dot plot instead of its line with a fit (2026-10-13). */
      const costed = { ...rung.query,
        ...(query.views ? { views: query.views } : {}), reuse };
      const out = await planResult({ ...p, query: costed }, mode, 0);
      return costReply({ ...out,
        /* The ladder travels with every costing, so the card can re-render it
           with the chosen rung marked as taken. */
        variants: variantsFor(v.query.source, rung.query),
        variant: rung.taken });
    }

    /* The guided route: analyse a question and cost it, without opening a
       store. Three outcomes, and only one of them spends anything -- gaps (ask
       the person), costed (show the bill), refused (say why, and what would
       fix it).

       Stateless, like the form: `filled` carries the answers from a previous
       gaps round rather than a session. */
    /* Cost then run, never cost-and-run: a continental MODIS question is
       thousands of tiles, and the price is shown before any is read. */
    if (url.pathname === '/api/modis/cost' && req.method === 'POST') {
      const { question } = await readBody(req);
      let manifest;
      try {
        const candidate = await planFamilyQuestion({ family: 'MODIS', question },
          { onItems(items) { manifest = items; } });
        const cost = await modisJobs.cost(candidate, manifest);
        return json(res, 200,
          { ok: true, state: cost.cost.allowed ? 'costed' : 'refused', ...cost });
      } catch (error) {
        return json(res, 200, { ok: false, state: 'refused', reason: redactUrls(error.message) });
      }
    }

    if (url.pathname === '/api/modis/run' && req.method === 'POST') {
      const { jobId, stream } = await readBody(req);
      /* A MODIS run is one request of ten minutes or so, and silent: the page
         could not say whether it was working. With stream:true it answers like
         /api/run does -- NDJSON, a progress line every couple of seconds, the
         existing result or refusal as the last line. Opt-in, so a caller that
         does not ask gets one JSON object exactly as before. Progress counts
         items (one tile on one date), and what is written is numbers only, so
         no signed URL can ride along. */
      const streaming = stream === true;
      const out = streaming ? ndjson(res) : null;
      const progress = { done: 0, total: 0, retrying: 0 };
      const startedAt = Date.now();
      let ticker = null;
      /* Every exit goes through here, so the timer outlives the request on none
         of them. */
      const reply = (b) => {
        if (ticker) clearInterval(ticker);
        return streaming ? out.end(b) : json(res, 200, b);
      };
      if (streaming) {
        ticker = setInterval(() => {
          const seconds = (Date.now() - startedAt) / 1000;
          out.write({ progress: {
            done: progress.done, total: progress.total, retrying: progress.retrying,
            seconds: Math.round(seconds),
            /* Only once there is enough done to mean anything, as for /api/run. */
            etaSeconds: progress.total && progress.done - (progress.startedFrom ?? 0) > 20
              ? Math.round(seconds * (progress.total - progress.done) /
                (progress.done - (progress.startedFrom ?? 0))) : null,
            unit: 'images',
          } });
        }, 2000);
        ticker.unref?.();
      }
      try {
        const result = await modisJobs.run(jobId, { progress });
        return reply({ ok: true, state: 'complete', ...result });
      } catch (error) {
        return reply({ ok: false, state: 'refused', reason: redactUrls(error.message),
          ...(error.retryable ? { retryable: true, jobId } : {}) });
      }
    }

    if (url.pathname === '/api/steps/draft' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      /* Refused before the model: an empty question would otherwise spend
         up to five strong-model rounds drafting nothing (found 2026-11-02). */
      if (!String(body.question ?? '').trim())
        return json(res, 400, { ok: false, error: 'Type a question first.', conversation });
      const result = await stepRouteDeps.draftSteps(String(body.question ?? ''));
      logConversation(conversation, { type: 'steps-draft', question: body.question,
        ok: result.ok, steps: result.steps, attempts: result.attempts });
      return json(res, 200, { ...result, conversation });
    }

    if (url.pathname === '/api/steps/revise' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      if (!queryOwnsUploads({ uploads: body.uploads, pinned: body.pinned, steps: body.steps }, conversation))
        return json(res, 200, { ok: false, state: 'refused', reason: UPLOAD_REFUSAL, conversation });
      const uploadIds = Array.isArray(body.uploads) ? body.uploads : [];
      const uploadEntries = uploadIds.map((id) => ownedUpload(id, conversation));
      if (uploadEntries.some((entry) => !entry?.family))
        return json(res, 200, { ok: false, state: 'refused', reason: UPLOAD_REFUSAL, conversation });
      /* The archives the person set still bind the first read after a change. */
      const pinned = Array.isArray(body.pinned) ? body.pinned.filter((x) => typeof x === 'string') : [];
      const result = await stepRouteDeps.reviseSteps(String(body.question ?? ''),
        body.steps ?? [], String(body.instruction ?? ''), pinned.length || uploadEntries.length
          ? { ...(pinned.length ? { pinned } : {}),
            ...(uploadEntries.length ? { uploads: uploadEntries.map((entry) => entry.family) } : {}) }
          : undefined);
      logConversation(conversation, { type: 'steps-revise', question: body.question,
        instruction: body.instruction, ok: result.ok, steps: result.steps });
      return json(res, 200, { ...result, conversation });
    }

    if (url.pathname === '/api/steps/place' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const name = String(body.name ?? '').trim();
      const km = Number(body.widenKm ?? 0);
      const around = body.aroundKm;
      let result;
      if (!name || !Number.isFinite(km) || km < 0 ||
          around !== undefined && (!(typeof around === 'number' && Number.isFinite(around) &&
            around > 0 && around <= 200) || km !== 0))
        result = { ok: false, reason: 'Give a place name and a non-negative widening distance.' };
      else {
        const found = await stepRouteDeps.geocode(name);
        const counties = new Set([found?.address?.county].filter(Boolean));
        const areas = [];
        const areaKeys = new Set();
        const addArea = (state, county) => {
          if (!state || !county) return;
          const key = `${state}\u0000${county}`;
          if (!areaKeys.has(key)) { areaKeys.add(key); areas.push({ state, county }); }
          counties.add(county);
        };
        addArea(found?.address?.state, found?.address?.county);
        if (found && around !== undefined && !found.center)
          result = { ok: false, reason: `The place ${name} has no centre point.` };
        else if (found && around !== undefined) {
          const bbox = boxAround(found.center, around);
          const [w, s, e, n] = bbox;
          /* Interior thirds cover counties on both sides of a state line. */
          for (const i of [1, 3, 5]) for (const j of [1, 3, 5]) {
            try {
              const address = await stepRouteDeps.reverseGeocode(w + (e - w) * i / 6,
                s + (n - s) * j / 6);
              addArea(address?.state, address?.county);
            } catch { /* Keep the city county when a sample cannot be resolved. */ }
          }
          result = { ok: true, bbox, geometry: null, extent: bbox,
            label: `${found.displayName ?? name}; ${around} km around its centre`, city: name,
            state: found.address?.state ?? null, country_code: found.address?.country_code ?? null,
            counties: [...counties], areas };
        } else {
          if (found?.geometry && found.address?.country_code === 'us') {
            /* Points inside the outline only. The bbox corners named Yavapai County
               for Phoenix, which the city never touches, and its reports more than
               doubled NOAA's count (live run, 2026-12-03). A 4 × 4 grid of interior
               points, at most nine lookups at the geocoder's one per second. */
            const [w, s, e, n] = found.bbox;
            const grid = [1, 3, 5, 7].flatMap((i) => [1, 3, 5, 7].map((j) =>
              [w + (e - w) * i / 8, s + (n - s) * j / 8]));
            const inside = grid.filter(([lon, lat]) => insideGeometry(found.geometry, lon, lat));
            const step = Math.max(1, Math.ceil(inside.length / 9));
            for (const [lon, lat] of inside.filter((_, i) => i % step === 0)) {
              try {
                const address = await stepRouteDeps.reverseGeocode(lon, lat);
                if (address?.county && (!address.state || address.state === found.address.state)) {
                  counties.add(address.county);
                  addArea(found.address.state, address.county);
                }
              } catch { /* A failed corner lookup does not erase the city hit's county. */ }
            }
          }
          result = found ? { ok: true, bbox: widenBbox(found.bbox, km),
            geometry: widenGeometry(found.geometry ?? null, found.bbox, km),
            extent: found.bbox, label: found.displayName ?? name,
            city: name, state: found.address?.state ?? null,
            country_code: found.address?.country_code ?? null, counties: [...counties], areas }
            : { ok: false, reason: `I could not find ${name}. Name a different place.` };
        }
      }
      logConversation(conversation, { type: 'steps-prepare', action: 'place', name, ok: result.ok });
      return json(res, 200, { ...result, conversation });
    }

    if (url.pathname === '/api/steps/points' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const step = body.step ?? {};
      if (step.kind !== 'points' || !body.place?.ok || !Array.isArray(body.place.bbox))
        return json(res, 200, { ok: false, reason: 'Resolve the points area first.', conversation });
      const { stations, found } = await selectedStations(step, body.place);
      return json(res, 200, { ok: true, points: stations, found, conversation });
    }

    if (url.pathname === '/api/steps/stations' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const step = body.step ?? {};
      const pointStep = body.steps?.find((s) => s.id === step.of);
      if (step.kind !== 'station-fetch' || pointStep?.kind !== 'points' || !Array.isArray(body.points?.points))
        return json(res, 200, { ok: false, reason: 'The station list is missing.', conversation });
      const out = body.stream === true ? ndjson(res) : null;
      const stations = body.points.points;
      const kept = [], skipped = [];
      let next = 0, done = 0;
      await Promise.all(Array.from({ length: Math.min(8, stations.length) }, async () => {
        while (next < stations.length) {
          const station = stations[next++];
          try {
            const read = await readStation(station.id,
              { fetchImpl: stepRouteDeps.ghcnFetch, years: pointStep.years });
            const climate = step.per === 'year'
              ? stationSeasonSeries(read.daily, pointStep.years, { months: step.months })
              : stationClimatology(read.daily, pointStep.years,
                { minYears: pointStep.minYears ?? 0.8 });
            const ok = step.per === 'year'
              ? climate.completeYears >= (pointStep.minYears ?? 0.8) *
                (pointStep.years[1] - pointStep.years[0] + 1) : climate.ok;
            if (ok) kept.push({ station, value: climate.value, series: climate.series });
            else skipped.push(station.id);
          } catch { skipped.push(station.id); }
          done++;
          out?.write({ progress: { done, total: stations.length, unit: 'stations' } });
        }
      }));
      const usable = kept.map((item) => item.station);
      const enough = stationsCanAnswer(stationConsumer(body.steps, pointStep.id), usable,
        { years: pointStep.years, minYears: pointStep.minYears ?? 0.8 });
      let response;
      if (!enough.ok) response = { ...stationFallback(body, pointStep,
        body.points.found ?? stations.length, enough.reason),
        skipped: skipped.length };
      else {
        const byId = new Map(kept.map((item) => [item.station.id, item]));
        const ordered = stations.flatMap((station) => byId.has(station.id) ? [byId.get(station.id)] : []);
        const yearly = step.per === 'year' ? { series: ordered[0].series.map((period, i) => {
          const values = ordered.map((item) => item.series[i].value).filter(Number.isFinite);
          return { ...period, value: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
            n: values.length };
        }), perStation: ordered.map((item) => ({ id: item.station.id, series: item.series })) } : null;
        response = { ok: true, result: step.per === 'year' ? {
          ...yearly, units: 'degC', stations: ordered.map((item) => item.station),
          found: stations.length, skipped: skipped.length } : {
          values: ordered.map((item) => item.value), lats: ordered.map((item) => item.station.lat),
          lons: ordered.map((item) => item.station.lon), ids: ordered.map((item) => item.station.id),
          units: 'degC', stations: ordered.map((item) => item.station),
          found: stations.length, skipped: skipped.length }, conversation };
      }
      return out ? out.end({ ...response, conversation }) : json(res, 200, { ...response, conversation });
    }

    if (url.pathname === '/api/steps/models' && req.method === 'POST') {
      const body = await readBody(req), conversation = conversationFor(body);
      const step = body.step ?? {};
      if (step.kind !== 'model-runs') return json(res, 200, { ok: false, reason: 'A CMIP6 model step is required.', conversation });
      const out = body.stream === true ? ndjson(res) : null;
      try {
        const { entries } = await selectedModels(step, body.choice);
        out?.write({ progress: { done: 0, total: entries.length, unit: 'models' } });
        const result = await stepRouteDeps.cmipReadRuns(entries, { years: step.years,
          baseline: body.baseline ?? [1850, 1900], fetchImpl: stepRouteDeps.cmipFetch,
          onProgress: (progress) => out?.write({ progress }) });
        const response = { ok: true, result, conversation };
        return out ? out.end(response) : json(res, 200, response);
      } catch (e) {
        const response = { ok: false, reason: e.message, conversation };
        return out ? out.end(response) : json(res, 200, response);
      }
    }

    if (url.pathname === '/api/steps/observations' && req.method === 'POST') {
      const body = await readBody(req), conversation = conversationFor(body);
      const step = body.step ?? {};
      if (step.kind !== 'observations') return json(res, 200, { ok: false, reason: 'An observation step is required.', conversation });
      const out = body.stream === true ? ndjson(res) : null;
      try {
        out?.write({ progress: { done: 0, total: 1, unit: 'files' } });
        const result = await readPublished(step.source ?? step.dataset, { fetchImpl: stepRouteDeps.publishedFetch });
        out?.write({ progress: { done: 1, total: 1, unit: 'files' } });
        const response = { ok: true, result, conversation };
        return out ? out.end(response) : json(res, 200, response);
      } catch (e) {
        const response = { ok: false, reason: e.message, conversation };
        return out ? out.end(response) : json(res, 200, response);
      }
    }

    if (url.pathname === '/api/steps/reports' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const step = body.step ?? {}, event = body.event ?? {}, place = body.place ?? {};
      if (step.kind !== 'reports' || event.kind !== 'event' || step.of !== event.id ||
          !place.ok || !place.state || place.country_code !== 'us')
        return json(res, 200, { ok: false, reason: 'Resolve a US event and place first.', conversation });
      const types = step.types ?? defaultTypes(event.parts.map((part) => part.measure));
      if (!Array.isArray(types) || types.some((type) => !NOAA_TYPES.includes(type)))
        return json(res, 200, { ok: false, reason: 'Choose NOAA report types from the fixed menu.', conversation });
      try {
        const years = Array.from({ length: event.years[1] - event.years[0] + 1 }, (_, i) => event.years[0] + i);
        const files = await stormFiles(years);
        const reports = [], zonesUsed = new Set(), countiesUsed = new Set(), countyAreasUsed = new Map();
        for (const file of files) {
          const path = join(stormCache(), file.name);
          if (!existsSync(path)) {
            /* One retry: NCEI dropped one of three downloads in the live Phoenix
               run (2026-12-03), and the same file came at once when asked again. */
            let bytes = null, failure = null;
            for (let attempt = 0; attempt < 2 && !bytes; attempt++) {
              try {
                const response = await stepRouteDeps.stormFetch(STORM_BASE + file.name);
                if (!response.ok) failure = `HTTP ${response.status}`;
                else bytes = Buffer.from(await response.arrayBuffer());
              } catch (error) { failure = error.message; }
            }
            if (!bytes) throw new Error(`The NOAA ${file.year} file could not be downloaded (${failure}). Try again.`);
            writeFileSync(path, bytes);
          }
          const selected = selectReports(parseCsv(gunzipSync(readFileSync(path)).toString('utf8')),
            { areas: place.areas, state: place.state, counties: place.counties ?? [], city: place.city ?? place.label,
              bbox: place.bbox, years, months: event.months, types });
          reports.push(...selected.reports);
          for (const zone of selected.zonesUsed) zonesUsed.add(zone);
          for (const county of selected.countiesUsed) countiesUsed.add(county);
          for (const area of selected.countyAreasUsed)
            countyAreasUsed.set(`${area.state}\u0000${area.county}`, area);
        }
        const perYear = Object.fromEntries(years.map((year) => [year,
          new Set(reports.filter((report) => report.date.startsWith(String(year)))
            .map((report) => report.date)).size]));
        return json(res, 200, { ok: true, result: { reports,
          zonesUsed: [...zonesUsed].sort(), countiesUsed: [...countiesUsed].sort(),
          countyAreasUsed: [...countyAreasUsed.values()].sort((a, b) =>
            a.state.localeCompare(b.state) || a.county.localeCompare(b.county)),
          perYear, types, files }, conversation });
      } catch (error) { return json(res, 200, { ok: false, reason: error.message, conversation }); }
    }

    if (url.pathname === '/api/steps/prepare' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const step = body.step ?? {};
      const fail = (reason) => {
        logConversation(conversation, { type: 'steps-prepare', step: step.id, ok: false, reason });
        return json(res, 200, { ok: false, state: 'refused', reason, conversation });
      };
      if (!queryOwnsUploads({ uploads: body.uploads, step, steps: body.steps }, conversation))
        return fail(UPLOAD_REFUSAL);
      const uploadIds = Array.isArray(body.uploads) ? body.uploads : [];
      const uploadEntries = uploadIds.map((id) => ownedUpload(id, conversation));
      if (uploadEntries.some((entry) => !entry?.family)) return fail(UPLOAD_REFUSAL);
      if (step.kind === 'event') {
        if (step.source !== undefined || !Array.isArray(step.years) || step.years.length !== 2 ||
            !step.years.every(Number.isInteger) || step.years[0] > step.years[1] ||
            !Array.isArray(step.months) || !step.months.length ||
            !step.months.every((month) => Number.isInteger(month) && month >= 1 && month <= 12) ||
            new Set(step.months).size !== step.months.length)
          return fail(`${step.id}: invalid event years, months or source.`);
        const event = { parts: step.parts, where: step.where, unit: 'day',
          ...(step.minDays === undefined ? {} : { minDays: step.minDays }) };
        const errors = validateEvent(event);
        if (errors.length) return fail(`${step.id}: ${errors.join('; ')}`);
        if (!body.place?.ok || !Array.isArray(body.place.bbox)) return fail(`${step.id}: resolve its place first.`);
        const months = [...step.months].sort((a, b) => a - b);
        const time = { start: `${step.years[0]}-${String(months[0]).padStart(2, '0')}-01`,
          end: new Date(Date.UTC(step.years[1], months.at(-1), 0)).toISOString().slice(0, 10) };
        const expanded = expandCadence(time, 'year', { months });
        if (expanded.error) return fail(`${step.id}: ${expanded.error}`);
        const base = { bbox: body.place.bbox, geometry: body.place.geometry ?? null,
          time, months, windows: expanded.windows };
        const built = eventParts(event, base, { pinned: Array.isArray(body.pinned) ? body.pinned : [], readSources: [] });
        if (!built.ok) return fail(`${step.id}: ${built.reason}`);
        const proposal = { kind: 'event', outcome: 'proposed', stepId: step.id, event, parts: built.parts,
          rule: describeEvent(event), why: 'Count the daily measurements in each season.',
          suggestion: { needs: 'Daily measurements for this place and season.', rule: describeEvent(event),
            fetch: built.parts.map((part) => {
              const family = SOURCE_FAMILIES.find((item) => item.id === part.source);
              return { measure: part.measure, source: part.source, title: family?.title ?? part.source,
                format: family?.format ?? null, reason: built.reasons[part.measure],
                alternatives: alternativesFor(part.query, part.measure, part.source) };
            }) } };
        return json(res, 200, { ok: true, state: 'proposal', proposal, conversation });
      }
      if (step.kind === 'reports') {
        const event = body.event;
        if (event?.kind !== 'event' || step.of !== event.id) return fail(`${step.id}: a prior event step is required.`);
        if (body.place?.country_code !== 'us') return fail(`${step.id}: NOAA Storm Events reports need a US place.`);
        try {
          const years = Array.from({ length: event.years[1] - event.years[0] + 1 }, (_, i) => event.years[0] + i);
          const files = await stormFiles(years);
          return json(res, 200, { ok: true, state: 'costed', output: 'reports', files,
            estimate: await stormEstimate(files), conversation });
        } catch (error) { return fail(`${step.id}: ${error.message}`); }
      }
      if (step.kind === 'model-runs') {
        try {
          const { entries, catalogBytes } = await selectedModels(step, body.choice);
          const readable = entries.filter((entry) => !cmipUnreadable.has(entry.model));
          const cost = await cmipRunCost(readable, { fetchImpl: stepRouteDeps.cmipFetch });
          return json(res, 200, { ok: true, state: 'costed', output: 'runs',
            models: entries.map((entry) => entry.model), members: entries.map((entry) => ({ model: entry.model, member: entry.member })),
            excluded: entries.filter((entry) => cmipUnreadable.has(entry.model)).map((entry) =>
              ({ model: entry.model, reason: cmipUnreadable.get(entry.model) })),
            estimate: { chunksTouched: cost.perModel.reduce((sum, entry) => sum + entry.chunks, 0),
              bytesCompressed: cost.bytes + catalogBytes, bytesDecoded: null,
              seconds: readSeconds(cost.bytes + catalogBytes) }, conversation });
        } catch (e) { return fail(`${step.id}: ${e.message}`); }
      }
      if (step.kind === 'observations') {
        try {
          const source = step.source ?? HADCRUT5.url;
          /* Sized by reading it, not by HEAD. A published series is a few KB,
             and the Met Office answered HEAD for HadCRUT5 with no
             Content-Length one time and "20" another (2026-11-02), which put
             "0 KB" on the card. The read is the truth and costs less than the
             round trip to doubt it. */
          const response = await safeFetch(source, { fetchImpl: stepRouteDeps.publishedFetch });
          const bytes = response.ok ? (await response.arrayBuffer()).byteLength : 0;
          if (!response.ok || bytes <= 0) throw new Error('Could not read the observation CSV.');
          return json(res, 200, { ok: true, state: 'costed', output: 'series',
            estimate: { chunksTouched: 1, bytesCompressed: bytes, bytesDecoded: bytes,
              seconds: readSeconds(bytes) }, conversation });
        } catch (e) { return fail(`${step.id}: ${e.message}`); }
      }
      if (step.kind === 'points') {
        if (!body.place?.ok || !Array.isArray(body.place.bbox)) return fail(`${step.id}: resolve its place first.`);
        const { index, stations, found } = await selectedStations(step, body.place);
        const enough = stationsCanAnswer(stationConsumer(body.steps, step.id), stations,
          { years: step.years, minYears: step.minYears ?? 0.8 });
        if (!enough.ok) return json(res, 200,
          { ...stationFallback(body, step, found, enough.reason), conversation });
        return json(res, 200, { ok: true, state: 'costed', output: 'points',
          estimate: { chunksTouched: index.filesFetched, bytesCompressed: index.bytesFetched,
            bytesDecoded: index.bytesFetched }, stationCount: stations.length, conversation });
      }
      if (step.kind === 'station-fetch') {
        const stations = body.points?.points;
        if (!Array.isArray(stations)) return fail(`${step.id}: the station list is missing.`);
        const cost = await stationCost(stations.map((s) => s.id), { fetchImpl: stepRouteDeps.ghcnFetch });
        if (cost.missing.length) return fail(`${step.id}: could not size ${cost.missing.length} station ` +
          `file${cost.missing.length === 1 ? '' : 's'}; try this step again.`);
        return json(res, 200, { ok: true, state: 'costed', output: 'map',
          estimate: { chunksTouched: cost.files, bytesCompressed: cost.bytes,
            bytesDecoded: cost.bytes, seconds: readSeconds(cost.bytes) },
          stationCount: stations.length, missing: cost.missing, conversation });
      }
      if (step.kind === 'elevation' && body.stationInput) return json(res, 200,
        { ok: true, state: 'metadata', conversation });
      if (!['fetch', 'elevation'].includes(step.kind)) return fail(`${step.id ?? 'This step'} does not fetch data.`);
      let p, uploadEntry = null;
      if (step.kind === 'fetch') {
        if (step.area !== 'globe' && (!body.place?.ok || !Array.isArray(body.place.bbox)))
          return fail(`${step.id}: resolve its place before preparing the read.`);
        const bbox = step.area === 'globe' ? [-180, -90, 180, 90] : body.place.bbox;
        const pinned = typeof step.source === 'string' && step.source.trim() ? step.source.trim() : null;
        const family = pinned && SOURCE_FAMILIES.some((f) => f.id === pinned);
        uploadEntry = pinned?.startsWith('upload-') ? ownedUpload(pinned.slice(7), conversation) : null;
        if (pinned?.startsWith('upload-') && !uploadEntry?.family) return fail(UPLOAD_REFUSAL);
        /* One strong-model request, like the step draft (STEP_DRAFT_ROUNDS). */
        p = await stepRouteDeps.plan(step.ask, { effort: 'extra-hard', bbox, rounds: 1,
          ...(family ? { families: [pinned], source: pinned } :
            uploadEntry ? { extraFamilies: [uploadEntry.family], families: [pinned], source: pinned }
              : pinned ? { source: pinned } : {}) });
        if (!p.ok) return fail(`${step.id}: ${p.error ?? 'I could not plan this read.'}`);
        if (uploadEntry && p.query?.source !== pinned)
          return fail(`${step.id}: the file read was planned from another source. Try the file read again.`);
        if (uploadEntry) p.query = { ...p.query, source: pinned,
          families: [pinned], extraFamilies: [uploadEntry.family] };
        /* The area is the place step's, not the planner's own reading of the
           sub-question: name it and say where it came from, and drop the
           planner's now-false "proposed by the model" note (2026-11-03). */
        const placeStep = body.steps?.find((s) => s.id === step.area);
        p.query = { ...p.query, bbox,
          ...(step.area === 'globe' ? { region: 'the whole globe' } : {
            geometry: body.place.geometry, bboxSource: 'step-place',
            region: `${body.place.label ?? placeStep?.name ?? 'the place'}${
              placeStep?.widenKm ? `, widened by ${placeStep.widenKm} km` : ''}` }) };
        p.bboxSource = p.query.bboxSource;
        /* Priced and run under the scientist profile, which does not switch
           archives, a yearly read past one archive's end lost its last years
           (Phoenix summers: AORC stops in 2023). Naming the archives the
           Extra Hard series would read makes the series switch the same way
           (seriesArchives); a pinned source is left to its pin. */
        if (!pinned && !p.query.families) {
          const switching = planSeries(p.query, profileFor('extra-hard'));
          const ids = [...new Set((switching?.segments ?? []).map((s) => s.family).filter(Boolean))];
          if (ids.length > 1) p.query = { ...p.query, families: ids };
        }
        p.notes = (p.notes ?? []).filter((n) => !/proposed by the model|outline for the place, not a hand-drawn/i.test(n));
      } else {
        const parent = step.ofQuery;
        if (!parent) return fail(`${step.id}: the earlier map query is missing.`);
        if (parent.source !== 'era5' && parent.variant?.of !== 'era5')
          return fail(`${step.id}: elevation needs ERA5 in phase 1.`);
        const start = parent.time?.start?.slice(0, 10);
        if (!start) return fail(`${step.id}: the earlier map has no time window.`);
        const begin = `${start}T00:00:00Z`;
        const end = new Date(Date.parse(begin) + 3600_000).toISOString();
        const candidate = { ...queryBeforeRung(parent), source: 'era5',
          variable: 'Z',
          time: { start: begin, end }, windows: undefined,
          reduce: { op: 'mean', over: ['time'] } };
        const valid = await stepRouteDeps.validateQuery(candidate);
        if (!valid.ok) return fail(`${step.id}: elevation needs ERA5 in phase 1: ${valid.errors.join('; ')}`);
        p = { ...valid, ok: true, attempts: [],
          notes: valid.notes ?? [], askedWindow: valid.askedWindow ?? valid.query.time,
          pinnedSource: 'era5', query: { ...valid.query,
            bbox: parent.bbox, geometry: parent.geometry } };
      }
      const output = outputOf(step, p.query);
      const mismatch = stepOutputError(step, output, body.steps);
      if (mismatch) return fail(mismatch);
      const planned = p.query;
      const rung = applyRung(p, step.kind === 'elevation' ? null : body.variant ?? null);
      if (rung.refusal) return fail(`${step.id}: ${rung.refusal.reason}`);
      p.query = rung.query;
      let taken = rung.taken;
      let result = await stepRouteDeps.planResult(p, profileFor('scientist'), 0);
      if (!result.ok) return fail(`${step.id}: ${result.error ?? 'I could not cost this read.'}`);
      if (!result.estimate) return fail(`${step.id}: ${result.discoveryError?.message ??
        'I could not cost this read. Try another source or a link.'}`);
      /* A rung the person chose is never swapped. */
      if (step.kind === 'fetch' && !uploadEntry && !body.variant && !taken) {
        ({ p, result, taken } = await startOnGridThatFits(
          p, planned, result, stepRouteDeps.planResult));
      }
      const response = { ...result, ok: true, state: 'costed', output,
        /* From the query as planned: after a rung, p.query.source is that
           rung's store URL, which has no rungs of its own, so the card lost
           every button including the way back (2026-11-03). */
        variants: step.kind === 'elevation' ? [] : variantsFor(planned.source, planned),
        variant: taken };
      logConversation(conversation, { type: 'steps-prepare', step: step.id, ok: true,
        query: p.query, estimate: result.estimate });
      return json(res, 200, { ...response, conversation });
    }

    if (url.pathname === '/api/steps/compute' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      if (!queryOwnsUploads({ step: body.step, inputs: body.inputs }, conversation) ||
          Array.isArray(body.uploads) && body.uploads.some((id) => !ownedUpload(id, conversation)))
        return json(res, 200, { ok: false, reason: UPLOAD_REFUSAL, conversation });
      let response;
      try { response = { ok: true, result: computeStep(body.step, body.inputs ?? {}) }; }
      catch (e) { response = { ok: false, reason: e.message }; }
      logConversation(conversation, { type: 'steps-compute', step: body.step?.id,
        ok: response.ok, reason: response.reason ?? null });
      return json(res, 200, { ...response, conversation });
    }

    if (url.pathname === '/api/prepare' && req.method === 'POST') {
      const body = await readBody(req);
      const { question, families: selectedFamilies, filled, family } = body;
      const conversation = conversationFor(body);
      const uploadIds = Array.isArray(body.uploads) ? body.uploads : [];
      const uploadEntries = uploadIds.map((id) => ownedUpload(id, conversation));
      if (uploadEntries.some((entry) => !entry?.family))
        return json(res, 200, { ok: false, state: 'refused', reason: UPLOAD_REFUSAL });
      if (!queryOwnsUploads({ source: body.source, families: selectedFamilies,
        customFamilies: body.customFamilies }, conversation))
        return json(res, 200, { ok: false, state: 'refused', reason: UPLOAD_REFUSAL });
      const families = uploadEntries.length
        ? [...(Array.isArray(selectedFamilies) ? selectedFamilies : []),
          ...uploadEntries.map((entry) => entry.family.id)] : selectedFamilies;
      const uploadOnly = uploadEntries.length > 0 &&
        (!Array.isArray(selectedFamilies) || selectedFamilies.length === 0);
      const undatedUpload = uploadEntries.length > 0 &&
        uploadEntries.every((entry) => entry.family.coverage.start === null);

      /* Searching for a source we do not hold. Opt-in, because it costs two
         model calls and several probes, and a question the six families can
         answer should not pay that. Nothing is read: the candidates are probed
         and listed, and the person picks one. */
      if (body.search === true) {
        const asked = String(question ?? '').trim();
        /* An area and a window nobody supplied are read from the question; one
           that cannot be is a sentence to act on, not the search's validation. */
        const derived = await deriveSearchHints(asked, { bbox: body.bbox ?? null, time: body.time ?? null });
        if (derived.refusal)
          return json(res, 200, { ok: false, state: 'refused', reason: derived.refusal });
        const hints = { bbox: derived.bbox, time: derived.time,
          variable: body.variable ?? null };
        /* Caught here rather than left to the outer handler. That one answers
           500 with { error }, and every refusal on this route carries
           { reason } -- lib/followup.mjs records what reading the wrong one
           cost: every gated query reported "unknown error". An unexpected
           failure here should still say what happened. */
        try {
          const found = await searchForSources(asked, hints);
          if (found.candidates.length === 0) {
            return json(res, 200, { ok: false, state: 'refused',
              reason: found.reason, tried: found.tried });
          }
          const probed = await probeCandidates(found.candidates,
            { bbox: hints.bbox, time: hints.time });
          return json(res, 200, { ok: true, state: 'sources-found', question: asked,
            tried: found.tried, sourceOverview: overviewFor(probed) });
        } catch (e) {
          return json(res, 200, { ok: false, state: 'refused',
            reason: `the search did not finish: ${e.message}` });
        }
      }

      /* A named family is planned directly. The person has already said which
         archive, so there is no source to choose and nothing to rank -- the
         question only needs resolving against that family's own grid. */
      if (family !== undefined) {
        const asked = String(question ?? '').trim();
        try {
          const candidate = await planFamilyQuestion({ family, question: asked });
          return json(res, 200, {
            ok: true, state: 'family-ready', question: asked, ...candidate,
            limitations: [
              'MOD11A2 is an 8-day composite; seasonal values that cross a composite boundary are estimates.',
              'The pixel-read cost and full contiguous-US land mask are checked before execution.',
            ],
          });
        } catch (e) {
          return json(res, 200, { ok: false, state: 'refused',
            unavailable: !!e.unavailable, reason: e.message });
        }
      }
      /* A source the person supplied instead of picking from the catalog. It is
         a URL, not a family id, so it carries no coverage to rank or tile with
         -- verify() pins it and discovery probes it alone. Accepted here so the
         guided route is not limited to the six archives this project happens to
         know: somebody who knows their archive should not have to pretend it is
         one of ours. */
      const source = typeof body.source === 'string' && body.source.trim()
        ? body.source.trim() : null;

      /* Archives the asker described: a template, a coverage window, the
         variables it holds. Validated here and refused with every fault named,
         because a declaration that cannot work should fail at the form rather
         than as an empty read three layers down. They are never trusted as
         true -- only as well-formed. */
      const declared = Array.isArray(body.customFamilies) ? body.customFamilies : [];
      if (declared.some((family) => family?.upload || family?.singleFile ||
          (typeof family?.id === 'string' && family.id.startsWith('upload-')) ||
          (typeof family?.url === 'string' && uploadIdsIn(family.url).size)))
        return json(res, 200, { ok: false, state: 'refused', reason: UPLOAD_REFUSAL });
      const extraFamilies = [...declared, ...uploadEntries.map((entry) => entry.family)];
      for (const d of declared) {
        const bad = validateFamily(d);
        if (bad.length)
          return json(res, 200, {
            ok: false, state: 'refused',
            reason: `That archive description cannot be used: ${bad[0]}`,
            suggestion: bad.length > 1
              ? `Also: ${bad.slice(1).join('; ')}.`
              : 'Correct it and try again.',
          });
      }
      /* A rung id is a short string. Anything else is a caller mistake, not a
         rung that cannot answer -- saying '"[object Object]" cannot answer this
         question' sent somebody looking for a data problem that did not exist. */
      const variant = typeof body.variant === 'string' && body.variant ? body.variant : null;

      if (!question || !String(question).trim())
        return json(res, 200, {
          ok: false, state: 'refused',
          reason: 'Type a question first.',
          suggestion: 'Include a place and a time, for example ' +
            '"daily maximum temperature in Paris, 1991-2020".',
        });

      /* One or the other, never neither: this route's whole saving is that
         discovery probes what you named rather than all six. A supplied URL
         names it just as well as a family id does. */
      if ((!Array.isArray(families) || families.length === 0) && !source && !extraFamilies.length)
        return json(res, 200, {
          ok: false, state: 'refused',
          reason: 'Choose at least one source family, describe your own archive, ' +
          'or give a link to a single store.',
          suggestion: 'The point of this route is that you name the archive, ' +
            'so discovery probes only what you picked.',
        });

      const asked = String(question).trim();

      /* A question with several parts becomes a step list here, before the gap
         checks: a step list asks for its own place and years per step, and the
         CMIP6 question names no place at all. The archives the person set bind
         the first read (their rule). */
      const stepped = await stepsFor(asked, { conversation,
        uploads: uploadEntries.map((entry) => entry.family),
        pinned: [...(Array.isArray(families) ? families : []), ...(source ? [source] : [])] });
      if (stepped?.reply) return json(res, 200, stepped.reply);
      const stepNote = stepped?.note ?? null;

      /* The cheap questions first, before a single model round is spent. A
         question with no years is missing them whatever the model would have
         said, and making someone wait out two rounds of a queueing lab service
         to be told "name the years" spends the budget this route exists to
         protect. Only the detectors that read preParse and the catalog can run
         here -- variable and statistic need the draft. */
      const early = findGaps(
        { question: asked, hints: preParse(asked), families, place: filled?.place ?? null },
        { only: DETERMINISTIC }).filter((gap) => !undatedUpload || gap.slot !== 'window');
      if (early.length)
        return json(res, 200, { ok: true, state: 'gaps', gaps: early, question: asked });

      const mode = profileFor('scientist-guided');
      /* `source` wins where it is given: verify() validates it exactly as it
         validates a family id, so a link that cannot answer is refused rather
         than quietly swapped for an archive that can. */
      /* "Plan quickly" reviews with the small model (lib/critic.mjs). */
      const p = await plan(asked, { effort: mode.name, families, source,
        extraFamilies, uploadOnly, criticModel: reviewModelFor(body.review, mode.name) });

      /* Post-model gaps are asked ONLY when the plan succeeded. A failed plan
         has no winning draft, so every detector would fire off an empty one
         and blame everything at once -- "wind speed over Iowa" came back
         claiming the place could not be worked out, which is both wrong and
         reads as a bug. The planner's own error is specific and already
         written for a person, so a failure goes to `refused` and says that
         instead of guessing. */
      if (p.ok) {
        const place = filled?.place
          ?? (p.query?.bbox
            ? { bbox: p.query.bbox, extent: p.query.bboxSource ?? null }
            : null);
        const gaps = findGaps({
          question: asked, hints: p.hints ?? {}, draft: p.draft ?? {}, families, place,
        }).filter((gap) => !undatedUpload || gap.slot !== 'window');
        if (gaps.length)
          return json(res, 200, { ok: true, state: 'gaps', gaps, question: asked });
        /* How to show it, asked separately once the plan is final -- never in
           the planner's own prompt, which it would distract (lib/views.mjs). */
        if (p.query) p.query.views = await askViews(asked, p.query);
      }

      /* On a failure there is no winning draft, but every round's draft was
         recorded (planner.mjs:1076). The last one is the best reading of the
         question available, and it is what makes the suggestion below possible
         at all -- without it the "which family would have covered it" line
         could never fire on the one path that needs it. */
      const draft = p.draft ?? p.attempts?.[p.attempts.length - 1] ?? {};
      if (!p.ok && p.timedOut) {
        /* The model was still working when we stopped waiting. Say that, and
           say what would fix it, rather than sending somebody to check a
           service that is answering perfectly well. */
        const waited = Math.round((p.waitedMs ?? 0) / 1000);
        return json(res, 200, {
          ok: false, state: 'refused', unavailable: true, question: asked,
          reason: `The model is still working; I stopped waiting after ${waited}s.`,
          suggestion: 'Nothing is wrong with your question or with the service ' +
            '-- this model thinks for a long time before answering, and the ' +
            'budget ran out first. Press Prepare data again to pick up where ' +
            'it got to, or raise the budget with ' +
            'HYDROINQUIRE_INFER_TIMEOUT_MS=300000.',
          /* Its own field, never inside a sentence. Ending the prose with
             "The job was <id>." meant copying the id took the full stop with
             it, and the lookup answered `invalid character: found '.' at 37`
             -- so the one piece of evidence that would have shown the model
             was fine could not be checked. An identifier is data; it does not
             get punctuation. */
          jobId: p.jobId ?? null,
        });
      }

      if (!p.ok && p.unavailable) {
        /* An outage is not the person's fault and must not be dressed up as
           one. Telling somebody to rewrite a perfectly good question because
           a lab GPU is down wastes their time and teaches them to distrust
           the question box. The question is kept so Prepare can be pressed
           again unchanged once the service is back. */
        return json(res, 200, {
          ok: false, state: 'refused', unavailable: true, question: asked,
          reason: 'The model service did not answer.',
          suggestion: 'This is not a problem with your question -- nothing was ' +
            'wrong with it and nothing was read. The model service is ' +
            'not responding. Press Prepare data again when it is back.',
        });
      }

      if (!p.ok) {
        if (p.outcome === 'too-few-cells')
          return json(res, 200, { ok: false, state: 'refused',
            outcome: p.outcome, cells: p.cells, offer: p.offer,
            reason: p.reason, error: p.reason });
        /* A refusal names which family WOULD have covered it. sourceOverview is
           catalog arithmetic and costs nothing, so "nothing you picked reaches
           2024, but HRRR does" is free, and is the difference between a dead
           end and a next step. */
        let suggestion = 'Rewrite the question naming the place, the years and ' +
          'the measurement, or go back and pick a different family.';
        if (draft.bbox && draft.variable) {
          const overview = sourceOverview({
            bbox: draft.bbox, variable: draft.variable, time: p.query?.time ?? null,
          });
          /* Only when the picked families genuinely CANNOT answer. Without this
             the line fired on every failure: a query rejected for asking 11,000
             periods was answered with "Nothing you picked can answer this,
             NOAA GFS could", which is false -- ERA5 covers Paris 1991-2020
             exactly, and the person was sent to change the one thing that was
             already right. */
          const pickedFit = overview.filter((f) => families.includes(f.id) && f.eligible);
          const could = overview.filter((f) => f.eligible && !families.includes(f.id));
          if (pickedFit.length === 0 && could.length) {
            /* Two names and a count, not five joined by "or". sourceOverview
               returns catalog order, which is finest-resolution first, so the
               two named are the two worth adding. */
            const top = could.slice(0, 2).map((f) => f.title).join(' or ');
            const rest = could.length > 2 ? ` (and ${could.length - 2} more)` : '';
            suggestion = `${uploadOnly ? '' : 'Nothing you picked can answer this. '}${top}${rest} ` +
              `could -- go back and add one.`;
          }
        }
        return json(res, 200, {
          ok: false, state: 'refused',
          reason: p.error ?? 'I could not build a query from that question.',
          suggestion,
        });
      }

      /* A fallback rung was chosen: re-cost against the coarser store rather
         than the finest one. useVariant refuses a rung that cannot answer, so
         a query that would have run and been wrong never gets built. */
      const rung = applyRung(p, variant);
      if (rung.refusal) return json(res, 200, rung.refusal);
      const query = rung.query;
      const takenVariant = rung.taken;

      const out = await planResult({ ...p, query }, mode, 0);
      if (stepNote) out.notes = [stepNote, ...(out.notes ?? [])];
      return json(res, 200, {
        ...out, ok: true, state: 'costed',
        describe: describeStages(query?.stages ?? []),
        /* The rungs available for THIS query, so the card can offer them. */
        variants: variantsFor(p.query.source, query),
        variant: takenVariant,
      });
    }

    /* Two or three sentences over the FINISHED result.
       It reads the computed series and never reopens a store, so it costs
       nothing in bytes. It fails soft on purpose: the chart is the answer and
       the narration is a courtesy, so a lab service that queues must not cost
       the person their result.
       The fast model, deliberately -- describing numbers already computed is
       not a reasoning task, and the strong model's queue is the slow one. */
    if (url.pathname === '/api/narrate' && req.method === 'POST') {
      const { question, query, climatology, series, units } = await readBody(req);
      const vals = climatology?.values;
      if (!Array.isArray(vals) || vals.length === 0)
        return json(res, 200, { ok: false, reason: 'nothing to describe' });

      const finite = vals.filter((v) => Number.isFinite(v));
      if (finite.length === 0)
        return json(res, 200, { ok: false, reason: 'every value is a hole' });

      const lo = Math.min(...finite), hi = Math.max(...finite);
      const hiAt = climatology.keys?.[vals.indexOf(hi)];
      const loAt = climatology.keys?.[vals.indexOf(lo)];
      /* A threshold resting on three observations is not a threshold, and a
         narration that smooths over that is worse than none. Both are put in
         front of the model explicitly, and it is told to say so. */
      const thin = (climatology.counts ?? []).filter((c) => c < 10).length;
      const holes = vals.length - finite.length;

      /* Completeness is measured against the window, NOT against `gaps`.
         runClimatology's `gaps` are the spans it had to READ, computed before
         reading: on a first run that is always one span covering everything, so
         reporting it as missing data made every fresh run announce itself
         "incomplete" after reading every single day. */
      const days = series?.values?.length ?? null;
      const wantDays = query?.time
        ? Math.round((Date.parse(query.time.end) - Date.parse(query.time.start)) / 86400000) + 1
        : null;
      const missing = days != null && wantDays != null ? Math.max(0, wantDays - days) : 0;

      /* How many years each calendar date rests on -- the number that decides
         whether a percentile means anything at all. */
      const perDate = wantDays ? (wantDays / 366) : null;

      const prompt =
        `A person asked: "${question ?? 'a climate question'}"\n\n` +
        `The computed answer, which you must not contradict:\n` +
        `  variable: ${query?.variable}\n` +
        `  units: ${units ?? 'UNKNOWN'}\n` +
        `  window: ${query?.time?.start} to ${query?.time?.end}\n` +
        `  lowest: ${lo.toFixed(2)} at ${loAt}\n` +
        `  highest: ${hi.toFixed(2)} at ${hiAt}\n` +
        `  ${vals.length} calendar keys, written as MMDD\n` +
        (perDate ? `  each calendar date rests on about ${perDate.toFixed(1)} years\n` : '') +
        (thin ? `  ${thin} of ${vals.length} keys rest on fewer than 10 observations\n` : '') +
        (holes ? `  ${holes} keys have no data at all\n` : '') +
        (missing ? `  ${missing} days of the window were not read\n` : '') +
        `\nWrite two or three plain sentences describing this result. Use only ` +
        `the numbers above. Do not invent a cause, a trend, or a comparison ` +
        `with anywhere else. ` +
        (units
          ? `The values are in ${units}. Name that unit exactly and never any ` +
            `other -- do not convert, and do not call them degrees Celsius ` +
            `unless the unit above says so. `
          : 'The unit is not known, so give the numbers with no unit at all ' +
            'rather than guessing one. ') +
        (perDate && perDate < 10
          ? `Say plainly that a ${query.reduce?.q ?? 95}th percentile over about ` +
            `${perDate.toFixed(0)} values per date is not a climatology, and that a ` +
            'longer window is needed before this is a threshold. ' : '') +
        ((holes || missing)
          ? 'Say that the read was incomplete. '
          : 'The read covered the whole window; do not call it incomplete. ');

      try {
        const text = await infer(prompt, { timeoutMs: 30_000 });
        return json(res, 200, { ok: true, text: String(text).trim() });
      } catch (e) {
        /* Soft: the chart already answered the question. */
        return json(res, 200, { ok: false, reason: e.message });
      }
    }

    /* Run one, resumably. runClimatology reads only the days the kept series
       does not already hold, so a long window can be done in halves and a
       re-cut of the threshold touches nothing. */
    if (url.pathname === '/api/climatology' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const reuse = openReuse({ conversation, capBytes: reuseCapFrom(req.headers) });
      const { query, confirmed } = body;
      if (!queryOwnsUploads(query, conversation))
        return json(res, 200, { ok: false, reason: UPLOAD_REFUSAL, conversation });
      const readFamilies = new Set();
      const climateReply = (answer) => {
        const archiveWarning = answer.ok && body.proposal
          ? archiveChangeWarning(body.proposal.fromSource, answer.query?.source ?? query?.source)
          : null;
        const { reuse: _reuse, ...publicQuery } = answer.query ?? {};
        const readSources = [...readFamilies];
        const result = { ...answer,
          ...(answer.query ? { query: publicQuery } : {}), conversation, archiveWarning,
          readSources };
        logConversation(conversation, { type: 'run', question: body.question ?? null,
          query: answer.query ?? query ?? null, source: answer.query?.source ?? query?.source,
          sources: readSources,
          format: SOURCE_FAMILIES.find((f) => f.id === (answer.query?.source ?? query?.source))?.format,
          stats: answer.stats ?? null, runMs: answer.runMs ?? null,
          proposalId: body.proposal?.id ?? null, ok: answer.ok });
        if (answer.ok) logConversation(conversation, { type: 'answer',
          summary: answer.overall ?? { days: answer.series?.values?.length ?? 0 },
          narration: answer.narration ?? null, archiveWarning });
        return json(res, 200, result);
      };
      if (!query || !query.resample)
        return climateReply({
          ok: false, reason: 'a climatology needs a resample stage, for example ' +
            '{ every: "day", op: "max" }',
        });

      const v = await validateQuery(query);
      if (!v.ok) return climateReply({ ok: false, reason: v.errors.join('; ') });

      /* Measured 2026-10-12: validation replaced a selected 1.5 degree
         candidate with the free-form TMP candidate, so its store refused the
         read. The posted rung was already selected by /api/cost. */
      const q0 = query.variant
        ? { ...v.query, variant: query.variant, candidates: query.candidates }
        : v.query;
      const q = { ...q0, reuse };

      if (q.variant?.keyed && !confirmed)
        return climateReply({ ok: false,
          reason: 'Confirm the CDS read on the cost card before running it.' });

      /* The gate still applies: a form can post whatever it likes, and "the UI
         would not have offered it" is not a safeguard. */
      const t0 = performance.now();
      const abort = new AbortController();
      res.once('close', () => { if (!res.writableEnded) abort.abort(); });
      const readStats = { filesRead: 0, chunksTouched: 0,
        bytesCompressed: 0, bytesDecoded: 0, bytesReused: 0, bytesKept: 0 };
      let out;
      try {
        out = await runClimatology(q, { signal: abort.signal,
          onPiece({ stats }) {
            const family = q.variant?.of ?? q.source;
            if (SOURCE_FAMILIES.some((f) => f.id === family)) readFamilies.add(family);
            for (const field of Object.keys(readStats))
              readStats[field] += stats?.[field] ?? 0;
          } });
      } catch (e) {
        return climateReply({ ok: false, reason: e.message });
      }
      const runMs = performance.now() - t0;
      logRun(`climatology of ${out.series.values.length} days from ${q.source}`,
        null, runMs);

      return climateReply({
        ok: true, runMs, stats: readStats,
        ...(q.variant?.keyed ? { sourceLabel: 'ERA5 point time series (CDS)',
          cell: cdsCell(q.bbox) } : {}),
        units: out.units ?? null,
        /* The answer stopped being "inside the outline" and became "the cells
           covering the place". That is a different answer and the person is
           owed the difference -- over Tampa the outline wraps around a bay and
           excludes the only cell the grid offers. */
        notes: out.maskDropped
          ? ['the outline for this place excludes every cell the grid offers, ' +
             'so this is the value of the cells covering it rather than an ' +
             'average within the outline']
          : [],
        series: out.series,
        ...(out.missingHours !== undefined ? { missingHours: out.missingHours } : {}),
        /* The window reduction, for a question that resampled to days without
           grouping them. Null when a curve was built instead: a query does one
           or the other, never both. */
        overall: out.overall ?? null,
        climatology: out.climatology && {
          keys: out.climatology.keys,
          values: Array.from(out.climatology.values),
          counts: Array.from(out.climatology.counts),
        },
        gaps: out.gaps,
        /* What a follow-up question is answered from. A climatology holds time
           in full and no space at all -- runClimatology refuses a per-cell map
           outright -- so the digest carries no grid and `kind` says so. The
           daily values themselves are not copied in: they are on disk under
           this same key, and lib/followup.mjs loads them there rather than
           sending a thirty-year series to the browser and back. */
        /* The curve itself, not an empty grid. Passing `values: []` here meant a
           question about the day-of-year curve had no curve to look at, fell
           through to a record-wide trend, and answered a different question --
           see the AI.md section on follow-up questions. */
        facts: buildDigest({
          climatology: out.climatology
            ? { keys: out.climatology.keys,
                values: Array.from(out.climatology.values),
                counts: Array.from(out.climatology.counts) }
            /* No grouping asked for, so there is no curve. The kind still has to
               say climatology, because the daily series on disk is what a time
               question reads. */
            : { keys: [], values: [], counts: [] },
          units: out.units ?? null, gaps: out.gaps, fileGaps: [],
        }, q),
        fromCache: out.fromCache,
        query: q,
        /* How to draw it: what the posted query chose, filtered against the
           menu for this answer's kind. validateQuery rebuilds the query and so
           does not carry `views`; they are read from the posted one. */
        views: resolveViews({ ...q, views: query.views },
          { zeroBaseline: zeroBaseline(out.units ?? null) }),
        notes: v.notes,
      });
    }

    /* Sample a little of the window, measure how much it varies, and say what
       each accuracy would cost. Nothing here runs until the person asks: the
       cost card is already on screen by this point and this is the second
       step, behind its own button. */
    if (url.pathname === '/api/pilot' && req.method === 'POST') {
      const body = await readBody(req);
      const { query, tolerances } = body;
      if (refuseForeignPilotUpload(body, res)) return;
      if (!query?.time?.start || !query?.reduce)
        return json(res, 400, { error: 'a costed query is required.' });

      /* The op check FIRST, before a byte is read. Whether a percentile can be
         sampled depends on the question, not on the data, so reading before
         answering that would be the opposite of what this route is for. A test
         asserts this refusal returns in under four seconds for that reason. */
      const upfront = sampleable({ query, stats: null, character: null, windowDays: null });
      if (!upfront.ok)
        return json(res, 200, { ok: true, state: 'refused', why: upfront.why });

      const windowDays = Math.round(
        (Date.parse(query.time.end) - Date.parse(query.time.start)) / 86400000) + 1;

      /* The read and the judgement together, and the judgement on a LEASH.
         infer's default timeout is 0, which that module documents as "no
         deadline" -- so this waited on a model call that could poll forever,
         and the whole route hung behind it for minutes while the pilot had
         long since finished. The character is optional and fails soft by
         design; letting it gate the answer contradicted that.

         Twenty seconds is generous for a one-shot classification, and the
         pilot takes a minute or more anyway, so a bounded model call costs
         nothing in wall-clock. */
      let pilot = null, character = null;
      try {
        [pilot, character] = await Promise.all([
          runPilot(query, {}),
          /* Never lets a model outage fail the route -- characterOf already
             returns null rather than throwing, and this is the belt to that
             brace. */
          characterOf(query.variable, query.region ?? null, query.months ?? null,
            { timeoutMs: 20_000 }).catch(() => null),
        ]);
      } catch (e) {
        return json(res, 200, {
          ok: false, state: 'refused',
          why: `the pilot could not read a sample: ${e.message}`,
        });
      }

      /* Again, now against what was actually measured. The first pass knew
         only the op; this one can see the spread, the correlation and the
         tail, and can catch the model claiming something the data denies. */
      const verdict = sampleable({
        query, stats: pilot.pooled, character, windowDays,
      });
      const disagreed = !!character && character.sampleable === true && !verdict.ok;

      return json(res, 200, {
        ok: true,
        state: verdict.ok ? 'sampled' : 'refused',
        why: verdict.why,
        stats: pilot.pooled,
        character,
        disagreed,
        daysRead: pilot.daysRead,
        windowDays,
        pilotCost: pilot.stats,
        /* Each row's price comes from what the pilot itself just paid, not
           from a model of the store: bytes per day, measured over the days it
           actually read, multiplied out. That is an extrapolation and it is
           the honest one available -- the same chunks, the same box, the same
           variable, measured seconds ago. A row with no measured basis shows
           no price rather than a guess. */
        rows: verdict.ok
          ? offerFor({ stats: pilot.pooled, windowDays,
              tolerances: Array.isArray(tolerances) && tolerances.length
                ? tolerances : [0.1, 0.25, 0.5, 1.0] })
            .map((r) => {
              /* Divided by days FETCHED, not days held. A day already in
                 the series store cost nothing, so counting it here would
                 under-price every row -- and the price is the column the
                 table exists for. */
              const perDay = pilot.daysFetched > 0
                ? pilot.stats.bytesCompressed / pilot.daysFetched : null;
              return { ...r,
                bytes: perDay != null && Number.isFinite(r.days)
                  ? Math.round(perDay * r.days) : null,
                /* A pilot served entirely from the series store fetched
                   nothing, so there is no measured price to multiply out.
                   Said, rather than rendered as an em dash nobody can read. */
                priced: perDay != null };
            })
          : [],
      });
    }

    /* What would make THIS question cheaper, and what each option costs in
       accuracy. The geometry half is already on the card for free; this is
       the half that costs a model call and a few chunks, so it is behind its
       own button and nothing here runs until the person asks.
       See docs/logic.md and the design at
       docs/IRQSci/plan/2026-10-03-model-proposed-fidelity-trades-design.md. */
    if (url.pathname === '/api/fidelity' && req.method === 'POST') {
      const fidelityBody = await readBody(req);
      const { query, question } = fidelityBody;
      if (!queryOwnsUploads(query, conversationFor(fidelityBody)))
        return json(res, 200, { ok: false, why: UPLOAD_REFUSAL });
      /* ok:false with a reason, never a bare {error}: the client renders an
         unrecognised shape as an empty table, which is the symptom this
         feature was reported for. */
      if (!query?.reduce)
        return json(res, 200, { ok: false,
          why: 'This needs a costed query, and that one has no reduction to cost.' });
      if (!query?.time?.start)
        return json(res, 200, { ok: false,
          why: 'This question covers several windows rather than one, and a trade is measured against a single window. Ask it for one window to see what cheaper would cost.' });

      /* Form callers can send a family id; plan callers already carry the
         resolved candidates. Discovery needs URLs, not the bare family id. */
      let costed = query;
      if (!Array.isArray(query.candidates) || query.candidates.length === 0) {
        const v = await validateQuery(query);
        if (!v.ok)
          return json(res, 200, { ok: false, why: v.errors.join('; ') });
        costed = v.query;
      }

      let discovered;
      try {
        discovered = await discover(costed.candidates, costed);
      } catch (e) {
        return json(res, 200, { ok: false, why: `no source answered: ${e.message}` });
      }
      let geom;
      try {
        geom = discovered?.adapter.geometryOf
          ? await discovered.adapter.geometryOf(discovered.probe, discovered.query)
          : null;
      } catch (e) {
        return json(res, 200, { ok: false, why: `the chunk layout could not be read: ${e.message}` });
      }
      if (!geom)
        return json(res, 200, { ok: false,
          why: `${discovered?.query?.source ?? 'this source'} does not expose the chunk layout a trade is measured against, so nothing can be offered for it yet.` });

      try {
        const out = await offerTrades(
          { question: question ?? '', query: discovered.query, ...geom },
          {
            timeoutMs: 30_000,
            /* The probe: one read of a contiguous window, from which every
               candidate is evaluated as a subset of the same values. It never
               writes to the series store -- a strided write is the defect in
               df22816 -- because it goes through the reader directly rather
               than through runClimatology. */
            readImpl: async ({ probe }) => {
              const spans = probeSpans(discovered.query.time, probe);
              const parts = [];
              for (const span of spans) {
                const r = await reduceSource(discovered.source,
                  { ...discovered.query, time: { ...span, step: 1 }, collect: true });
                if (r.collected) parts.push(r.collected);
              }
              return mergeCollected(parts);
            },
          });
        return json(res, 200, { ok: true, ...out });
      } catch (e) {
        return json(res, 200, { ok: false, why: `the probe failed: ${e.message}` });
      }
    }

    /* Take the offer. The person has seen the table and chosen a row, so this
       reads that many scattered whole days and answers with the interval
       attached -- never as though it were the exact answer.

       Safe for the series store in a way a stride is not: sampling DAYS reads
       a subset of correct daily values, where a stride would have produced a
       wrong value for a day it did read. Every day this stores is exact, and
       missingDays reports the rest so a later full run fills them in. */
    if (url.pathname === '/api/sampled' && req.method === 'POST') {
      const body = await readBody(req);
      const { query, days, tolerance } = body;
      if (!queryOwnsUploads(query, conversationFor(body)))
        return json(res, 200, { ok: false, reason: UPLOAD_REFUSAL });
      if (!query?.time?.start || !query?.reduce)
        return json(res, 400, { error: 'a costed query is required.' });
      if (!Number.isFinite(days) || days < 1)
        return json(res, 400, { error: 'a positive day count is required.' });

      const gate = sampleable({ query, stats: null, character: null, windowDays: null });
      if (!gate.ok) return json(res, 200, { ok: false, reason: gate.why });

      const t0 = performance.now();
      let out;
      try {
        /* The same machinery as the pilot, asked for more of it. Blocks of five
           keep the within-block adjacency the interval was measured with. */
        out = await runPilot(query, { blocks: Math.max(1, Math.ceil(days / 5)), blockDays: 5 });
      } catch (e) {
        return json(res, 200, { ok: false, reason: e.message });
      }

      const all = out.blocks.flat();
      const mean = all.reduce((a, b) => a + b, 0) / all.length;
      const runMs = performance.now() - t0;
      logRun(`sampled mean from ${out.daysRead} days`, out.stats, runMs);

      return json(res, 200, {
        ok: true, runMs,
        sampled: true,
        value: mean,
        tolerance: tolerance ?? null,
        daysUsed: out.daysRead,
        daysFetched: out.daysFetched,
        stats: out.stats,
        pooled: out.pooled,
        /* Said plainly, and first. This is an estimate with an interval, and
           the one thing it must never be mistaken for is the exact answer. */
        notes: [
          `this is an estimate from ${out.daysRead} sampled days, not a read of ` +
          `the whole window` +
          (tolerance != null ? `, and it is within about ${tolerance} of the ` +
            `value the full read would give` : ''),
        ],
      });
    }

    if (url.pathname === '/api/place' && req.method === 'POST') {
      const { names } = await readBody(req);
      if (!Array.isArray(names) || names.length === 0)
        return json(res, 200, { bbox: null, found: [], missing: [], extent: null });

      const r = resolvePlaces(names);
      /* One kind, or several: a region of countries is a country-outline, and a
         mixed list says so rather than claiming the stronger of the two. */
      const kinds = [...new Set(r.found.map((f) => f.kind))];
      const extent = kinds.length === 0 ? null
        : kinds.length > 1 ? 'mixed'
        : kinds[0] === 'country' ? 'country-outline' : 'urban-footprint';
      return json(res, 200, { ...r, extent });
    }

    if (url.pathname === '/api/plan' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const { question, effort, source } = body;
      if (!queryOwnsUploads({ source }, conversation))
        return json(res, 200, { ok: false, reason: UPLOAD_REFUSAL, conversation });
      const planReply = (answer, code = 200) => {
        logConversation(conversation, { type: 'question', text: question ?? '', effort: effort ?? null });
        logConversation(conversation, { type: 'plan', query: answer.query ?? null,
          source: answer.query?.source ?? null, format: answer.source?.format ?? null,
          estimate: answer.estimate ?? null, notes: answer.notes ?? [], ok: answer.ok ?? false });
        return json(res, code, { ...answer, conversation });
      };
      if (!question || !question.trim())
        return planReply({ error: 'Type a question first.' }, 400);
      /* A rung id is a short string; anything else is a caller mistake, not a
         rung that cannot answer. Same guard the guided route keeps. */
      const variant = typeof body.variant === 'string' && body.variant
        ? body.variant : null;

      /* One planner: a complex typed question gets a step list too. Nothing
         is set in Normal or Extra hard unless a source was typed, and that
         binds the first read like a pick does. */
      const stepped = await stepsFor(question.trim(), { conversation,
        pinned: typeof source === 'string' && source.trim() ? [source.trim()] : [] });
      if (stepped?.reply) return planReply(stepped.reply);
      const stepNote = stepped?.note ?? null;

      const mode = profileFor(effort);
      const t0 = performance.now();
      const p = await stepRouteDeps.plan(question, { effort: mode.name, source,
        criticModel: reviewModelFor(body.review, mode.name) });
      if (!p.ok)
        return planReply(await stepRouteDeps.planResult(p, mode, performance.now() - t0));
      /* Asked separately once the plan is final, as on the guided route. */
      if (p.query) p.query.views = await stepRouteDeps.askViews(question, p.query);

      /* The same rung machinery the guided route has always had. Without it a
         typed question could not be read at a coarser cadence, which is every
         measurement reached through a deferred button -- so the one place a
         person could click "every 6th hour" belonged to a different question
         than the one on screen. */
      const rung = applyRung(p, variant);
      if (rung.refusal)
        return planReply({ ...rung.refusal, ok: false,
          error: rung.refusal.reason, hints: p.hints, planMs: performance.now() - t0 });

      let out = await stepRouteDeps.planResult({ ...p, query: rung.query }, mode,
        performance.now() - t0);
      let taken = rung.taken;
      if (!variant && !taken)
        ({ result: out, taken } = await startOnGridThatFits(
          { ...p, query: rung.query }, p.query, out, stepRouteDeps.planResult));
      if (stepNote) out.notes = taken ? [...(out.notes ?? []), stepNote]
        : [stepNote, ...(out.notes ?? [])];
      return planReply({ ...out,
        /* The rungs available for THIS query, so the card can offer them, and
           which one is being read. */
        variants: variantsFor(p.query.source, rung.query),
        variant: taken });
    }

    /* Swap the source on an existing plan, without a second model call.
       hints and draft came back from a prior /api/plan -- hints is
       preParse's deterministic reading of the question, draft is the
       winning round's raw model output, and together they are everything
       verify() needs to build a new query, exactly as plan() itself would
       for this source. Lets a reviewer choose a source *after* seeing what
       the model considered, not only by pinning one before asking. */
    if (url.pathname === '/api/reverify' && req.method === 'POST') {
      const body = await readBody(req);
      const { hints, draft, source, effort } = body;
      if (!queryOwnsUploads({ draft, source }, conversationFor(body)))
        return json(res, 200, { ok: false, reason: UPLOAD_REFUSAL });
      if (!hints || !draft || !source)
        return json(res, 400, { error: 'hints, draft and source are all required.' });

      const mode = profileFor(effort);
      const t0 = performance.now();
      const vr = await verify({ ...draft, source }, hints, { pinned: true });
      const planMs = performance.now() - t0;

      if (vr.errors) return json(res, 200, await planResult({
        ok: false, hints, error: `${source} cannot be used here: ${vr.errors.join('; ')}`,
      }, mode, planMs));

      const overview = mode.sourceOverview
        ? sourceOverview({ bbox: vr.query.bbox, variable: vr.query.variable, time: vr.query.time })
            .map((f) => f.id === vr.query.source ? { ...f, selected: true } : f)
        : undefined;

      return json(res, 200, await planResult({
        ok: true, hints, draft: { ...draft, source }, pinnedSource: source,
        query: vr.query, notes: vr.notes, askedWindow: vr.askedWindow,
        attempts: [], review: null, disputed: false, sourceOverview: overview,
      }, mode, planMs));
    }

    if (url.pathname === '/api/run' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const reuse = openReuse({ conversation, capBytes: reuseCapFrom(req.headers) });
      const { question, query, askedWindow, pinnedSource: requestedPinnedSource,
        confirmed, effort, trade } = body;
      const pinnedSource = requestedPinnedSource ?? (query?.extraFamilies?.some((f) =>
        f.upload && f.id === query.source) ? query.source : null);
      const mode = profileFor(effort);

      /* A long read sends its headers AT ONCE and reports while it works.
         Without this the reply began only when the read finished, so a
         five-year wind question at the 0.70 degree rung died in the client with
         UND_ERR_HEADERS_TIMEOUT after undici's 300-second default -- no result,
         no error the page could explain, and from where the person sat, a run
         that never came back. Measured 2026-10-04.
         Opt-in so every existing caller, and every test, still gets one JSON
         object exactly as before. */
      const streaming = body.stream === true;
      const out = streaming ? ndjson(res) : null;
      const reply = (b) => {
        /* Every exit from this route goes through here, so the timer cannot
           outlive the request on any of the five of them. */
        if (ticker) clearInterval(ticker);
        const actualSource = b.series?.find((s) => !s.failed)?.source
          ?? b.segments?.find((s) => !s.failed)?.family ?? query?.source;
        const segments = b.series
          ? b.series.flatMap((s) => s.segments ?? []) : b.segments ?? [];
        const readSources = [...new Set(segments.map((s) => s.family).filter(Boolean))];
        const archiveWarning = b.ok && body.proposal
          ? archiveChangeWarning(body.proposal.fromSource, actualSource) : null;
        const shownSegments = b.segments?.map((segment) => {
          const uploadFamily = query?.extraFamilies?.find((family) =>
            family.upload && family.id === segment.family);
          return uploadFamily
            ? { ...segment, title: `From your uploaded file ${uploadFamily.title.slice('Your file: '.length)}` }
            : segment;
        });
        const localUploadRead = b.ok && readSources.length > 0 &&
          readSources.every((source) => query?.extraFamilies?.some((family) =>
            family.upload && family.id === source));
        /* A band with no units (a GeoTIFF often names none) answers a bare
           number; say so rather than leave the unit blank or invent one. */
        const unitless = b.ok && localUploadRead && b.units == null
          && query?.extraFamilies?.find((family) => family.upload && readSources.includes(family.id));
        const unitNote = unitless
          ? [`the file gives no units for ${unitless.variableMap?.[query.variable] ?? query.variable}, ` +
             'so the value is shown as stored']
          : [];
        const result = { ...b, ...(shownSegments ? { segments: shownSegments } : {}),
          ...(unitNote.length ? { notes: [...(b.notes ?? []), ...unitNote] } : {}),
          ...(localUploadRead && b.stats ? { stats: { ...b.stats, bytesCompressed: 0 } } : {}),
          conversation, archiveWarning, readSources };
        logConversation(conversation, { type: 'run', question: question ?? null,
          query: query ?? null, source: actualSource ?? null,
          sources: readSources,
          formats: [...new Set(segments.map((s) =>
            SOURCE_FAMILIES.find((f) => f.id === s.family)?.format).filter(Boolean))],
          stats: b.stats ?? null, runMs: b.runMs ?? null, proposalId: body.proposal?.id ?? null,
          ok: b.ok });
        if (b.ok) logConversation(conversation, { type: 'answer',
          summary: b.series ? b.series.map(({ label, value, units }) => ({ label, value, units }))
            : b.summary ?? null,
          narration: b.narration ?? null, archiveWarning,
          sourceWarning: b.sourceWarning ?? null });
        return streaming ? out.end(result) : json(res, 200, result);
      };

      /* The live counter the reader fills in. Carried on the query, because
         every hop between here and lib/reduce.mjs spreads it. */
      /* `expected` is the chunk count on the card the person approved: the
         reader only learns the job store by store, so without it the time
         left rose with every year opened (lib/progress.mjs). */
      const progress = { done: 0, total: 0, startedAt: Date.now(),
        expected: body.expectedChunks ?? null };
      const abort = new AbortController();
      res.once('close', () => { if (!res.writableEnded) abort.abort(); });
      const ticker = streaming ? setInterval(() => {
        out.write({ progress: progressReport(progress) });
      }, 5000) : null;
      if (ticker) ticker.unref?.();

      if (!query || !query.time || !query.reduce)
        return reply( {
          ok: false, refused: true, confirmable: false,
          reason: 'no query to run', suggestions: [], effort: mode.name,
        });
      if (!queryOwnsUploads(query, conversation))
        return reply({ ok: false, refused: true, confirmable: false,
          reason: UPLOAD_REFUSAL, suggestions: [], effort: mode.name });

      /* A resample produces a series, which /api/climatology reads and shows.
         This route's single-result reply expects cell values; letting the read
         run first wastes the whole fetch and then tries to list null values. */
      if (query.resample)
        return reply( {
          ok: false, refused: true, confirmable: false,
          reason: 'a query with a resample stage is read by /api/climatology, not /api/run',
        });

      /* Tiled against askedWindow when the caller has one (from /api/plan's
         response) -- query.time is clamped to query.source's own coverage, so
         segmenting against it can only ever rediscover that one archive. A
         caller posting a hand-built query with no askedWindow falls back to
         query.time, same as before. */
      const t0 = performance.now();

      /* A comparison is several ordinary queries, not one exotic one: each
         window goes through exactly the path a single-period question takes,
         so the source fallback, the gaps and the notes all behave the same.
         A window that cannot be read is a hole in the series, reported as
         such rather than plotted as zero. */
      if (query.windows && query.windows.length > 1) {
        /* The archive is chosen once, for the whole span, and every period then
           reads from it.

           Chosen per period instead, a monthly breakdown of Iowa rainfall picked
           HRRR eight times: one month is 744 hourly cycles, under the file
           ceiling, so nothing held it back and it won on resolution. The same
           question as a single window is 6,168 cycles, over the ceiling, so it
           resolves to NAM at 972 files. Splitting the question therefore made it
           forty times more expensive -- 45 GB against 1.1 GB -- and the budget
           gate refused six of the eight periods, leaving a chart with two bars
           and no explanation.

           Comparability needs it too: periods answered by different archives
           differ partly because the instrument changed, and a reader comparing
           bars cannot see that. seriesSourceWarning reports it when it happens;
           this is what stops it happening.

           Selected at normal effort whatever the request asked for, because a
           series needs one archive across the whole span and that is exactly
           what normal-effort selection returns -- the family covering the most
           of the window. */
        const span = { start: query.windows[0].start,
          end: query.windows[query.windows.length - 1].end };
        /* Unless the series may switch archives -- extra hard, or a scientist
           who picked several (seriesArchives). Then each window takes the
           best allowed archive that reaches it, and seriesSourceWarning says
           where the archive changed. A pin from the plan names the archive
           that ranked first for the whole span, which is exactly the one that
           cannot reach its end, so it does not bind a switching series. */
        const switching = seriesArchives(query, mode);
        const pinned = !switching.stitch && pinnedSource
          && SOURCE_FAMILIES.find((f) => f.id === pinnedSource);
        const spanPlan = planSegments({ ...query, time: span },
          { effort: 'normal', ...(pinned ? { families: [pinned] } : {}) });
        const seriesSource = switching.stitch ? null
          : pinnedSource ?? (spanPlan.segments[0] && spanPlan.segments[0].family) ?? null;

        const series = [];
        /* Summed for the terminal line only. The series entries carry a segment
           summary, not read stats, so the totals have to be taken here while
           each window's own stats are still in hand. */
        const tally = {
          filesRead: 0, filesMissing: 0, chunksTouched: 0,
          bytesCompressed: 0, bytesDecoded: 0, bytesReused: 0, bytesKept: 0,
          decodeThreads: 0, bands: 1,
        };
        /* Gated once, against the costliest period, by the same per-period
           rule each period used to apply to itself: about 4 s of store
           coordinates a period otherwise, and the stall that made the time
           left climb between summers. Only for a series on one archive that
           the card can price; a switching series, a rung or a period that
           does not pass keeps the per-period check, which refuses as before. */
        const gated = !switching.stitch && !query.variant && seriesSource
          ? await seriesGate({ ...query, source: seriesSource, reuse }, confirmed)
          : { pass: false, unitsPerPeriod: null };
        /* Several periods at once, as many as their size allows
           (lib/series-read.mjs); the answers keep the periods' order. A
           keyed CDS series is one request, so it stays one at a time. */
        const lanes = query.variant?.keyed ? 1 : periodConcurrency({
          unitsPerPeriod: gated.unitsPerPeriod, periods: query.windows.length,
          perCell: !(query.reduce.over ?? []).includes('lat') });
        const reads = await mapInOrder(query.windows, lanes, async (w) => {
          /* Read over the months it is about, not the whole year it is named
             for: see narrowWindow. The entry keeps the period's own dates. */
          const read = narrowWindow(w, query.months);
          if (!read) return { w, out: { ok: false,
            body: { reason: 'this period holds none of the months asked for' } } };
          return { w, out: await runWindow({ ...query, reuse, progress,
            ...(query.variant?.keyed ? { cdsWindow: span } : {}) },
            { start: read.start, end: read.end },
            { mode, pinnedSource: seriesSource, confirmed, families: switching.families,
              pregated: gated.pass }) };
        });
        for (const { w, out } of reads) {
          if (!out.ok) {
            series.push({ label: w.label, start: w.start, end: w.end,
              failed: true, why: out.body.reason });
            continue;
          }
          tally.filesRead += out.r.stats?.filesRead ?? 0;
          tally.filesMissing += out.r.stats?.filesMissing ?? 0;
          /* Counted too, so a series of Zarr windows reports the chunks it read
             rather than the files it does not have. */
          tally.chunksTouched += out.r.stats?.chunksTouched ?? 0;
          tally.bytesCompressed += out.r.stats?.bytesCompressed ?? 0;
          tally.bytesDecoded += out.r.stats?.bytesDecoded ?? 0;
          tally.bytesReused += out.r.stats?.bytesReused ?? 0;
          tally.bytesKept += out.r.stats?.bytesKept ?? 0;
          tally.decodeThreads = Math.max(tally.decodeThreads, out.r.stats?.decodeThreads ?? 0);
          tally.bands = Math.max(tally.bands, out.r.stats?.bands ?? 1);
          const s = out.r.summary;
          series.push({
            label: w.label, start: w.start, end: w.end,
            value: s ? s.mean : null,
            units: out.r.units ?? null,
            cells: out.r.segments.reduce((n, seg) => n + (seg.cells ?? 0), 0),
            source: out.r.segments.find((seg) => !seg.failed)?.family ?? null,
            segments: out.r.segments,
            notes: out.r.notes,
          });
        }

        if (series.every((s) => s.failed))
          return reply( {
            ok: false, refused: true, confirmable: false, effort: mode.name,
            reason: 'no period in this comparison could be read',
            suggestions: series.map((s) => `${s.label}: ${s.why}`),
          });

        const units = series.find((s) => s.units)?.units ?? null;
        const read = series.filter((s) => !s.failed);
        logRun(`${read.length}/${series.length} periods from ` +
          `${[...new Set(read.map((x) => x.source))].join(', ') || 'nothing'}`,
          tally, performance.now() - t0);
        return reply( {
          ok: true, effort: mode.name, runMs: performance.now() - t0,
          series, units, stats: tally,
          /* What a follow-up question is answered from. One value per period,
             so it carries the whole series rather than a downsample. */
          facts: buildDigest({ series, units, gaps: [], fileGaps: [] }, query),
          /* Whether a bar from zero would tell the truth about these numbers.
             Decided here, from the unit table's own classification, rather than
             by the client matching unit strings -- a regex over spellings gets
             "degC" and "mm day-1" wrong in opposite directions. */
          zeroBaseline: zeroBaseline(units),
          /* How to draw it. The query's choice, or the default settled by the
             unit just above; it changes nothing that was read. */
          views: resolveViews(query, { zeroBaseline: zeroBaseline(units) }),
          sourceWarning: seriesSourceWarning(series),
        });
      }

      const perCell = !(query.reduce.over ?? []).includes('lat');
      const monthly = !query.resample ? { window: askedWindow ?? query.time } : null;
      const one = await runWindow({ ...query, reuse, progress, signal: abort.signal,
        ...(monthly ? { monthly } : {}) }, askedWindow ?? query.time,
        { mode, pinnedSource, confirmed });
      if (!one.ok) return reply( one.body);
      const { r, discovered, segmentPlan } = one;
      let byYear = null;
      if (r.monthly) {
        const key = monthlyKey(query);
        const complete = !r.clamped && !(r.gaps?.length) && !(r.fileGaps?.missing) &&
          !(r.segments?.some((s) => s.failed)) && !r.missingHours;
        const saved = saveMonthly(key, { ...query, time: askedWindow ?? query.time },
          r.monthly, perCell ? r.lats : null, perCell ? r.lons : null, r.units,
          { complete });
        if (saved && !perCell)
          byYear = yearlyFromMonthly(loadMonthly(key), askedWindow ?? query.time,
            query.months ?? null, query.reduce.op);
      }
      const runMs = performance.now() - t0;
      logRun(`${discovered.source.split('/').slice(-1)[0]}`, r.stats, runMs);

      /* Extra effort validates the number as well as the translation. A check
         that cannot run comes back "unverified" and the answer still stands. */
      const verdict = mode.crosscheck
        ? await crosscheck(query, segmentPlan.segments[0].family)
        : null;

      /* Two archives disagreeing is a fact a reader can act on only with a
         plausible reason -- the model is handed the measurements (cells,
         resolution, cadence) and asked what accounts for the gap, which is
         judgement rather than arithmetic. Needs the original question, which
         only the client still has by this point; a caller that posts a
         hand-built query with none just gets no explanation, not a refusal. */
      const explanation = verdict?.status === 'differ' && question
        ? await explainDisagreement(question, segmentPlan.segments[0].family, verdict,
            { timeoutMs: mode.inferTimeoutMs })
        : null;

      return reply( {
        ok: true,
        source: discovered.source,
        ...(query.variant?.keyed ? { sourceLabel: 'ERA5 point time series (CDS)',
          cell: cdsCell(query.bbox) } : {}),
        effort: mode.name,
        runMs,
        shape: r.shape,
        values: Array.from(r.values).map((v) => (Number.isFinite(v) ? v : null)),
        lats: r.lats,
        lons: r.lons,
        /* Only what the reader measured. The old fallback was
           `r.units ?? query.units_out`, which reached for a unit the QUERY
           declared when the store reported none -- a unit nothing had seen.
           ERA5 publishes precipitation in metres, so a query carrying
           units_out "mm" would have labelled metres as millimetres. Saying
           nothing is the honest form of not knowing; the card and the
           narration both already handle a null unit. */
        units: r.units ?? null,
        method: r.method,
        exact: r.exact,
        stats: r.stats,
        segments: r.segments,
        gaps: r.gaps,
        ...(r.missingHours !== undefined ? { missingHours: r.missingHours } : {}),
        /* Files missing inside a segment that otherwise covers a day, not
           whole date ranges no archive here reaches at all (that's `gaps`
           above). Whole-day absences are filled from another archive when
           the statistic is biased by a gap (sum, count); everything else
           -- a partial day, an op that isn't biased, nothing else holding
           the day -- is named rather than silently dropped. */
        fileGaps: r.fileGaps,
        clamped: r.clamped,
        notes: r.notes,
        crosscheck: verdict,
        explanation,
        trade: trade ?? null,
        storesRead: r.segments.length,
        timeStepSeconds: r.timeStepSeconds,
        summary: r.summary,
        ...(byYear ? { byYear } : {}),
        /* What a follow-up question is answered from. Built here because the
           values are in hand exactly once; the response then carries it and the
           server keeps nothing, which is what saves this from needing the
           expiry rules an in-memory result cache would. */
        facts: buildDigest({ values: Array.from(r.values), lats: r.lats, lons: r.lons,
          shape: r.shape, units: r.units ?? null, gaps: r.gaps, fileGaps: r.fileGaps,
          /* How many readings the answer was computed from, and from which
             arrays. A whole-area answer is one number with no distribution of
             its own, so what a person needs is how it was MADE. */
          folded: r.folded ?? null,
          reads: discovered?.query?.derived?.from ?? null,
          /* What was traded for this number. followup.mjs answers from the
             digest, so a strided read has to arrive labelled or a follow-up
             question presents an estimate as the exact answer. */
          approximated: trade
            ? { label: trade.label, error: trade.error ?? null }
            : null },
          query),
        /* Set when an accumulation could not be expressed as a rate, so the
           card can say why the figure is per reading rather than per day. */
        rateUnavailable: r.rateUnavailable,
        /* How to draw it: what the query chose, or the default for its kind.
           Drawing only -- nothing above depends on it. */
        views: resolveViews(query, { zeroBaseline: zeroBaseline(r.units ?? null) }),
      });
    }

    /* A question about a result that already exists.

       Stateless, like the form. The client posts back the digest it was given
       with the answer, because the server keeps no grid: retaining one per
       dataset is ~2 MB for Mississippi at 1 km and needs expiry rules, which is
       a class of bug this project already has open elsewhere.

       Three outcomes, and only one of them spends a question. */
    if (url.pathname === '/api/followup' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const { question, facts, query } = body;
      const followupReply = (answer) => {
        logConversation(conversation, { type: 'followup', text: question ?? '',
          outcome: answer.outcome ?? 'refused', reason: answer.reason ?? answer.why ?? null });
        if (answer.outcome === 'proposed')
          logConversation(conversation, answer.kind === 'event'
            ? { type: 'event-proposal', text: question,
              proposalId: answer.proposalId, reason: answer.why,
              event: answer.event, parts: answer.parts,
              fromSources: answer.fromSources,
              drafter: answer.drafter, reviewer: answer.reviewer,
              reviewed: answer.reviewed, disputed: answer.disputed,
              review: answer.reviewed === null ? 'off' : answer.review ?? null }
            : { type: 'proposal', text: question,
              proposalId: answer.proposalId, reason: answer.why, query: answer.query,
              fromSource: answer.fromSource, toSource: answer.toSource,
              measure: answer.measure,
              drafter: answer.drafter, reviewer: answer.reviewer,
              reviewed: answer.reviewed, disputed: answer.disputed,
              review: answer.reviewed === null ? 'off' : answer.review ?? null });
        return json(res, 200, { ...answer, conversation });
      };

      if (!question || !String(question).trim())
        return followupReply({ ok: false, reason: 'no question asked' });
      if (!facts || !facts.key)
        return followupReply({ ok: false,
          reason: 'no result to ask about -- run something first' });

      /* Checked before the model, not after. An exhausted budget must not cost
         forty seconds of a shared lab service to discover. */
      const left = remaining(facts.key);
      if (left <= 0)
        return followupReply({ ok: false, exhausted: true, remaining: 0, cap: CAP });

      const out = await respond(String(question), facts,
        baseForFollowup(query, body.readSources, null), {
          priorTurns: thread(facts.key),
          readSources: body.readSources,
          timeoutMs: 240_000,
          onReview: review => logConversation(conversation, { type: 'review',
            verdict: review.verdict ?? 'unavailable', problem: review.problem ?? null,
            field: review.field ?? null, model: review.model, ms: review.ms }),
        });

      recordAsk(facts.key, { question, intent: out.intent, outcome: out.outcome });

      return followupReply({ ok: true, ...out,
        ...(out.outcome === 'proposed' ? { proposalId: newConversationId() } : {}), cap: CAP,
        remaining: remaining(facts.key) });
    }

    if (url.pathname === '/api/followup/revise' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      const { question, instruction, proposal, facts, query } = body;
      if (!question || !instruction || !proposal || !facts?.key)
        return json(res, 400, { ok: false, reason: 'question, instruction, proposal and facts are required', conversation });
      const out = await reviseProposal(String(question), String(instruction), proposal,
        facts, baseForFollowup(query, body.readSources, null),
        { readSources: body.readSources, priorTurns: thread(facts.key), timeoutMs: 240_000 });
      if (out.outcome !== 'proposed')
        return json(res, 200, { ok: false, reason: out.reason, proposal, conversation });
      const revised = { ...out, proposalId: newConversationId() };
      logConversation(conversation, { type: 'revise', instruction,
        revisedFrom: proposal.proposalId ?? null, proposalId: revised.proposalId,
        before: { rule: proposal.suggestion?.rule ?? null,
          sources: proposal.suggestion?.fetch?.map(f => f.source) ?? [] },
        after: { rule: revised.suggestion?.rule ?? null,
          sources: revised.suggestion?.fetch?.map(f => f.source) ?? [] } });
      return json(res, 200, { ok: true, ...revised, conversation });
    }

    if (url.pathname === '/api/conversation/note' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = conversationFor(body);
      if (body.type !== 'edit' || !body.field || !body.proposalId)
        return json(res, 400, { ok: false, reason: 'edit field and proposalId are required', conversation });
      logConversation(conversation, { type: 'edit', proposalId: body.proposalId,
        field: body.field, before: body.before, after: body.after });
      return json(res, 200, { ok: true, conversation });
    }

    if (url.pathname.startsWith('/vendor/hydroslice/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end();
      }
      const relative = decodeURIComponent(url.pathname.slice('/vendor/hydroslice/'.length));
      const file = resolve(HYDROSLICE_DIST, relative);
      if (!file.startsWith(HYDROSLICE_DIST + sep)) {
        res.writeHead(403); return res.end('forbidden');
      }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': extname(file) === '.js' ? 'text/javascript'
        : extname(file) === '.wasm' ? 'application/wasm' : 'application/octet-stream' });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }

    /* static */
    let p = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = join(PUBLIC, p.replace(/^\/+/, ''));
    if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end('forbidden'); }
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) {
    if (e && e.code === 'ENOENT') { res.writeHead(404); return res.end('not found'); }
    console.error(e);
    return json(res, 500, { error: e.message });
  }
}

/* Load both models before the first question, so the first person to type
   something does not wait 8 seconds for two 2 GB models to page in. */
/** Resolve a promise, or give up on it. A refinement is never worth a stall. */
async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise.catch(() => null),
      new Promise((r) => { timer = setTimeout(() => r(null), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

/**
 * Check the inference service is reachable, rather than warming it.
 *
 * There is nothing to keep resident any more: the models live on the lab's
 * server, not in this process, so `keep_alive` and the eviction dance it worked
 * around are gone. What is worth knowing at startup is whether the service
 * answers at all, and how slowly -- the strong model takes fifteen to twenty
 * seconds, which is a fact the operator should learn now rather than from a
 * question that appears to hang.
 */
async function checkInference() {
  const t0 = performance.now();
  try {
    await infer('Reply with only the word OK.', { model: FAST_MODEL });
    console.log(`  inference: ${FAST_MODEL} answered in ${Math.round(performance.now() - t0)} ms`);
    console.log(`  ${STRONG_MODEL} reviews the plan; only extra hard lets it draft one`);
  } catch (e) {
    console.log(`  inference UNREACHABLE: ${e.message}`);
    console.log('  questions will fail until it is back.');
  }
  console.log();
}

server.listen(PORT, async () => {
  console.log(`\n  HydroInquire  http://localhost:${server.address().port}\n`);
  if (process.env.HYDROINQUIRE_INFER_URL)
    console.log(`  lookup: ${FAST_MODEL}   reasoning: ${STRONG_MODEL}   (server default model)`);
  else console.log('  no default model: people choose one in Settings');
  console.log(`  sources: chosen per question from ${SOURCE_FAMILIES.length} families`);
  /* The setting, from the one place that decides it. What a given run actually
     used is logged per run below, because the pool falls back to the main
     thread on its own when a series is short or a thread will not start. */
  const dt = await decodeThreads();
  console.log(`  decode:  ${dt.threads > 0 ? `up to ${dt.threads} threads` : 'main thread only'}` +
    ` (${dt.pinned
      ? `pinned by HYDROINQUIRE_DECODE_THREADS=${process.env.HYDROINQUIRE_DECODE_THREADS}`
      : `auto, ${dt.cores} cores - 1`}` +
    `; below ${Number(process.env.HYDROINQUIRE_THREAD_MIN_FILES) || 16} files` +
    ` or ${Number(process.env.HYDROINQUIRE_THREAD_MIN_CHUNKS) || 16} chunks` +
    ` it stays on the main thread)`);
  /* Said out loud because "up to 11 threads" above is only half the story: a
     chunked store threads only when the pool is at least as wide as the fetch
     concurrency, so on a smaller machine every Zarr read is inline however many
     threads are allowed -- and an operator should not have to read the source
     to find that out. */
  const inFlight = Number(process.env.HYDROINQUIRE_CHUNK_CONCURRENCY) || CHUNK_CONCURRENCY;
  console.log(`           chunked stores: ${process.env.HYDROINQUIRE_THREAD_ZARR === '0'
    ? `inline by request (HYDROINQUIRE_THREAD_ZARR=0), ${inFlight} fetches in flight`
    : dt.threads >= inFlight
      ? `threaded on ${dt.threads}, ${inFlight} fetches in flight`
      : `inline (a pool of ${dt.threads} would read narrower than ${inFlight} in flight)`}`);
  console.log();
  /* The probe is a courtesy to an operator starting the server, not something a
     test run needs -- and its timeout outlives the test that imported us, which
     kept the process alive long after the listener was closed. */
  if (process.env.HYDROINQUIRE_NO_WARMUP !== '1') checkInference();
});
const uploadSweepTimer = setInterval(sweepUploads, 3_600_000);
uploadSweepTimer.unref?.();

export { server, gridMismatchError, seriesSourceWarning, windowCandidates, queryBeforeRung };
