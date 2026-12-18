// lib/planner.mjs
//
// Natural language -> DataQuery. The model never sees, computes or emits a byte
// offset, a chunk key or an array index: it selects a dataset, a variable and a
// reduction, and everything below that line is deterministic.
//
// Dates, seasons and place names are parsed WITHOUT the model. A 3B model is
// good at "summer rainfall" -> which variable, and bad at arithmetic and
// calendars. Handing it only the fuzzy part is the main reliability lever.

import './env.mjs';
import { detectRegion, findRegion, regionBbox, regionGeometry } from './gazetteer.mjs';
import { fromLegacy, toLegacy, validateStages, stagesPrompt } from './stages.mjs';
import { SOURCE_FAMILIES, familiesFor, candidatesFor, describeSource, sourceOverview,
  coverageEnd, subCellNote, seriesLengthFor, MAX_SERIES, answerable } from './source-templates.mjs';
import { geocodeDetailed } from './geocode.mjs';
import { infer, FAST_MODEL, STRONG_MODEL } from './infer.mjs';
import { splitMeasurements, measurementsIn, requestedUnheldIn } from './measurements.mjs';
import { critique } from './critic.mjs';
import { profileFor } from './effort.mjs';
import { asksForMap } from './map-words.mjs';
import { mapCells, MIN_MAP_CELLS, widerMapQuery, overlapMapQuery } from './map-cells.mjs';

const SEASONS = {
  summer: [6, 7, 8], jja: [6, 7, 8],
  winter: [12, 1, 2], djf: [12, 1, 2],
  spring: [3, 4, 5], mam: [3, 4, 5],
  fall: [9, 10, 11], autumn: [9, 10, 11], son: [9, 10, 11],
};
/* The season words name the opposite quarter south of the equator; the codes
   (djf, jja, ...) name months and stay as they are. */
const SOUTHERN_SEASONS = {
  summer: [12, 1, 2], winter: [6, 7, 8], spring: [9, 10, 11],
  fall: [3, 4, 5], autumn: [3, 4, 5],
};
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];

/* ── deterministic pre-parse ─────────────────────────────────────────────── */

/**
 * The dates one period of a series is read over.
 *
 * expandCadence keeps a yearly period whole -- 2019-01-01 to 2019-12-31 --
 * because the period is the year and its label says so, and the month filter
 * rides on the query. The Zarr reader picks its time chunks from the period's
 * dates and applies the months only while folding, so "each summer" fetched
 * all twelve months and kept three: summer 2019 over Phoenix read 122 chunks
 * where 32 answer it, and a 24-summer series spent 386 s on 2,838 chunks.
 *
 * Narrowed to the months' span inside the period, which is monthWindow's
 * rule: one contiguous span narrows, a span that wraps the year end or skips
 * a month keeps the period whole and lets the filter work. A period over more
 * than one year is left alone. Null when the period holds none of the months.
 */
export function narrowWindow(window, months) {
  if (!months?.length || !window?.start || !window?.end) return window;
  const year = Number(window.start.slice(0, 4));
  if (Number(window.end.slice(0, 4)) !== year) return window;
  const span = monthWindow([year, year], months);
  if (span.start === `${year}-01-01` && span.end === `${year}-12-31`) return window;
  const start = window.start > span.start ? window.start : span.start;
  const end = window.end < span.end ? window.end : span.end;
  return start > end ? null : { ...window, start, end };
}

