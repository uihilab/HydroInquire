// lib/steps-gate.mjs - does this question need a step list, or one query?
//
// Code, not a model call, because every question passes through here: a step
// draft costs the strong model about 1.5 minutes (measured 2026-11-02), and a
// simple question must not pay that to be told it is simple. A gated question
// whose draft comes back as a single read still plans as one query, so a false
// positive costs time but never changes an answer; a false negative plans as
// today. The cues are signs of several parts: a relationship between two
// measurements, a comparison of sources, an ensemble, stations, or explicit
// sequencing.

const CUES = [
  ['event', /\b(thunder)?storms?\b|\bdust\s+storms?\b|\bheat\s*waves?\b|\bstorm\s+days?\b/i],
  ['compare-sources', /\bcompare\b[^.?!]*\b(with|to|against)\b/i],
  ['validate', /\b(check|validate|verify|evaluate|test)\b[^.?!]*\b(against|with)\b/i],
  ['relationship', /\b(change|changes|changed|vary|varies|varied|scale|scales)\s+with\b/i],
  ['function-of', /\bas a function of\b/i],
  ['relationship', /\b(relationship|correlation|regression)\s+(between|of)\b/i],
  ['ensemble', /\bensemble\b/i],
  ['models', /\bCMIP\d*\b/i],
  ['stations', /\b(weather\s+)?stations?\b/i],
  ['sequence', /\bthen\s+(fit|compare|relate|calculate|compute|determine|regress)\b/i],
];

/**
 * @param {string} question
 * @returns {{ steps: boolean, cue: string | null }}
 */
export function needsSteps(question) {
  const q = String(question ?? '').trim();
  if (!q) return { steps: false, cue: null };
  for (const [cue, re] of CUES) if (re.test(q)) return { steps: true, cue };
  return { steps: false, cue: null };
}
