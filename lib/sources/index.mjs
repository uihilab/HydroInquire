// lib/sources/index.mjs
//
// Which adapter can read this source.
//
// Four entries today. The point of the registry is that adding a format later is
// an entry in this array rather than a branch inside the reader -- and that a
// source nobody can read is refused here, once, with a message naming what was
// tried.

import { grib2File } from './grib2-file.mjs';
import { tiffFile } from './tiff-file.mjs';
import { netcdf4File } from './netcdf4-file.mjs';
import { cdsTimeseries } from './cds-timeseries.mjs';
import { zarrPrefix } from './zarr-prefix.mjs';
import { reuseFetch } from '../reuse.mjs';

/* Most specific first: zarr-prefix matches anything that is not obviously
   another format, so it must be the last resort. netcdf4-file claims only
   .nc/.nc4/.h5/.hdf5, which zarr-prefix already excludes (its NOT_ZARR). */
export const ADAPTERS = [grib2File, tiffFile, netcdf4File, cdsTimeseries, zarrPrefix];

/**
 * The first adapter that claims this source, already probed.
 *
 * @returns the probe, with the adapter that produced it attached.
 * @throws when nothing can read it.
 */
export async function openSource(source, opts = {}) {
  const adapter = ADAPTERS.find((a) => a.match(source));
  if (!adapter) {
    const tried = ADAPTERS.map((a) => a.id).join(', ');
    throw new Error(
      `no source adapter can read this source (tried: ${tried})`);
  }
  const probe = await adapter.probe(source, opts);
  return { ...probe, adapter };
}

/** Open and fold in one call, for callers with nothing to reuse the probe for. */
export async function reduceSource(source, query, opts = {}) {
  const fetchImpl = query.reuse
    ? reuseFetch(query.reuse, opts.fetchImpl ?? globalThis.fetch) : opts.fetchImpl;
  const probe = await openSource(source, { ...opts, fetchImpl,
    threadedReuse: !!query.reuse && !opts.fetchImpl && !query.fetchImpl });
  if (query.reuse) probe.reuseFetch = fetchImpl;
  return probe.adapter.reduce(probe, query);
}
