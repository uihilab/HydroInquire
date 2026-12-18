#!/usr/bin/env node
// tools/probe-sources.mjs - THROWAWAY. Which public Zarr stores can we actually use?
//
// A store qualifies only if it opens, publishes consolidated metadata, carries a
// [time, lat, lon] variable with units, and is chunked so a regional query is
// not catastrophic. Failures are results: record them, do not paper over them.
import { openRemoteZarr } from 'hydroslice';

const CANDIDATES = [
  { id: 'aorc-1990', url: 's3://noaa-nws-aorc-v1-1-1km/1990.zarr', note: 'AORC v1.1 CONUS 1km hourly' },
  { id: 'aorc-2020', url: 's3://noaa-nws-aorc-v1-1-1km/2020.zarr', note: 'AORC v1.1, later year' },
  { id: 'era5-0p25', url: 'gs://gcp-public-data-arco-era5/ar/1959-2023_01_10-full_37-1h-0p25deg-chunk-1.zarr', note: 'ARCO-ERA5 0.25 hourly' },
  { id: 'era5-1p5', url: 'gs://gcp-public-data-arco-era5/ar/1959-2022-1h-240x121_equiangular_with_poles_conservative.zarr', note: 'ARCO-ERA5 1.5 deg hourly' },
  { id: 'era5-6h', url: 'gs://gcp-public-data-arco-era5/ar/1959-2022-6h-1440x721.zarr', note: 'ARCO-ERA5 0.25 6-hourly' },
  { id: 'wb2-era5', url: 'gs://weatherbench2/datasets/era5/1959-2023_01_10-6h-240x121_equiangular_with_poles_conservative.zarr', note: 'WeatherBench2 ERA5' },
  { id: 'wb2-64x32', url: 'gs://weatherbench2/datasets/era5/1959-2022-6h-64x32_equiangular_conservative.zarr', note: 'WeatherBench2 coarse' },
  { id: 'mur-sst', url: 's3://mur-sst/zarr-v1', note: 'MUR sea surface temperature' },
  { id: 'cmip6-pgf', url: 's3://cmip6-pds/CMIP6', note: 'CMIP6 (probably not a single store)' },
];

const PRECIPISH = /precip|apcp|rain|tp$|total_precipitation/i;

console.log('Probing candidate public Zarr stores\n');
console.log('id'.padEnd(12) + 'open'.padEnd(7) + 'arrays'.padStart(7) + '  first 3-D variable (units) shape chunks');
console.log('-'.repeat(100));

for (const c of CANDIDATES) {
  const t0 = Date.now();
  try {
    const sr = await openRemoteZarr(c.url);
    const threeD = sr.arrays.filter((a) => (a.meta.shape || []).length === 3);
    const pick = threeD.find((a) => PRECIPISH.test(a.name)) || threeD[0];
    const line = pick
      ? `${pick.name} (${(pick.attrs && pick.attrs.units) || 'no units'}) ` +
        `${JSON.stringify(pick.meta.shape)} ${JSON.stringify(pick.meta.chunks)}`
      : '(no 3-D variable)';
    console.log(`${c.id.padEnd(12)}${'yes'.padEnd(7)}${String(sr.arrays.length).padStart(7)}  ${line}`);
    if (pick) {
      const spatial = pick.meta.chunks.slice(1);
      const full = pick.meta.shape.slice(1);
      const tiled = spatial.some((c2, i) => c2 < full[i]);
      console.log(`${''.padEnd(26)}spatially tiled: ${tiled ? 'YES' : 'NO (one chunk spans the grid)'}` +
        `   ${Date.now() - t0} ms`);
      const names = threeD.filter((a) => PRECIPISH.test(a.name)).map((a) => a.name);
      if (names.length) console.log(`${''.padEnd(26)}precip-like: ${names.slice(0, 4).join(', ')}`);
    }
  } catch (e) {
    console.log(`${c.id.padEnd(12)}${'NO'.padEnd(7)}${'-'.padStart(7)}  ${e.message.slice(0, 70)}`);
  }
  console.log();
}
console.log('A store is usable only if it opens, has a 3-D variable with units,');
console.log('and is spatially tiled. Anything else goes in the report, not the catalog.');
