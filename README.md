# HydroInquire

Ask a climate question in plain English. HydroInquire answers it from public
data archives, and shows exactly what it downloaded to get the answer: how many
pieces of the archive it fetched, how many bytes, and how much it left
untouched. You see that cost before anything is downloaded.

Built at the HydroInformatics Lab, Tulane University.

**Status: working prototype.** It answers real questions against real cloud
archives. Read [Known limits](#known-limits) before trusting a number.

---

## Setup

```bash
git clone https://github.com/uihilab/HydroInquire
cd HydroInquire && npm install
npm run data        # builds the small synthetic demo store the tests use (~3 s)
npm run dev         # http://localhost:5178
```

The app was called HydroChat, then IRQSci. Settings, environment variables and
request headers saved under those names still work (see Configuration).

### HydroSlice

All decoding (GRIB2, Zarr, NetCDF, GeoTIFF) comes from
[HydroSlice](https://github.com/uihilab/HydroSlice), installed by `npm install`
from `github:uihilab/HydroSlice#main`. That branch ships a built `dist/`, so
there is nothing to build. `package-lock.json` pins the exact commit; to pick up
newer HydroSlice commits run `npm update hydroslice`.

HydroInquire decides what to read, prices it and folds the values; HydroSlice
turns bytes into values. `lib/` holds no decoder of its own, so without
HydroSlice nothing reads. `tools/test-hydroslice-link.mjs` runs first in
`npm test` and fails by name if the install is missing or stale.

To work against a local HydroSlice checkout:

```bash
npm install --no-save file:../HydroSlice   # use the local copy
npm install                                # back to the pinned commit
```

Edits to HydroSlice's `lib/` need `npm run build` there before they show up here.

### Language models

Questions are turned into data requests by a model service. Two models are
used, deliberately from different families so the checker does not share the
writer's mistakes:

| Role | Default | Override |
|---|---|---|
| Turns the question into a data request | `gemma4:e4b` | `HYDROINQUIRE_MODEL_FAST` |
| Checks the request answers the question | `qwen3.8:27b` | `HYDROINQUIRE_MODEL_STRONG` |

### Use your own model

In **Settings**, choose Local LLM and enter its address and the two model names.
For an OpenAI-style chat server such as Ollama, LM Studio, or vLLM, use an
address like `http://localhost:11434/v1`. For a job service, use an address
like `https://your-server/v1/jobs`. These are examples; enter an address the
machine running HydroInquire can reach.

To set a server default, create a private `.env` in the repo root using
`.env.example` as a guide. Set `HYDROINQUIRE_INFER_URL` to the job service
address, and set `HYDROINQUIRE_MODEL_FAST` and `HYDROINQUIRE_MODEL_STRONG` to
its model names. The private file is ignored by Git. On a public server, set
`HYDROINQUIRE_ALLOW_CUSTOM_LLM=0` to disable visitor-supplied addresses and
use the server default.

Users can pick other models in the page's **Settings**. A Copernicus CDS key
entered there unlocks ERA5 point time series; it is sent per request and never
stored on the server.

---

## Using it

```bash
npm run dev                                       # the web page
node tools/ask.mjs "wettest day in Florida since 2010"   # one question, in the terminal
```

On the page:

- **How to answer.** *Quick* uses the single archive that best covers the place
  and dates. *Thorough* combines archives when one cannot cover everything
  and checks the answer against a second archive; it is slower. *Build it
  yourself* lets you choose the measurement, place, dates and archive.
- **Get answer / Quick check.** Both show the download cost first; nothing is
  fetched until you confirm.
- **Follow-ups.** Ask up to five follow-up questions about an answer's data
  without downloading it again.
- **Your datasets.** Save an answer's data by name in the right-hand rail. Only
  the reference to the data and a small summary are kept, in the browser's
  IndexedDB; asking about it again downloads it again. If you leave without
  saving, the page offers to keep it on your next visit.
- **Your own files.** Drop a GRIB2, NetCDF, Zarr zip or GeoTIFF file to ask
  about it. Uploads are kept in the server cache for a limited time
  (`HYDROINQUIRE_UPLOAD_TTL_MS`, `HYDROINQUIRE_UPLOAD_MAX_BYTES`).

---

## How it works

```
question
   ↓
pre-parse              dates, seasons, place names (code, not the model)
   ↓
fast model          →  a data request: archive family, measurement, area, dates
   ↓
verifier            →  does that archive exist, cover the place and dates, and run? (code)
   ↓
checking model      →  does the request answer what was asked?
   ↓                   a disagreement is shown to you, not resolved silently
cost                →  pieces and bytes to download, computed before any fetch
   ↓
read                →  fetch only those pieces and fold them into the answer
```

The model never writes a file path, a byte offset or an array index. It names
an archive family and a measurement; code fills in the paths and does all the
arithmetic, which is testable without a model. `AI.md` explains the rules for
changing that boundary.

## Archives

| id | Archive | Grid | Coverage |
|---|---|---|---|
| `hrrr` | NOAA HRRR | 3 km hourly, continental US | 2014 – now |
| `gfs` | NOAA GFS 0.25° | 0.25°, 6-hourly, global | 2021 – now |
| `nam` | NOAA NAM 12 km | 12 km, North America | 2021 – now |
| `rap` | NOAA RAP 13 km | 13 km, North America | 2021 – now |
| `aorc` | NOAA AORC v1.1 | 1 km hourly, CONUS | 1979 – 2023 |
| `nldas3` | NASA NLDAS-3 forcing (beta) | 1 km, North America | 2001 – 2023 |
| `era5` | ECMWF ERA5 (Google ARCO copy) | 0.25° hourly, global | 1940 – now |

Also reachable: CMIP6 projections, MODIS land products, GHCN station records,
NOAA storm reports and a few published series. The full list, with exact
coverage, is in `lib/source-templates.mjs` and on the page under
**Available archives**. `gulf-precip` is a synthetic demo store for the tests,
not an observational record.

---

## Tests

```bash
npm test                          # the whole suite, in order
node tools/test-planner.mjs       # one file
```

The page tests (`test-datasets-page`, `test-settings-page` and others) drive the
page in headless Chrome and skip unless `CHROME_PATH` points at a Chrome or
chrome-headless-shell binary. No model is needed: the tests use stand-in models,
and the two live checks in `tools/test-infer.mjs` skip unless
`HYDROINQUIRE_INFER_URL` is set.
`npm run probe` checks which public archives are reachable from this machine.

## Configuration

Everything is set with `HYDROINQUIRE_*` environment variables; the defaults
suit a laptop. The ones most often changed:

| Variable | What it sets |
|---|---|
| `PORT` | server port (default 5178) |
| `HYDROINQUIRE_CACHE_DIR` | where downloaded pieces and uploads are cached |
| `HYDROINQUIRE_TIME_CEILING_SECONDS` | longest read offered before it is refused |
| `HYDROINQUIRE_MEMORY_CAP_BYTES` | most memory a read may hold |
| `HYDROINQUIRE_MAX_SERIES` | most files one read may open |
| `HYDROINQUIRE_DECODE_THREADS` | decoder worker threads |

Old `IRQSCI_*` and `HYDROCHAT_*` names still work when the new one is unset
(`lib/env.mjs`), and the server still accepts the old `x-irqsci-*` headers.

---

## Known limits

- **AORC is one store per calendar year.** A window that crosses years reads
  each year's store for its part and merges the results, and the cost shown
  covers the same stores.
- **ERA5 regional questions download far more than they use**, about 2,776
  times, because each piece of the ARCO copy spans the whole globe. Fine for
  short windows, slow for long ones.
- **Reads are limited by time and memory, not total bytes.** A read holds one
  piece and a running total at a time, so a year of AORC over Louisiana fits in
  about 75 MB. Slow reads are offered with an estimate; reads that would exceed
  memory or `HYDROINQUIRE_TIME_CEILING_SECONDS` are refused. Percentiles are the
  exception: they keep every value read.
- **Long GRIB2 windows open many files.** One file holds one forecast cycle, so
  a year of GFS is 1,460 files (measured: 536 MB in 60 s over Vietnam). Missing
  cycles are counted and reported, not fatal.
- **GFS lists precipitation twice per file.** The duplicate is dropped;
  without that, sums and counts came back doubled.
- **Places are resolved in three tiers, and the answer says which one was
  used.** Six regions have hand-drawn outlines. Anywhere else comes from
  OpenStreetMap as a rectangle, which can include extra ocean (Vietnam's takes
  in the Spratly Islands). Only if OpenStreetMap is unreachable is the model's
  own estimate used, and it is labelled as such.
- **Countries that cross the 180° meridian** (Russia, Fiji) are refused with a
  reason rather than read as the whole globe.
- **The GRIB2 reader uses a private HydroSlice method** (`_extractArrays`) for
  native grid cells, and switches to `extractNative` when HydroSlice offers it.
- **The checking model is not an oracle.** It leans toward asking for maps.
  When the two models disagree, the page shows both readings and lets you
  choose.
