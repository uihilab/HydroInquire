// lib/question-ledger.mjs
//
// Five questions per dataset, and the accounting for what spends one.
//
// The cap exists because each question costs two model calls on a shared lab
// service -- the strong model takes 35-45 seconds when it is free and has
// queued past two minutes when it is not (see lib/regions.mjs) -- so an
// unbounded chat box over one grid is a way to occupy that service for an
// afternoon. Five is a budget a person can plan around.
//
// What it is NOT is a limit on analysis. When the five are gone the same typed
// intents are still available from a menu, which costs no model call and is not
// counted here. The cap rations natural language.
//
// Only an ANSWERED question is charged. A refusal and a declined cost proposal
// are recorded and not counted, because a person cannot tell in advance which
// questions this dataset can support, and charging them to find out makes the
// tool's limits into their problem.
//
// Identity is the seriesKey, which excludes the window (lib/series-store.mjs)
// -- so widening a window continues one conversation about one dataset rather
// than starting a second with a fresh budget.

import './env.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Answered questions per dataset. */
export const CAP = 5;

/** Prior turns put in front of the model. */
const THREAD_MAX = 4;

/* Beside the series, under the same root, so one cache directory holds
   everything derived and `HYDROINQUIRE_CACHE_DIR` moves all of it at once.
   Read at call time, not at import: the suite points it at a mkdtemp
   directory, and a constant captured at import would miss it. */
const dir = () => join(process.env.HYDROINQUIRE_CACHE_DIR || 'cache', 'questions');
const path = (key) => join(dir(), `${key}.q.json`);

const empty = (key) => ({ key, asked: [], answered: 0 });

/**
 * The ledger for a dataset, or an empty one.
 *
 * A file that will not parse reads as empty. It is written after every question
 * and a crash mid-write leaves a truncated object; losing a count is a small
 * wrong, and a 500 on every follow-up for this dataset until somebody deletes a
 * file by hand is a much larger one.
 */
export function loadLedger(key) {
  try {
    const l = JSON.parse(readFileSync(path(key), 'utf8'));
    if (!l || typeof l !== 'object' || !Array.isArray(l.asked)) return empty(key);
    return { key, asked: l.asked, answered: Number(l.answered) || 0 };
  } catch {
    return empty(key);
  }
}

/**
 * Record a question and return the updated ledger.
 *
 * `outcome` is 'answered', 'proposed' or 'refused'. Only the first increments.
 *
 * Note what is stored: the question and the typed intent, named field by field
 * rather than spread from the caller's object. A `narration` passed in is
 * therefore dropped at the door, so a caller cannot accidentally make the
 * model's prose durable and feed it back through `thread`.
 */
export function recordAsk(key, { question, intent, outcome }) {
  const l = loadLedger(key);
  l.asked.push({
    at: new Date().toISOString(),
    question: String(question ?? ''),
    intent: intent ?? null,
    outcome,
  });
  if (outcome === 'answered') l.answered++;
  mkdirSync(dir(), { recursive: true });
  writeFileSync(path(key), JSON.stringify(l));
  return l;
}

/** Answers still available. Never negative. */
export function remaining(key) {
  return Math.max(0, CAP - loadLedger(key).answered);
}

/**
 * The prior turns, oldest first, for the next prompt.
 *
 * Questions and intents only. This is the enforcement point for the rule that
 * the model's own sentences never become its input: there is no narration in
 * the ledger to return, and the shape returned here has nowhere to put one.
 */
export function thread(key, max = THREAD_MAX) {
  return loadLedger(key).asked
    .slice(-max)
    .map(({ question, intent }) => ({ question, intent }));
}
