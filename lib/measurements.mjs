// lib/measurements.mjs
//
// Which measurements a question names, and how to ask about them one at a time.
//
// One question reads one variable. That is what the reader does and what the
// planner's SCHEMA says: `variable` is a string. A question naming two was not
// refused for naming two -- it reached the model, which answered with two, and
// `"variable" must be a string, got object` was fed back as a correction to
// retry. Every round made the same true statement about the same clear
// question, and the person waited through all of them to be told about a
// schema.
//
// Which words name a measurement is a lookup, not a judgement, so it belongs
// here rather than in a prompt -- the model/code split in AI.md. The planner
// prompt already teaches these same phrases to the model in English; the point
// of reading them in code is that the question can be narrowed BEFORE a round
// is spent, the way `relativeDate` already is in plan().

/**
 * Phrases that name a measurement, mapped to the GRIB short name.
 *
 * Deliberately the vocabulary the prompt already teaches and nothing more. A
 * wider table would split questions on words the reader cannot then answer,
 * which is a worse failure than the one this fixes: the person would get two
 * buttons, one of which leads nowhere.
 *
 * Order is irrelevant -- matching sorts by length, so a phrase containing
 * another phrase wins. See `measurementsIn`.
 */
export const MEASUREMENT_PHRASES = {
  /* The prompt: "TMP temperature". Its aliases come from the catalog's own
     entry for 2 m temperature, so a question that worked there works here. */
  'temperature': 'TMP',
  'temp': 'TMP',
  'how hot': 'TMP',
  'how cold': 'TMP',
  /* The prompt, verbatim: '"how much rain", "rainfall", "precipitation" all
     mean APCP.' */
  'precipitation': 'APCP',
  'rainfall': 'APCP',
  'rain': 'APCP',
  'how much rain': 'APCP',
  /* "dew point temperature" must beat "temperature", which the length sort
     handles, and is why the long form is listed as well as the short. */
  'dew point temperature': 'DPT',
  'dew point': 'DPT',
  'relative humidity': 'RH',
  'specific humidity': 'SPFH',
  'humidity': 'RH',
  'heat index': 'HINDEX',
  'feels like': 'HINDEX',
  'apparent temperature': 'HINDEX',
  'wind chill': 'WCHILL',
  /* The magnitude, not a component. These mapped to UGRD, which is how a
     signed east-west component came to be answered as a wind speed -- see
     lib/derived.mjs for why the combination cannot happen after the
     reduction. */
  'wind speed': 'WIND',
  'wind gust': 'GUST',
  'wind gusts': 'GUST',
  'gust': 'GUST',
  'gusts': 'GUST',
  'gusty': 'GUST',
  'how gusty': 'GUST',
  'wind': 'WIND',
  /* A named component is not the speed. Without these, "u-wind" matched
     "wind" and the asked-vs-planned check rejected a correct UGRD draft
     (tools/test-season-dates.mjs, 2026-12-02). Longest match wins, so these
     beat "wind". */
  'u-wind': 'UGRD',
  'u wind': 'UGRD',
  'eastward wind': 'UGRD',
  'east-west wind': 'UGRD',
  'zonal wind': 'UGRD',
  'v-wind': 'VGRD',
  'v wind': 'VGRD',
  'northward wind': 'VGRD',
  'north-south wind': 'VGRD',
  'meridional wind': 'VGRD',
  'pressure': 'PRES',
  'cloud cover': 'TCDC',
  'visibility': 'VIS',
  'snow depth': 'SNOD',
  'snow': 'SNOD',
};

/* Explicitly unsupported quantities must be recognised before the model can
   turn one into a weather variable that happens to be available. */
export const UNHELD_PHRASES = {
  'air quality': 'air-quality', 'air pollution': 'air-quality',
  'PM2.5': 'air-quality', 'PM10': 'air-quality', 'ozone': 'air-quality',
  'NO2': 'air-quality', 'AQI': 'air-quality', 'smog': 'air-quality',
  'soil moisture': 'soil moisture', 'salinity': 'salinity',
  'streamflow': 'streamflow', 'river discharge': 'river discharge',
  'sea level': 'sea level', 'UV index': 'UV index',
  'evapotranspiration': 'evapotranspiration',
  'sea-surface temperature': 'sea-surface temperature',
  'sea surface temperature': 'sea-surface temperature',
  'solar radiation': 'solar radiation', 'lightning': 'lightning',
};

/* Longest first, so "dew point temperature" is consumed before "temperature"
   can match inside it -- otherwise one measurement reads as two and a question
   that needed no splitting gets split. */
const BY_LENGTH = Object.keys(MEASUREMENT_PHRASES)
  .sort((a, b) => b.length - a.length);
const UNHELD_BY_LENGTH = Object.keys(UNHELD_PHRASES)
  .sort((a, b) => b.length - a.length);

/* What may sit between two measurements and still leave them a list. Anything
   else -- a verb, a preposition, a clause -- means the two are related rather
   than enumerated, and the question is the model's to read. */
const CONNECTIVE = /^(?:\s*,\s*|\s+and\s+|\s+or\s+|\s*&\s*|\s*,\s*and\s+|\s*,\s*or\s+)$/;

/* A phrase matches on whole words only: "temp" must not fire inside
   "temporary" or "attempt", and "rain" must not fire inside "drainage" or
   "terrain" -- the last of which is where a region name lives. */
