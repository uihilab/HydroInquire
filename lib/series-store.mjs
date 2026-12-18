// lib/series-store.mjs
//
// The one thing this project writes to disk.
//
// Everything else here streams: a chunk is fetched, folded and dropped, which
// is what makes a 40 TB variable answerable in a few hundred megabytes of
// traffic. That premise is about never materialising THE ARCHIVE. What this
// file holds is a different animal -- a derived series, one number per day, a
// few hundred kilobytes for thirty years -- and it exists for two reasons a
// streaming fold cannot serve:
//
//   * a long read should be resumable, so a window can be done in halves and a
//     crash at minute 25 of 26 is not a lost afternoon;
//   * a threshold is re-cut constantly -- 95th to 99th percentile, a different
//     smoothing window, the raw dailies -- and re-reading 20 GB to change one
//     number is how a tool stops being used for science.
//
// It is NOT a chunk cache and must not become one. Caching source bytes would
// make this a slow mirror of NOAA with a staleness problem; a derived series
// costs kilobytes and carries the query that produced it, so it can be
// explained rather than merely found.

import './env.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const DAY_MS = 86400000;

const dir = () => process.env.HYDROINQUIRE_CACHE_DIR || 'cache/series';

/**
 * A stable name for the series a question implies.
 *
 * The window is deliberately NOT part of it. Two halves of one question must
 * extend one series rather than produce two, which is the whole point of being
 * able to run half now and half later.
 *
 * The bbox is rounded to four decimals -- about 10 m -- so that a geocoder
 * returning 48.8566 one day and 48.85662 the next does not orphan an hour of
 * reading.
 */
