import { infer, STRONG_MODEL, extractJSON } from './infer.mjs';
import { EFFORT } from './effort.mjs';
import { checkSteps } from './steps.mjs';
import { SOURCE_FAMILIES } from './source-templates.mjs';

/* Which archive a reading step can take. The first read of a list must come
   from an archive the person set (the person's rule, 2026-11-02): the first
   query never looks outside it, and a draft that cannot use it is sent back
   to the model as an error rather than quietly given another archive. */
const READING_KINDS = new Set(['fetch', 'points', 'model-runs', 'observations']);
function canRead(kind, archive, uploads = []) {
  const url = /^https?:\/\//.test(archive);
  if (kind === 'points') return archive === 'ghcn';
  if (kind === 'model-runs') return archive === 'cmip6';
  if (kind === 'observations') return archive === 'hadcrut5' || url;
  if (kind === 'fetch') return url || SOURCE_FAMILIES.some((f) => f.id === archive) ||
    uploads.some((f) => f.id === archive);
  return false;
}
function applyArchiveRule(steps, pinned, uploads = []) {
  if (uploads.length) {
    const fetches = steps.filter((s) => s.kind === 'fetch');
    if (!fetches.length) return 'The uploaded file needs a fetch step that reads it. Add a file read and an archive read.';
    const archiveNames = SOURCE_FAMILIES.flatMap((f) => [f.id, f.title])
      .concat((pinned ?? []).filter((id) => !uploads.some((f) => f.id === id)));
    const says = (text, name) =>
      new RegExp(`\\b${String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text ?? '');
    const namesArchive = (step) => archiveNames.some((name) => says(step.ask, name));
    const file = fetches.find((s) => !namesArchive(s)) ?? fetches[0];
    const archive = fetches.find((s) => s !== file);
    if (!archive) return 'The uploaded file needs a second fetch step for the archive. Add that read.';
    const upload = uploads.find((f) => pinned?.includes(f.id)) ?? uploads[0];
    for (const fetch of fetches) if (uploads.some((family) => family.id === fetch.source)) delete fetch.source;
    file.source = upload.id;
    const archivePin = pinned?.find((id) => !uploads.some((family) => family.id === id) &&
      canRead('fetch', id, uploads));
    /* Without a picked tile, the archive the read names is pinned too: an unpinned
       series read may tile to a finer archive, and the answer would name the wrong one. */
    const named = SOURCE_FAMILIES.find((f) => [f.id, f.title].some((name) => says(archive.ask, name)));
    if (archivePin) archive.source = archivePin;
    else if (named) archive.source = named.id;
    const compare = steps.find((step) => ['compare', 'difference-map'].includes(step.kind) &&
      step.of?.includes(file.id) && step.of.includes(archive.id));
    if (!compare) return 'The uploaded file needs a compare or difference-map step using the file and archive reads. Add that comparison.';
    compare.reference = compare.of.indexOf(archive.id);
    return null;
  }
  if (!pinned?.length) return null;
  const first = steps.find((s) => READING_KINDS.has(s.kind));
  if (!first) return null;
  const archive = pinned.find((a) => canRead(first.kind, a, uploads));
  if (!archive) return `${first.id} must read from ${pinned.join(' or ')}, which the person set; ` +
    `a ${first.kind} step cannot`;
  first.source = archive;
  return null;
}

const MENU = `Return JSON only: {"steps":[...],"choices":[{"step":"s1","what":"...","value":"..."}]}.
Use 1–12 steps, ids s1, s2, ... in order. Each step has id, kind and plain-language title.
Kinds and fields: place {name,widenKm|aroundKm}; points {area,measure:"temperature",years:[startYear,endYear],minYears}; station-fetch {of:points id,per?:"year",months?:[m,...]}; fetch {ask,area}; elevation {of}; model-runs {experiment:"historical",variable:"tas",years:[1850,2014],models?:[model names]}; observations {dataset:"hadcrut5"}; anomaly {of,baseline:[startYear,endYear]}; ensemble {of:runs id,spread:[5,95]}; relate {x,y}; compare {of:[step ids]}.
Use aroundKm when the question asks for a distance around a city centre.
When stations are compared year by year with a gridded read, give station-fetch per:"year" and the same months as the fetch.
Use points and station-fetch only when the question asks for stations. Say stations only when the question asks for stations. Otherwise use ERA5 grid cells with fetch.
Fetch.ask must be one self-contained question for the single-query planner: one measurement, one statistic, one time window, and say whether it wants one value per grid cell or one value per period. Do not name a place in ask; area is a place step id or "globe". If the question names an archive for a read, name it in that fetch's ask.
Put each choice a person might change (baseline, years, statistic, widening) in choices. Never write a source, URL, coordinates, bbox or coefficient.
Common shapes: read, read, compare (two fetch steps, then compare); read, then its elevation, then relate (fetch or station-fetch, elevation, relate); climate models: model-runs, anomaly, ensemble, observations, anomaly, compare. Code chooses model members, station ids and URLs; never invent them.`;
const STORM_MENU = '\nFor storms, use event {area,parts:[{measure,daily,above|below}],where:{kind:any|whole|share,share?},years:[start,end],months:[m,...],minDays?}; reports {of:event id,types?}; leave types out unless the question names NOAA report types (\"thunderstorm\" is not one). NOAA types: Thunderstorm Wind, High Wind, Dust Storm, Heavy Rain, Flash Flood, Hail, Tornado, Excessive Heat, Heat. A distance around the city goes in the place step as aroundKm, never in where. Never name an event source.';

/* Full worked examples, one sent at most. Each steers the model toward its
   own shape and costs it thinking time: with all three in every prompt
   (3,526 chars), drafts that took 97 s with one example ran past the lab's
   600 s cap (2026-11-02), and an unrelated question -- a rainfall comparison
   -- was shown only elevation fits and ensembles to imitate. */
const EXAMPLES = {
  storms: JSON.stringify({ steps: [
    { id: 's1', kind: 'place', title: 'Find Houston', name: 'Houston' },
    { id: 's2', kind: 'event', title: 'Count May–September storm days', area: 's1',
      parts: [{ measure: 'GUST', daily: 'max', above: 15 }, { measure: 'APCP', daily: 'sum', above: 20 }],
      where: { kind: 'any' }, years: [2015, 2023], months: [5, 6, 7, 8, 9] },
    { id: 's3', kind: 'reports', title: 'Read NOAA storm reports', of: 's2' },
    { id: 's4', kind: 'compare', title: 'Compare storm days with NOAA', of: ['s2', 's3'] },
  ], choices: [{ step: 's2', what: 'Thresholds', value: 'gust ≥ 15 m/s and rain ≥ 20 mm' },
    { step: 's2', what: 'Cell rule', value: 'any cell' },
    { step: 's2', what: 'Months', value: 'May–September' }] }),
  models: "Example for CMIP6 historical warming: model-runs → anomaly → ensemble → observations → anomaly → compare. Use {\"steps\":[{\"id\":\"s1\",\"kind\":\"model-runs\",\"title\":\"Read CMIP6 historical monthly surface air temperature\",\"experiment\":\"historical\",\"variable\":\"tas\",\"years\":[1850,2014]},{\"id\":\"s2\",\"kind\":\"anomaly\",\"title\":\"Set each model relative to 1850–1900\",\"of\":\"s1\",\"baseline\":[1850,1900]},{\"id\":\"s3\",\"kind\":\"ensemble\",\"title\":\"Find ensemble mean and spread\",\"of\":\"s2\",\"spread\":[5,95]},{\"id\":\"s4\",\"kind\":\"observations\",\"title\":\"Read HadCRUT5 global annual temperature\",\"dataset\":\"hadcrut5\"},{\"id\":\"s5\",\"kind\":\"anomaly\",\"title\":\"Set observations relative to 1850–1900\",\"of\":\"s4\",\"baseline\":[1850,1900]},{\"id\":\"s6\",\"kind\":\"compare\",\"title\":\"Compare models and observations\",\"of\":[\"s3\",\"s5\"]}],\"choices\":[{\"step\":\"s2\",\"what\":\"Baseline\",\"value\":\"1850–1900\"},{\"step\":\"s1\",\"what\":\"Member rule\",\"value\":\"lowest r,i,p,f; prefer gn, then newest version\"},{\"step\":\"s4\",\"what\":\"Observation dataset\",\"value\":\"HadCRUT5\"},{\"step\":\"s3\",\"what\":\"Spread\",\"value\":\"5–95%\"}]}. Code chooses actual model members and URLs; never invent them.",
  stations: "Example when the question asks for weather stations in the Alps: {\"steps\":[{\"id\":\"s1\",\"kind\":\"place\",\"title\":\"Find the Alps and widen by 100 km\",\"name\":\"Alps\",\"widenKm\":100},{\"id\":\"s2\",\"kind\":\"points\",\"title\":\"Find GHCN stations\",\"area\":\"s1\",\"measure\":\"temperature\",\"years\":[1991,2020],\"minYears\":0.8},{\"id\":\"s3\",\"kind\":\"station-fetch\",\"title\":\"Read daily station temperatures\",\"of\":\"s2\"},{\"id\":\"s4\",\"kind\":\"elevation\",\"title\":\"Read station elevations\",\"of\":\"s3\"},{\"id\":\"s5\",\"kind\":\"relate\",\"title\":\"Find how temperature changes with elevation\",\"x\":\"s4\",\"y\":\"s3\"}],\"choices\":[{\"step\":\"s2\",\"what\":\"Complete years\",\"value\":\"at least 80%\"}]}",
  compare: "Example for comparing two archives over one place: {\"steps\":[{\"id\":\"s1\",\"kind\":\"place\",\"title\":\"Find Texas\",\"name\":\"Texas\"},{\"id\":\"s2\",\"kind\":\"fetch\",\"title\":\"Read 2021 mean wind speed from GFS\",\"ask\":\"2021 mean 10 m wind speed from GFS, one value per month\",\"area\":\"s1\"},{\"id\":\"s3\",\"kind\":\"fetch\",\"title\":\"Read 2021 mean wind speed from ERA5\",\"ask\":\"2021 mean 10 m wind speed from ERA5, one value per month\",\"area\":\"s1\"},{\"id\":\"s4\",\"kind\":\"compare\",\"title\":\"Compare the two archives\",\"of\":[\"s2\",\"s3\"]}],\"choices\":[{\"step\":\"s2\",\"what\":\"Statistic\",\"value\":\"mean per month\"}]}",
  cells: "Example for temperature against elevation in ERA5 cells in the Alps: {\"steps\":[{\"id\":\"s1\",\"kind\":\"place\",\"title\":\"Find the Alps and widen by 100 km\",\"name\":\"Alps\",\"widenKm\":100},{\"id\":\"s2\",\"kind\":\"fetch\",\"title\":\"Read 1991–2020 mean temperature in each grid cell\",\"ask\":\"1991–2020 mean 2 m temperature, one value per grid cell\",\"area\":\"s1\"},{\"id\":\"s3\",\"kind\":\"elevation\",\"title\":\"Read elevation for those cells\",\"of\":\"s2\"},{\"id\":\"s4\",\"kind\":\"relate\",\"title\":\"Find how temperature changes with elevation\",\"x\":\"s3\",\"y\":\"s2\"}],\"choices\":[{\"step\":\"s1\",\"what\":\"Widening\",\"value\":\"100 km\"}]}.",
};
/** The one worked example this question matches, or '' for none. */
export function exampleFor(question) {
  const q = String(question ?? '');
  if (/\b(thunder)?storms?\b|\bdust\s+storms?\b|\bheat\s*waves?\b|\bstorm\s+days?\b/i.test(q)) return EXAMPLES.storms;
  if (/\bCMIP\d*\b|\bensemble\b|\bclimate models?\b/i.test(q)) return EXAMPLES.models;
  if (/\bstations?\b/i.test(q)) return EXAMPLES.stations;
  if (/\belevation\b|\baltitude\b/i.test(q)) return EXAMPLES.cells;
  if (/\bcompare\b/i.test(q)) return EXAMPLES.compare;
  return '';
}

/* One strong-model request per draft or change, for now (the person's call,
   2026-11-02): with the lab answering in 10+ minutes, five rounds could keep a
   page waiting most of an hour. A rejected draft is reported with the
   checker's reason instead of being retried. */
export const STEP_DRAFT_ROUNDS = 1;

/* A reports step keeps only the NOAA types the person named (in the question,
   the change asked for, or the list being revised). Otherwise code picks the
   types from the measurements. The model read "thunderstorm" as Thunderstorm
   Wind alone, which dropped wind and rain reports that confirm storm days
   (Phoenix 10 of 13, not the paper's 12; 2026-12-03). */
function keepNamedTypes(steps, text, current) {
  const said = text.toLowerCase();
  for (const step of steps) {
    if (step.kind !== 'reports' || !Array.isArray(step.types)) continue;
    const before = current?.find((s) => s.id === step.id && s.kind === 'reports')?.types ?? [];
    const named = step.types.filter((type) => before.includes(type) || said.includes(String(type).toLowerCase()));
    if (named.length) step.types = named; else delete step.types;
  }
}

async function makeSteps(question, current, instruction, opts = {}) {
  const ask = opts.inferImpl ?? infer;
  const rounds = opts.rounds ?? STEP_DRAFT_ROUNDS;
  const pins = new Map((current ?? []).filter((s) => s.source != null)
    .map((s) => [s.id, { kind: s.kind, source: s.source }]));
  const clean = current?.map(({ source: _source, reference: _reference, ...step }) => step);
  let prior = null, lastError = 'the model did not return a valid step list';
  for (let attempt = 1; attempt <= rounds; attempt++) {
    const example = exampleFor(question);
    const prompt = `${MENU}${example === EXAMPLES.storms ? STORM_MENU : ''}${example ? `\n${example}` : ''}` +
      (opts.uploads?.length ? '\nTo check, validate or compare the uploaded file against an archive: place, fetch (the file), fetch (the archive), compare for a series or difference-map {of:[two fetch ids]} for a map. For a map, both fetch asks must request one value per grid cell for the same measurement and time period. Name the archive in the archive fetch\'s ask if the question names one. Never write the file variable name; code chooses it.' : '') +
      `\nQuestion: ${question}` +
      (opts.pinned?.length ? `\nThe person set these archives: ${opts.pinned.join(', ')}. ` +
        'The first reading step must use one of them (ghcn means points, cmip6 means model-runs, ' +
        'hadcrut5 means observations, any other archive means fetch).' : '') +
      (opts.uploads?.length ? opts.uploads.map((family) =>
        `\nThe person uploaded ${family.title}: ${family.fileVariables?.map((variable) =>
          `${variable.name} (= ${variable.measurement ?? '?'}, ${variable.units ?? 'unknown units'})`).join(', ') ||
          'variables not mapped'}, ${family.coverage?.start && family.coverage?.end
          ? `${family.coverage.start} to ${family.coverage.end}` : 'no dated coverage'}.`).join('') : '') +
      (clean ? `\nCurrent steps: ${JSON.stringify(clean)}\nChange: ${instruction}` : '') +
      (prior ? `\nPrevious JSON: ${prior}\nFix these errors: ${lastError}` : '');
    let data, response;
    /* The service failing (killed at its 600 s cap, unreachable, an HTTP
       error) is not a bad draft. Feeding it back as "fix these errors" waits
       out the cap again, up to every round: a live draft, 2026-11-02, was
       killed at 600 s on its first round. Stop at once and say so. */
    try {
      response = await ask(prompt, { model: STRONG_MODEL, timeoutMs: opts.timeoutMs ?? EFFORT['extra-hard'].inferTimeoutMs });
    } catch (e) {
      return { ok: false, unavailable: true, timedOut: !!e.timedOut, steps: [], choices: [],
        attempts: attempt, error: e.message, pinsDropped: [] };
    }
    try {
      prior = typeof response === 'string' ? response : JSON.stringify(response);
      data = extractJSON(prior);
    } catch (e) { lastError = e.message; continue; }
    if (Array.isArray(data.steps) && data.steps.some((step) => step.kind === 'event' && step.source !== undefined)) {
      lastError = 'event steps cannot name a source'; continue;
    }
    const steps = Array.isArray(data.steps)
      ? data.steps.map(({ source: _source, reference: _reference, ...step }) => step) : data.steps;
    const checked = checkSteps(steps);
    if (!checked.ok) { lastError = checked.errors.join('; '); continue; }
    keepNamedTypes(steps, `${question} ${instruction ?? ''}`, current);
    if (!opts.uploads?.length) {
      const ruleError = applyArchiveRule(steps, opts.pinned);
      if (ruleError) { lastError = ruleError; continue; }
    }
    const pinsDropped = [];
    for (const [id, pin] of pins) {
      const target = steps.find((s) => s.id === id && s.kind === pin.kind);
      if (target) target.source = pin.source;
      else pinsDropped.push(id);
    }
    if (opts.uploads?.length) {
      const ruleError = applyArchiveRule(steps, opts.pinned, opts.uploads);
      if (ruleError) { lastError = ruleError; continue; }
    }
    const choices = Array.isArray(data.choices) ? data.choices.filter((c) =>
      steps.some((s) => s.id === c.step) && typeof c.what === 'string' &&
      (typeof c.value === 'string' || typeof c.value === 'number')) : [];
    return { ok: true, steps, choices, attempts: attempt, pinsDropped };
  }
  return { ok: false, steps: [], choices: [], attempts: rounds, error: lastError, pinsDropped: [] };
}

export const draftSteps = (question, opts) => makeSteps(question, null, null, opts);
export const reviseSteps = (question, steps, instruction, opts) =>
  makeSteps(question, steps, instruction, opts);