export function preParse(text, { now = new Date(), hemisphere = 'north' } = {}) {
  const t = text.toLowerCase();
  const hints = { years: null, months: null, season: null, region: null, q: null,
    cadenceHours: null };
  if (/\btrend\b|\bwarm(?:ed|ing)?\s+(?:fastest|most)\b|\bchange\s+per\s+(?:year|decade)\b/.test(t))
    hints.op = 'trend';

  /* A coarser reading of the same archive, asked for in words.
   *
   * The rung ladder has always existed and has always been reachable only by
   * clicking it on the cost card. Somebody who writes "ERA5 6th hour" has
   * already said what they want; planning the hourly store anyway costed a real
   * question at 400 GB where the rung answers it in 67.
   *
   * Deterministic, for the reason the dates are: a cadence in words is a fact
   * about the sentence, not a judgement, and a model asked to infer it would
   * sometimes decide a question about "the 6th wettest day" wanted six-hourly
   * data. The `hour` in the pattern is what keeps those apart. */
  const cadence = t.match(
    /\b(?:every\s+)?(\d{1,2}|six|twelve|three)(?:st|nd|rd|th)?[-\s]*(?:hours?|hourly|h)\b/);
  if (cadence) {
    const word = { six: 6, twelve: 12, three: 3 }[cadence[1]];
    const n = word ?? Number(cadence[1]);
    /* One-hourly is the default, so naming it asks for nothing; and a number
       that is not a plausible cadence is more likely part of the question. */
    if (Number.isFinite(n) && n > 1 && n <= 24) hints.cadenceHours = n;
  }

  /* Any plausible year, not just 19xx/20xx -- a year outside the data must be
     SEEN so it can be reported, rather than vanishing and silently running the
     full range. */
  const YEAR = '(1[5-9]\\d{2}|2[01]\\d{2})';

  const range = t.match(new RegExp(`\\b${YEAR}\\s*(?:-|–|—|to|through|until|thru)\\s*${YEAR}\\b`));
  const splitRange = t.match(new RegExp(
    `\\b${YEAR}\\s*[-–—/]\\s*(\\d{2})\\s*(?:to|through|until|thru|[-–—])\\s*` +
    `${YEAR}\\s*[-–—/]\\s*(\\d{2})\\b`));
  const splitYearRange = splitRange &&
    Number(splitRange[2]) === (Number(splitRange[1]) + 1) % 100 &&
    Number(splitRange[4]) === (Number(splitRange[3]) + 1) % 100;
  const singles = [...t.matchAll(new RegExp(`\\b${YEAR}\\b`, 'g'))].map((m) => Number(m[1]));

  if (splitYearRange) {
    hints.years = [Number(splitRange[1]), Number(splitRange[3]) + 1];
  } else if (range) {
    hints.years = [Number(range[1]), Number(range[2])].sort((a, b) => a - b);
  } else if (singles.length === 1) {
    const y = singles[0];
    /* "since 2010" / "after 2010" / "from 2010" is open-ended forward;
       "before 1999" / "up to 1999" is open-ended backward. */
    if (new RegExp(`\\b(?:since|after|from|onwards?|beyond)\\b[^0-9]{0,12}${y}`).test(t))
      hints.years = [y, null];
    else if (new RegExp(`\\b(?:before|prior to|up to|until|through)\\b[^0-9]{0,12}${y}`).test(t))
      hints.years = [null, y];
    else hints.years = [y, y];
  } else if (singles.length > 1) {
    hints.years = [Math.min(...singles), Math.max(...singles)];
  }

  /* Season or explicit month */
  for (const [name, months] of Object.entries(SEASONS)) {
    if (new RegExp(`\\b${name}${name === 'winter' ? 's?' : ''}\\b`).test(t)) {
      hints.season = name;
      hints.months = (hemisphere === 'south' && SOUTHERN_SEASONS[name]) || months;
      break;
    }
  }
  if (!hints.months) {
    /* EVERY month named, in calendar order -- not the first one found.
       Stopping at the first answered "October and November" with October
       alone: the right shape of answer, about half the question, and nothing
       on screen to say so.

       "may" is the one that cannot be matched on the word alone, because it is
       also a modal verb, and the old calendar-order loop made that worse than
       a miss: in "July 2018, though it may be warmer", may (index 4) was found
       before july (index 6) and the break took it, so the question named one
       month and was answered about another. It counts as a month only where a
       month can stand -- before a year, before a comma or a list word, or at
       the end of the clause -- and never where a verb follows it. */
    const found = [];
    for (let i = 0; i < 12; i++) {
      const name = MONTHS[i];
      const hit = name === 'may'
        ? /\bmay\b(?=\s*(?:$|[,.;)]|\d{4}|and\b|or\b|to\b|through\b|until\b))/.test(t)
        : new RegExp(`\\b${name}\\b`).test(t);
      if (hit) found.push(i + 1);
    }
    if (found.length) hints.months = found;
  }

  /* A stated month-to-month range is continuous, including the months between
     its ends. A month filter would discard those middle months.

     Either end may be a bare year: "from 2000 up to August 2026" ends in August
     2026, and was read as August of every year. A month named at an end is
     where the asker chose to stop, so the period it cuts is kept (boundMonths;
     see expandCadence). */
  const monthNames = MONTHS.join('|');
  const ranged = t.match(new RegExp(
    `\\b(?:from\\s+)?(?:(${monthNames})\\s+)?${YEAR}\\s*` +
    `(?:-|–|—|/|up\\s+to|to|through|until|thru)\\s*(?:(${monthNames})\\s+)?${YEAR}\\b`));
  /* Year to year with no month at either end is not this case; "winter
     2020–2021" must still reach the season branch below. */
  const monthRange = ranged && (ranged[1] || ranged[3]) ? ranged : null;
  if (monthRange) {
    const startYear = Number(monthRange[2]), endYear = Number(monthRange[4]);
    const startMonth = monthRange[1] ? MONTHS.indexOf(monthRange[1]) + 1 : 1;
    const endMonth = monthRange[3] ? MONTHS.indexOf(monthRange[3]) + 1 : 12;
    if (startYear < endYear || (startYear === endYear && startMonth <= endMonth)) {
      hints.years = [startYear, endYear];
      hints.window = {
        start: `${startYear}-${pad2(startMonth)}-01`,
        end: `${endYear}-${pad2(endMonth)}-${pad2(lastDay(endYear, endMonth))}`,
      };
      hints.boundMonths = { start: !!monthRange[1], end: !!monthRange[3] };
      hints.months = null;
    }
  } else {
    const monthRun = t.match(new RegExp(
      `\\b(?:from\\s+)?(${monthNames})\\s*(?:to|through|thru|until|[-–—])\\s*(${monthNames})\\b`))
      || t.match(new RegExp(`\\bbetween\\s+(${monthNames})\\s+and\\s+(${monthNames})\\b`));
    if (monthRun) {
      const first = MONTHS.indexOf(monthRun[1]), last = MONTHS.indexOf(monthRun[2]);
      const months = [];
      for (let m = first; ; m = (m + 1) % 12) {
        months.push(m + 1);
        if (m === last) break;
      }
      hints.months = months;
    }
  }
  if (!monthRange && !splitYearRange && hints.season && hints.months?.[0] === 12) {
    /* The Dec–Feb season crosses the year: winter or djf in the north,
       summer or djf in the south. */
    const seasonRange = t.match(new RegExp(
      `\\b${hints.season}\\s+${YEAR}\\s*[-–—/]\\s*(?:${YEAR}|(\\d{2}))\\b`));
    const bareWinter = t.match(new RegExp(
      `\\b${hints.season}\\s+${YEAR}\\b(?!\\s*[-–—/]\\s*\\d)`));
    let startYear, endYear;
    if (seasonRange) {
      startYear = Number(seasonRange[1]);
      endYear = seasonRange[2] ? Number(seasonRange[2])
        : Math.floor(startYear / 100) * 100 + Number(seasonRange[3]);
      if (endYear < startYear) endYear += 100;
      if (endYear !== startYear + 1) startYear = null;
    } else if (bareWinter && hints.years?.[0] === hints.years?.[1]) {
      endYear = Number(bareWinter[1]);
      startYear = endYear - 1;
    }
    if (startYear != null) {
      /* NOAA NCEI, "Meteorological Versus Astronomical Seasons", and the Met
         Office, "When does winter start?", define winter as Dec–Feb. The DJF
         label uses the Jan/Feb year (also tested in test-templates.mjs). */
      hints.years = [startYear, endYear];
      hints.window = {
        start: `${startYear}-12-01`,
        end: `${endYear}-02-${pad2(lastDay(endYear, 2))}`,
      };
    }
  }

  /* Explicit ISO dates bound a whole window, even when both dates share a
     month or year. A single ISO date still reaches the day parser below. */
  const isoRange = t.match(new RegExp(
    `\\b(?:from\\s+)?${YEAR}-(\\d{2})-(\\d{2})\\s*(?:to|through|until|thru|[-–—])\\s*` +
    `${YEAR}-(\\d{2})-(\\d{2})\\b`));
  if (isoRange) {
    const startYear = Number(isoRange[1]), startMonth = Number(isoRange[2]);
    const startDay = Number(isoRange[3]), endYear = Number(isoRange[4]);
    const endMonth = Number(isoRange[5]), endDay = Number(isoRange[6]);
    const start = `${startYear}-${pad2(startMonth)}-${pad2(startDay)}`;
    const end = `${endYear}-${pad2(endMonth)}-${pad2(endDay)}`;
    if (startMonth >= 1 && startMonth <= 12 && endMonth >= 1 && endMonth <= 12 &&
        startDay >= 1 && startDay <= lastDay(startYear, startMonth) &&
        endDay >= 1 && endDay <= lastDay(endYear, endMonth) && start <= end) {
      hints.years = [startYear, endYear];
      hints.window = { start, end };
      hints.months = null;
    } else {
      /* Two dates were named but are not one window (a day the month lacks,
         or an end before the start). Nothing smaller is read in their place:
         falling through used to make the first date a single day, or the two
         month names a month filter, and answer a question nobody asked. The
         hint says why, so the planner can ask instead. */
      hints.months = null;
      hints.badRange = { start, end,
        reason: start > end ? 'the end is before the start' : 'one of the dates does not exist' };
    }
  }

  /* A full date at each end is one window, including the days across a year
     boundary. The year scan alone sees both years but would read all of them.
     Use the same calendar check as ISO dates: an impossible day or a backward
     pair must never become a plausible-looking window. */
  /* Ordinals ("1st", "15th") and every dash the other branches accept; the
     capture groups are unchanged by either. */
  const ORD = '(?:st|nd|rd|th)?';
  const fullDateRange = t.match(new RegExp(
    `\\b(?:from|between)\\s+(\\d{1,2})${ORD}\\s+(${monthNames})\\s+${YEAR}\\s*` +
    `(?:to|and|until|through|[-–—])\\s*(\\d{1,2})${ORD}\\s+(${monthNames})\\s+${YEAR}\\b`))
    || t.match(new RegExp(
      `\\b(?:from|between)\\s+(${monthNames})\\s+(\\d{1,2})${ORD},?\\s+${YEAR}\\s*` +
      `(?:to|and|until|through|[-–—])\\s*(${monthNames})\\s+(\\d{1,2})${ORD},?\\s+${YEAR}\\b`));
  if (fullDateRange) {
    const us = MONTHS.includes(fullDateRange[1]);
    const startYear = Number(fullDateRange[3]), endYear = Number(fullDateRange[6]);
    const startMonth = MONTHS.indexOf(fullDateRange[us ? 1 : 2]) + 1;
    const endMonth = MONTHS.indexOf(fullDateRange[us ? 4 : 5]) + 1;
    const startDay = Number(fullDateRange[us ? 2 : 1]);
    const endDay = Number(fullDateRange[us ? 5 : 4]);
    const start = `${startYear}-${pad2(startMonth)}-${pad2(startDay)}`;
    const end = `${endYear}-${pad2(endMonth)}-${pad2(endDay)}`;
    if (startDay >= 1 && startDay <= lastDay(startYear, startMonth) &&
        endDay >= 1 && endDay <= lastDay(endYear, endMonth) && start <= end) {
      hints.years = [startYear, endYear];
      hints.window = { start, end };
      hints.months = null;
    } else {
      /* Two dates were named but are not one window (a day the month lacks,
         or an end before the start). Nothing smaller is read in their place:
         falling through used to make the first date a single day, or the two
         month names a month filter, and answer a question nobody asked. The
         hint says why, so the planner can ask instead. */
      hints.months = null;
      hints.badRange = { start, end,
        reason: start > end ? 'the end is before the start' : 'one of the dates does not exist' };
    }
  }

  /* A range of days within one named month is inclusive. The year can be
     elsewhere in the question, but must be unambiguous. */
  let dayRange = null;
  if (hints.years?.[0] && hints.years[0] === hints.years[1]) {
    const mNames = MONTHS.join('|');
    dayRange = t.match(new RegExp(
      `\\b(?:from\\s+)?(?<start>\\d{1,2})\\s+(?<month>${mNames})\\s*` +
      `(?:to|[-–—])\\s*(?<end>\\d{1,2})\\s+(?<otherMonth>${mNames})\\b`))
      || t.match(new RegExp(
        `\\b(?:from\\s+)?(?<start>\\d{1,2})\\s*(?:to|[-–—])\\s*` +
        `(?<end>\\d{1,2})\\s+(?<month>${mNames})\\b`))
      || t.match(new RegExp(
        `\\b(?<month>${mNames})\\s+(?<start>\\d{1,2})\\s*(?:to|[-–—])\\s*` +
        `(?<end>\\d{1,2})\\b`));
    if (dayRange && !hints.window) {
      const { start, end, month, otherMonth } = dayRange.groups;
      const y = hints.years[0], m = MONTHS.indexOf(month) + 1;
      const first = Number(start), last = Number(end);
      if ((!otherMonth || otherMonth === month) && first >= 1 && first <= last &&
          last <= lastDay(y, m)) {
        hints.window = {
          start: `${y}-${pad2(m)}-${pad2(first)}`,
          end: `${y}-${pad2(m)}-${pad2(last)}`,
        };
        hints.months = [m];
      }
    }
  }

  /* A specific day, when one is named.
   *
   * Without this every question collapses to a month or a year, and a source
   * that stores one cycle per file can only decline: "how much rain fell on 11
   * August 2024" became the whole of August, which a single HRRR file cannot
   * answer and should not pretend to. Accepts "11 August 2024",
   * "August 11 2024", "11/8/2024" is deliberately NOT accepted -- day-first and
   * month-first are ambiguous and guessing wrong is silent. */
  if (!isoRange && !dayRange && !fullDateRange && hints.years && hints.years[0] &&
      hints.years[0] === hints.years[1]) {
    const y = hints.years[0];
    const mNames = MONTHS.join('|');
    const dmy = t.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${mNames})\\b`));
    const mdy = t.match(new RegExp(`\\b(${mNames})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`));
    const iso = t.match(new RegExp(`\\b${y}-(\\d{2})-(\\d{2})\\b`));

    let month = null, day = null;
    if (iso) { month = Number(iso[1]); day = Number(iso[2]); }
    else if (dmy) { day = Number(dmy[1]); month = MONTHS.indexOf(dmy[2]) + 1; }
    else if (mdy) { month = MONTHS.indexOf(mdy[1]) + 1; day = Number(mdy[2]); }

    if (month && day && day >= 1 && day <= lastDay(y, month)) {
      hints.day = { year: y, month, day };
      hints.months = [month];
    }
  }

  /* Percentile: "95th percentile", "p95", "median" */
  const pth = t.match(/\b(\d{1,2}(?:\.\d+)?)\s*(?:th|st|nd|rd)?\s*percentile\b/) || t.match(/\bp(\d{2})\b/);
  if (pth) hints.q = Number(pth[1]);
  else if (/\bmedian\b/.test(t)) hints.q = 50;

  /* Relative dates.
   *
   * Every phrase with one unambiguous meaning is resolved here, against a clock
   * the caller can supply so this stays testable. The rest are only recorded,
   * so the verifier can say it cannot resolve them rather than letting the
   * window fall through to the whole archive.
   *
   * This is a scan rather than an if/else chain because a question may name
   * more than one period: "two months ago ... last month" is a comparison, and
   * the chain kept only the later phrase and answered about one month. Matches
   * are ordered by where they appear, which is also the order a chart axis
   * wants.
   *
   * `window` is an explicit date range, used in preference to years and months
   * because a relative span crosses month ends and neither of those can say so. */
  if (!hints.years) {
    const iso = (d) => d.toISOString().slice(0, 10);
    const shift = (d, n) => new Date(d.getTime() + n * 86400000);
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    /* Counts may be spelled out, since that is how people ask. */
    const NUM_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
      seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
    const NUM = '(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\\d{1,2})';
    const toNum = (s) => NUM_WORDS[s] ?? Number(s);

    const oneDay = (d) => ({ start: iso(d), end: iso(d) });
    /* The whole calendar month, which is what people mean by "last month" --
       not the previous thirty days. */
    const month = (y, m) => ({
      start: iso(new Date(Date.UTC(y, m, 1))),
      end: iso(new Date(Date.UTC(y, m + 1, 0))),
    });
    const year = (y) => ({ start: `${y}-01-01`, end: `${y}-12-31` });

    const MATCHERS = [
      [/\byesterday\b|\blast night\b/g, () => oneDay(shift(today, -1))],
      [/\btoday\b|\bthis morning\b|\btonight\b/g, () => oneDay(today)],
      [/\b(?:last|past|previous)\s+(\d{1,3})\s+days?\b/g,
        (m) => ({ start: iso(shift(today, -Number(m[1]))), end: iso(shift(today, -1)) })],
      [/\b(?:last|past|previous)\s+week\b/g,
        () => ({ start: iso(shift(today, -7)), end: iso(shift(today, -1)) })],
      [/\b(?:last|past|previous)\s+month\b/g,
        () => month(today.getUTCFullYear(), today.getUTCMonth() - 1)],
      [/\b(?:last|past|previous)\s+year\b/g, () => year(today.getUTCFullYear() - 1)],
      [/\bthis\s+year\b/g, () => year(today.getUTCFullYear())],
      [new RegExp(`\\b(${NUM})\\s+months?\\s+ago\\b`, 'g'),
        (m) => month(today.getUTCFullYear(), today.getUTCMonth() - toNum(m[1]))],
      [new RegExp(`\\b(${NUM})\\s+years?\\s+ago\\b`, 'g'),
        (m) => year(today.getUTCFullYear() - toNum(m[1]))],
    ];

    const hits = [];
    for (const [re, resolve] of MATCHERS)
      for (const m of t.matchAll(re)) hits.push({ at: m.index, w: resolve(m) });
    hits.sort((a, b) => a.at - b.at);

    const seen = new Set();
    const windows = [];
    for (const h of hits) {
      const key = `${h.w.start}..${h.w.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      windows.push({ label: labelFor(h.w), start: h.w.start, end: h.w.end });
    }

    if (windows.length) {
      hints.windows = windows;
      /* The single-window fields keep their exact previous meaning, so every
         existing caller is untouched. */
      hints.window = { start: windows[0].start, end: windows[0].end };
      hints.years = [
        Number(windows[0].start.slice(0, 4)),
        Number(windows[windows.length - 1].end.slice(0, 4)),
      ];
      if (windows.length === 1) {
        const w = windows[0];
        if (w.start === w.end) {
          hints.day = {
            year: Number(w.start.slice(0, 4)),
            month: Number(w.start.slice(5, 7)),
            day: Number(w.start.slice(8, 10)),
          };
          hints.months = [hints.day.month];
        } else if (isWholeMonth(w)) {
          hints.months = [Number(w.start.slice(5, 7))];
        }
      }
    }
  }

  /* A cadence phrase asks for one figure per step across the range, not one
     figure for the range. "mean rainfall each month from the beginning of 2026
     until now" was answered with a single number for January to September, and
     the word "month" was dropped without a word about it.
   *
     Parsed here rather than asked of the model for the same reason every other
     date is: it is a literal phrase, and a model owning it would answer one
     number on one run and nine on the next. The range it expands across is not
     known until verify() has resolved and clamped the window, so only the step
     is recorded here. */
  const CADENCE = [
    /* A count first, so "every 10 days" is not read as "per day". */
    [/\b(?:each|every|per)\s+(\d{1,3})\s+(day|week|month|year)s?\b/, null],
    [/\b(?:each|every|per)\s+day\b|\bdaily\b|\bday[-\s]by[-\s]day\b/, 'day'],
    [/\b(?:each|every|per)\s+week\b|\bweekly\b|\bweek[-\s]by[-\s]week\b/, 'week'],
    [/\b(?:each|every|per)\s+month\b|\bmonthly\b|\bmonth[-\s]by[-\s]month\b/, 'month'],
    [/\b(?:each|every|per)\s+quarter\b|\bquarterly\b/, 'quarter'],
    [/\b(?:each|every|per)\s+season\b|\bseasonal(?:ly)?\b|\bby\s+season\b/, 'season'],
    [/\b(?:each|every|per)\s+year\b|\byearly\b|\bannual(?:ly)?\b|\byear[-\s]by[-\s]year\b/, 'year'],
  ];
  for (const [re, name] of CADENCE) {
    const m = t.match(re);
    if (!m) continue;
    hints.cadence = name ?? `${m[1]} ${m[2]}s`;
    break;
  }

  /* Whatever is left is genuinely vague and must not be guessed at. */
  if (!hints.years && /\b(last|past|previous|this)\s+(decade|summer|winter|spring|fall|autumn)\b/.test(t))
    hints.relativeDate = (t.match(/\b(last|past|previous|this)\s+\w+/) || [])[0];
  if (!hints.years && /\b(recently|lately|nowadays|these days)\b/.test(t))
    hints.relativeDate = 'recently';

  const coordinates = pointIn(text);
  if (coordinates) {
    hints.point = coordinates.point;
    hints.unknownPlace = null;
  } else {
    const region = detectRegion(text);
    if (region) hints.region = region.name;
    else hints.unknownPlace = unknownPlaceIn(text);
  }

  return hints;
}

/* A coordinate pair names one place. Bare numbers require decimal points so
   years and other integer pairs cannot silently become a location. */
function pointIn(text) {
  const number = '[-+]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)';
  const directional = text.match(
    /(?<![\d.])(\d+(?:\.\d+)?|\.\d+)\s*°?\s*([NS])\s*,?\s+(\d+(?:\.\d+)?|\.\d+)\s*°?\s*([EW])\b/i);
  const named = directional ? null : text.match(new RegExp(
    `\\b(?:lat|latitude)\\s+(${number})\\s*,?\\s+(?:lon|longitude)\\s+(${number})(?![\\d.])`, 'i'));
  const bare = directional || named ? null : text.match(
    /(?<![\d.])([-+]?\d+\.\d+)\s*,\s*([-+]?\d+\.\d+)(?![\d.])/);
  if (!directional && !named && !bare) return null;

  const latText = directional ? directional[1] : (named ?? bare)[1];
  const lonText = directional ? directional[3] : (named ?? bare)[2];
  const lat = directional && directional[2].toUpperCase() === 'S'
    ? -Number(latText) : Number(latText);
  const lon = directional && directional[4].toUpperCase() === 'W'
    ? -Number(lonText) : Number(lonText);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;

  const latHemisphere = lat < 0 || latText.startsWith('-') ? 'S' : 'N';
  const lonHemisphere = lon < 0 || lonText.startsWith('-') ? 'W' : 'E';
  return {
    point: { lat, lon },
    label: `${latText.replace(/^[-+]/, '')} ${latHemisphere}, ` +
      `${lonText.replace(/^[-+]/, '')} ${lonHemisphere}`,
  };
}

/* Words that look like place names but are not, so a question is not rejected
   for containing a capital letter. */
const NOT_A_PLACE = new Set([
  'give', 'show', 'what', 'when', 'where', 'how', 'the', 'a', 'an', 'me', 'i',
  'is', 'was', 'were', 'in', 'on', 'at', 'of', 'for', 'and', 'or', 'to', 'from',
  'hottest', 'coldest', 'wettest', 'driest', 'average', 'mean', 'max', 'min',
  'total', 'median', 'percentile', 'rain', 'rainfall', 'precipitation', 'temp',
  'temperature', 'sea', 'surface', 'day', 'days', 'year', 'years', 'month',
  'months', 'summer', 'winter', 'spring', 'fall', 'autumn', 'last', 'past',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december', 'per', 'cell', 'map', 'over',
  'across', 'during', 'between', 'each', 'every', 'much', 'many', 'did', 'does',
  'fell', 'it', 'there', 'variability', 'wind', 'speed',
]);

