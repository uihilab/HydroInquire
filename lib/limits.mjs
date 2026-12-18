// lib/limits.mjs
//
// Ceilings two modules have to agree about.
//
// The memory cap started in budget.mjs, where it belongs conceptually -- it is
// what the gate refuses on. But the reader needs the same number to decide how
// many output bands a per-cell map takes, and budget.mjs already imports
// CHUNK_CONCURRENCY from the reader, so importing it back would be a cycle.
//
// A second copy of the number is the worse option. This project has already
// been bitten by a hand-copied rule: the planner prompt ended up contradicting
// the catalog it was describing. One definition, two importers.

import './env.mjs';

/**
 * Memory is never negotiable -- see the ceilings note in budget.mjs.
 *
 * Three gigabytes, and it is the ONLY ceiling: there was a second one, a count
 * of 10,000,000 values a percentile could retain, and two ceilings in two units
 * cannot be kept in agreement. They were not. A percentile of Miami-Dade
 * precipitation retains 88.5 million values, which is 0.7 GB -- allowed by this
 * cap at its old 512 MB and refused by the count, with the refusal quoting its
 * own 0.7 GB figure as it refused. A count is a proxy for memory, and a proxy
 * that can disagree with what it stands for is worse than no second guard.
 *
 * Why 3 and not 4: node's default old-space is about 4.40 GB, and the
 * accumulator is not the only thing in the heap -- chunk buffers, the decode
 * pool, the series store and the server itself live there too. A 4 GB ceiling
 * leaves 0.40 GB for all of that, which is a cap that permits an OOM rather
 * than preventing one. Three leaves 1.40 GB of headroom.
 *
 * This is a per-process ceiling on one question's fold, not a machine
 * requirement: a streaming mean over any window still holds a few megabytes,
 * and only a percentile over tens of millions of values ever approaches it.
 *
 * Read per call rather than captured at import, the same lesson decodeThreads()
 * records: a module-level const is fixed at load time, so a caller that sets
 * the variable afterwards is silently ignored -- which is exactly how a test
 * meaning to vary a limit ends up asserting against the default twice.
 */
export function memoryCapBytes() {
  return Number(process.env.HYDROINQUIRE_MEMORY_CAP_BYTES) || 3e9;
}

/** The cap as it stood at startup, for anything that only displays it. */
export const MEMORY_CAP_BYTES = memoryCapBytes();
