// lib/gapfill.mjs
//
// Which parts of a window an archive did not actually hold, expressed as
// something another archive could be asked for.
//
// Archives have gaps -- HRRR is missing 2016-12-01 entirely while holding the
// rest of that December -- and the reader has always tolerated them, counting
// absent cycles rather than abandoning the answer. That is right for a mean,
// which is unbiased over the samples that exist. It is wrong for a sum or a
// count, which are biased low by every file that was not there.
//
// Filling is only honest at the granularity a gap can be described in. A day
// whose every cycle is absent can be asked of another source exactly. A day
// missing two of its twenty-four hours cannot: no six-hourly cycle covers
// exactly those two hours, and re-reading the day would count the other
// twenty-two twice. So whole days only, and the rest is reported.

/** The YYYYMMDD a cycle URL names, or null when its path carries no day. */
function dayOf(url) {
  /* Anchored to a path segment so a bucket name containing digits, or the
     0p25 in a GFS filename, cannot be read as a date. */
  const m = String(url).match(/[./](\d{8})[./]/);
  if (!m) return null;
  const [, d] = m;
  const iso = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  return Number.isFinite(Date.parse(`${iso}T00:00:00Z`)) ? iso : null;
}

/**
 * Days for which EVERY expected cycle is missing, in order.
 *
 * The "every" is what makes a fill safe. A partly-read day is already
 * contributing what it had; asking another source for the whole day would
 * count those hours a second time, turning a small undercount into a larger
 * overcount.
 *
 * @param urls    every cycle the window asked for
 * @param missing the subset that could not be read
 */
export function fullyMissingDays(urls, missing) {
  if (!missing || missing.length === 0) return [];
  const expected = new Map();
  for (const u of urls) {
    const d = dayOf(u);
    if (!d) continue;                 /* a yearly store is not a day */
    expected.set(d, (expected.get(d) ?? 0) + 1);
  }
  const absent = new Map();
  for (const u of new Set(missing)) {
    const d = dayOf(u);
    if (!d) continue;
    absent.set(d, (absent.get(d) ?? 0) + 1);
  }
  return [...absent.entries()]
    .filter(([d, n]) => expected.get(d) === n)
    .map(([d]) => d)
    .sort();
}
