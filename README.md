# HydroInquire

Ask a climate question in plain English. HydroInquire answers it from public
data archives, and shows exactly what it downloaded to get the answer: how many
pieces of the archive it fetched, how many bytes, and how much it left
untouched. You see that cost before anything is downloaded.

Built at the HydroInformatics Lab, Tulane University.

---

## Start here (no coding needed)

These steps run HydroInquire on your own computer. You type a few commands
into a terminal window; each one is given exactly.

**1. Install Node.js.** Download the LTS version from
[nodejs.org](https://nodejs.org) and install it (version 22 or newer).

**2. Download HydroInquire.** On this GitHub page, switch the branch menu to
`develop`, click the green **Code** button, then **Download ZIP**. Unzip it
somewhere easy to find, such as your Desktop.

**3. Open a terminal in that folder.**
- macOS: open the **Terminal** app, type `cd ` (with a space), drag the
  unzipped folder onto the window, and press Enter.
- Windows: open the folder in File Explorer, click the address bar, type
  `powershell`, and press Enter.

**4. Install and start it.** Type these two commands, pressing Enter after each:

```bash
npm install
npm run dev
```

Leave the window open while you use HydroInquire. Open
<http://localhost:5178> in your web browser. To stop it, press Ctrl+C in the
terminal window.

**5. Choose an AI model.** HydroInquire needs a language model to turn your
question into a data request. Open **Settings** on the page and pick one of the
two options below.

### Option A: free models on your own computer (Ollama)

[Ollama](https://ollama.com) runs open models on your own computer. Nothing is
sent to an AI company, and there is no cost per question.

**Minimum requirements to reproduce our results**

The results in `data-availability/` were produced with `gemma4:e4b` drafting
the data request and `qwen3.8:27b` reviewing it. To reproduce them, use those
two models through Ollama:

| Fast model | Careful model | Memory | Free disk |
|---|---|---|---|
| `gemma4:e4b` | `qwen3.8:27b` | 32 GB of RAM on an Apple silicon Mac, or a graphics card with 24 GB | 30 GB |

The 27B model is the one that needs the memory. Smaller models let
HydroInquire run on a smaller computer, but we have not measured how well they
answer, so their results may differ from ours. Times depend on the computer:
expect one to several minutes per question.

**Set up**

1. Install Ollama from [ollama.com/download](https://ollama.com/download) and
   open it.
2. In a terminal, download the two models (this takes a while, once):

   ```bash
   ollama pull gemma4:e4b
   ollama pull qwen3.8:27b
   ```

3. In HydroInquire, open **Settings**, choose **Local LLM**, and enter:
   - Address: `http://localhost:11434/v1`
   - Fast model: `gemma4:e4b`
   - Careful model: `qwen3.8:27b`
4. Click **Test connection**, then **Save**.

If answers come back cut off or the review keeps failing, Ollama's default
memory for a conversation may be too small. Quit Ollama and start it from a
terminal with a larger one:

```bash
OLLAMA_CONTEXT_LENGTH=16384 ollama serve
```

On Windows PowerShell, run `$env:OLLAMA_CONTEXT_LENGTH=16384; ollama serve`
instead.

**Getting the model files yourself.** The models are open and published on
Hugging Face:

- Fast model: [google/gemma-4-E4B-it](https://huggingface.co/google/gemma-4-E4B-it)
- Careful model: [Qwen/Qwen3.8-27B](https://huggingface.co/Qwen/Qwen3.8-27B)

Ollama can pull a GGUF build straight from Hugging Face with
`ollama pull hf.co/<user>/<repository>`; use the same name as the model name in
Settings. A build other than Ollama's own `gemma4:e4b` and `qwen3.8:27b` may
answer differently from our results.

[LM Studio](https://lmstudio.ai) also loads these files; its address is
`http://localhost:1234/v1`. Any server that speaks the OpenAI chat format works
the same way.

### Option B: frontier models (OpenAI, Anthropic or Google Gemini)

You can use a hosted model instead of running one. This needs no powerful
computer, and answers usually come back faster, but the provider charges you
for each question and receives the text of your question. Our results used the
local models above; the London questions were also run with Gemini Flash
(`gemini-flash-latest` as both models, in `data-availability/results/`). Other
hosted models may answer differently.

**OpenAI or Anthropic**

1. Create an API key with [OpenAI](https://platform.openai.com/api-keys) or
   [Anthropic](https://console.anthropic.com/settings/keys).
2. In **Settings**, choose **OpenAI** or **Anthropic** and paste the key.
3. Enter two model names from the provider's list
   ([OpenAI models](https://platform.openai.com/docs/models),
   [Anthropic models](https://docs.anthropic.com/en/docs/about-claude/models)):
   a smaller, cheaper one as the Fast model and a stronger one as the Careful
   model. For Anthropic, for example: Fast `claude-haiku-5-5`, Careful
   `claude-sonnet-5-5`.
4. Click **Save**.

**Different Provider*
For example: Gemini
1. Create an API key at [Google AI Studio](https://aistudio.google.com/apikey).
2. In **Settings**, choose **Local LLM** and enter:
   - Address: `https://generativelanguage.googleapis.com/v1beta/openai`
   - Fast model and Careful model: `gemini-flash-latest`, as in our runs, or
     other names from the [Gemini models](https://ai.google.dev/gemini-api/docs/models) list
   - Key: your Gemini key
3. Click **Test connection**, then **Save**.

Your key stays in your browser. It is sent to HydroInquire only to pass on to
the provider you chose, and it is never stored on the server. Any other hosted
service with an OpenAI-style address works through **Local LLM** the same way.

---

## Setup for developers

HydroInquire needs Node.js 22 or newer. The demo store the tests use is built
with Python 3, numpy, pandas, xarray and zarr.

```bash
git clone https://github.com/uihilab/HydroInquire
cd HydroInquire && npm install
python3 -m venv .venv && .venv/bin/pip install numpy pandas xarray zarr
npm run data        # builds the small synthetic demo store the tests use (~3 s)
npm run dev         # http://localhost:5178
```

### HydroSlice

All decoding (GRIB2, Zarr, NetCDF, GeoTIFF) comes from
[HydroSlice](https://github.com/uihilab/HydroSlice), installed by `npm install`
from `github:uihilab/HydroSlice#main`. To pick up newer HydroSlice commits run `npm update hydroslice`.

HydroInquire decides what to read, prices it and folds the values; HydroSlice
turns bytes into values. `tools/test-hydroslice-link.mjs` runs first in
`npm test` and fails by name if the install is missing or stale.

### Language models

Questions are turned into data requests by a model service. Two models are
used, deliberately from different families so the checker does not share the
writer's mistakes:

| Role | Default | Override |
|---|---|---|
| Turns the question into a data request | `gemma4:e4b` | `HYDROINQUIRE_MODEL_FAST` |
| Checks the request answers the question | `qwen3.8:27b` | `HYDROINQUIRE_MODEL_STRONG` |

### Use your own model

Visitors choose a model in **Settings**: see
[Start here](#start-here-no-coding-needed) for Ollama, other local servers and
hosted providers. A job service is also accepted, at an address ending in
`/jobs`, such as `https://your-server/v1/jobs`.

To set a server default, create a private `.env` in the repo root using
`.env.example` as a guide. Set `HYDROINQUIRE_INFER_URL` to the job service
address, and set `HYDROINQUIRE_MODEL_FAST` and `HYDROINQUIRE_MODEL_STRONG` to
its model names. The private file is ignored by Git. On a public server, set
`HYDROINQUIRE_ALLOW_CUSTOM_LLM=0` to disable visitor-supplied addresses and
use the server default.

A Copernicus CDS key entered in **Settings** unlocks ERA5 point time series; it
is sent per request and never stored on the server.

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

To add an archive, see `docs/adding-a-source.md`.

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

## Acknowledgements

Developed by the Tulane University Hydroinformatics Lab (HILAB): https://hydroinformatics.tulane.edu

## License

MIT.