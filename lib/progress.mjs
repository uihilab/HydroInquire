// lib/progress.mjs - what a streamed read reports about itself.
//
// The reader learns the size of a job store by store: AORC keeps one store a
// year, and lib/reduce.mjs adds each store's chunks to `total` only when it
// opens that store. Measured against that, the time left after the first year
// of a 24-summer Phoenix read was "about 6 seconds" and rose with every store.
// The cost card the person approved already counted the whole job, so when the
// page sends that count (`expected`) the report measures against it, and
// against what has really been opened if the read turns out larger.

/* Past this a count is not a chunk count. */
const MAX_EXPECTED = 1e9;

/* Only once enough is done to mean anything: an estimate from three chunks is
   a guess dressed as a measurement. */
const MIN_DONE = 20;

export function progressReport(progress, now = Date.now()) {
  const seconds = (now - progress.startedAt) / 1000;
  const expected = Number(progress.expected);
  const total = Number.isFinite(expected) && expected > 0 && expected < MAX_EXPECTED
    ? Math.max(progress.total ?? 0, Math.round(expected)) : progress.total ?? 0;
  const done = progress.done ?? 0;
  return {
    done, total, seconds: Math.round(seconds),
    ...(progress.phase ? { phase: progress.phase } : {}),
    etaSeconds: done > MIN_DONE && total
      ? Math.round(seconds * Math.max(0, total - done) / done) : null,
  };
}
