// lib/catalog.mjs
//
// The datasets HydroInquire can answer from. Every field here was MEASURED by
// opening the store, not copied from documentation: shapes, chunk layouts,
// units, coverage and grid extents all came out of `tools/probe-sources.mjs`.
// Documentation about these products is frequently out of date, and a wrong
// number in this file becomes a wrong number in an answer.
//
// The planner is grounded on this file and nothing else. It never sees data.

/* Read amplification for a small regional query. Measured, not estimated:
   a store whose chunks span the whole grid cannot serve a region cheaply, no
   matter how good the selector is. Surfaced so the UI can warn before running. */
const TILED = 'regional queries read only the tiles they need';
const GLOBAL_CHUNKS = 'each chunk spans the entire grid, so even a small region ' +
  'decodes a global field per timestep';

/* ── DISABLED FOR FETCH TESTING ───────────────────────────────────────────
 *
 * The four hardcoded datasets are parked here so the app cannot fall back on
 * them: every question must go through the planner's source families and the
 * discovery loop. Nothing on the question path reads this any more --
 * server.mjs used it only for the startup banner and /api/catalog, and
 * runQuery/estimateCost are the legacy path that discovery replaced.
 *
 * To restore: rename DISABLED_CATALOG back to CATALOG and delete the empty
 * export below it.
 * ─────────────────────────────────────────────────────────────────────── */
export const CATALOG = [];

const DISABLED_CATALOG = [
  {
    id: 'aorc',
    title: 'AORC v1.1, NOAA Analysis of Record for Calibration',
    provider: 'NOAA / NWS',
    store: {
      kind: 'zarr_v2',
      /* One store per calendar year. A query spanning years spans stores. */
      template: 's3://noaa-nws-aorc-v1-1-1km/{year}.zarr',
      perYear: true,
      years: [1979, 2023],
    },
    bbox: [-130.0, 20.0, -60.003, 54.999],
    grid: { note: '1 km, 1/120 degree', ny: 4201, nx: 8401 },
    time: { start: '1979-01-01', end: '2023-12-31', stepSeconds: 3600 },
    chunking: { tiled: true, note: TILED },
    /* Measured axes, so EXPLAIN can cost a query without opening the store.
       Per-year stores: `count` is one year's steps, `years` gives the span. */
    axes: {
      lat: { start: 20.0, step: 0.00833333, count: 4201 },
      lon: { start: -130.0, step: 0.00833333, count: 8401 },
      time: { start: '1979-01-01', stepSeconds: 3600, countPerYear: 8760 },
    },
    variables: [
      {
        name: 'APCP_surface',
        long_name: 'total precipitation',
        units: 'kg/m^2',
        measures: 'precipitation',
        accumulation: true,          /* an amount per time step, not a rate */
        dtype: 'i2le',
        shape: [8760, 4201, 8401],
        chunks: [144, 128, 256],
        aliases: ['rain', 'rainfall', 'precipitation', 'precip'],
      },
      {
        name: 'TMP_2maboveground',
        long_name: 'temperature at 2 m',
        units: 'K',
        measures: 'temperature',
        dtype: 'i2le',
        shape: [8760, 4201, 8401],
        chunks: [144, 128, 256],
        aliases: ['temperature', 'temp', 'how hot', 'how cold'],
      },
    ],
  },

  {
    id: 'era5',
    title: 'ERA5, ECMWF reanalysis (Google ARCO copy)',
    provider: 'ECMWF / Google',
    store: {
      /* Zarr v2, despite the "-v3" in the name: the store publishes .zmetadata
         with zarr_consolidated_format 1 and .zarray per array, and has no
         zarr.json. Verified against the live store 2026-08-21. */
      kind: 'zarr_v2',
      /* The other copy declares fill_value NaN on its coordinate arrays and
         materialises no chunks for them, so latitude and longitude read back
         as missing. This one writes them properly. */
      url: 'gs://gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3',
    },
    bbox: [-180.0, -90.0, 180.0, 90.0],
    grid: { note: '0.25 degree global', ny: 721, nx: 1440 },
    time: { start: '1900-01-01', end: '2050-12-31', stepSeconds: 3600 },
    chunking: { tiled: false, note: GLOBAL_CHUNKS, regionalAmplification: 2776 },
    axes: {
      lat: { start: 90.0, step: -0.25, count: 721 },
      lon: { start: 0.0, step: 0.25, count: 1440, convention: '0-360' },
      time: { start: '1900-01-01', stepSeconds: 3600, count: 1323648 },
    },
    variables: [
      {
        name: 'total_precipitation',
        long_name: 'total precipitation',
        units: 'm',
        measures: 'precipitation',
        accumulation: true,
        dtype: 'f4le',
        shape: [1323648, 721, 1440],
        chunks: [1, 721, 1440],
        aliases: ['rain', 'rainfall', 'precipitation', 'precip'],
      },
      {
        name: '2m_temperature',
        long_name: 'temperature at 2 m',
        units: 'K',
        measures: 'temperature',
        dtype: 'f4le',
        shape: [1323648, 721, 1440],
        chunks: [1, 721, 1440],
        aliases: ['temperature', 'temp', 'how hot', 'how cold'],
      },
    ],
  },

  {
    id: 'mur-sst',
    title: 'MUR, ultra-high resolution sea surface temperature',
    provider: 'NASA JPL',
    domain: 'ocean',   /* land cells are masked; never the answer for a country */
    store: { kind: 'zarr_v2', url: 's3://mur-sst/zarr-v1' },
    bbox: [-179.99, -89.99, 180.0, 89.99],
    grid: { note: '1 km global ocean', ny: 17999, nx: 36000 },
    time: { start: '2002-06-01', end: '2020-01-20', stepSeconds: 86400 },
    chunking: { tiled: true, note: TILED },
    axes: {
      lat: { start: -89.99, step: 0.01, count: 17999 },
      lon: { start: -179.99, step: 0.01, count: 36000 },
      time: { start: '2002-06-01', stepSeconds: 86400, count: 6443 },
    },
    variables: [
      {
        name: 'analysed_sst',
        long_name: 'sea surface temperature',
        units: 'kelvin',
        measures: 'sea-surface-temperature',
        dtype: 'i2le',
        shape: [6443, 17999, 36000],
        chunks: [5, 1799, 3600],
        aliases: ['sea temperature', 'ocean temperature', 'sst', 'sea surface'],
      },
    ],
  },

  {
    id: 'gulf-precip',
    title: 'Gulf Coast daily precipitation (synthetic demo)',
    provider: 'HydroInquire',
    store: { kind: 'zarr_v2', url: 'data/gulf-precip.zarr.zip', local: true },
    bbox: [-100, 25, -80, 37],
    grid: { note: '0.25 degree', ny: 49, nx: 81 },
    time: { start: '1990-01-01', end: '2020-12-31', stepSeconds: 86400 },
    chunking: { tiled: true, note: TILED },
    synthetic: true,
    note: 'Synthetic. Realistic in shape (seasonal cycle, west-east moisture ' +
          'gradient, gamma wet-day intensity) but not an observational record.',
    axes: {
      lat: { start: 37.0, step: -0.25, count: 49 },
      lon: { start: -100.0, step: 0.25, count: 81 },
      time: { start: '1990-01-01', stepSeconds: 86400, count: 11323 },
    },
    variables: [
      {
        name: 'precip',
        long_name: 'daily total precipitation',
        units: 'mm/day',
        measures: 'precipitation',
        accumulation: false,        /* already a rate */
        dtype: 'f4le',
        shape: [11323, 49, 81],
        chunks: [730, 24, 40],
        aliases: ['rain', 'rainfall', 'precipitation', 'precip'],
      },
    ],
  },
];

