// lib/source-templates.mjs
//
// Source families, and how to turn a choice of one into an exact URL.
//
// This exists because of a measured asymmetry. Asked to write an HRRR path from
// memory, a small model produces something plausible: the right bucket, the
// right date, and then `.grb2` for `.grib2`, or a missing `/conus/`, or
// `wrfsfc00` for `wrfsfcf00`. Five of six such variants returned 404. Asked
// instead which product answers a question about US surface weather, the same
// model is reliable -- that is a semantic judgement, and semantic judgement is
// what it is for.
//
// So the model names a family and the code fills the path. Nothing here is a
// closed catalog: a family is a pattern, adding one is an entry in this array,
// and a URL the model supplies directly is still tried -- just after these,
// because these are the ones known to resolve.

import './env.mjs';
import { isDerived, componentsOf, recipeFor, DERIVED } from './derived.mjs';
import { dataKeys } from './data-keys.mjs';
import { CDS_TS_PROCESS, pointVariables } from './sources/cds-timeseries.mjs';
import { cellCount, cdsCell } from './era5-grid.mjs';
export { cellCount, cdsCell } from './era5-grid.mjs';

const pad = (n, w) => String(n).padStart(w, '0');

/* Measured CDS queue times on 2026-10-19 were 30 s and 2 min 27 s. Price
   the job, not global chunks; 180 s leaves room for ordinary queue variation. */
export function keyedEstimate() {
  return { seconds: 180, requests: 1, chunksTouched: 0, bytesDecoded: 0,
    note: 'exact hourly; CDS queue usually a few minutes; uses your CDS key' };
}

/* Probed 2026-10-18 with xarray on all three six-hourly ARCO stores; the
   three list the same arrays. No hourly total_precipitation (only 6/12/24 h
   accumulations) and no 2 m dewpoint, so those questions are not offered these
   rungs. */
const SIX_HOURLY_RUNG_VARIABLES = [
  '10m_u_component_of_wind', '10m_v_component_of_wind', '10m_wind_speed',
  '2m_temperature', 'angle_of_sub_gridscale_orography',
  'anisotropy_of_sub_gridscale_orography', 'geopotential',
  'geopotential_at_surface', 'high_vegetation_cover', 'lake_cover',
  'lake_depth', 'land_sea_mask', 'low_vegetation_cover',
  'mean_sea_level_pressure', 'sea_ice_cover', 'sea_surface_temperature',
  'slope_of_sub_gridscale_orography', 'soil_type', 'specific_humidity',
  'standard_deviation_of_filtered_subgrid_orography',
  'standard_deviation_of_orography', 'surface_pressure', 'temperature',
  'toa_incident_solar_radiation', 'toa_incident_solar_radiation_12hr',
  'toa_incident_solar_radiation_24hr', 'toa_incident_solar_radiation_6hr',
  'total_cloud_cover', 'total_column_water_vapour', 'total_precipitation_12hr',
  'total_precipitation_24hr', 'total_precipitation_6hr',
  'type_of_high_vegetation', 'type_of_low_vegetation', 'u_component_of_wind',
  'v_component_of_wind', 'vertical_velocity', 'wind_speed',
];

/**
 * A rung's store and coverage, following `from` to the rung it composes onto.
 *
 * A composed rung has no url of its own: it is another rung read less often.
 * Following the chain here means the coverage check, the cost and the read all
 * agree about which store is actually opened.
 */
function rungStore(family, v, seen = new Set()) {
  if (!v.from) return { url: v.url, coverage: v.coverage,
    grid: v.grid ?? family.grid, variables: v.variables };
  if (seen.has(v.id)) throw new Error(`variant "${v.id}" composes onto itself`);
  seen.add(v.id);
  const base = (family.variants ?? []).find((x) => x.id === v.from);
  if (!base) throw new Error(`variant "${v.id}" composes onto unknown rung "${v.from}"`);
  return rungStore(family, base, seen);
}

/**
 * The note a place smaller than one grid cell has to carry.
 *
 * Shared between verify(), which says it for the family, and the rung swap,
 * which has to say it again for a different grid. Two copies would agree on
 * the day they were written and drift on the day one was fixed, and the one
 * that drifts states a precision the read does not have.
 *
 * Returns null when the box genuinely spans more than one cell.
 */
export function subCellNote(resolutionDeg, bbox, title) {
  if (!resolutionDeg || !bbox) return null;
  const w = Math.abs(bbox[2] - bbox[0]), h = Math.abs(bbox[3] - bbox[1]);
  if (w >= resolutionDeg && h >= resolutionDeg) return null;
  /* Rung titles start with "a" and spell 1.50 with its trailing zero. "One"
     supplies the article here; reuse the title's degree text so one sentence
     cannot claim two spellings. Family titles keep their original wording. */
  const rung = /^a (\d+(?:\.\d+)?) degree grid$/.exec(title);
  const cellTitle = rung ? title.slice(2) : title;
  const degrees = rung ? rung[1] : resolutionDeg;
  return `the area is smaller than one ${cellTitle} cell (${degrees} degrees, ` +
    `about ${Math.round(resolutionDeg * 111)} km), so this is the value of the ` +
    `single cell covering it rather than an average across the place`;
}