/**
 * A capitalised word that is not a known region and not a common word. Used to
 * tell "I do not have an outline for Vietnam" apart from "no place was named",
 * because the first must be refused and the second may legitimately mean
 * everywhere.
 */
function unknownPlaceIn(text) {
  /* A word at the start of a sentence is capitalised by grammar, not because
     it names anywhere, so its capitalisation carries no information at all.
     Without this the list had to grow a stopword for every verb anyone might
     open with: "Using ERA5 hourly 2-m temperature..." reported the place as
     "Using", and "Calculate the mean for Iowa" reported "Calculate" -- both
     of which were then handed to the model as a fact to trust, and shown to a
     person as "I could not place Using".
     Skipping the position rather than blocklisting the words covers Compute,
     Identify, Determine, Plot, Compare and every other opener at once. */
  const sentenceStarts = new Set();
  for (const m of text.matchAll(/(?:^|[.!?]\s+)([A-Z][a-z]{2,})/g))
    sentenceStarts.add(m.index + m[0].length - m[1].length);

  const words = [...text.matchAll(/\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})*/g)];
  for (const m of words) {
    const w = m[0];
    if (sentenceStarts.has(m.index)) continue;
    if (NOT_A_PLACE.has(w.toLowerCase())) continue;
    if (detectRegion(w)) continue;
    return w;
  }
  return null;
}

/**
 * The stages a question states outright, read from the question itself.
 *
 * This exists because a 4B model would not assemble them reliably however
 * clearly it was asked. It was told the shape, shown a worked example, handed
 * its own rejected draft and given the exact stage to add, and still returned a
 * query with no stages -- so "daily" fell through to the breakdown reading and
 * asked for eleven thousand periods.
 *
 * Deriving them here is not a workaround, it is this project's own rule:
 * "the model makes semantic judgements, and code does everything that can be
 * got wrong by arithmetic" (AI.md). Which archive holds 2-m temperature is a
 * judgement. That "daily maximum ... 95th percentile for each date" means
 * resample-then-group is structure, already sitting in the words.
 *
 * Deliberately narrow. It returns null unless the question says so plainly,
 * because a wrong stage is worse than an absent one: it would silently answer a
 * different question. The caller only consults it when the breakdown reading is
 * arithmetically impossible anyway.
 */
const RESAMPLE_OP = [
  [/\b(maximum|max|highest|hottest|warmest|peak)\b/, 'max'],
  [/\b(minimum|min|lowest|coldest|coolest)\b/, 'min'],
  [/\b(mean|average)\b/, 'mean'],
  [/\b(total|sum|accumulated)\b/, 'sum'],
];

/* Phrases that mean "one value per position in the calendar, across years". */
const PER_DATE = /\b(climatolog\w*|throughout the year|through the year|each date|by date|per date|each day of the year|day of the year|across the year|seasonal cycle|annual cycle)\b/i;
const PER_MONTH = /\b(each month of the year|monthly climatolog\w*|by month of the year)\b/i;

export function deriveStages(question, hints, draft = {}) {
  if (!question || !hints?.cadence) return null;
  const t = String(question).toLowerCase();

  /* The op for the bucket comes from the words around the cadence: "daily
     maximum temperature" is a maximum per day. Without one there is nothing to
     derive -- "daily temperature" does not say how to combine the hours.

     Every occurrence is tried, not just the first. "Using ERA5 HOURLY 2-m
     temperature data, ... of DAILY MAXIMUM temperature" contains two cadence
     words, and the first carries no op: taking only the first match found
     nothing and derived nothing. The words are also tied to the cadence that
     was actually detected, so a question about "day" does not get its op from
     the word "hourly" three clauses away. */
  const WORDS = { hour: 'hourly|hours?', day: 'daily|days?', month: 'monthly|months?' };
  const word = WORDS[hints.cadence];
  if (!word) return null;

  /* Within each occurrence, the op word AFTER the cadence word wins ("daily
     total", "daily minimum"), the nearest first; a word before it is the
     fallback ("maximum daily temperature"). Searching the whole window in
     RESAMPLE_OP order read "average daily total precipitation" as a daily
     mean, because "average" is listed before "total" (planner benchmark C2,
     2026-11-03). */
  const opIn = (text, fromEnd) => {
    const words = text.split(/\s+/).filter(Boolean);
    const order = fromEnd ? [...words].reverse() : words;
    for (const w of order) {
      const hit = RESAMPLE_OP.find(([r]) => r.test(w));
      if (hit) return hit;
    }
    return null;
  };
  let found = null;
  const re = new RegExp(`((?:\\w+\\s+){0,2})\\b(?:${word})\\b((?:\\s+\\w+){0,3})`, 'g');
  for (const m of t.matchAll(re)) {
    const hit = opIn(m[2], false) ?? opIn(m[1], true);
    if (hit) { found = hit; break; }
  }
  if (!found) return null;

  const stages = [{ kind: 'resample', every: hints.cadence, op: found[1] }];

  /* The second stage only when the question asks for a position in the
     calendar. "Daily maximum in Paris in 2015" is a resample and nothing more. */
  const by = PER_MONTH.test(t) ? 'month' : (PER_DATE.test(t) ? 'monthday' : null);
  if (by) {
    const op = draft.op ?? (hints.q != null ? 'percentile' : 'mean');
    stages.push({
      kind: 'group', by, op,
      ...(op === 'percentile' ? { q: draft.q ?? hints.q ?? 95 } : {}),
    });
  }
  return stages;
}

/* ── model call ──────────────────────────────────────────────────────────── */

const SCHEMA = {
  type: 'object',
  properties: {
    source: { type: 'string' },        /* a family id, or a full http(s) URL */
    variable: { type: 'string' },      /* a GRIB short name, e.g. TMP or APCP */
    level: { type: 'string' },
    /* `region` loses its enum: with a bbox fallback the model is no longer
       confined to six names, and an enum of every place on earth is not a
       thing that fits in a prompt. */
    region: { type: 'string' },
    bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
    op: { type: 'string', enum: ['mean', 'min', 'max', 'sum', 'count', 'std', 'percentile', 'trend'] },
    q: { type: 'number' },
    over: { type: 'string', enum: ['per-cell', 'whole-area'] },
    /* How many numbers the answer needs, which `over` cannot express: it says
       whether to collapse space, not time. Measured against both models -- the
       8B sets it correctly on 4 of 5 breakdown questions once the rule and
       examples are in the prompt and 2 of 5 without them, and the 27B on 5 of 5
       either way. Free text rather than an enum because the vocabulary is open
       ("quarterly", "3 months", "10 days") and normalizeStep collapses it. */
    per: { type: ['string', 'null'] },
    /* The ordered transformations applied to the series. Optional: a plain
       question has none. lib/stages.mjs owns what is legal inside each entry;
       this only has to let a well-formed list through the transport check. */
    stages: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind:  { type: 'string', enum: ['resample', 'group'] },
          every: { type: 'string' },
          by:    { type: 'string' },
          op:    { type: 'string' },
          q:     { type: 'number' },
        },
        required: ['kind', 'op'],
      },
    },
  },
  /* `op` is NOT required. It is the SPATIAL collapse -- how the cells of a
     region become one number per timestep -- and when `stages` carry the whole
     computation the model has nothing left to put in it. qwen3.5:4b worked that
     out and answered `op: null`, which was correct reasoning and was rejected
     on transport as a missing field, so a perfectly good draft never reached
     the verifier. verify() defaults it instead. */
  required: ['source', 'variable', 'over'],
  additionalProperties: false,
};
const POINT_SCHEMA = {
  ...SCHEMA,
  properties: { ...SCHEMA.properties, region: {}, bbox: {} },
  required: ['source', 'variable'],
};
export { SCHEMA as DRAFT_SCHEMA, POINT_SCHEMA as POINT_DRAFT_SCHEMA };

/**
 * What the model is told about coverage, derived from the catalog.
 *
 * These lines used to be hand-written, and they went stale the moment ERA5
 * landed: the prompt said "Only gfs covers places outside North America" while
 * the generated source list directly above it called ERA5 the default outside
 * North America. The model was being given a contradiction and then retried
 * for getting it wrong.
 */
export function coverageRules() {
  const global = [], regional = [];
  for (const f of SOURCE_FAMILIES) {
    const b = f.coverage.bbox;
    (b[0] <= -179 && b[2] >= 179 ? global : regional).push(f.id);
  }
  const spans = [...SOURCE_FAMILIES]
    .sort((a, b) => a.coverage.start.localeCompare(b.coverage.start))
    .map((f) => `${f.id} ${f.coverage.start.slice(0, 4)}` +
      `-${f.coverage.end ? f.coverage.end.slice(0, 4) : 'now'}`)
    .join(', ');
  return `  - Pick a source that covers the region AND the dates asked about. ` +
    `Anywhere on earth: ${global.join(', ')}. North America only: ` +
    `${regional.join(', ')}. Coverage: ${spans}.`;
}

export function buildPrompt(question, hints, extraFamilies = []) {
  const describe = (f, mine) =>
    `  ${f.id}  ${f.title}${mine ? ' (yours)' : ''} - ${f.note ?? ''} ` +
    `Variables: ${f.fileVariables
      ? f.fileVariables.map((v) => `${v.name}${v.measurement ? ` (= ${v.measurement}, ${v.units ?? 'units unknown'})` : ` (${v.units ?? 'units unknown'})`}`).join(', ')
      : answerable(f).join(', ')}.`;
  /* Archives the asker described are listed alongside the built-ins, because a
     source the model cannot see is a source it cannot name -- and it would
     instead pick the nearest catalog family, answering a different question
     with an archive nobody chose. Marked "(yours)" so the model can tell which
     ones this project has probed and which it has only been told about. */
  const families = [
    ...SOURCE_FAMILIES.map((f) => describe(f, false)),
    ...extraFamilies.map((f) => describe(f, true)),
  ].join('\n');

  return `You translate a climate question into a query. Reply with JSON only.

Data sources you may name:
${families}

You may also give a full https:// URL to a GRIB2 file instead of a source id,
if you know one that answers the question better. Never invent a URL for the
sources listed above -- name the id and the path is built for you.

Fields:
  source   - a source id from the list, or a full https:// URL
  variable - a GRIB short name: TMP temperature, APCP precipitation,
             DPT dew point, RH humidity, SPFH specific humidity,
             HINDEX heat index ("feels like" in heat),
             WCHILL wind chill ("feels like" in cold), UGRD/VGRD wind components,
             WIND wind speed (the magnitude of both components), GUST wind gust,
             PRES pressure
  level    - "surface", "2 m above ground", or "10 m above ground"
  region   - the place named in the question, in plain words
  bbox     - [minLon, minLat, maxLon, maxLat] for that place
  op       - one of mean, min, max, sum, count, std, percentile, trend
             trend is the least-squares change per year, for questions
             asking where something increased or decreased most
  q        - only when op is percentile: the percentile, 0-100
  over     - "per-cell" for a map of values, "whole-area" for one number
  per      - the step of a breakdown over time, or null

Rules:
${coverageRules()}
  - "how much rain", "rainfall", "precipitation" all mean APCP.
  - "wind gust", "gusts", "gusty" mean GUST. "wind speed", "how windy",
    "wind" mean WIND, the magnitude sqrt(UGRD^2 + VGRD^2), unless they
    name a gust. Name a component only if the question asks for a direction
    component specifically.
  - The app computes measurements that a source does not store. Name the
    measurement asked for, never its input components.
  - A question asking for one number is whole-area.
${hints.point ? '  - The extracted point settles the place. Set over to "whole-area"; do not supply a region or bbox.\n' : ''}  - Ignore dates entirely; they are handled elsewhere.
  - How many numbers does the question want? One, unless it asks for a
    breakdown over time. "each month", "monthly", "quarterly", "by season",
    "every 10 days" each ask for one figure per step: set "per" to that step.
    Otherwise set "per" to null. Name the step only -- never list the periods,
    the dates are worked out for you.

Examples of "per":
  "mean rainfall in Iowa in June"          -> per: null
  "mean rainfall each month in Iowa"       -> per: "month"
  "rainfall quarterly in Iowa"             -> per: "quarter"
  "rainfall in Iowa broken down by season" -> per: "season"
  "rainfall every 10 days in Iowa"         -> per: "10 days"
  "wettest day in Iowa in 2020"            -> per: null    (one figure, not a breakdown)

${stagesPrompt()}

Already extracted for you (trust these, do not contradict them):
${JSON.stringify(hints)}

Question: ${question}

JSON:`;
}


/**
 * How many periods a cadence may produce.
 *
 * "each hour since 2020" is forty-five thousand of them, and a chart of that is
 * not a chart. A year of months, a month of days and two years of quarters all
 * fit well inside this.
 */
export const MAX_PERIODS = Number(process.env.HYDROINQUIRE_MAX_PERIODS) || 60;

const DAY = 86400000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const atUTC = (s) => Date.parse(`${String(s).slice(0, 10)}T00:00:00Z`);

/** The steps a breakdown can use, spelled however a person or a model said it. */
export const STEPS = ['day', 'week', 'month', 'quarter', 'season', 'year'];

/**
 * A step named in words becomes a unit and a count.
 *
 * The vocabulary is open -- "quarterly", "quarter", "3 months" and "every 10
 * days" are all the same request phrased differently, and a model asked for
 * this field answered "quarterly" on one prompt and "quarter" on another. The
 * arithmetic downstream needs one shape, so the synonyms are collapsed here
 * rather than duplicated wherever a step is used.
 *
 * @returns { unit, n } or null when nothing recognisable was said.
 */
