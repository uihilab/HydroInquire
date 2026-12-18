// lib/effort.mjs
//
// How hard to try, as one dial.
//
// Effort turns up two stages at once, and they buy different things. Normal
// effort validates the *translation* from question to query: the critic model
// reads the plan back in English and says whether it answers what was asked.
// That says nothing about whether the figure is right. Extra hard validates the
// translation *and the number*, against an independent archive.
//
// Conflating those two guarantees is how a confident wrong answer gets shipped,
// so they are named separately here rather than bundled into "slow mode".
//
// This is its own module rather than a constant inside the planner or the
// stitcher because both need it, and either importing the other would be a
// cycle.

/**
 * `strongFrom` is the round index at which the strong model takes over.
 *
 * Normal's { rounds: 3, strongFrom: 2 } reproduces exactly what planner.mjs
 * hardcoded before this file existed -- two fast attempts, then the strong one.
 * That equivalence is what makes normal effort a refactor rather than a change,
 * and tools/test-effort.mjs pins both numbers so it stays one.
 *
 * Extra hard spends the model three ways: qwen3.6:27b from the first draft rather
 * than after two rejections, five rounds rather than three, and a longer
 * per-call deadline -- the strong model takes fifteen to twenty seconds
 * unloaded and considerably worse under load, and a retry budget it cannot
 * finish inside is not a retry budget.
 */
export const EFFORT = {
  'normal': {
    name: 'normal',
    rounds: 3,
    /* 200s, from a measurement rather than a guess. qwen3.5:4b drafting this
       project's query took 183 seconds wall-clock (job 1523f8d2, 17:34:51 ->
       17:37:54), because it is a reasoning model and /no_think did not
       suppress it -- it made it worse. At the old 120s every correct answer
       was thrown away 60 seconds before it arrived.
       The margin over the measurement is 17 seconds, about 9%. That is thin:
       a run slower than the one measured will still be cut off, and the fix
       then is to raise this, not to assume the model failed. Drop it back to
       120s the moment thinking is actually off -- a draft without it is
       seconds, not minutes. */
    inferTimeoutMs: 0,   /* wait: see lib/infer.mjs */
    /* Never: drafting is lookup, and lookup belongs to the small model. Three
       attempts on it, with the verifier's errors fed back each time, and a
       failure is reported rather than escalated. Extra hard is the one mode
       allowed to spend the reasoning model on a draft, because that is where
       somebody has explicitly asked for certainty.
       strongFrom === rounds is how "never" is spelled: planner.mjs:1049 picks
       the strong model at round index >= strongFrom, and there is no such
       round. */
    strongFrom: 3,
    segment: false,
    crosscheck: false,
    sourceOverview: false,
  },
  /* The form decides the query, so there is nothing for a model to draft and no
     rounds to spend. `rounds: 0` is not "try zero times" -- it is "this mode
     does not ask", which is the whole point: a three-stage climatology has no
     correct draft in a one-stage schema, and the planner spent minutes at 30
     tokens a second discovering that. Everything downstream of the query
     behaves like normal effort: one archive, no cross-check.
     `sourceOverview` is on because the form shows the catalog anyway. */
  'scientist': {
    name: 'scientist',
    form: true,
    rounds: 0,
    strongFrom: 0,
    inferTimeoutMs: 0,
    segment: false,
    crosscheck: false,
    sourceOverview: true,
  },
  /* The guided route: the person pins the family, the model drafts the query.
     Two rounds rather than normal's three because the model has strictly less
     to get wrong -- it never chooses an archive, so a rejected draft is a
     translation error and a second attempt with the errors fed back is worth
     more than a third blind one. Both are spent on the lookup model: a pinned
     family leaves nothing to reason about, only to translate.
     `pinnedFamily` is what discovery reads to narrow its candidate list. */
  'scientist-guided': {
    name: 'scientist-guided',
    form: false,
    rounds: 2,
    /* Never escalates, for the same reason normal does not: the family is
       already pinned, so the model's only job here is translation. */
    strongFrom: 2,
    /* Same measurement as normal: a thinking 4B needs minutes, not seconds,
       and the 17-second margin over the 183s measured is thin. */
    inferTimeoutMs: 0,   /* wait: see lib/infer.mjs */
    segment: false,
    crosscheck: false,
    sourceOverview: true,
    pinnedFamily: true,
  },
  'extra-hard': {
    name: 'extra-hard',
    rounds: 5,
    strongFrom: 0,
    /* 180s, not 300s: five rounds at 300s each is a 25-minute worst case when
       every round fails, which is what happened when a coverage bug made
       every source look ineligible (see the askedWindow fix in verify()).
       qwen3.6:27b has been measured answering real questions in 99-180s, so
       this sits right at the edge of that -- a real answer near the top of
       that range can still time out, which is the accepted trade for capping
       the worst case at 15 minutes instead of 25. */
    /* 300s: the longest, which is the invariant tools/test-effort.mjs pins --
       extra hard may not have less time than normal. It drafts on the 27B,
       which is slower than the 4B that already needs ~183s. */
    inferTimeoutMs: 0,   /* wait: see lib/infer.mjs */
    segment: true,
    crosscheck: true,
    sourceOverview: true,
  },
};

export const DEFAULT_EFFORT = 'normal';
export const EFFORTS = Object.keys(EFFORT);

/**
 * The profile for a name, defaulting rather than throwing.
 *
 * The name arrives from an HTTP body, a CLI flag or localStorage, so a value
 * nobody recognises is ordinary input rather than a programming error. Falling
 * back to the cheap mode is the safe reading: the alternative is spending five
 * strong-model rounds and a cross-check because somebody typoed a query string.
 */
export function profileFor(name) {
  return EFFORT[name] ?? EFFORT[DEFAULT_EFFORT];
}