/** `coverage.bbox` is [minLon, minLat, maxLon, maxLat]; null `end` means ongoing. */
export const SOURCE_FAMILIES = [
  {
    id: 'hrrr',
    /* Native grid, so a cost can be given before anything is decoded: measured from a decoded message. */
    grid: { nx: 1799, ny: 1059, itemsize: 4 },
    title: 'NOAA HRRR',
    provider: 'NOAA / AWS Open Data',
    format: 'grib2',
    url: 'https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{YYYYMMDD}/conus/hrrr.t{HH}z.wrfsfcf{FF}.grib2',
    cadenceHours: 1,
    coverage: {
      bbox: [-134.1, 21.1, -60.9, 52.6], resolutionDeg: 0.027,
      start: '2014-07-30', end: null,
    },
    variables: ['TMP', 'APCP', 'DPT', 'RH', 'SPFH', 'UGRD', 'VGRD', 'GUST', 'PRES', 'REFC', 'VIS', 'SNOD'],
    levels: ['surface', '2 m above ground', '10 m above ground'],
    accumulated: ['APCP'], accumulationHour: 1,
    note: '3 km, hourly, continental US only.',
  },
  {
    id: 'gfs',
    /* Native grid, so a cost can be given before anything is decoded: 0.25 degree global. */
    grid: { nx: 1440, ny: 721, itemsize: 4 },
    title: 'NOAA GFS 0.25 degree',
    provider: 'NOAA / AWS Open Data',
    format: 'grib2',
    url: 'https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.{YYYYMMDD}/{HH}/atmos/gfs.t{HH}z.pgrb2.0p25.f{FFF}',
    cadenceHours: 6,
    coverage: {
      bbox: [-180, -90, 180, 90], resolutionDeg: 0.25,
      /* Pre-v16 files (through 2021-03-22) omit /atmos/; this template reads
         only the v16 layout, and pre-v16 TCDC has no entire-atmosphere field. */
      start: '2021-03-23', end: null,
    },
    variables: ['TMP', 'APCP', 'PRATE', 'DPT', 'RH', 'SPFH', 'UGRD', 'VGRD', 'GUST', 'PRES', 'TCDC', 'SNOD', 'VIS', 'REFC'],
    levels: ['surface', '2 m above ground', '10 m above ground'],
    accumulated: ['APCP'], accumulationHour: 6,
    /* Explicit, because GFS and ERA5 share a grid and the tie between them is
       decided here rather than by array order. See ERA5's `rank`. */
    rank: 1,
    note: 'Global, 0.25 degree, four cycles a day. The fallback outside North America, behind ERA5.',
  },
  {
    id: 'nam',
    /* Native grid, so a cost can be given before anything is decoded: 12 km Lambert. */
    grid: { nx: 614, ny: 428, itemsize: 4 },
    title: 'NOAA NAM 12 km',
    provider: 'NOAA / AWS Open Data',
    format: 'grib2',
    url: 'https://noaa-nam-pds.s3.amazonaws.com/nam.{YYYYMMDD}/nam.t{HH}z.awphys{FF}.tm00.grib2',
    cadenceHours: 6,
    coverage: {
      bbox: [-152.9, 12.2, -49.4, 61.3], resolutionDeg: 0.11,
      /* The bucket's first folder is nam.20210916/ (listed 2026-12-03); earlier
         dates passed the coverage check and then failed with a missing .idx. */
      start: '2021-09-16', end: null,
    },
    variables: ['TMP', 'APCP', 'DPT', 'RH', 'SPFH', 'UGRD', 'VGRD', 'PRES'],
    /* Both wind fields share one physical GRIB message. HydroSlice cannot split
       it yet, so they are stored but not readable from this family. */
    unreadable: ['UGRD', 'VGRD'],
    levels: ['surface', '2 m above ground', '10 m above ground'],
    accumulated: ['APCP'], accumulationHour: 6,
    note: '12 km, North America.',
  },
  {
    id: 'rap',
    /* Native grid, so a cost can be given before anything is decoded: 13 km Lambert. */
    grid: { nx: 451, ny: 337, itemsize: 4 },
    title: 'NOAA RAP 13 km',
    provider: 'NOAA / AWS Open Data',
    format: 'grib2',
    url: 'https://noaa-rap-pds.s3.amazonaws.com/rap.{YYYYMMDD}/rap.t{HH}z.awp130pgrbf{FF}.grib2',
    cadenceHours: 1,
    coverage: {
      bbox: [-139.9, 16.3, -57.4, 58.4], resolutionDeg: 0.11,
      start: '2021-02-22', end: null,
    },
    variables: ['TMP', 'APCP', 'DPT', 'RH', 'SPFH', 'UGRD', 'VGRD', 'PRES'],
    unreadable: ['UGRD', 'VGRD'],
    levels: ['surface', '2 m above ground', '10 m above ground'],
    accumulated: ['APCP'], accumulationHour: 1,
    note: '13 km, North America, hourly.',
  },
  {
    id: 'aorc',
    /* Native grid, so a cost can be given before anything is decoded: 1 km CONUS. */
    grid: { nx: 8401, ny: 4201, itemsize: 4 },
    title: 'NOAA AORC v1.1',
    provider: 'NOAA / AWS Open Data',
    format: 'zarr',
    /* One store per calendar year, so the path takes a year rather than a
       date and there is no cycle hour to choose. */
    url: 'https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/{YYYY}.zarr',
    cadenceHours: 1,
    coverage: {
      bbox: [-130, 20, -60, 55], resolutionDeg: 0.00833,
      start: '1979-01-01', end: '2023-12-31',
    },
    variables: ['APCP', 'TMP', 'SPFH', 'PRES', 'UGRD', 'VGRD'],
    /* AORC spells its variables out; the model speaks GRIB short names. */
    variableMap: { APCP: 'APCP_surface', TMP: 'TMP_2maboveground',
      SPFH: 'SPFH_2maboveground', PRES: 'PRES_surface',
      UGRD: 'UGRD_10maboveground', VGRD: 'VGRD_10maboveground' },
    levels: ['surface'],
    note: '1 km hourly analysis, continental US, 1979 to 2023. The only source here that reaches back before 2014.',
  },
  /* NLDAS-3 hourly forcing. Probed 2026-10-06 against the public bucket (no
     credentials: anonymous listing and Range GETs both answer, 206).

     One file per DAY, about 12.7 GB each, NetCDF4 (netCDF 4.9.2 / HDF5 1.14.2),
     24 hourly steps; `time` is hours since 2001-01-01, so index h is h Z of the
     file's day. 276 month folders, 200101 to 202312. Grid 6500 x 11700 at 0.01
     degrees (lat 7.005 to 71.995 ascending, lon -168.995 to -52.005).

     Every variable is float32 chunked [6, 500, 900], gzip 4 + shuffle,
     _FillValue -9999. Compressed chunks run 0.51 MB on average for Tair (2.64
     max) and 1.26 MB for Rainf (6.42 max).

     THE LAYOUT IS THE HAZARD. Each variable's object header sits just before
     its own data, so Tair's is at byte 19,156, Qair's at 1.42 GB and Rainf's at
     8.71 GB. Only the root group, the coordinates and Tair are in the first
     16 MB, and a reader that wants the others has to find the header wherever it
     lives. HydroSlice does since the late-header work; an older toolkit declines
     and falls back to a whole-file GET, which on this archive is 12.7 GB. The
     adapter (sources/netcdf4-file.mjs) therefore refuses any un-ranged GET.

     Reference values from h5py, 2015-01-01, bbox [-91.6, 41.6, -91.5, 41.7]
     (10 x 10 cells): Tair at t=12 mean 261.7391 K (min 261.4245, max 262.0517);
     Rainf daily sum of the box mean 0.0.

     Ranking: at 0.01 degrees it sorts after AORC (0.00833) and before HRRR
     (0.027) for CONUS windows inside 2001 to 2023. That is intended.

     WIND is derived from UGRD and VGRD exactly as for ERA5 (lib/derived.mjs),
     so mapping the two components is all it needs. */
  {
    id: 'nldas3',
    grid: { nx: 11700, ny: 6500, itemsize: 4 },
    title: 'NASA NLDAS-3 forcing (beta)',
    provider: 'NASA GSFC / AWS Open Data',
    format: 'netcdf4',
    url: 'https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/hourly/{YYYYMM}/NLDAS_FOR0010_H.A{YYYYMMDD}.030.beta.nc',
    cadenceHours: 1,
    timestepsPerFile: 24,
    coverage: {
      bbox: [-169, 7, -52, 72], resolutionDeg: 0.01,
      start: '2001-01-01', end: '2023-12-31',
    },
    variables: ['TMP', 'APCP', 'UGRD', 'VGRD', 'PRES', 'SPFH'],
    variableMap: { TMP: 'Tair', APCP: 'Rainf', UGRD: 'Wind_E', VGRD: 'Wind_N', PRES: 'PSurf',
      SPFH: 'Qair' },
    levels: ['surface'],
    accumulated: ['APCP'], accumulationHour: 1,
    /* Cost comes from the real chunk sizes the file reports, not from a figure
       declared here. */
    chunking: { tiled: true },
    note: '1 km hourly forcing, North and Central America, 2001 to 2023. Beta release; one 12.7 GB file per day, read by HDF5 chunk.',
  },
  {
    id: 'era5',
    /* 0.25 degree global, the same grid GFS publishes on. */
    grid: { nx: 1440, ny: 721, itemsize: 4 },
    title: 'ERA5 reanalysis (ECMWF, Google ARCO copy)',
    provider: 'ECMWF / Google',
    format: 'zarr',
    /* One store for the whole record -- no date in the path, so fillTemplate
       returns it unchanged and a window of any length is a single URL.

       Addressed over https rather than the gs:// form the catalog entry uses.
       sources/safety.mjs allows only http and https, deliberately, and widening
       an SSRF guard to admit a scheme is a worse trade than naming the same
       bucket over its public HTTPS endpoint. Verified to read identically. */
    url: 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3',
    cadenceHours: 1,
    coverage: {
      bbox: [-180, -90, 180, 90], resolutionDeg: 0.25,
      /* Probed against the live store on 2026-09-08, because the array is
         allocated far wider than it is filled: the time axis runs 1900-01-01
         to 2050-12-31, but 1939-12-31 reads back as fill and 1940-01-01 has
         data. Trusting the axis would have answered 1920 with 0 mm. Data was
         present through 2026-08-01, so the record is effectively current. */
      start: '1940-01-01', end: null,
      /* Probed 2026-09-08: data present through 2026-08-01, so the store ran
         38 days behind. Rounded up, because answering with fill values is far
         worse than declining a window the archive has. Re-probe with
         HYDROINQUIRE_LIVE=1 node tools/test-effort.mjs; if that live check starts
         failing, this number is stale. */
      lagDays: 45,
    },
    /* Coarser copies of the SAME archive, offered when the finest one is too
       expensive. A variant is a fallback rung, not a separate source: same
       provider, fewer timesteps or a coarser grid.

       The 6h rung's `biasNote` is measured, not assumed -- 288 real hourly
       reads over Paris, 12 days across Jan-Jun 2020 (2026-09-21) -- because
       the whole point of offering a rung is that somebody can judge whether
       to take it.

       A rung declares `samples: 'raw'` when it holds real readings at a coarser
       cadence, which a daily maximum can still be computed from. A rung holding
       a PRE-AGGREGATED statistic (a monthly mean) would declare that instead,
       and could not serve a maximum at any price -- a mean is not a peak. */
    variants: [
      {
        id: 'cds-point', title: 'ERA5 point time series (CDS, your key)',
        keyed: 'cds', maxCells: 1, cadenceHours: 1, samples: 'raw',
        /* 2026-10-19 real CDS CSV fixture: 3,028 bytes / 48 hours = 63.1
           bytes per hour for u10, v10 and t2m together. Queue time dominates. */
        csvBytesPerHour: 63.1,
        url: CDS_TS_PROCESS, coverage: null,
      },
      {
        id: '6h',
        kind: 'time',
        title: 'every 6th hour',
        url: 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/1959-2022-6h-1440x721.zarr',
        variables: SIX_HOURLY_RUNG_VARIABLES,
        cadenceHours: 6,
        samples: 'raw',
        cheaperBy: 6,
        /* Probed 2026-10-17: a declared range is not a covered range. The
           last held timestep is 2021-12-31T18:00, despite the URL's name. */
        coverage: { start: '1959-01-01', end: '2021-12-31' },
        /* Verified 2026-09-21: reads 298.35 K for 2020-07-25 12Z over Paris,
           identical to the hourly store at the same timestamp. */
        biasNote: 'a daily maximum from it runs 0.58 K low on average, 1.56 K ' +
          'at worst (measured over Paris, 12 days in 2020). The error is ' +
          'one-sided: a sampled maximum can only understate the peak.',
      },
      /* Coarser in SPACE: the same six-hourly timesteps on a coarser grid.
         The coarse stores also chunk across time, with eight timesteps per
         chunk instead of one, so cadence or cell count alone would misstate
         how much less data the rung reads.

         Measured 2026-09-28 with zarrPrefix.costOf over Paris, 1991-01-01 to
         2020-12-31, 2m_temperature. Every cheaperBy divides the 728.13 GB
         HOURLY baseline, which is what the card says "less than":

           6h       121.36 GB     6x
           12h       60.68 GB    12x
           24h       30.34 GB    24x
           0.70 deg  15.32 GB    48x
           1.50 deg   3.39 GB   215x

         Neither grid has a measured kelvin biasNote. The modelled figures in
         budget.mjs:269 were three times too pessimistic, so resolutionDeg
         carries the cell size instead, and useVariant restates it per rung.

         Read for real 2026-09-28, 2m_temperature over Paris at
         2020-07-25T12:00Z, each store opened through this adapter:

           0.25 deg   298.07 K     121.36 GB for 1991-2020, 43,832 chunks
           0.70 deg   298.03 K      15.32 GB, 5,479 chunks     -0.04 K
           1.50 deg   297.32 K       3.39 GB, 5,480 chunks     -0.75 K

         Probed rather than declared, for the reason the coverage dates are:
         this store's array is allocated far wider than it is filled, and
         trusting the axis once answered a 1920 question with 0 mm. The two
         cost ratios are where cheaperBy's 48 and 215 come from. If a re-probe
         stops matching, these numbers are stale and the buttons are quoting a
         price the store no longer charges. */
      {
        id: '0p7deg',
        kind: 'space',
        title: 'a 0.70 degree grid',
        url: 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/1959-2022-6h-512x256_equiangular_conservative.zarr',
        variables: SIX_HOURLY_RUNG_VARIABLES,
        cadenceHours: 6,
        samples: 'raw',
        grid: { nx: 512, ny: 256, itemsize: 4 },
        resolutionDeg: 0.70,
        cheaperBy: 48,
        /* Probed 2026-10-17: last held timestep 2021-12-31T18:00. */
        coverage: { start: '1959-01-01', end: '2021-12-31' },
      },
      {
        id: '1p5deg',
        kind: 'space',
        title: 'a 1.50 degree grid',
        url: 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/1959-2022-6h-240x121_equiangular_with_poles_conservative.zarr',
        variables: SIX_HOURLY_RUNG_VARIABLES,
        cadenceHours: 6,
        samples: 'raw',
        grid: { nx: 240, ny: 121, itemsize: 4 },
        resolutionDeg: 1.50,
        cheaperBy: 215,
        /* Probed 2026-10-17: first held timestep 1959-01-02T00:00;
           last held timestep 2021-12-31T18:00. */
        coverage: { start: '1959-01-02', end: '2021-12-31' },
      },
      /* ERA5 publishes only 1h and 6h stores. A 12h or 24h URL would point at
         a store that does not exist, so these rungs read the 6h store less
         often and inherit its probed 1959-2021 coverage. That prevents a 2022
         window from reading fill and presenting it as data.

         The 12h peak error has not been measured, so it carries no kelvin
         figure. The 24h sample lands at 00Z; budget.mjs:269 measures its
         daily maximum error at 6.82 K on average and 12.82 K at worst. */
      {
        id: '12h',
        kind: 'time',
        title: 'every 12th hour',
        from: '6h',
        step: 2,
        cadenceHours: 12,
        samples: 'raw',
        cheaperBy: 12,
        biasNote: 'it reads 00Z and 12Z only. The error is one-sided: a ' +
          'sampled maximum can only understate a peak it did not look at. How ' +
          'far it understates has not been measured for this cadence.',
      },
      {
        id: '24h',
        kind: 'time',
        title: 'one reading a day',
        from: '6h',
        step: 4,
        cadenceHours: 24,
        samples: 'raw',
        cheaperBy: 24,
        biasNote: 'it reads 00Z only, which is 6.82 K below the daily maximum ' +
          'on average and 12.82 K at worst (measured over Paris, 12 days in ' +
          '2020). The error is one-sided: a sampled maximum can only ' +
          'understate a peak it did not look at. Usable for a mean; not for a peak.',
      },
    ],
    variables: ['APCP', 'TMP', 'DPT', 'UGRD', 'VGRD', 'PRES', 'Z'],
    /* ERA5 spells its variables out; the model speaks GRIB short names. Every
       name here was confirmed readable on the live store. */
    variableMap: {
      APCP: 'total_precipitation',
      TMP: '2m_temperature',
      DPT: '2m_dewpoint_temperature',
      UGRD: '10m_u_component_of_wind',
      VGRD: '10m_v_component_of_wind',
      PRES: 'surface_pressure',
      /* Surface geopotential, m**2 s**-2; elevation = Z / 9.80665.
         Probed live 2026-11-02 in the hourly store: dims [time, latitude,
         longitude], chunks [1, 721, 1440], f4 blosc/lz4. */
      Z: 'geopotential_at_surface',
    },
    levels: ['surface'],
    accumulated: ['APCP'], accumulationHour: 1,
    /* Chunks are [1, 721, 1440]: one global field per hour, verified against
       the live store. So a regional question decodes the whole planet every
       step, and the amplification is a function of how small the region is
       rather than a property of the dataset. Measured 2026-09-08: one day over
       Hanoi (3 cells) read 99.7 MB across 24 chunks -- 346,080x more values
       than the answer needed. A CONUS-sized box is nearer the 2,776x the
       catalog entry records.

       budget.mjs has advice written for exactly this shape and fires on
       `tiled: false`, which is why this must be declared rather than assumed. */
    chunking: { tiled: false, regionalAmplification: 2776 },
    /* Preferred over GFS where both reach. Not a resolution argument -- they
       share a grid -- but a product one: ERA5 is a reanalysis, assembled after
       the fact from everything observed, while GFS is a forecast model run
       forward. For a question about what happened, the reanalysis is the
       better answer at equal grid spacing. */
    rank: 0,
    note: 'Global 0.25 degree hourly reanalysis, 1940 to present. The default outside North America, and the only source here that reaches back before 1979.',
  },
];