const wordBounded = (phrase) =>
  new RegExp(`(?<![A-Za-z0-9])${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}(?![A-Za-z0-9])`, 'gi');

export function unheldIn(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = [];
  for (const phrase of UNHELD_BY_LENGTH)
    for (const m of text.matchAll(wordBounded(phrase))) {
      const start = m.index, end = start + m[0].length;
      if (!found.some(f => start < f.end && end > f.start))
        found.push({ phrase: m[0], label: UNHELD_PHRASES[phrase], start, end });
    }
  return found.sort((a, b) => a.start - b.start);
}

/**
 * Every measurement the text names, in the order it names them.
 *
 * Overlaps resolve to the longest phrase, and a measurement named twice is
 * reported once -- "the temperature, and the temperature trend" asks about one
 * field, so splitting it would produce a second question identical to the
 * first.
 *
 * @returns [{ variable, phrase, start, end }], ordered by position in the text
 */
export function measurementsIn(text) {
  if (typeof text !== 'string' || !text) return [];
  const unheld = unheldIn(text);

  /* Claimed character spans, so a longer phrase blocks the shorter ones inside
     it. Matching longest-first and recording what it consumed is what makes
     that work without a second pass. */
  const taken = [];
  const overlaps = (s, e) => taken.some((t) => s < t.end && e > t.start);
  const found = [];

  for (const phrase of BY_LENGTH) {
    for (const m of text.matchAll(wordBounded(phrase))) {
      const start = m.index, end = m.index + m[0].length;
      if (overlaps(start, end) || unheld.some((u) => start < u.end && end > u.start)) continue;
      taken.push({ start, end });
      found.push({ variable: MEASUREMENT_PHRASES[phrase], phrase: m[0], start, end });
    }
  }

  found.sort((a, b) => a.start - b.start);

  /* One entry per variable: the first mention is the one whose position and
     wording the rewrite uses. */
  const seen = new Set();
  return found.filter((f) => !seen.has(f.variable) && seen.add(f.variable));
}

/* An unavailable word can describe the circumstances of a held quantity.
   Keep it in unheldIn for vocabulary matching, but do not call it the answer
   quantity when it sits in a "during ... storm/event" clause. Other mixed
   requests still need a refusal rather than silently dropping a quantity. */
export function requestedUnheldIn(text) {
  const unheld = unheldIn(text);
  if (!unheld.length) return unheld;
  const held = measurementsIn(text);
  if (!held.length) return unheld;
  return unheld.filter(u => !held.some(h => {
    if (h.end < u.start) {
      const after = text.slice(h.end, u.start);
      const rest = text.slice(u.end);
      return /\bduring\b/i.test(after) && /\b(?:storm|event|episode)\b/i.test(rest);
    }
    if (u.end < h.start) {
      const before = text.slice(0, u.start);
      const between = text.slice(u.end, h.start);
      return /\bduring\b/i.test(before) &&
        /\b(?:storm|event|episode)\b[^,]*,/i.test(between);
    }
    return false;
  }));
}

/**
 * Narrow a question to its first measurement, and say what is left to ask.
 *
 * The rewrite rather than a re-ask, because the second question must be the
 * SAME question: same window, same place, same operation. "the 96th percentile
 * of temperature and precipitation over Florida from 2018 through 2025" becomes
 * that sentence twice, once per measurement, with everything else identical.
 *
 * Only a LIST is split. Two measurements joined by a clause -- "temperature
 * where precipitation was highest" -- is one question about two fields, and
 * answering it twice answers it neither time. The test is adjacency: nothing
 * but a connective between them.
 *
 * @returns { question, deferred: [{ variable, phrase, question }] }
 *          `question` is the original string, untouched, when there is nothing
 *          to split -- which is the overwhelmingly common case.
 */
export function splitMeasurements(text) {
  const none = { question: text, deferred: [] };
  if (typeof text !== 'string') return none;

  const found = measurementsIn(text);
  if (found.length < 2) return none;

  /* The run of measurements starting at the first: each must be separated from
     the one before by a connective and nothing else. A question whose second
     measurement sits in a clause stops the run, and a run of one is no list. */
  const run = [found[0]];
  for (let i = 1; i < found.length; i++) {
    if (!CONNECTIVE.test(text.slice(found[i - 1].end, found[i].start))) break;
    run.push(found[i]);
  }
  if (run.length < 2) return none;

  /* One span, replaced by one phrase. Taking the whole span rather than
     deleting the others is what keeps the connectives from being left behind
     as "temperature and over Florida". */
  const head = text.slice(0, run[0].start);
  const tail = text.slice(run[run.length - 1].end);
  const ask = (phrase) => head + phrase + tail;

  return {
    question: ask(run[0].phrase),
    /* The one being answered, in the same shape as the ones that are not.
       Without it the client only ever learns about the OTHERS, so once you
       follow a deferred measurement the list of measurements is empty and
       there is no way back -- the one-way door reported 2026-10-05. The full
       set is `[asked, ...deferred]`, and it does not change as you travel
       between them. */
    asked: { variable: run[0].variable, phrase: run[0].phrase,
      question: ask(run[0].phrase) },
    deferred: run.slice(1).map((m) => ({
      variable: m.variable, phrase: m.phrase, question: ask(m.phrase),
    })),
  };
}