export const REDUCERS = {
  mean: ['mean', 'average', 'avg', 'typical', 'normal'],
  max: ['max', 'maximum', 'highest', 'wettest', 'hottest', 'peak', 'heaviest'],
  min: ['min', 'minimum', 'lowest', 'driest', 'coldest'],
  sum: ['sum', 'total', 'accumulated', 'accumulation'],
  count: ['count', 'number of', 'how many days'],
  std: ['std', 'standard deviation', 'variability', 'variable', 'spread'],
  percentile: ['percentile', 'pctile', 'quantile', 'p95', 'p99', 'p90', 'median'],
};

export function findDataset(id) {
  return CATALOG.find((d) => d.id === id) || null;
}

export function findVariable(dataset, name) {
  return dataset.variables.find((v) => v.name === name) || null;
}

/** Every dataset that measures a given quantity, for cross-checking. */
export function datasetsMeasuring(measures) {
  return CATALOG.filter((d) => d.variables.some((v) => v.measures === measures));
}

/** Resolve a dataset + time range to the concrete store URLs it needs. */
export function storeUrlsFor(dataset, startISO, endISO) {
  if (!dataset.store.perYear) return [{ url: dataset.store.url, year: null }];
  const y0 = Math.max(Number(startISO.slice(0, 4)), dataset.store.years[0]);
  const y1 = Math.min(Number(endISO.slice(0, 4)), dataset.store.years[1]);
  const out = [];
  for (let y = y0; y <= y1; y++)
    out.push({ url: dataset.store.template.replace('{year}', String(y)), year: y });
  return out;
}

/** Compact, model-facing description. Metadata only, never data. */
export function catalogPrompt() {
  return CATALOG.map((d) => {
    const vars = d.variables
      .map((v) => `      - "${v.name}": ${v.long_name} (${v.units})`)
      .join('\n');
    const cover = `${d.time.start.slice(0, 4)} to ${d.time.end.slice(0, 4)}`;
    const domain = d.domain === 'ocean' ? ' [OCEAN ONLY: sea surface, not land or air]' : '';
    const area = d.bbox[0] <= -179 && d.bbox[2] >= 179 ? 'global'
      : `lon ${d.bbox[0].toFixed(0)}..${d.bbox[2].toFixed(0)}, lat ${d.bbox[1].toFixed(0)}..${d.bbox[3].toFixed(0)}`;
    return `  dataset "${d.id}": ${d.title}${domain}\n` +
      `    covers ${cover}, ${d.time.stepSeconds === 3600 ? 'hourly' : 'daily'}, ${area}\n` +
      `    variables:\n${vars}`;
  }).join('\n');
}