/**
 * The last date a family actually has data for.
 *
 * A closed archive states its end (AORC stops 2023-12-31). `null` means still
 * being produced -- but that is not the same as current to today. ARCO-ERA5's
 * array is allocated out to 2050 and its data runs weeks behind, so trusting
 * `null` answered a question about yesterday with fill values, folded nothing,
 * and finished as NaN with no error to catch. `lagDays` is how far behind real
 * time a live archive runs, measured against the store rather than assumed.
 */
export function coverageEnd(coverage, { now = Date.now() } = {}) {
  if (coverage.end) return coverage.end;
  const lag = (coverage.lagDays ?? 0) * 86400000;
  return new Date(now - lag).toISOString().slice(0, 10);
}

/**
 * Order among families that tie on resolution. Lower is preferred.
 *
 * Only ERA5 and GFS currently tie, and the tie is real: both publish on the
 * same 0.25 degree global grid, so sorting on resolution alone left their order
 * to whatever the array happened to be. See `rank` on the ERA5 entry for why a
 * reanalysis wins that tie.
 */
const DEFAULT_RANK = 1;
const rankOf = (f) => (f.rank ?? DEFAULT_RANK);

/**
 * A family plus a date becomes a path. The model supplies neither the padding
 * nor the punctuation, which is the whole point.
 *
 * @throws when the requested cycle is not one the family runs.
 */
