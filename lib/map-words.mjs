// lib/map-words.mjs - whether a question explicitly asks for a spatial answer.
//
// "Where" alone locates the person as often as it locates a maximum: "rain
// where I live" is one figure for a place. Keep the explicit spatial words in
// one rule so a first question and a follow-up cannot disagree about that.
// Exclude time words: on 2026-11-01, "across the year" forced a per-cell read.

export function asksForMap(text) {
  const question = String(text ?? '');
  return /\b(?:heatmap|maps?|mapped|mapping|spatial(?:ly)?|hotspots?)\b|\bwhich\s+parts?\b|\bwhere\s+in\b|\b(?:per|each|every)\s+cell\b/iu.test(question)
    || /\bacross\s+(?:the\s+)?(?!the\b|(?:years?|decades?|centur(?:y|ies)|seasons?|summers?|winters?|springs?|autumns?|fall|months?|weeks?|days?|hours?|periods?|record|time|board|january|february|march|april|may|june|july|august|september|october|november|december)\b|\p{N})[\p{L}][\p{L}-]*/iu.test(question);
}