export function normalizeStep(raw) {
  const s = String(raw ?? '').toLowerCase().trim();
  if (!s || s === 'null' || s === 'none' || s === 'false') return null;
  /* A count first: "10 days" must not be read as "day". */
  const counted = s.match(/(\d{1,3})\s*[-\s]?\s*(day|week|month|year)s?/);
  if (counted) return { unit: counted[2], n: Number(counted[1]) };
  if (/^(day|daily)/.test(s)) return { unit: 'day', n: 1 };
  if (/^(week|weekly)/.test(s)) return { unit: 'week', n: 1 };
  if (/^(month|monthly)/.test(s)) return { unit: 'month', n: 1 };
  if (/^(quarter|quarterly)/.test(s)) return { unit: 'month', n: 3 };
  if (/^(season|seasonal)/.test(s)) return { unit: 'season', n: 1 };
  if (/^(year|yearly|annual)/.test(s)) return { unit: 'year', n: 1 };
  return null;
}

/* Meteorological seasons, keyed by the month they start in. DJF is read as
   belonging to the year it ends in, which is how people say it. */
const SEASON_OF = { 11: 'DJF', 2: 'MAM', 5: 'JJA', 8: 'SON' };

/**
 * A range and a step become one window per whole step.
 *
 * Only periods that fall entirely inside the range are kept, which is what
 * "skip the month that has not finished" means -- and it drops the ragged
 * period at the start for the same reason. September 1-14 is not a month, and
 * charting it beside eight whole ones would read as a collapse in rainfall
 * that never happened.
 *
 * Two cuts are not ragged. A year is whole when it holds every month the
 * question reads (opts.months): "summers 1979–2024" runs June 1979 to August
 * 2024, and both of those summers are complete. And a month the asker named
 * at an end (opts.keepStart / keepEnd) is where they chose to stop, so that
 * period is kept, clipped to the range and labelled with its months --
 * "2026 (Jan–Aug)" -- so it is not read as a whole one.
 *
 * @param step a string ("month", "quarterly", "10 days") or a normalized
 *        { unit, n }.
 * @param opts { months, keepStart, keepEnd }
 * @returns { windows } or { error }
 */
export function expandCadence(range, step, { months = null, keepStart = false, keepEnd = false } = {}) {
  const s = (step && typeof step === 'object') ? step : normalizeStep(step);
  if (!s) return { error:
    `I do not know how to break an answer down by "${step}". ` +
    `I can step by ${STEPS.join(', ')}, or by a count of those (for example "10 days").` };

  const from = atUTC(range.start), to = atUTC(range.end);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from)
    return { error: `${range.start} to ${range.end} is not a range I can divide` };

  const name = s.n > 1 ? `${s.n} ${s.unit}s` : s.unit;
  const out = [];
  const over = () => out.length > MAX_PERIODS;
  const push = (a, b, label) => {
    if (a >= from && b <= to) { out.push({ label, start: isoDay(a), end: isoDay(b) }); return; }
    const lo = Math.max(a, from), hi = Math.min(b, to);
    if (hi < lo) return;
    const clipped = { start: isoDay(lo), end: isoDay(hi) };
    /* Every month the question reads lies inside the range: whole, as asked. */
    const holdsMonths = s.unit === 'year' && months?.length &&
      Array.from({ length: s.n }, (_, k) => new Date(a).getUTCFullYear() + k).every((y) =>
        months.every((m) => Date.UTC(y, m - 1, 1) >= from && Date.UTC(y, m, 0) <= to));
    if (holdsMonths) { out.push({ label, ...clipped }); return; }
    if ((a < from && keepStart) || (b > to && keepEnd))
      out.push({ label: `${label} (${MONTH_SHORT[new Date(lo).getUTCMonth()]}–` +
        `${MONTH_SHORT[new Date(hi).getUTCMonth()]})`, ...clipped });
    /* Otherwise not a whole period. */
  };
  const plain = (a, b) => labelFor({ start: isoDay(a), end: isoDay(b) });

  if (s.unit === 'day' || s.unit === 'week') {
    const len = (s.unit === 'week' ? 7 : 1) * s.n;
    for (let t = from; t <= to && !over(); t += len * DAY) {
      const b = t + (len - 1) * DAY;
      push(t, b, len === 1 ? plain(t, b) : `${isoDay(t)}..${isoDay(b)}`);
    }
  } else if (s.unit === 'month') {
    const d = new Date(from);
    let y = d.getUTCFullYear();
    /* Blocks that divide the year are aligned to it, so "quarterly" means
       Jan-Mar and not whatever three months the range happens to open on. */
    let m = 12 % s.n === 0 ? Math.floor(d.getUTCMonth() / s.n) * s.n : d.getUTCMonth();
    while (!over()) {
      const a = Date.UTC(y, m, 1), b = Date.UTC(y, m + s.n, 0);
      if (a > to) break;
      push(a, b, s.n === 1 ? plain(a, b)
        : s.n === 3 ? `Q${Math.floor(m / 3) + 1} ${y}`
        : `${MONTH_SHORT[m]}-${MONTH_SHORT[(m + s.n - 1) % 12]} ${y}`);
      m += s.n;
      while (m > 11) { m -= 12; y++; }
    }
  } else if (s.unit === 'season') {
    const standard = months?.length === 3 &&
      [[12, 1, 2], [3, 4, 5], [6, 7, 8], [9, 10, 11]]
        .some(season => season.every((m, i) => months[i] === m));
    if (months?.length && !standard) {
      /* A named month run is one season per year, even when it straddles two
         meteorological quarters. A wrapping run belongs to its ending year. */
      const first = months[0], last = months.at(-1);
      const wraps = first > last;
      const label = `${MONTH_SHORT[first - 1]}–${MONTH_SHORT[last - 1]}`;
      for (let y = new Date(from).getUTCFullYear() - 1; !over(); y++) {
        const a = Date.UTC(y, first - 1, 1);
        if (a > to) break;
        const b = Date.UTC(y + Number(wraps), last, 0);
        if (b < from) continue;
        out.push({ label: `${label} ${y + Number(wraps)}`,
          start: isoDay(Math.max(a, from)), end: isoDay(Math.min(b, to)) });
      }
    } else {
      /* Anchored on the December before the range, so a winter that starts in the
         previous year is still a whole season and is not silently dropped. */
      let y = new Date(from).getUTCFullYear() - 1, m = 11;
      while (!over()) {
        const a = Date.UTC(y, m, 1), b = Date.UTC(y, m + 3, 0);
        if (a > to) break;
        if (!months?.length || [0, 1, 2].some((n) => months.includes((m + n) % 12 + 1)))
          push(a, b, `${SEASON_OF[m]} ${m === 11 ? y + 1 : y}`);
        m += 3;
        while (m > 11) { m -= 12; y++; }
      }
    }
  } else if (s.unit === 'year') {
    for (let y = new Date(from).getUTCFullYear(); !over(); y += s.n) {
      const a = Date.UTC(y, 0, 1), b = Date.UTC(y + s.n, 0, 0);
      if (a > to) break;
      push(a, b, s.n === 1 ? String(y) : `${y}-${y + s.n - 1}`);
    }
  } else {
    return { error: `I do not know how to step by "${s.unit}"` };
  }

  if (out.length > MAX_PERIODS)
    return { error:
      `that asks for more than ${MAX_PERIODS} periods of ${name}, which is more ` +
      `series than one answer can carry. Ask for a coarser step or a shorter range.` };
  if (out.length === 0)
    return { error:
      `there is no whole ${name} inside ${range.start} to ${range.end}. ` +
      `A period only counts once it has finished.` };
  return { windows: out, step: s };
}

/**
 * A bbox the model supplied, checked as far as arithmetic allows.
 *
 * This cannot tell you whether the box is really Vietnam -- nothing here can,
 * and a well-formed box in the wrong place will answer confidently about
 * somewhere else. It can refuse the failures that are detectable: coordinates
 * off the globe, an inverted or empty box, the whole planet standing in for
 * "I could not place that", and a box that crosses the antimeridian.
 *
 * That last one is not the model being wrong. Russia and Fiji genuinely
 * produce [-180, ..., 180] as their extent, and Natural Earth reports exactly
 * the same, because a rectangle in degrees cannot express a shape that wraps.
 * Refusing with a reason lets the person narrow the question; accepting it
 * would read the whole globe and call it Russia.
 */
export function checkBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4)
    return { ok: false, why: 'a bbox is four numbers: minLon, minLat, maxLon, maxLat' };
  if (!bbox.every((n) => Number.isFinite(n)))
    return { ok: false, why: 'a bbox must be four finite numbers' };

  const [minLon, minLat, maxLon, maxLat] = bbox;
  if (minLon < -180 || maxLon > 180) return { ok: false, why: 'longitude is outside -180..180' };
  if (minLat < -90 || maxLat > 90) return { ok: false, why: 'latitude is outside -90..90' };
  if (maxLon <= minLon || maxLat <= minLat)
    return { ok: false, why: 'the box is inverted or empty' };

  /* Area decides before the antimeridian, because a box that is wide in both
     directions is simply everywhere -- what a model produces when it cannot
     place somewhere. Russia's genuine extent is full-width but only 40 degrees
     tall, so it is 22% of the globe and falls through to the check below. */
  const frac = ((maxLon - minLon) / 360) * ((maxLat - minLat) / 180);
  if (frac > 0.5)
    return { ok: false, why: 'that box covers most of the planet, which is not a place' };

  if (maxLon - minLon > 350)
    return { ok: false, why:
      'that area crosses the antimeridian, so a rectangle cannot describe it. ' +
      'Ask about a region inside it instead' };

  return { ok: true };
}

/* ── verifier ────────────────────────────────────────────────────────────── */