export function fillTemplate(family, { date, hour = 0, forecastHour = 0 }) {
  if (hour % family.cadenceHours !== 0)
    throw new Error(
      `${family.id} runs every ${family.cadenceHours} h; ${pad(hour, 2)}Z is not a cycle hour`);

  const ymd = String(date).slice(0, 10).replace(/-/g, '');
  if (!/^\d{8}$/.test(ymd)) throw new Error(`not a date: ${date}`);

  return family.url
    .replace(/\{YYYYMMDD\}/g, ymd)
    /* A month folder, for archives that file a day under its month (NLDAS-3).
       `/\{YYYY\}/` cannot match `{YYYYMM}`, so the order is cosmetic. */
    .replace(/\{YYYYMM\}/g, ymd.slice(0, 6))
    .replace(/\{YYYY\}/g, ymd.slice(0, 4))
    .replace(/\{HH\}/g, pad(hour, 2))
    .replace(/\{FFF\}/g, pad(forecastHour, 3))
    .replace(/\{FF\}/g, pad(forecastHour, 2));
}

/**
 * The day a filled URL names, as YYYY-MM-DD, or null when the template carries
 * no full date.
 *
 * fillTemplate's inverse. A one-file-per-day archive is read file by file, and
 * each file must be asked only for ITS day: handing a two-day window to a file
 * that holds one day would select 24 hours and silently drop the other 24
 * instead of saying so. The regex is built from the family's own template so
 * the two cannot drift, and a template with no {YYYYMMDD} (a per-year store)
 * has no day to recover.
 */
