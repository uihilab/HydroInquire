// public/search-offer.js
//
// Whether a refusal should offer "Search data catalogues". One decision, shared
// by the guided route (prepare) and the typed route (showPlan), and a plain
// function so tools/test-source-search.mjs can import it: the page has no test
// harness of its own.
//
// Searching costs model calls and probes, and only helps when the question was
// understood but nothing held in the app can answer it. It does not help when
// the person must fix their input, or when the server was merely unavailable.
//
// The server returns no field that says "input-validation refusal" (its
// refusals carry `reason`/`error` prose, plus `unavailable` for an outage), so
// this keys on what is knowable: a non-empty question, and not an outage.

export function offerSearch(question, refusal) {
  if (!String(question ?? '').trim()) return false;
  if (refusal && refusal.unavailable) return false;
  return true;
}