export async function verify(draft, hints,
    { pinned = false, bboxLabel = null, families = null, question = null,
      extraFamilies = [], notePlace = null, now = new Date() } = {}) {
  const errors = [];
  const today = now.toISOString().slice(0, 10);
  const nowMs = now.getTime();

  /* Two dates that are not one period (preParse's badRange) are refused here,
     before anything is read: the years the scan also found would otherwise make
     a seven-day question a whole-year read. */
  if (hints.badRange)
    return { errors: [`the dates ${hints.badRange.start} and ${hints.badRange.end} are not one period: ` +
      `${hints.badRange.reason}. Name the period again.`] };

  const askedMeasurements = measurementsIn(question);
  const unheldMeasurements = requestedUnheldIn(question);
  if (unheldMeasurements.length ||
      (askedMeasurements.length && !askedMeasurements.some(m => m.variable === draft.variable))) {
    const named = unheldMeasurements.length ? unheldMeasurements.map(m => m.phrase)
      : askedMeasurements.map(m => m.phrase);
    return { errors: [`the question asks for ${named.join(' or ')}, but the draft answers ${draft.variable}`] };
  }

  /* Typed coordinates outrank every draft guess, including an incomplete box
     or a map scope. A point asks for one number from the covering cell. */
  if (hints.point)
    draft = { ...draft, region: null, bbox: null, over: 'whole-area' };
  else if (asksForMap(question))
    /* A model can choose a scalar while the person's wording explicitly asks
       for cells. The typed point above is stronger: it denotes one cell. */
    draft = { ...draft, over: 'per-cell' };

  const trendOverride = hints?.op === 'trend' && !(draft.stages?.length) &&
    draft.op !== 'trend' && String(draft.per ?? '').toLowerCase() !== 'year' &&
    hints.cadence !== 'year';
  if (trendOverride) draft = { ...draft, op: 'trend' };

  /* A year stage is a request for one value per year, which stages cannot
     express (`every` is hour|day|month, `by` is monthday|month) and which the
     model keeps writing anyway for "how did the yearly mean change". That is
     the per-year breakdown: per "year", no stages. The op comes from the stages
     or the draft, never `trend` -- across a year-by-year breakdown that would
     collapse each year to the slope of its own hours; the change over the years
     is the fitted line the page draws. Day and month stages are untouched. */
  if (Array.isArray(draft.stages) &&
      draft.stages.some((st) => st?.every === 'year' || st?.by === 'year')) {
    const named = [...draft.stages, draft].find((x) => x?.op && x.op !== 'trend');
    draft = { ...draft, stages: [], per: 'year', op: named?.op ?? 'mean',
      ...(named?.op === 'percentile' && named.q != null ? { q: named.q } : {}) };
  }
  /* Measured 2026-10-13: the MODIS Texas "where ... warm most" draft came
     back whole-area, which would hide the cells the person asked to locate.
     A bare "where" such as "rain where I live" says nothing about a map. */
  if (/\bwhere\b[^?!.]*\b(?:highest|lowest|fastest|most|least)\b/i.test(question ?? '') &&
      draft.over === 'whole-area' && !draft.per && !draft.windows &&
      !(draft.stages?.length))
    draft = { ...draft, over: 'per-cell' };
  /* The same question's other draft: plain `trend` with no stages, which the
     yearly cadence still breaks into one window per year -- each then collapsed
     to the slope of its own hours. A yearly breakdown of a trend is the yearly
     mean, with the change drawn as the fitted line. A per-cell trend with no
     yearly breakdown ("where did it warm most") is left alone. */
  if (draft.op === 'trend' && !(draft.stages?.length) &&
      (String(draft.per ?? '').toLowerCase() === 'year' || hints?.cadence === 'year'))
    draft = { ...draft, op: 'mean' };

  /* The spatial collapse. With stages present it is only "how do the cells of
     this region become one number per timestep", and the area average is the
     ordinary answer -- the stages then do the temporal work. Without stages
     there is nothing else computing anything, so a missing op is a real gap. */
  const OPS = ['mean', 'min', 'max', 'sum', 'count', 'std', 'percentile', 'trend'];
  const hasStages = Array.isArray(draft.stages) && draft.stages.length > 0;
  let op = draft.op ?? undefined;
  let spatialDefaulted = false;
  if (op == null && hasStages) { op = 'mean'; spatialDefaulted = true; }
  if (!OPS.includes(op))
    errors.push(op == null
      ? 'no calculation was named. Say which one -- mean, max, a percentile -- ' +
        'or give a "stages" list that computes it'
      : `unsupported reduction "${op}"`);

  let q = draft.q;
  if (op === 'percentile') {
    if (hints.q != null) q = hints.q;            /* the parser beats the model */
    if (!Number.isFinite(q) || q <= 0 || q >= 100)
      errors.push(`percentile must be between 0 and 100, got ${q}`);
  }

  /* 1. Region first: a source family cannot be chosen without an area to cover.

     The gazetteer is trusted where it knows a place -- those outlines were
     drawn deliberately, and a polygon mask beats a rectangle. Past that a
     model bbox is accepted, checked, and labelled on the card as
     model-supplied, because it is a weaker claim than a measured outline. */
  let region = null, bbox = null, geometry = null, bboxSource = null, placeName = null;
  let geocodeUnreachable = false;
  const named = draft.region && draft.region !== 'ALL' ? (hints.region || draft.region) : null;
  if (named) region = findRegion(named);

  if (hints.point) {
    const { lat, lon } = hints.point;
    bbox = [lon - 0.001, lat - 0.001, lon + 0.001, lat + 0.001]
      .map((n) => Number(n.toFixed(10)));
    placeName = pointIn(question ?? '')?.label ??
      `${Math.abs(lat)} ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon)} ${lon < 0 ? 'W' : 'E'}`;
    bboxSource = 'coordinates';
  } else if (region) {
    /* Best: a hand-drawn outline. A polygon mask beats a rectangle, and these
       six were drawn deliberately. */
    bbox = regionBbox(region);
    geometry = regionGeometry(region);
    bboxSource = 'gazetteer';
  } else if (named) {
    /* Next: look the name up. The model names the place; it does not supply
       coordinates, because asked for Vietnam's it answers with the Pacific. */
    const lookup = await geocodeDetailed(named);
    const found = lookup.hit;
    geocodeUnreachable = lookup.unreachable;
    if (geocodeUnreachable && asksForMap(question) && !hints.point)
      errors.push(`OpenStreetMap could not be reached to find ${named}'s outline, so the map cannot be cut to the place. Ask again in a moment.`);
    if (found) {
      const c = checkBbox(found.bbox);
      if (c.ok) {
        bbox = found.bbox; placeName = found.displayName;
        /* Two different strengths of claim, and the card says which: an
           outline masks to the place, a rectangle masks to a box around it.
           A rectangle around Iowa reaches into Illinois and Missouri, which
           are wetter -- measured, that read 10.6% high; masked to the
           outline, 7.8%. */
        if (found.geometry) { geometry = found.geometry; bboxSource = 'geocoder-outline'; }
        else bboxSource = 'geocoder';
      }
      else errors.push(`I found "${named}", but ${c.why}.`);
    } else if (draft.bbox) {
      /* Last: the model's own box, checked and labelled. Reached when the
         geocoder is unreachable or knows nothing by that name. */
      const c = checkBbox(draft.bbox);
      /* 'model' is the default because this branch is usually a model's own
       box. The form supplies a measured one -- a Natural Earth urban footprint
       or a GeoNames country outline -- and says so, because the card reports
       where the area came from and 'model' would be false. */
    if (c.ok) { bbox = draft.bbox; bboxSource = bboxLabel ?? 'model'; }
      else errors.push(`I could not look up "${named}", and the area given for it ${c.why}.`);
    } else {
      errors.push(`I could not find anywhere called "${named}".`);
    }
  } else if (draft.bbox) {
    const c = checkBbox(draft.bbox);
    if (c.ok) { bbox = draft.bbox; bboxSource = bboxLabel ?? 'model'; }
    else errors.push(
      `the area given for "${draft.region ?? 'that place'}" is unusable: ${c.why}`);
  } else {
    errors.push(
      `I could not place "${draft.region ?? hints.unknownPlace ?? 'that'}". ` +
      `Widening to the whole dataset would answer a different question than the one you asked.`);
  }

  /* "Winter in Johannesburg" is Jun–Aug. The hemisphere is known only once the
     place is, so the dates are parsed again from the question, south-side. */
  if (bbox && SOUTHERN_SEASONS[hints.season] && (bbox[1] + bbox[3]) / 2 < 0 && question) {
    const south = preParse(question, { now, hemisphere: 'south' });
    hints = { ...hints, years: south.years, months: south.months, window: south.window };
  }

  /* Likewise a relative date must not fall through to the full archive. */
  if (hints.relativeDate)
    errors.push(
      `I cannot resolve "${hints.relativeDate}" to dates. Name the years, ` +
      `for example "in 2015" or "from 2010 to 2020".`);

  /* Several periods named is a comparison: one figure per period, so they can
     be put side by side. A map per period is not comparable -- there is no
     cell-by-cell correspondence to read and nothing to chart -- so it is
     refused here rather than after the cost estimate. */
  let windows = hints.windows && hints.windows.length > 1 ? hints.windows : null;
  /* A cadence expands into periods further down, once the range is resolved and
     clamped -- but whether this is a series at all is already decided, and the
     map refusal below needs to know now. */
  /* The step can come from the question or from the model. preParse wins where
     it recognised the phrase: it is deterministic, so the same question cannot
     resolve two ways, and the model is the fallback for the phrasings no
     pattern here anticipated ("quarterly", "by season", "every 10 days" were
     all silently answered as one number before this). */
  /* A resample stage already spends the word "daily". "Daily maximum
     temperature for Paris 1991-2020, 95th percentile by date" is ONE
     climatology, not one answer per day -- read as a cadence it asks for
     eleven thousand periods and is refused by MAX_PERIODS, which is the same
     phrase read two ways. The stage list is explicit where the cadence is
     inferred, so the stage list wins. */
  let stageList = Array.isArray(draft.stages) ? draft.stages : [];
  const staged = stageList.some((st) => st?.kind === 'resample');
  const spokenStep = staged ? null : (hints.cadence ?? draft.per ?? null);
  let step = spokenStep ? normalizeStep(spokenStep) : null;
  if (spokenStep && !step)
    errors.push(
      `I cannot break an answer down by "${spokenStep}". I can step by ` +
      `${STEPS.join(', ')}, or by a count of those, for example "10 days".`);

  const wantsSeries = !!windows || !!step;
  if (wantsSeries && draft.over !== 'whole-area')
    errors.push(
      `${windows ? `comparing ${windows.length} periods`
        : `a figure per ${spokenStep}`} ` +
      `needs one number per period. A map per period comes with the time-steps ` +
      `(animation) work. Ask for one number per period or one map over the whole window.`);

  if (errors.length) return { errors };

  /* 2. Source second: needs the bbox and the variable to pick a family.

     A family id becomes a URL here; a URL the model gave is passed through and
     vetted by discovery, which is where every candidate is checked. */
  /* The window is needed to choose a source, not only to check one: HRRR does
     not reach 2010 and AORC does, and that is a property of the archive rather
     than of the model's choice. */
  const askedYears = hints.years ? [...hints.years] : null;
  /* "since 2010" / "before 1999" leave one bound null (see preParse) -- open
     forward or backward. Interpolating that null straight into a date string
     ("null-12-31") broke spans()'s year parsing (Number("null") is NaN, so
     every family looked ineligible, however wide its coverage). A missing
     start is stood in for by a date earlier than anything in the catalog; a
     missing end by the real, current date -- both real dates, not sentinels
     that need special-casing downstream.

     It follows a named day or month the same way query.time does (see the
     `time` below). The cost card prices query.time and the run tiles
     askedWindow, so the two must name the same dates: "January 1, 2015" was
     priced as one day and read as the whole of 2015 -- about 7 GB of NLDAS-3
     for a figure the card said cost 20 MB. monthWindow gives whole years when
     no month is named, so a year question is unchanged. It is still not clamped
     to any one archive's coverage, which is what lets a window wider than one
     archive be tiled. An open bound has no months to narrow, so it keeps the
     stand-in dates above. */
  const askedWindow = hints.window
    ? hints.window
    : hints.day
      ? { start: `${hints.day.year}-${pad2(hints.day.month)}-${pad2(hints.day.day)}`,
          end: `${hints.day.year}-${pad2(hints.day.month)}-${pad2(hints.day.day)}` }
      : askedYears
        ? (askedYears[0] != null && askedYears[1] != null
            ? monthWindow(askedYears, hints.months)
            : {
                start: askedYears[0] != null ? `${askedYears[0]}-01-01` : '1500-01-01',
                end: askedYears[1] != null ? `${askedYears[1]}-12-31` : today,
              })
        : null;

  let fam = null;
  const freeForm = /^https?:\/\//i.test(draft.source ?? '');
  if (!freeForm) {
    /* Declared families are looked up the same way the built-ins are, so a
       person's own archive can be pinned by id exactly as `aorc` can. */
    fam = [...SOURCE_FAMILIES, ...extraFamilies].find((f) => f.id === draft.source);
    if (!fam) {
      errors.push(`"${draft.source}" is not a source I know`);
      return { errors };
    }
    /* Every window, not their union: a family covering only the later period
       would otherwise pass and then fail at read time. */
    const mustCover = windows ?? [askedWindow];
    const coversAll = bbox
      ? mustCover.every((w) => familiesFor({ bbox, variable: draft.variable, time: w, extraFamilies })
          .some((f) => f.id === fam.id))
      : true;
    if (!coversAll) {
      /* Naming the alternative matters: this error is fed back to the model on
         the next round, and "wrong, try again" makes a 3B model guess again
         while "use gfs" makes it comply. */
      /* Families that cover EVERY window, not their union. Recommending one
         that reaches only half a comparison is how this message came to say
         "use era5 instead" about the source it had just refused: era5 covers
         the union July..August, but its record stops in July. Filtering the
         first window's already-ranked list keeps finest-first order. */
      const able = familiesFor({ bbox, variable: draft.variable, time: mustCover[0], extraFamilies })
        .filter((f) => mustCover.every((w) =>
          familiesFor({ bbox, variable: draft.variable, time: w, extraFamilies })
            .some((g) => g.id === f.id)));
      /* A stated window (a re-costing, a follow-up) parses no years, and the
         sentence then fell back to "no source covers that area and variable"
         when the area and the variable were fine and the dates were not. The
         stated window, or else the periods just checked, name the years. */
      const yearsOf = (a, b) => (a?.start
        ? [Number(String(a.start).slice(0, 4)), Number(String(b.end ?? b.start).slice(0, 4))]
        : null);
      const span = askedYears ?? yearsOf(askedWindow, askedWindow)
        ?? yearsOf(mustCover[0], mustCover.at(-1));
      const when = !span ? ''
        : span[0] == null ? ` before ${span[1]}`
        : span[1] == null ? ` since ${span[0]}`
        : span[0] === span[1] ? ` in ${span[0]}`
        : ` between ${span[0]} and ${span[1]}`;
      const measure = measurementsIn(question).find(m => m.variable === draft.variable)?.phrase
        ?? draft.variable;
      const place = hints.unknownPlace ?? hints.region ?? draft.region ?? 'that area';
      const variableMissing = !answerable(fam).includes(draft.variable);
      const areaMissing = bbox && (bbox[0] < fam.coverage.bbox[0] ||
        bbox[1] < fam.coverage.bbox[1] || bbox[2] > fam.coverage.bbox[2] ||
        bbox[3] > fam.coverage.bbox[3]);
      const holder = SOURCE_FAMILIES.find(f => answerable(f).includes(draft.variable) &&
        (!bbox || (bbox[0] >= f.coverage.bbox[0] && bbox[1] >= f.coverage.bbox[1] &&
          bbox[2] <= f.coverage.bbox[2] && bbox[3] <= f.coverage.bbox[3])));
      let reason;
      if (variableMissing) {
        const uploadMeasure = draft.variable === 'APCP' ? 'precipitation' : measure;
        reason = fam.upload
          ? `Your file has ${fam.fileVariables.map(v => v.name).join(', ')}, but no ${uploadMeasure}.`
          : `${fam.id.toUpperCase()} has no ${measure}. ` +
          (holder
            ? `${holder.id.toUpperCase()} has ${measure} ` +
              `${holder.coverage.bbox[0] <= -180 && holder.coverage.bbox[2] >= 180
                ? 'worldwide' : 'for the continental US'} from ${holder.coverage.start}.`
            : `No archive here holds ${measure} for ${place}.`);
      } else if (areaMissing) {
        if (fam.upload) {
          const [west, south, east, north] = fam.coverage.bbox;
          const latitude = `${Math.abs(south).toFixed(1)}–${Math.abs(north).toFixed(1)}° ${south < 0 ? 'S' : 'N'}`;
          const longitude = `${Math.abs(west).toFixed(1)}–${Math.abs(east).toFixed(1)}° ${west < 0 ? 'W' : 'E'}`;
          reason = `Your file covers ${latitude}, ${longitude}; ${place} is outside it.`;
        } else reason = /continental US/i.test(fam.note ?? '')
          ? `${fam.id.toUpperCase()} covers the continental US only; for ${place} ` +
            (able.length ? `use ${able[0].id.toUpperCase()}.` : `no archive here holds ${measure}${when}.`)
          : `${fam.id.toUpperCase()} does not cover ${place}; ` +
            (able.length ? `${able[0].id.toUpperCase()} does.` : `no archive here holds ${measure}${when}.`);
      } else {
        if (fam.upload) {
          const requested = mustCover.find(w => w &&
            (w.end < fam.coverage.start || w.start > fam.coverage.end)) ?? askedWindow;
          const windowLabel = requested.start === requested.end
            ? requested.start : `${requested.start}–${requested.end}`;
          reason = `Your file covers ${fam.coverage.start.slice(0, 10)}–${fam.coverage.end.slice(0, 10)}; you asked about ${windowLabel}.`;
        } else {
          const end = coverageEnd(fam.coverage, { now: nowMs });
          const bound = mustCover.find(w => w && (w.end < fam.coverage.start || w.start > end));
          const startLabel = fam.coverage.start.endsWith('-01-01')
            ? `in ${fam.coverage.start.slice(0, 4)}` : `on ${fam.coverage.start}`;
          const alternative = able.length
            ? `${able[0].id.toUpperCase()} covers ${place}${when}.`
            : `nothing here covers ${place}${when}.`;
          reason = bound?.end < fam.coverage.start
            ? `${fam.id.toUpperCase()} starts ${startLabel}; ${alternative}`
            : `${fam.id.toUpperCase()} ends in ${end.slice(0, 4)}; ${alternative}`;
        }
      }
      errors.push(reason + (!fam.upload && able.length ? ` Use ${able[0].id} instead.` : ''));
      return { errors };
    }
  }

  /* 3. Time third: validated against the family's coverage rather than a
        catalog entry. A forecast archive has a start and usually no end, so
        `null` means "still being produced" and today is the ceiling.

        A free-form URL has no coverage metadata, so there is nothing to check
        the requested years against. Rather than invent bounds, let discovery's
        covers() reject the file if it does not hold the window -- a measured
        answer instead of a guessed one. */
  const notes = [];
  if (trendOverride) notes.push('"trend" in the question: the map shows the change per year');
  if (spatialDefaulted)
    notes.push('the cells of the region are averaged into one value per ' +
      'timestep, and the daily and calendar steps are applied to that series');
  const asked = hints.years ? [...hints.years] : [null, null];
  let years;

  if (fam?.upload && fam.coverage.start === null && fam.coverage.end === null) {
    const thisYear = now.getUTCFullYear();
    years = [asked[0] ?? thisYear, asked[1] ?? thisYear];
    notes.push('the file has no dates');
  } else if (fam) {
    const covStart = Number(fam.coverage.start.slice(0, 4));
    const covEnd = Number(coverageEnd(fam.coverage, { now: nowMs }).slice(0, 4));
    const wanted = [asked[0] ?? covStart, asked[1] ?? covEnd];

    if (wanted[1] < covStart || wanted[0] > covEnd) {
      errors.push(
        `${fam.title} only covers ${covStart} to ${covEnd}, and you asked for ` +
        `${wanted[0] === wanted[1] ? wanted[0] : `${wanted[0]} to ${wanted[1]}`}`);
      return { errors };
    }

    years = [Math.max(wanted[0], covStart), Math.min(wanted[1], covEnd)];
    if (years[0] !== wanted[0] || years[1] !== wanted[1])
      notes.push(
        `you asked for ${wanted[0]} to ${wanted[1]}; ${fam.title} covers ` +
        `${covStart} to ${covEnd}, so this answer is for ${years[0]} to ${years[1]}`);
  } else {
    const thisYear = now.getUTCFullYear();
    years = [asked[0] ?? thisYear, asked[1] ?? thisYear];
  }

  /* A named day is a one-day window, which is what a single-cycle source can
     honestly answer. Everything else stays a month or a year window and will be
     declined by sources that hold only one cycle. */
  let time = hints.window
    ? hints.window
    : hints.day
      ? { start: `${hints.day.year}-${pad2(hints.day.month)}-${pad2(hints.day.day)}`,
          end: `${hints.day.year}-${pad2(hints.day.month)}-${pad2(hints.day.day)}` }
      : monthWindow(years, hints.months);

  /* Nothing here has tomorrow's data, and asking for it is not free.
   *
   * A bare year resolves to the whole calendar year, so "from the beginning of
   * 2026 until now" asked through 2026-12-31 and the series carried 432 NAM
   * cycles dated into the future -- a third of 1,460 files, every one a request
   * that cannot succeed, fetched before the answer could finish. The window was
   * also simply wrong: it claimed to cover months that have not happened.
   *
   * The year clamp above cannot catch this because it compares years, and the
   * horizon falls inside the current one. */
  const horizon = fam?.upload && fam.coverage.start === null ? null : fam
    ? coverageEnd(fam.coverage, { now: nowMs })
    : today;
  if (horizon && time.start > horizon) {
    errors.push(
      `${fam ? fam.title : 'this source'} has data through ${horizon}, and you ` +
      `asked about ${time.start} onwards, which has not happened yet.`);
    return { errors };
  }
  if (horizon && time.end > horizon) {
    notes.push(
      `you asked through ${time.end}; ${fam ? fam.title : 'this source'} has ` +
      `data through ${horizon}, so this answer ends there`);
    time = { start: time.start, end: horizon };
  }

  /* Now the range is settled, the cadence can be divided across it. Done here
     rather than in preParse because only this point knows how far the data
     actually reaches -- the last period has to be judged against the horizon,
     not against the clock. */
  if (step && !windows) {
    const spread = expandCadence(time, step, { months: hints.months,
      keepStart: !!hints.boundMonths?.start, keepEnd: !!hints.boundMonths?.end });
    if (spread.error) {
      /* The breakdown reading is arithmetically impossible here: "daily" across
         thirty years is eleven thousand answers and nobody asks for that. So the
         word described a resampling step, and the question usually says which
         one -- "daily MAXIMUM temperature". Read it out of the question instead
         of refusing and asking the model again, which it would not act on.

         Only at this point, where the impossibility is already proved, so a
         legitimate breakdown ("rainfall each month in 2020", twelve periods)
         never reaches this branch at all. */
      /* `draft.per` is NOT a reason to refuse here. It was, and that was wrong:
         the guard existed to respect a breakdown the model chose deliberately,
         but this branch is only reached once that breakdown has been proved
         impossible. llama3.1:8b answered per:"day" for a thirty-year
         climatology -- eleven thousand periods -- and the guard turned a
         rescuable misreading into a dead end. Whoever proposed the step,
         preParse or the model, a step that cannot be a breakdown was a
         resample. */
      const proposed = hints.cadence ?? draft.per ?? null;
      const derived = (proposed && question)
        ? deriveStages(question, { ...hints, cadence: proposed }, draft) : null;

      if (derived && validateStages(derived).length === 0) {
        stageList = derived;
        step = null;
        notes.push(
          `"${hints.cadence}" was read as a step to summarise by rather than as a ` +
          `breakdown, because a breakdown would be more periods than one answer ` +
          `can carry`);
      } else {
        errors.push(spread.error);
        /* Nothing could be derived, so say what would have worked -- a model
           with a round left can act on this. */
        if (!draft.per && hints.cadence)
          errors.push(
            `If "${hints.cadence}" describes how to summarise the series before a ` +
            `further calculation -- a climatology, a percentile for each date -- ` +
            `then it is not a breakdown. Leave "per" null and put it in "stages" ` +
            `instead, for example {"kind":"resample","every":"${hints.cadence}",` +
            `"op":"max"} followed by a "group" stage.`);
        return { errors };
      }
    }
    /* One whole period is not a series; it is the window, and it answers as a
       single number exactly as it would have without the phrase. */
    if (step && spread.windows && spread.windows.length > 1) {
      windows = spread.windows;
      const first = windows[0], last = windows[windows.length - 1];
      if (first.start !== time.start || last.end !== time.end)
        notes.push(
          `whole periods only, so the series runs ${first.label} to ${last.label}; ` +
          `${time.start} to ${time.end} was asked for, and a part-period at either ` +
          `end cannot be compared against a whole one`);
      time = { start: first.start, end: last.end };
    }
  }

  /* 4. Candidates last: needs the family and the start date. */
  let candidates = candidatesFor(
    { bbox, variable: draft.variable, time, extraFamilies, months: hints.months },
    { extra: freeForm ? [draft.source] : [], families });
  /* candidatesFor filters on the window itself, so a family whose archive stops
     before the question does not become a candidate at all. */

  /* A series is read one period at a time (runWindow in server.mjs), so the
     file ceiling binds each period, not the span: "HRRR, Phoenix summers
     2014-2023" was refused as 81,096 files though each summer is 2,208. A
     candidate is cut short only if some single period overflows. */
  if (windows?.length > 1)
    for (const c of candidates) {
      const fam = c.truncated && SOURCE_FAMILIES.find((f) => f.id === c.family);
      if (!fam) continue;
      c.truncated = windows.some((w) => seriesLengthFor(fam,
        { variable: draft.variable, months: hints.months, time: { start: w.start, end: w.end } }) > MAX_SERIES);
    }

  /* A pinned source is used for sure. candidatesFor's own list is ranked by
     resolution, not by which family the caller actually asked for, so
     without this a forced source only ever labelled the query -- discovery
     read whichever candidate ranked first regardless of the pin, and a
     reviewer's explicit choice had no effect on what was actually read.
     Restricting the list here is what makes the pin real. */
  if (pinned)
    candidates = candidates.filter((c) => freeForm ? c.family === null : c.family === fam.id);

  if (candidates.length === 0) {
    errors.push(pinned
      ? `${draft.source} has no file covering that place, variable and date.`
      : 'no data source covers that place, variable and date together.');
    return { errors };
  }

  /* A window the ceiling cut short must not be answered as though it were
     whole: 4,000 of the 8,784 hourly cycles in a year is five and a half
     months, and reporting that as the year is the kind of confident wrong
     answer this project exists to avoid.
   *
   * A truncated candidate is dropped rather than refused, because a coarser
   * source often covers the same window completely -- a year is 8,784 hourly
   * HRRR files but only 1,460 six-hourly GFS ones. Losing resolution to gain a
   * complete answer is the right trade; the note says which happened. */
  const whole = candidates.filter((c) => !c.truncated);
  if (whole.length === 0) {
    const cut = candidates[0];
    const fam = SOURCE_FAMILIES.find((f) => f.id === cut.family);
    const fits = Math.floor(cut.urls.length / Math.ceil(24 / (fam?.cadenceHours ?? 1)));
    errors.push(
      `that window needs ${cut.wanted.toLocaleString()} files from ` +
      `${fam ? fam.title : cut.family} and I will not read more than ` +
      `${cut.urls.length.toLocaleString()} at once. About ${fits} days fits. ` +
      `Ask about a shorter window.`);
    return { errors };
  }
  if (whole.length < candidates.length) {
    const cut = candidates.filter((c) => c.truncated);
    const resOf = (id) => SOURCE_FAMILIES.find((f) => f.id === id)?.coverage?.resolutionDeg ?? null;
    const finestCut = Math.min(...cut.map((c) => resOf(c.family) ?? Infinity));
    const first = resOf(whole[0].family);
    /* "Coarser" only when it is: the note said it of AORC at 1 km against
       HRRR's 3 km, and "uses aorc instead" of a series that also read HRRR. */
    notes.push(
      `${cut.map((c) => c.family).join(', ')} would need more files than I will ` +
      `read at once for the whole window, so ${cut.length > 1 ? 'they are' : 'it is'} ` +
      `not used for all of it` +
      (first != null && first > finestCut
        ? `; ${whole[0].family} is coarser but covers the whole period` : ''));
  }
  candidates.length = 0;
  candidates.push(...whole);

  const usedFamily = !pinned && candidates[0]?.family ? candidates[0].family : draft.source;
  for (const namedFamily of SOURCE_FAMILIES) {
    const namedHere = [namedFamily.id, namedFamily.title].some(s =>
      new RegExp(`(?<![A-Za-z0-9])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'i')
        .test(question ?? ''));
    if (!namedHere || namedFamily.id === usedFamily || !bbox) continue;
    const c = namedFamily.coverage.bbox;
    if (bbox[0] >= c[0] && bbox[1] >= c[1] && bbox[2] <= c[2] && bbox[3] <= c[3]) continue;
    const place = hints.unknownPlace ?? hints.region ?? draft.region ?? 'that area';
    notes.push(`${namedFamily.id.toUpperCase()} ${/continental US/i.test(namedFamily.note ?? '')
      ? 'covers the continental US only' : `does not cover ${place}`}, ` +
      `so this uses ${usedFamily.toUpperCase()}.`);
  }

  if (bboxSource === 'geocoder-outline')
    notes.push(`the area for "${placeName ?? named ?? notePlace ?? 'that place'}" is OpenStreetMap's outline for the place, not a hand-drawn one`);
  if (bboxSource === 'geocoder')
    notes.push(`the area for "${placeName ?? named ?? notePlace ?? 'that place'}" came from OpenStreetMap as a rectangle, not an outline`);
  if (bboxSource === 'model')
    notes.push(`this area was estimated by the AI, not looked up on a map — check it`);
  if (geocodeUnreachable && bboxSource === 'model')
    notes.push("OpenStreetMap could not be reached; the area is the model's own box.");
  if (bboxSource === 'coordinates')
    notes.push('the place is the coordinates you typed');

  /* A place smaller than one grid cell is answered by the cell covering it, not
     by an average over the place. That is the only thing the archive can say,
     and it has to be said out loud: OpenStreetMap's outline for Paris is 0.08
     degrees tall against ERA5's 0.25, so "Paris" here is one 28 km cell that
     also contains a good deal of countryside. */
  const famForCell = SOURCE_FAMILIES.find((f) => f.id === draft.source);
  const cellNote = subCellNote(
    famForCell?.coverage?.resolutionDeg, bbox, famForCell?.title);
  if (cellNote) notes.push(cellNote);

  /* A single wind component is not a wind speed, and the difference is not a
     nuance: UGRD is signed -- negative is westward -- so its 96th percentile
     is not even the 96th percentile of its own magnitude, let alone of the
     wind. An explicit wind-speed question is rejected above; this note still
     explains a component when the question's quantity is not recognised.
     The magnitude is sqrt(UGRD^2 + VGRD^2), and it has to be formed per
     timestep before the reduction -- sqrt(p96(U)^2 + p96(V)^2) is a different
     number -- which is why this is a note rather than an arithmetic fix here. */
  if (draft.variable === 'UGRD' || draft.variable === 'VGRD')
    notes.push(
      `${draft.variable} is the ${draft.variable === 'UGRD' ? 'east-west' : 'north-south'} ` +
      `component of the wind, not the wind speed: it is signed, and the speed ` +
      `is sqrt(UGRD^2 + VGRD^2) formed reading by reading. Ask for wind speed ` +
      `to get the magnitude.`);

  /* Checked before the query is assembled so an illegal stage list comes back
     as errors the next round can act on, exactly as a bad source or window
     does -- the retry prompt at lib/planner.mjs:993 feeds these straight back. */
  if (stageList.length) {
    const stageErrors = validateStages(stageList);
    if (stageErrors.length) return { errors: stageErrors };
  }

  /* An air variable is read at 2 m unless the question asks for the ground.
     The draft's level varies run to run, and "surface" is harmless on an
     archive that only has 2 m air temperature (AORC) but is the ground's skin
     temperature on HRRR: Phoenix's 2024 summer read 311.2 K, not 308.4 K. */
  let level = draft.level || 'surface';
  const AIR = ['TMP', 'DPT', 'RH', 'SPFH'];
  const asksGround = /\b(skin|ground|land[- ]surface|surface)[- ]temperatures?\b/i.test(question ?? '');
  if (AIR.includes(draft.variable) && level !== '2 m above ground' && !asksGround) {
    if (draft.level) notes.push(`read at 2 m above ground, the air temperature; ` +
      `"${draft.level}" was proposed, which on some archives is the ground's own temperature`);
    level = '2 m above ground';
  }
  /* GRIB indexes these fields at one canonical level. A different draft level
     selects no message even when the requested dates are in the file. */
  const GRIB_LEVEL = {
    UGRD: '10 m above ground', VGRD: '10 m above ground',
    TCDC: 'entire atmosphere', REFC: 'entire atmosphere',
    VIS: 'surface', SNOD: 'surface', GUST: 'surface', PRES: 'surface',
  };
  const readFamily = [...SOURCE_FAMILIES, ...extraFamilies].find(f => f.id === usedFamily);
  const filedLevel = readFamily?.format === 'grib2' ? GRIB_LEVEL[draft.variable] : null;
  if (filedLevel && level !== filedLevel) {
    if (draft.level)
      notes.push(`read ${draft.variable} at ${filedLevel}, where the archive files it; ` +
        `"${draft.level}" was proposed`);
    level = filedLevel;
  }

  const result = {
    query: {
      /* The model's draft names a family, but a scientist's picks bound what is
         read: a draft of "era5" for picks of AORC and HRRR labelled the query
         with an archive that was never a candidate. */
      /* Unpinned, the draft's family is only a suggestion: discovery reads the
         candidates in rank order, so the label is the first one. Labelling
         with the draft made a read of AORC say "era5", offer ERA5's rungs, and
         price a series against ERA5. */
      source: !pinned && candidates[0]?.family ? candidates[0].family : draft.source,
      candidates,
      /* Carried on the query so every later step sees the same archives this
         one ranked against: planSegments tiles with them, and runWindow
         rebuilds candidates from them for periods after the first. Dropping
         them here would make a declared family vanish between plan and run. */
      ...(extraFamilies.length ? { extraFamilies } : {}),
      /* The archives a scientist picked, when more than one: a series may then
         switch between them where one stops reaching (seriesArchives). */
      ...(Array.isArray(families) && families.length > 1 ? { families: [...families] } : {}),
      variable: draft.variable,
      level,
      region: region ? region.name : (placeName ?? draft.region ?? null),
      bbox,
      bboxSource,
      geometry,
      time,
      /* Present only for a comparison. A single-period query is byte-for-byte
         what it was, so nothing downstream has to learn a new shape. */
      ...(windows ? { windows } : {}),
      months: hints.months,
      season: hints.season,
      reduce: {
        op,
        ...(op === 'percentile' ? { q } : {}),
        over: draft.over === 'whole-area' ? ['time', 'lat', 'lon'] : ['time'],
      },
      /* Carried alongside the legacy fields runClimatology reads. Validation
         happened above, before this object was built. */
      ...(stageList.length ? { stages: stageList, ...toLegacy(stageList) } : {}),
    },
    /* `time` above is clamped to whatever single family `query.source` names
       -- correct for costing and discovering that one source, wrong for
       deciding whether to tile across several. askedWindow is the window as
       actually asked, real dates throughout (an open "since"/"before" bound
       already resolved against the real clock, never a null). Segmenting
       against query.time would only ever rediscover the one archive verify()
       already clamped to; segmenting against this is how a window wider than
       any single archive gets tiled instead of silently narrowed. */
    askedWindow,
    notes,
  };
  if (asksForMap(question) && !hints.point) {
    if (result.query.geometry && result.query.reduce.over.join() === 'time') {
      result.query = overlapMapQuery(result.query);
      const resolution = SOURCE_FAMILIES.find(f => f.id === result.query.source)?.coverage?.resolutionDeg;
      if (result.query.cover === 'overlap')
        result.notes.push(`Cells that overlap ${result.query.region ?? 'this place'} are kept; each colour covers a whole ${resolution}° cell, part of which may lie outside it.`);
    }
    const cells = mapCells(result.query);
    if (cells != null && cells < MIN_MAP_CELLS)
      return { outcome: 'too-few-cells', cells,
        reason: `Only ${cells} grid cell${cells === 1 ? '' : 's'} ${cells === 1 ? 'covers' : 'cover'} that area; a map needs at least ${MIN_MAP_CELLS} to show a spatial pattern.`,
        offer: widerMapQuery(result.query) };
  }
  return result;
}


/* Last day of a month, so a window never runs past the month it names. */
const LAST_DAY = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
function lastDay(year, month) {
  if (month !== 2) return LAST_DAY[month - 1];
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
}

const pad2 = (n) => String(n).padStart(2, '0');
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** True when a window is exactly one calendar month, first day to last. */
function isWholeMonth(w) {
  const y = Number(w.start.slice(0, 4)), m = Number(w.start.slice(5, 7));
  return w.start === `${y}-${pad2(m)}-01` &&
    w.end === `${y}-${pad2(m)}-${pad2(lastDay(y, m))}`;
}

/**
 * What to call a window on a chart axis or a card.
 *
 * Derived from the resolved dates rather than the phrase that produced them,
 * so "last month", "July" and "2026-07" all label identically -- the reader is
 * comparing periods, not phrasings.
 */
function labelFor(w) {
  const y = Number(w.start.slice(0, 4)), m = Number(w.start.slice(5, 7));
  if (w.start === w.end) return `${Number(w.start.slice(8, 10))} ${MONTH_SHORT[m - 1]} ${y}`;
  if (isWholeMonth(w)) return `${MONTH_SHORT[m - 1]} ${y}`;
  if (w.start === `${y}-01-01` && w.end === `${y}-12-31`) return String(y);
  return `${w.start}..${w.end}`;
}

/**
 * The narrowest window covering the requested years and months.
 *
 * A month filter on its own does not reduce reading: chunks are fetched across
 * the whole time range and filtered as they are folded, so asking about July
 * would read all twelve months. Narrowing the window first is what makes it
 * cheap. December-January seasons wrap, so those keep the full year and let the
 * filter do the work.
 */
export function monthWindow(years, months) {
  const full = { start: `${years[0]}-01-01`, end: `${years[1]}-12-31` };
  if (!months || months.length === 0) return full;
  const lo = Math.min(...months), hi = Math.max(...months);
  if (hi - lo + 1 !== months.length) return full;      /* wraps the year end */
  const pad = (n) => String(n).padStart(2, '0');
  return {
    start: `${years[0]}-${pad(lo)}-01`,
    end: `${years[1]}-${pad(hi)}-${pad(lastDay(years[1], hi))}`,
  };
}

/* ── the planner ─────────────────────────────────────────────────────────── */

export async function plan(question, opts = {}) {
  /* A question naming two measurements is two questions, and the reader reads
     one variable: SCHEMA says `variable` is a string. Shown both, the model
     answered with both and was told `"variable" must be a string, got object`
     -- which was fed back as a correction and retried every round, so the
     person waited through all of them to be told about a schema for a question
     that was perfectly clear.

     Narrowed here, before a round is spent, for the same reason the
     unresolvable relative date below fails here: no retry can change it. The
     rest comes back as `deferred`, so the answer can offer a button rather
     than ask the person to retype a question the server already understood.
     See ./measurements.mjs for what counts as a list and what does not. */
  const split = splitMeasurements(question);
  const r = await planOne(split.question, opts);
  /* `asked` travels with `deferred` so the client holds the whole set of
     measurements, not just the ones it has yet to see. */
  return split.deferred.length
    ? { ...r, deferred: split.deferred, asked: split.asked }
    : r;
}

/* The planner proper, on a question naming at most one measurement. Separate
   only so that every one of its five return paths carries `deferred` without
   having to name it five times -- and so a sixth cannot forget to. */
async function planOne(question, opts = {}) {
  const uploadFamilies = opts.uploadOnly
    ? (opts.extraFamilies ?? []).filter((family) => family.upload) : [];
  /* Effort decides how hard the planning stage tries, before anything is
     decided about archives. See lib/effort.mjs. */
  /* `rounds` can only lower the profile's count, never raise it: a step's
     fetch is planned at Extra hard's strength but, by the person's request
     (2026-11-02), with one strong-model request rather than five. */
  const profile = profileFor(opts.effort);
  const effort = Number.isInteger(opts.rounds) && opts.rounds > 0 && opts.rounds < profile.rounds
    ? { ...profile, rounds: opts.rounds } : profile;
  /* Injectable so the suite can assert which model was asked without a network.
     Production passes nothing and gets the real service. */
  const ask = opts.inferImpl ?? infer;

  const hints = preParse(question);
  const hintedPlace = hints.region ?? hints.unknownPlace ?? 'that area';
  /* A caller that already resolved the area has the same authority as the
     Scientist form's box. CONUS was refused by the place lookup even with its
     exact four-coordinate box available (2026-10-13). */
  if (opts.bbox) {
    hints.region = null;
    hints.unknownPlace = null;
  }

  /* A mode that does not draft cannot answer a typed question.
     `rounds: 0` means "this mode does not ask a model" -- the Scientist form
     builds its query in code and goes to /api/cost, never through here
     (lib/effort.mjs:61). Reaching this function in that mode leaves the loop
     below with nothing to do, and it used to fall all the way through to
     "the reviewer kept rejecting the plan: null" in 1.2 ms: a reviewer that
     never ran, a reason that never existed, and no hint of what to do about
     it. Reported 2026-10-04 after a deferred "Now precipitation" button
     submitted the typed form while the Scientist radio was selected -- it is
     remembered in localStorage, so the mode outlives the page that set it. */
  if (effort.rounds < 1)
    return {
      ok: false, hints, attempts: [], reviews: [], effort: effort.name,
      error: `${effort.name} mode builds the query from the form rather than ` +
        `from a typed question, so there is nothing here to plan. Set Effort ` +
        `to Normal to ask this as a question.`,
    };

  const unheld = requestedUnheldIn(question);
  if (unheld.length) {
    const first = unheld[0];
    return {
      ok: false, hints, attempts: [], reviews: [], effort: effort.name,
      error: `HydroInquire has no ${first.label} data (${first.phrase}). ` +
        `It holds temperature, rain, wind, humidity, pressure, cloud cover, visibility and snow depth.` +
        (measurementsIn(question).length ? ' Ask for the available measurement separately.' : ''),
    };
  }

  const wantedEverywhere = measurementsIn(question);
  if (wantedEverywhere.length) {
    const bbox = opts.bbox ?? (hints.point
      ? [hints.point.lon, hints.point.lat, hints.point.lon, hints.point.lat]
      : hints.region ? regionBbox(findRegion(hints.region)) : null);
    /* Without a known box, only rule out quantities held nowhere. A guessed
       place would make an early refusal less honest than the draft verifier. */
    const time = bbox ? (hints.window ?? (hints.day
      ? { start: `${hints.day.year}-${pad2(hints.day.month)}-${pad2(hints.day.day)}`,
          end: `${hints.day.year}-${pad2(hints.day.month)}-${pad2(hints.day.day)}` }
      : hints.years?.every(y => y != null)
        ? monthWindow(hints.years, hints.months) : null)) : null;
    const servable = wantedEverywhere.some(m =>
      familiesFor({ bbox, variable: m.variable, time }).length > 0);
    if (!servable && !uploadFamilies.length) {
      const name = wantedEverywhere.map(m => m.phrase).join(' or ');
      const holders = SOURCE_FAMILIES.filter(f =>
        wantedEverywhere.some(m => answerable(f).includes(m.variable)));
      const alternatives = holders.map(f =>
        `${f.title} has it ${f.coverage.bbox[0] <= -180 && f.coverage.bbox[2] >= 180
          ? 'worldwide' : 'for the continental US'} from ${f.coverage.start.slice(0, 10)}`);
      return {
        ok: false, hints, attempts: [], reviews: [], effort: effort.name,
        error: `No archive here holds ${name} for ${hintedPlace}` +
          (time ? ` in ${time.start.slice(0, 4)}` : '') + '. ' +
          (alternatives.length ? alternatives.join('; ') + '.' : 'No archive here stores it.'),
      };
    }
  }

  /* A pinned source that cannot hold what the question measures.
     Which words name a measurement is a lookup, not a judgement, so this is
     decidable before a model is asked -- and the answer does not change on a
     retry. Reported 2026-10-04: a wind-speed question with AORC chosen came
     back "NOAA GFS 0.25 degree cannot answer that between 2018 and 2022",
     naming the coverage gap of a source nobody picked, because the model was
     left to draft, chose gfs, and verify rejected THAT. The pinned source's
     own problem was never mentioned. */
  /* Both ways a source gets chosen, because they are different parameters:
     the typed box sends `source` (one id) and the guided route's source grid
     sends `families` (a list). Guarding only `source` was the first attempt and
     it never fired for the route the report came from. */
  const pinnedIds = opts.source ? [opts.source]
    : (Array.isArray(opts.families) ? opts.families : []);
  if (pinnedIds.length) {
    const pinned = pinnedIds
      .map((id) => SOURCE_FAMILIES.find((f) => f.id === id))
      .filter(Boolean);
    const wanted = measurementsIn(question);
    /* Only when NOT ONE of the chosen sources can hold ANY of what was asked.
       A pinned pair where one of them serves it is the planner's to sort out,
       and a question whose words name no measurement is not decidable here. */
    const servable = wanted.filter((w) =>
      pinned.some((f) => answerable(f).includes(w.variable)));
    if (pinned.length && wanted.length && servable.length === 0) {
      const able = familiesFor({ bbox: hints.bbox ?? null,
        variable: wanted[0].variable, time: hints.time ?? null })
        .filter((f) => !pinnedIds.includes(f.id));
      const names = pinned.map((f) => f.title).join(' and ');
      const holds = [...new Set(pinned.flatMap((f) => answerable(f)))].join(', ');
      return {
        ok: false, hints, attempts: [], reviews: [], effort: effort.name,
        error: `${names} ${pinned.length > 1 ? 'do' : 'does'} not hold ` +
          `${wanted.map((m) => m.phrase).join(' or ')}. ` +
          `${pinned.length > 1 ? 'They have' : 'It has'} ${holds}.` +
          (able.length ? ` ${able[0].title} can answer this.` : ''),
      };
    }
  }

  /* A relative date preParse could not resolve (e.g. "last decade") will
     never resolve differently on a retry -- it is fixed from the question,
     not from anything the model guesses. Failing here, before any model
     call, avoids paying for up to effort.rounds attempts that verify()
     would reject identically every time. verify() keeps its own copy of
     this check as a safety net for callers that reach it directly. */
  if (hints.relativeDate)
    return {
      ok: false, hints, attempts: [], reviews: [], effort: effort.name,
      error: `I cannot resolve "${hints.relativeDate}" to dates. Name the years, ` +
        `for example "in 2015" or "from 2010 to 2020".`,
    };

  const attempts = [];
  const reviews = [];
  let lastErrors = null;     /* from the deterministic verifier */
  let lastDraft = null;      /* the rejected draft, shown back so a fix keeps the rest */
  let lastCritique = null;   /* from the second model */

  for (let i = 0; i < effort.rounds; i++) {
    let prompt = buildPrompt(question, hints, opts.extraFamilies ?? []);
    if (lastErrors) {
      /* Show the model its own rejected draft and tell it what to keep.
         Without this a retry is a blind re-answer: asked only to fix a missing
         "op" and "over", qwen3.5:4b returned a draft that supplied both, then
         silently dropped the two `stages` it had got right and changed op from
         percentile to mean. A correction that loses the correct parts is not a
         correction. */
      prompt += `\n\nYour previous answer was:\n${JSON.stringify(lastDraft ?? {}, null, 2)}` +
        `\n\nIt was rejected: ${lastErrors.join('; ')}.` +
        `\nReturn the same query with ONLY those problems fixed. Keep every ` +
        `other field exactly as it was -- including "stages" if it was there.`;
    }
    if (lastCritique)
      prompt += `\n\nA reviewer rejected your previous answer: ${lastCritique.reason} ` +
        `(the problem was the ${lastCritique.wrong_field}). Produce a corrected query.`;

    /* The lookup model proposes. Drafting a query is translation -- a family
       id, a variable name, a window -- not an argument, so it belongs to the
       small model, and retries on it are cheap enough to be the normal case.
       qwen3.6:27b takes fifteen to twenty seconds against the 4B's fraction of
       that, so paying for it on every question would spend a minute planning
       before a byte is read.

       Whether that happens at all is the effort profile's call, and for every
       mode but extra hard the answer is no: strongFrom >= rounds means the
       reasoning model never drafts. Extra hard starts strong, because the
       point of paying more is not to retry more cheaply. */
    const model = i < effort.strongFrom
      ? (opts.model || FAST_MODEL)
      : (opts.strongModel || STRONG_MODEL);

    let draft;
    try {
      const draftSchema = hints.point ? POINT_SCHEMA : SCHEMA;
      draft = await ask(prompt, {
        model, schema: uploadFamilies.length
          ? { ...draftSchema, required: draftSchema.required.filter((key) => key !== 'source') }
          : draftSchema, signal: opts.signal,
        timeoutMs: effort.inferTimeoutMs,
        /* Drafting is translation, not judgement: which family, which variable,
           which window. Thinking about it cost 13,470 tokens and 219 seconds on
           qwen3.5:4b for 150 tokens of answer. The critic still thinks -- that
           is the stage where judgement is the product. */
        think: false,
      });
    } catch (e) {
      /* The service does not enforce the schema, so a malformed draft is
         ordinary and is fed back as the reason to try again. Only a transport
         failure ends the question. */
      if (e.validation) { lastErrors = e.validation; lastCritique = null; continue; }
      /* `unavailable` distinguishes "the service did not answer" from "the
         question could not be turned into a query". They need opposite advice
         -- one is retried unchanged, the other is rewritten -- and a caller
         should not have to match on the message text to tell them apart. */
      return {
        ok: false, unavailable: true, hints, attempts, reviews,
        /* Carried so the caller can tell "we stopped waiting" from "nothing
           answered". The advice for each is the opposite of the other. */
        timedOut: !!e.timedOut, jobId: e.jobId ?? null,
        waitedMs: e.waitedMs ?? null, budgetMs: e.budgetMs ?? null,
        error: `planner model unavailable: ${e.message}`,
      };
    }
    /* A caller-supplied source is used for sure -- it goes through exactly
       the same validation the model's own guess does (unknown id, or a
       family that does not cover the resolved bbox/variable/window, is
       still an error fed into the same retry loop), so a bad override is
       refused rather than silently swapped for something else. The natural,
       unforced choice is kept only for the source-overview comparison
       below; it is never returned on its own. */
    const modelChoice = draft.source;
    const forcedSource = uploadFamilies.length
      ? (uploadFamilies.find((family) => answerable(family).includes(draft.variable))
        ?? uploadFamilies[0]).id : opts.source;
    if (forcedSource) draft.source = forcedSource;
    if (opts.bbox) { draft.region = null; draft.bbox = opts.bbox; }

    attempts.push({ ...draft, _model: model });
    lastDraft = draft;

    /* Stage 1: hard facts. Cheap, deterministic, and it fails fast. */
    const result = await verify(draft, hints, {
      question,
      bboxLabel: opts.bboxLabel,
      pinned: !!forcedSource,
      /* The person named the archive, so discovery probes only those instead
         of all six. PROBE_BUDGET is spent on stores that can plausibly answer
         rather than on ruling out continents. */
      families: opts.families?.length ? opts.families : null,
      /* Archives the asker declared. Validated by the caller before they get
         here -- verify checks whether one can answer, not whether it is
         well-formed. */
      extraFamilies: opts.extraFamilies ?? [],
    });
    if (result.outcome === 'too-few-cells')
      return { ok: false, hints, attempts, reviews, effort: effort.name,
        ...result, error: result.reason };
    if (result.errors) { lastErrors = result.errors; lastCritique = null; continue; }
    lastErrors = null;

    /* Stage 2: does this actually answer the question? A different model.
       The critic reads the plan back in English, which needs a variable's long
       name and units -- described from the source rather than looked up in a
       catalog, because there may not be one. */
    const ds = describeSource(result.query.source, result.query.variable);
    /* The critic runs the strong model too (see critic.mjs), and was left on
       infer.mjs's flat 120s default regardless of effort -- so an extra-hard
       question that raised the planner's own budget to 180s could still time
       the critic out well before it, silently. Same effort.inferTimeoutMs the
       planner itself uses, not a separate budget. */
    const review = await critique(question, result.query, ds,
      { ...opts, inferImpl: ask, timeoutMs: effort.inferTimeoutMs });
    reviews.push(review);

    const isLastRound = i === effort.rounds - 1;
    if (review.verdict === 'revise' && review.available && !isLastRound) {
      lastCritique = review;
      continue;
    }

    /* True when the critic still objected but we ran out of rounds. The UI must
       show this rather than presenting a disputed plan as agreed. */
    const disputed = review.verdict === 'revise' && review.available;

    /* At extra effort a disputed plan is a refusal rather than a warning. The
       person has explicitly paid for certainty, and handing them a plan the
       reviewer rejected would sell them the wrong thing. At normal effort the
       warning is the right trade, so the behaviour there is unchanged. */
    if (disputed && effort.crosscheck)
      return {
        ok: false, hints, attempts, reviews, effort: effort.name, disputed: true,
        error: `the reviewer rejected this plan after ${effort.rounds} rounds: ${review.reason}`,
      };

    /* Extra-hard only, and free: the overview is computed from the catalog,
       and the comparison re-runs the same deterministic check against data
       this round already has -- no second model call. */
    let overview, modelPreferredSource;
    if (effort.sourceOverview) {
      overview = sourceOverview({
        bbox: result.query.bbox, variable: result.query.variable, time: result.query.time,
      }).map((f) => f.id === result.query.source ? { ...f, selected: true } : f);

      if (opts.source && modelChoice !== opts.source && !uploadFamilies.length) {
        const own = await verify({ ...draft, source: modelChoice }, hints,
          { question, bboxLabel: opts.bboxLabel });
        modelPreferredSource = own.errors
          ? { source: modelChoice, error: own.errors.join('; ') }
          : { source: modelChoice, query: own.query };
      }
    }

    return {
      ok: true, hints, attempts, reviews, effort: effort.name,
      query: result.query, notes: result.notes,
      askedWindow: result.askedWindow,
      /* The winning round's raw draft (variable/region/bbox/op/over), before
         verify() resolved it into a query -- what a source swap needs to
         re-validate against a different source without a second model call.
         See server.mjs's /api/reverify. */
      draft,
      /* Set only when the caller forced this source, never when the model
         merely happened to pick it -- the segmenting/discovery callers use
         this to tell "trust this one source alone" from "tile or rank
         automatically." */
      pinnedSource: forcedSource || null,
      review,
      disputed,
      ...(overview ? { sourceOverview: overview } : {}),
      ...(modelPreferredSource ? { modelPreferredSource } : {}),
    };
  }
  return {
    ok: false, hints, attempts, reviews, effort: effort.name,
    /* Three different failures, and each says which it was. The middle one
       used to be the only alternative to the first, so a missing critique
       printed the word "null" as though it were a reason -- blaming a
       reviewer for a verdict it never gave. A message that names the wrong
       component sends the next person reading it to the wrong file. */
    /* Reasons written for people ("Your file covers …") are whole sentences and are
       shown as written; the verifier's terse checks keep the prefix that says what
       they are about. */
    error: lastErrors
      ? (lastErrors.every((e) => /^[A-Z]/.test(e) && /[.!?]$/.test(e))
        ? lastErrors.join(' ')
        : `could not build a valid query: ${lastErrors.join('; ')}`)
      : lastCritique?.reason
        ? `the reviewer kept rejecting the plan: ${lastCritique.reason}`
        : `no plan survived ${effort.rounds} ${effort.rounds === 1 ? 'round' : 'rounds'}` +
          `, and neither the verifier nor the reviewer said why` +
          `${reviews.length ? '' : ' -- the reviewer never answered'}.`,
  };
}

/**
 * Validate a query that arrived whole, rather than one a model drafted.
 *
 * The Scientist form builds its query in code: it knows the source, the
 * variable, the box, the window and the statistic, because a person chose each
 * of them from what the source actually holds. None of that needs a model --
 * and asking one was the problem, not the feature. A three-stage climatology
 * has no correct draft in a one-stage schema, so the planner spent minutes
 * being rejected at thirty tokens a second before refusing.
 *
 * What it still needs is every check `verify()` performs: does this source
 * reach that region, does it cover those dates, what does the window clamp to,
 * and which candidate URLs will be read. So this does not reimplement them --
 * it shapes the query into the draft-and-hints that `verify()` takes and calls
 * it. One validator, two ways in, and no second set of rules to drift.
 *
 * @param query.bboxSource  where the box came from, for the card. The form
 *                          passes 'urban-footprint' or 'country-outline'.
 * @returns { ok: true, query, notes, askedWindow, ... } or { ok: false, errors }
 */
export async function validateQuery(query) {
  const over = (query.reduce?.over ?? []).includes('lat') ? 'whole-area' : 'per-cell';

  const draft = {
    source: query.source,
    variable: query.variable,
    level: query.level,
    /* No `region`: the form resolved the place already, so verify() must take
       the box as given rather than geocoding a name a second time. */
    bbox: query.bbox,
    op: query.reduce?.op,
    q: query.reduce?.q,
    over,
  };

  /* preParse's output, except nothing was parsed: the window is stated, and
     there is no phrase for the parser to disagree with. */
  const hints = {
    years: null, months: query.months ?? null, season: null,
    region: null, q: null, window: query.time,
    /* The periods, as preParse hands a comparison's. Left out, a costed
       per-year question came back as one figure: "How did the yearly mean
       temperature in Paris change from 1990 to 2020?" re-costed at the 1.5
       degree rung answered 284.21 K for the whole span, no line (2026-10-13),
       because the rung click re-costs through here. */
    windows: query.windows?.length > 1 ? query.windows : null,
  };

  const r = await verify(draft, hints, { pinned: true, bboxLabel: query.bboxSource,
    notePlace: query.region,
    extraFamilies: query.extraFamilies?.some((f) => f.upload) ? query.extraFamilies : [] });
  if (r.errors) return { ok: false, errors: r.errors };

  /* The form's loose resample/group fields become one canonical stage list
     here, at the boundary, so everything downstream of validation sees a stage
     list and nothing else. They used to ride past untouched -- "the planner has
     no vocabulary for [them]" -- which is exactly the gap lib/stages.mjs
     closes. The legacy fields are kept on the way out because runClimatology
     reads them; converting back is toLegacy's whole job. */
  const stages = fromLegacy(query);
  const stageErrors = validateStages(stages);
  if (stageErrors.length) return { ok: false, errors: stageErrors };

  /* verify() rebuilds the query, so the scientist's picks are carried over
     here or a re-costing would forget them. */
  const q = { ...r.query, stages, ...toLegacy(stages),
    ...(Array.isArray(query.families) && query.families.length > 1 ? { families: [...query.families] } : {}),
    ...(query.geometry != null ? { geometry: query.geometry } : {}),
    ...(query.outline != null ? { outline: query.outline } : {}),
    ...(query.region != null ? { region: query.region } : {}),
    ...(query.bboxSource != null ? { bboxSource: query.bboxSource } : {}) };

  return { ok: true, ...r, query: q };
}