export function dateOfUrl(family, url) {
  const tpl = String(family?.url ?? '');
  if (!/\{YYYYMMDD\}/.test(tpl)) return null;
  /* Split on the placeholders first, then escape the literal runs between them,
     so a "." in the path is not read as "any character". */
  let day = -1, group = 0;
  const parts = tpl.split(/(\{YYYYMMDD\}|\{YYYYMM\}|\{YYYY\}|\{HH\}|\{FF+\})/);
  const re = parts.map((p) => {
    if (p === '{YYYYMMDD}') { day = group++; return '(\\d{8})'; }
    if (p === '{YYYYMM}') return '\\d{6}';
    if (p === '{YYYY}') return '\\d{4}';
    if (p === '{HH}') return '\\d{2}';
    if (/^\{FF+\}$/.test(p)) return '\\d+';
    return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  const m = new RegExp(`^${re}$`).exec(String(url).split('?')[0]);
  if (!m || day < 0) return null;
  const d = m[day + 1];
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
}

const covers = (c, bbox) =>
  bbox[0] >= c.bbox[0] && bbox[2] <= c.bbox[2] &&
  bbox[1] >= c.bbox[1] && bbox[3] <= c.bbox[3];

/**
 * Families that could answer this query, best first.
 *
 * "Best" is finest resolution among those that cover the region and carry the
 * variable. A CONUS question should get HRRR's 3 km rather than GFS's 0.25
 * degree; a question about Vietnam should never be offered HRRR at all.
 */
/**
 * Every family in play for one question: the catalog, plus any the asker
 * declared.
 *
 * Declared families ride on the QUERY rather than in a module-level register,
 * and that is the whole safety property. A server answers several people at
 * once; a register would let one person's archive appear in another's ranking,
 * and a cost card would name a source its reader never chose. Carried on the
 * query, an archive exists exactly as long as the request that described it.
 */
export function allFamiliesFor(query, base = SOURCE_FAMILIES) {
  const extra = Array.isArray(query?.extraFamilies) ? query.extraFamilies : [];
  return extra.length ? [...base, ...extra] : base;
}

export function answerable(family) {
  const stored = new Set((family.variables ?? [])
    .filter(name => !family.unreadable?.includes(name)));
  for (const id of Object.keys(DERIVED))
    if (!stored.has(id) && recipeFor(id, stored)) stored.add(id);
  return [...stored];
}

const GRIB_INPUT_LEVEL = {
  TMP: '2 m above ground', DPT: '2 m above ground', RH: '2 m above ground',
  SPFH: '2 m above ground', UGRD: '10 m above ground', VGRD: '10 m above ground',
  PRES: 'surface',
};

/**
 * What is wrong with a declared family, as sentences.
 *
 * Returns [] when it is usable. A declaration is not believed: the six
 * built-ins were probed against live stores before they were written down
 * (AI.md records why -- ERA5 declares a time axis 110 years wider than its
 * data), and a form cannot probe. What it CAN do is refuse a declaration that
 * could not possibly work, so the failure lands here with a reason rather than
 * three layers down as an empty read.
 */
export function validateFamily(decl) {
  const errors = [];
  const d = decl ?? {};

  if (!d.id || !/^[a-z0-9][a-z0-9-]*$/i.test(String(d.id)))
    errors.push('an id is required: letters, digits and dashes');
  else if (SOURCE_FAMILIES.some((f) => f.id === d.id))
    errors.push(`"${d.id}" is already a built-in family. Shadowing it would ` +
      `make the same plan mean different things depending on who asked`);

  if (!d.url || typeof d.url !== 'string')
    errors.push('a url is required, with {YYYY}, {YYYYMM} or {YYYYMMDD} where the date goes');
  else if (!/^https?:\/\//i.test(d.url))
    errors.push('the url must be http or https -- the same guard discovery ' +
      'applies to every source, and widening it here would widen it everywhere');

  if (!Array.isArray(d.variables) || d.variables.length === 0)
    errors.push('name at least one variable the archive holds');

  const c = d.coverage ?? {};
  if (!c.start || !c.end) {
    errors.push('coverage needs a start and an end date');
  } else {
    const s = Date.parse(c.start), e = Date.parse(c.end);
    if (!Number.isFinite(s) || !Number.isFinite(e))
      errors.push('coverage start and end must be dates, like 2003-01-01');
    else if (e < s)
      errors.push(`coverage ends (${c.end}) before it starts (${c.start})`);
  }

  if (!Array.isArray(c.bbox) || c.bbox.length !== 4) {
    errors.push('coverage needs a bbox: [minLon, minLat, maxLon, maxLat]');
  } else {
    const [w, s2, e2, n] = c.bbox.map(Number);
    if (![w, s2, e2, n].every(Number.isFinite))
      errors.push('every bbox number must be a number');
    else if (w < -180 || e2 > 180 || s2 < -90 || n > 90)
      errors.push('the bbox is outside the world: longitude -180..180, latitude -90..90');
    else if (e2 <= w || n <= s2)
      errors.push('the bbox has no area: east must exceed west, north must exceed south');
  }

  if (!(Number(d.cadenceHours) > 0))
    errors.push('cadenceHours must say how often the archive publishes, in hours');
  if (!(Number(c.resolutionDeg) > 0))
    errors.push('coverage.resolutionDeg must give the grid spacing in degrees, ' +
      'because that is what ranks it against the others');

  return errors;
}

export function familiesFor(query, { families } = {}) {
  const { bbox, variable, time } = query;
  return allFamiliesFor(query, families ?? SOURCE_FAMILIES)
    .filter((f) => (!bbox || covers(f.coverage, bbox)))
    .filter((f) => (!variable || answerable(f).includes(variable)))
    .filter((f) => (!time || spans(f.coverage, time)))
    .sort((a, b) =>
      a.coverage.resolutionDeg - b.coverage.resolutionDeg || rankOf(a) - rankOf(b));
}

/**
 * Every family, and whether it could serve this query -- not only the ones
 * that qualify.
 *
 * A reviewer checking a number against the query needs to see what was
 * ruled out and why, not only what was picked. Reuses the same `covers`/
 * `spans`/variable checks `familiesFor` filters with, so this can never
 * disagree with what the planner itself would have offered.
 */
/**
 * The store a family's per-file template resolves into, with the date part
 * stripped back to the last real path segment.
 *
 * `hrrr.{YYYYMMDD}/conus/hrrr.t{HH}z...` names a different file for every
 * cycle, so there is no one URL to point a reviewer at. The bucket root is
 * something real to land on instead -- ERA5's template has no placeholder at
 * all (one store for the whole record), so it passes through unchanged.
 */
function rootUrl(url) {
  const i = url.indexOf('{');
  return i < 0 ? url : url.slice(0, i).replace(/[^/]*$/, '');
}

export function sourceOverview({ bbox, variable, time }) {
  return SOURCE_FAMILIES.map((f) => {
    const reasons = [];
    if (bbox && !covers(f.coverage, bbox)) reasons.push('does not cover that area');
    if (variable && !answerable(f).includes(variable)) {
      const shared = (f.unreadable ?? []).filter(name => name === variable
        || DERIVED[variable]?.recipes.some(recipe => recipe.from.includes(name)));
      const needed = DERIVED[variable]?.recipes
        .map(r => r.from.filter(input => !f.variables.includes(input)))
        .sort((a, b) => a.length - b.length)[0];
      reasons.push(shared.length
        ? `stores ${shared.join(' and ')} in one GRIB message, which the decoder cannot split yet`
        : needed?.length
        ? `does not carry ${needed.join(', ')}, needed for ${variable}`
        : `does not carry ${variable}`);
    }
    if (time && !spans(f.coverage, time)) reasons.push(
      `covers ${f.coverage.start.slice(0, 4)} to ` +
      `${coverageEnd(f.coverage).slice(0, 4)}, not the requested window`);
    return {
      id: f.id, title: f.title, provider: f.provider, link: rootUrl(f.url),
      eligible: reasons.length === 0, reasons,
    };
  });
}

/**
 * Does this family's archive reach the requested window?
 *
 * Filtering on time here rather than checking it afterwards is what makes the
 * refusal honest. Without it the model picks a family, the year check rejects
 * it, and the message blames GFS for not having 2010 -- when the real answer is
 * that nothing here does, or that AORC does and should have been chosen.
 */
/*
 * Compared by date, not by year. A year comparison cannot express an archive
 * that stopped mid-year: with ERA5 declaring a 45-day lag its record ends in
 * July, and a year check read that as "covers 2026", so August was offered,
 * costed at 3.1 GB and refused by the budget gate -- for an archive the
 * day-granular overlap() in stitch.mjs would never have read from. ISO dates
 * compare correctly as strings, which is why there is no parsing here.
 */
function spans(c, time) {
  if (c.start === null && c.end === null) return true;
  const from = String(time.start).slice(0, 10);
  const to = String(time.end ?? time.start).slice(0, 10);
  return to >= c.start && from <= coverageEnd(c);
}

/**
 * Which forecast hour actually carries this variable.
 *
 * An accumulation has nothing in it at the analysis hour. GFS simply omits
 * APCP from f000; HRRR and NAM publish it as a "0-0 day acc fcst", which is a
 * field of zeros. The second is far worse than the first -- a question about
 * the wettest day would have been answered, confidently, with 0 mm. So an
 * accumulated variable is read from the first forecast hour that spans a real
 * interval.
 */
export function forecastHourFor(family, variable, requested = 0) {
  if (family.accumulated?.includes(variable)) return family.accumulationHour;
  return requested;
}

/**
 * Ceiling on files in one series.
 *
 * A year of six-hourly GFS is 1,460 files, which takes about 1.7 minutes at
 * eight workers and is a reasonable thing to be offered. Four years of hourly
 * HRRR is 35,000, which is not -- and the useful failure is to stop building
 * the list rather than to hand the budget gate a number so large the estimate
 * itself becomes the slow part.
 */
export const MAX_SERIES = Number(process.env.HYDROINQUIRE_MAX_SERIES) || 4000;

const DAY_MS = 86400000;

/**
 * Every cycle URL covering a window, in order.
 *
 * For an accumulated variable each cycle contributes its own interval and the
 * intervals tile the window exactly, because `accumulationHour` equals
 * `cadenceHours` for every family here -- cycle n covers [n, n+cadence) and the
 * next begins where it ended. For an instantaneous variable each cycle
 * contributes one snapshot at the analysis hour.
 *
 * Deduplicated at the end because a per-year store like AORC has no cycle in
 * its path: every hour of every day fills to the same URL, and a year of it is
 * one file, not 1,460 copies of one file.
 */
/**
 * How many cycles a window needs, before any ceiling is applied.
 *
 * Separate from seriesFor so a truncated series can be recognised as truncated.
 * A year of hourly HRRR wants 8,784 files; silently answering with the first
 * 4,000 would report five and a half months as the year.
 */
/* A store-per-year path (AORC) holds every month and its reader applies the
   filter; a path that changes each day or cycle is one file per day, so the
   filter has to be applied to the list, or a "summer" reads the whole window.
   NAM answered Phoenix's summer 2023 from June-to-December cycles, 20 K cold. */
function inMonth(query, t) {
  return !query.months?.length || query.months.includes(new Date(t).getUTCMonth() + 1);
}

export function seriesLengthFor(family, query) {
  const start = Date.parse(`${String(query.time.start).slice(0, 10)}T00:00:00Z`);
  const end = Date.parse(`${String(query.time.end ?? query.time.start).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  const days = Math.round((end - start) / DAY_MS) + 1;

  /* How finely the template actually varies decides how many files a window
     needs. A path with a cycle hour changes several times a day; one with only
     a date changes daily; AORC's carries just a year, so a whole year of it is
     a single store and counting days would claim 365. */
  const perDay = /\{HH\}|\{FF+\}/.test(family.url)
    ? Math.ceil(24 / family.cadenceHours) : 1;
  if (/\{YYYYMMDD\}/.test(family.url)) {
    let inMonths = days;
    if (query.months?.length) {
      inMonths = 0;
      for (let t = start; t <= end; t += DAY_MS) if (inMonth(query, t)) inMonths++;
    }
    return inMonths * perDay;
  }
  if (/\{YYYY\}/.test(family.url))
    return new Date(end).getUTCFullYear() - new Date(start).getUTCFullYear() + 1;
  return 1;
}

export function seriesFor(family, query, { forecastHour = 0 } = {}) {
  const start = Date.parse(`${String(query.time.start).slice(0, 10)}T00:00:00Z`);
  const end = Date.parse(`${String(query.time.end ?? query.time.start).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  if (family.upload && family.singleFile) return [family.url];

  const fh = forecastHourFor(family, query.variable, forecastHour);
  /* Deduplicated as we go, not at the end: a template carrying only a year
     fills to the same URL for every hour of every day, and capping the raw list
     first meant three years of AORC collapsed to the single store that the
     first 4,000 duplicates happened to name. */
  const seen = new Set();
  for (let t = start; t <= end && seen.size < MAX_SERIES; t += DAY_MS) {
    if (!inMonth(query, t)) continue;
    const date = new Date(t).toISOString().slice(0, 10);
    for (let hour = 0; hour < 24 && seen.size < MAX_SERIES; hour += family.cadenceHours) {
      try { seen.add(fillTemplate(family, { date, hour, forecastHour: fh })); }
      catch { /* not a cycle this family runs */ }
    }
  }
  return [...seen];
}

/** One sampled file/index prices a file series, but the run lists each window separately. */
export function fileCountForCost(query, format) {
  const upload = (query.extraFamilies ?? []).find((f) =>
    f.upload && f.singleFile && f.id === (query.family ?? query.source) && f.format === format);
  if (upload) return { files: 1, scaledFromWindow: false };
  const ordinary = Math.max(1, (query.urls ?? []).length);
  if (!(query.windows?.length > 1)) return { files: ordinary, scaledFromWindow: false };
  const family = SOURCE_FAMILIES.find((f) => f.id === (query.family ?? query.source));
  if (!family || family.format !== format || !/\{YYYYMMDD\}|\{HH\}/.test(family.url))
    return { files: ordinary, scaledFromWindow: false };
  const files = query.windows.reduce((total, window) => total + seriesFor(family,
    { ...query, time: { ...query.time, ...window } }).length, 0);
  return { files: Math.max(1, files), scaledFromWindow: true };
}

/** The name a given family calls a variable, which is not always the model's. */
/**
 * Rewrite a query to read a fallback rung instead of the finest store.
 *
 * The rung's URL becomes the source outright. The reader already treats a URL
 * as a source needing no discovery ("A URL is already a source: open it and
 * read", runner.mjs), so a rung costs no new read path -- but the variable has
 * to be translated on the way, because the query speaks GRIB short names and
 * the store spells them out.
 *
 * Returns null when the rung cannot answer, rather than a query that would run
 * and be wrong.
 */
export function useVariant(familyId, query, variantId) {
  const f = SOURCE_FAMILIES.find((x) => x.id === familyId);
  const v = (f?.variants ?? []).find((x) => x.id === variantId);
  if (!f || !v) return null;
  const rung = variantsFor(familyId, query).find((x) => x.id === variantId);
  if (!rung || !rung.canAnswer) return null;

  if (v.keyed) return {
    ...query, source: v.url,
    candidates: [{ url: v.url, urls: [v.url], variable: query.variable,
      family: familyId }],
    variant: { id: v.id, title: v.title, keyed: v.keyed, of: familyId,
      cell: cdsCell(query.bbox),
      cadenceHours: 1, kind: 'keyed',
      coverage: { ...f.coverage, end: coverageEnd(f.coverage) } },
  };

  const store = rungStore(f, v);
  /* readAs, not variableIn: a rung swap builds a whole new query and a new
     candidate, so a derived variable has to be re-resolved here too. It was
     the fifth place that builds a read and the last one found -- reported
     2026-10-04 with `array "WIND" is not in this store` naming the SIX-HOURLY
     ERA5 store, because the rung path kept the variable id and dropped the
     components. */
  const read = readAsStore(f, query.variable, store);

  return {
    ...query,
    source: store.url,
    /* The QUERY keeps the catalog's name for the measurement -- TMP, WIND --
       and only the candidate carries the store's spelling. It used to take the
       store spelling too, and that broke the swapped query for everything that
       resolves a family BY variable: familiesFor('2m_temperature') matches no
       family, because families list GRIB short names. Reported 2026-10-04 as
       a cost card that built fine and then refused to run with "no archive
       here covers that question" -- and it predates derived variables, TMP
       does it too.
       discover() overrides `variable` from the candidate before the adapter
       sees it, so the store spelling never needed to be on the query at all. */
    ...(read.derived ? { derived: read.derived } : {}),
    /* A composed rung reads the same store less often. Put the stride on the
       window so the reader and cost both select those timesteps. */
    time: v.step ? { ...query.time, step: v.step } : query.time,
    /* The candidates MUST be replaced, not just the source. planResult costs a
       query by discovering its candidates (server.mjs), so a swap that left
       them pointing at the finest store re-found that store, re-costed it, and
       reported the same chunk count -- the rung appeared to do nothing. */
    candidates: [{
      url: store.url, urls: [store.url], grid: store.grid,
      wanted: 1, truncated: false, ...read, family: familyId,
    }],
    /* Carried so the answer can never be filed as though it came from the
       finest data. Without the rung's grid, stitch.mjs and crosscheck.mjs
       would receive 1440x721 for a read from the 240x121 store. */
    variant: { id: v.id, title: v.title, cadenceHours: v.cadenceHours,
      kind: v.kind ?? 'time', grid: store.grid,
      resolutionDeg: v.resolutionDeg ?? f.coverage?.resolutionDeg ?? null,
      step: v.step ?? 1, of: familyId, biasNote: v.biasNote,
      coverage: store.coverage },
  };
}

export function variableIn(family, variable) {
  /* A derived variable has no single array to resolve to -- that is what makes
     it derived -- so reaching here with one is a caller that should have used
     readAs(). Throwing says that at the call site instead of letting the id
     travel to a store as though it were an array name.

     This is the lesson of five separate bugs on 2026-10-04, all the same
     shape: candidatesFor, readSegment and the fallback scan in stitch.mjs,
     readOne in crosscheck.mjs, and useVariant. Each builds a read, each
     resolved the variable, and each got `WIND` back UNCHANGED -- because the
     old body returned anything it did not recognise. The failure then surfaced
     as `array "WIND" is not in this store`, from whichever store the query
     reached, with nothing pointing at the hop that dropped the components. A
     name no store can serve must fail where it is produced, not where it is
     used. */
  if (isDerived(variable))
    throw new Error(
      `"${variable}" is computed from ${componentsOf(variable).join(' and ')} ` +
      `and has no single array in ${family?.id ?? 'this source'}. ` +
      `Resolve it with readAs(family, variable), which returns both components.`);
  return family.variableMap?.[variable] ?? variable;
}

/**
 * A derived variable's components, in each one's store spelling.
 *
 * The same resolution `variableIn` does, applied to every component, so
 * lib/derived.mjs can name GRIB short names and know nothing about how any
 * particular store spells them.
 */
/**
 * How a store is actually asked for a variable: the array to open, plus the
 * components when the variable is computed rather than stored.
 *
 * One helper because there are FOUR places that build a read: candidatesFor
 * here, readSegment and the fallback scan in stitch.mjs, and readOne in
 * crosscheck.mjs. Only the first was taught about derived variables at first,
 * so a wind-speed question planned correctly as WIND then reached the store
 * through stitch and asked it for an array called "WIND" -- which does not
 * exist. Measured 2026-10-04: `array "WIND" is not in this store`.
 *
 * Spread it into the query or the candidate (`...readAs(f, v)`) so `derived`
 * travels with `variable` and cannot be dropped by taking one without the
 * other.
 */
export function readAs(family, variable) {
  if (family.variables?.includes(variable))
    return { variable: family.variableMap?.[variable] ?? variable };
  if (!isDerived(variable)) return { variable: variableIn(family, variable) };
  const recipe = recipeFor(variable, new Set(family.variables ?? []));
  if (!recipe) throw new Error(`${family.id} cannot compute ${variable} from its stored variables`);
  const from = recipe.from.map(p => family.variableMap?.[p] ?? p);
  return {
    /* The first component, so everything that reads `variable` still names a
       real array; the adapter prefers `derived` when it is present. */
    variable: from[0],
    derived: { id: variable, kind: DERIVED[variable].kind, recipe: recipe.index, from,
      ...(family.format === 'grib2' ? { levels: recipe.from.map(p => GRIB_INPUT_LEVEL[p]) } : {}) },
  };
}

export function componentsIn(family, variable) {
  return readAs(family, variable).derived?.from ?? null;
}

function readAsStore(family, variable, store) {
  if (!store.variables) return readAs(family, variable);
  const possible = new Set([...family.variables, ...Object.keys(family.variableMap ?? {})]);
  const variables = [...possible].filter(name =>
    store.variables.includes(family.variableMap?.[name] ?? name));
  return readAs({ ...family, variables }, variable);
}

/**
 * The ordered candidate list for discovery.
 *
 * Templates first because they are known to resolve; anything the model named
 * itself comes after, so a guess costs a probe rather than the answer.
 */
/**
 * The fallback rungs for a family, coarsest cost first, with whether each can
 * still answer this query.
 *
 * Compatibility is decided here rather than by cost, because the two are
 * different questions and only one of them is about money. A rung that samples
 * raw values every 6 hours can still yield a daily maximum -- biased low, and
 * the rung says by how much. A rung holding a pre-computed monthly mean cannot
 * yield a maximum at all, and offering it on price would answer a question
 * nobody asked.
 */
export function variantsFor(familyId, query = {}) {
  const f = SOURCE_FAMILIES.find((x) => x.id === familyId);
  if (!f || !Array.isArray(f.variants)) return [];
  const wantsDaily = query.resample?.every === 'day';
  const wantsExtreme = ['max', 'min'].includes(query.resample?.op);

  return f.variants.map((v) => {
    const store = rungStore(f, v);
    let can = true, why = null;
    if (v.keyed) {
      if (!dataKeys()?.cds) why = 'needs a CDS key in settings';
      else if (query.variable && !pointVariables().includes(query.variable))
        why = `the CDS point service does not carry ${query.variable}`;
      else if (query.bbox && cellCount(query.bbox) > 1)
        why = `the point service answers a single place; this area covers ${cellCount(query.bbox)} cells`;
      return { id: v.id, title: v.title, url: v.url, keyed: v.keyed,
        cadenceHours: v.cadenceHours, kind: 'keyed',
        resolutionDeg: f.coverage.resolutionDeg, coverage: f.coverage,
        canAnswer: !why, why,
        note: 'exact hourly, usually a few minutes, uses your CDS key' };
    }
    let read = null;
    try { if (query.variable) read = readAsStore(f, query.variable, store); }
    catch (e) { can = false; why = e.message; }
    const missing = read && (read.derived?.from ?? [read.variable])
      .find((name) => store.variables && !store.variables.includes(name));
    if (missing) {
      can = false;
      why = `array "${missing}" is not in this store`;
    } else if (!why && v.samples !== 'raw') {
      can = false;
      why = `it holds a pre-computed ${v.aggregation?.op ?? 'statistic'}, and a ` +
        `${query.resample?.op ?? 'reduction'} cannot be recovered from one`;
    } else if (!why && wantsDaily && wantsExtreme && v.cadenceHours >= 24) {
      can = false;
      why = 'one reading a day cannot give a daily maximum -- a fixed hour ' +
        'lands nowhere near the peak (measured 6.8 K low over Paris)';
    } else if (!why && query.time && store.coverage
      && (query.time.start < store.coverage.start || query.time.end > store.coverage.end)) {
      /* A composed rung cannot outlive its store: a wider offer would read fill
         beyond its probed coverage and could present it as a measured answer. */
      can = false;
      why = `the store it reads covers ${store.coverage.start} to ` +
        `${store.coverage.end}, and this question asks past that`;
    }
    return {
      id: v.id, title: v.title, url: store.url, cadenceHours: v.cadenceHours,
      /* The card needs the kind of resolution this rung gives up: a coarser
         grid and a wider time interval are different trades. */
      kind: v.kind ?? 'time',
      resolutionDeg: v.resolutionDeg ?? f.coverage?.resolutionDeg ?? null,
      coverage: store.coverage,
      /* A space rung's saving is measured at the store; deriving it from
         cadence would report 6x for both despite their 48x and 215x reads. */
      cheaperBy: v.cheaperBy
        ?? Math.max(1, Math.round(v.cadenceHours / (f.cadenceHours || 1))),
      canAnswer: can,
      why,
      biasNote: wantsExtreme ? v.biasNote : null,
    };
  });
}

export function candidatesFor(query, { extra = [], hour = 0, forecastHour = 0,
                                       families = null } = {}) {
  const date = query.time?.start;
  const out = [];
  if (date) {
    for (const f of familiesFor(query)) {
      /* The guided route's whole saving. familiesFor ranks by resolution, not
         by what the person actually asked for, so without this the pick only
         labelled the query and discovery read whichever candidate ranked
         first. This is the plural of the `pinned` filter in planner.mjs, and
         it is what makes the pick real. */
      if (families && !families.includes(f.id)) continue;
      try {
        /* Each candidate carries the whole series covering the window, and the
           name its own source uses. AORC and HRRR overlap between 2014 and
           2023 and do not spell the variables the same way, so a single name on
           the query would be wrong for one of them. */
        const urls = seriesFor(f, query, { forecastHour });
        if (urls.length === 0) continue;
        const wanted = seriesLengthFor(f, query);
        out.push({
          url: urls[0], urls, grid: f.grid,
          /* `wanted` against urls.length is how a caller sees that the ceiling
             cut the window short, rather than answering part of it silently. */
          wanted, truncated: urls.length < wanted,
          ...readAs(f, query.variable), family: f.id,
        });
      } catch { /* a family that cannot serve this window is not a candidate */ }
    }
  }
  for (const u of extra)
    if (!out.some((c) => c.url === u))
      out.push({ url: u, urls: [u], variable: query.variable, family: null });
  return out;
}

/**
 * What a GRIB short name means, in words and units.
 *
 * The critic reads a plan back in English and needs "temperature (K)" rather
 * than "TMP". Units are the GRIB2 conventions the messages actually declare,
 * so lib/units.mjs can harmonise them the same way it does the Zarr sources.
 */
export const VARIABLE_INFO = {
  TMP:   { long_name: 'temperature', units: 'K' },
  APCP:  { long_name: 'total precipitation', units: 'kg m-2' },
  PRATE: { long_name: 'precipitation rate', units: 'kg m-2 s-1' },
  DPT:   { long_name: 'dew point temperature', units: 'K' },
  RH:    { long_name: 'relative humidity', units: '%' },
  UGRD:  { long_name: 'eastward wind', units: 'm/s' },
  VGRD:  { long_name: 'northward wind', units: 'm/s' },
  GUST:  { long_name: 'wind gust', units: 'm/s' },
  PRES:  { long_name: 'pressure', units: 'Pa' },
  TCDC:  { long_name: 'total cloud cover', units: '%' },
  REFC:  { long_name: 'composite reflectivity', units: 'dB' },
  VIS:   { long_name: 'visibility', units: 'm' },
  SNOD:  { long_name: 'snow depth', units: 'm' },
};

/**
 * A dataset-shaped descriptor for a source family, so the critic can read a
 * plan back without knowing whether it came from a catalog or a URL.
 */
export function describeSource(source, variable) {
  const fam = SOURCE_FAMILIES.find((f) => f.id === source);
  const info = VARIABLE_INFO[variable] ?? { long_name: variable, units: '' };
  return {
    id: fam ? fam.id : source,
    title: fam ? fam.title : source,
    variables: [{ name: variable, ...info }],
  };
}
