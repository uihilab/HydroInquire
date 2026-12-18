// lib/axis-runs.mjs - ordered index runs for a longitude seam selection.

export const rangeRuns = (range) => range.runs ?? [range];
export const rangeLength = (range) => rangeRuns(range)
  .reduce((n, run) => n + run.i1 - run.i0 + 1, 0);

export function rangeIndex(range, offset) {
  for (const run of rangeRuns(range)) {
    const size = run.i1 - run.i0 + 1;
    if (offset < size) return run.i0 + offset;
    offset -= size;
  }
  return undefined;
}