export function seriesKey(query) {
  const material = JSON.stringify([
    query.source ?? null,
    query.variable,
    query.level ?? null,
    (query.bbox ?? []).map((v) => Number(v).toFixed(4)),
    query.resample?.every ?? null,
    query.resample?.op ?? null,
    /* A stride changes a day's value and a mask skips bbox cells; without these,
       missingDays treats wrong values as held. months only omits whole days, so
       missingDays reads them later and the month filter stays unkeyed. */
    query.time?.step ?? 1,
    query.geometry ? [query.geometry.type, query.geometry.coordinates] : null,
    ...(query.derived ? [[query.derived.id, query.derived.recipe, query.derived.from]] : []),
  ]);
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/* ── the container ────────────────────────────────────────────────────────
   4 bytes magic, 4 bytes header length, a JSON header, then the values.
   Self-describing, so a file says which layout it used rather than depending
   on the reader guessing.

   Float64, not Float32. Float32 halves this again -- 43 KB against 88 KB for
   thirty years -- and seven significant digits is more than any of these
   sources carries, so it is tempting. It was tried and reverted: a value that
   has been through the store comes back as 6.010000228881836 where a value
   still in memory is 6.01, and "two halves equal one unbroken pass" is the
   invariant this file exists to provide. A tool that answers a resumed
   question differently from a fresh one has given up the thing it was built
   to protect, and 45 KB per thirty-year series is not worth that. */
const MAGIC = 'HCS2';
const binPath = (key) => join(dir(), `${key}.hcs`);
const jsonPath = (key) => join(dir(), `${key}.json`);

/** @returns { query, buckets: Map<dayStartMs, value> } or null. */
export function loadSeries(key) {
  const bin = binPath(key);
  if (existsSync(bin)) return readBinary(readFileSync(bin));

  /* Version 1, which was JSON. Read rather than discard: a format change must
     not cost somebody a cache that took ten hours to fill. */
  const legacy = jsonPath(key);
  if (!existsSync(legacy)) return null;
  const raw = JSON.parse(readFileSync(legacy, 'utf8'));
  return {
    query: raw.query,
    buckets: new Map(raw.days.map(([d, v]) => [Number(d), v])),
  };
}

function readBinary(buf) {
  if (buf.subarray(0, 4).toString('latin1') !== MAGIC)
    throw new Error('series cache: not a series file');
  const hlen = buf.readUInt32LE(4);
  const head = JSON.parse(buf.subarray(8, 8 + hlen).toString('utf8'));
  const body = buf.subarray(8 + hlen);
  const buckets = new Map();

  if (head.layout === 'dense') {
    for (let i = 0; i < head.count; i++) {
      const v = body.readDoubleLE(i * 8);
      /* NaN means "not held". That is unambiguous because a value which failed
         to read was never written: runClimatology filters on Number.isFinite
         before it fills a bucket, so every stored number is finite. A hole read
         back as 0 would be reported as data and never asked for again. */
      if (Number.isFinite(v)) buckets.set(head.firstDay + i * DAY_MS, v);
    }
  } else {
    for (let i = 0; i < head.count; i++) {
      const off = i * 12;
      buckets.set(head.firstDay + body.readInt32LE(off) * DAY_MS, body.readDoubleLE(off + 4));
    }
  }
  return { query: head.query, buckets, units: head.units ?? null };
}

/**
 * Write the series, in date order, with the query that produced it beside it.
 *
 * One file per series rather than one per day: thirty years is 10,957 days, and
 * a directory of that many files is a cache by another name and slow to open.
 */
export function saveSeries(key, query, buckets, units = null) {
  mkdirSync(dir(), { recursive: true });
  const days = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
  const firstDay = days.length ? days[0][0] : 0;
  const span = days.length
    ? Math.round((days[days.length - 1][0] - firstDay) / DAY_MS) + 1 : 0;

  /* Whichever is smaller, decided rather than assumed. A contiguous series is
     eight bytes a day dense and that is the common case; a wide thin one --
     1991 and 2020 with nothing between -- would otherwise pay for 10,958 slots
     to hold two values. */
  const dense = span * 8 <= days.length * 12;
  const count = dense ? span : days.length;

  const header = Buffer.from(JSON.stringify({
    version: 2,
    written: new Date().toISOString(),
    query,
    /* Kept with the days, because a cached answer reads nothing and would
       otherwise have no unit to report -- and 296 K against 296 C is a
       different claim, not a different spelling. Absent in files written
       before this, which read back as no unit rather than a guessed one. */
    units,
    layout: dense ? 'dense' : 'sparse',
    firstDay,
    count,
  }), 'utf8');

  const body = Buffer.alloc(dense ? count * 8 : count * 12);
  if (dense) {
    for (let i = 0; i < count; i++) body.writeDoubleLE(NaN, i * 8);
    for (const [d, v] of days)
      body.writeDoubleLE(v, Math.round((d - firstDay) / DAY_MS) * 8);
  } else {
    days.forEach(([d, v], i) => {
      body.writeInt32LE(Math.round((d - firstDay) / DAY_MS), i * 12);
      body.writeDoubleLE(v, i * 12 + 4);
    });
  }

  const head = Buffer.alloc(8);
  head.write(MAGIC, 0, 'latin1');
  head.writeUInt32LE(header.length, 4);
  writeFileSync(binPath(key), Buffer.concat([head, header, body]));

  /* A series that was version 1 has just been rewritten. Leaving the old file
     would keep a stale copy and break "one series is one file". */
  if (existsSync(jsonPath(key))) rmSync(jsonPath(key));
}

const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * The spans of `window` this series does not hold yet.
 *
 * Whole days only, because a bucket is a whole day. Returned as date strings so
 * a caller can hand a span straight back to a reader as a window -- which is
 * exactly what resuming is: read the gaps, not the window.
 */
export function missingDays(buckets, window) {
  const from = Date.parse(`${String(window.start).slice(0, 10)}T00:00:00Z`);
  const to = Date.parse(`${String(window.end ?? window.start).slice(0, 10)}T00:00:00Z`);
  const gaps = [];
  let run = null;
  for (let d = from; d <= to; d += DAY_MS) {
    if (buckets.has(d)) {
      if (run !== null) { gaps.push({ start: iso(run), end: iso(d - DAY_MS) }); run = null; }
    } else if (run === null) run = d;
  }
  if (run !== null) gaps.push({ start: iso(run), end: iso(to) });
  return gaps;
}
