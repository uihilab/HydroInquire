# Data availability

This folder holds the raw outputs behind the HydroInquire paper's tables and figures, the
questions the runs asked, and the scripts that ran and graded them. The software they run is
the rest of this repository.

## Contents

| Folder | What it holds |
|---|---|
| `results/` | Raw outputs of every run the paper reports |
| `scripts/` | Run and grading scripts, the question lists (`*-questions.json`, `cost-queries.json`, `planner-grid.json`) and the scripts' own tests |
| `scripts/london_python/` | Hand-written Python reference for the London questions q1–q10 |
| `scripts/cities/` | Page driver and runner for the ten-city storm study |
| `baselines-4.2/` | Section 4.2 comparison with Xarray reading Zarr, Herbie and Kerchunk with VirtualiZarr: scripts, environment and outputs (its own README) |

## Which files give which result

| Paper item | Scripts (`scripts/`) | Raw output (`results/`) |
|---|---|---|
| Figure 5, Table S1 | `cost-vs-measured.mjs`; questions in `cost-queries.json` | `cost-cold-r1.json`, `-r2.json`, `-r3.json`; median in `cost-cold-median.json` |
| Figure 6 | `amplification.mjs` | `amplification.json` |
| Figure 7 | | `paris-p95.json` |
| Tables 3, S3 and Figure 8 | `../baselines-4.2/scripts/` | `../baselines-4.2/results/` |
| Figure 9, Table S2 | `planner-bench.mjs`, `planner-grade.mjs`, `planner-summary.py` | `planner-fig6.jsonl` (the figure), the other `planner*.jsonl` runs, `planner-summary.json` |
| Figure 10, Table S6 | `cs1-gemini.mjs`, `london-hydroinquire*.sh`, `storm-hydroinquire-cold.sh`, `cs1_grade.py` | `cs1-*.json`, `cs1-*.jsonl`, `cs1-gemini-scripts/` (the Python Gemini wrote), `cs1-gemini-prompt.txt`, `london-hydroinquire-*.jsonl` |
| Reference answers, London and Phoenix | `london_reference.py`, `london_python/`, `phoenix_storm_events.py` | `london-reference.json`, `london-python.jsonl`, `phoenix-*.json` |
| Table 4 | `honesty-bench.mjs`, `honesty-grade.mjs`; questions in `honesty-questions.json` | `honesty.jsonl` |
| Multi-step questions | `steps-bench.mjs`; questions in `steps-questions.json` | `steps-rerun.jsonl`, `steps-e2e.jsonl` |
| Table S5 | `thread-sweep.mjs` | `thread-sweep.jsonl` |
| Figures 11–14 | `cities/storm-cities-run.sh`, `cities/storm-steps-drive.mjs`, `cs2_export.py`, `cs2_maps.mjs`, `cs2_outlines.py` | `cs2-cities/` (`runs/` holds each city's page log) |

## Rerunning

1. Install the software from the repository root, as its README describes (`npm install`).
   The scripts load it from the repository root. Set `HYDROINQUIRE_REPO` to use another
   checkout.
2. Requirements: Node.js 22 or newer; Python 3 with numpy, pandas and xarray (plus cdsapi and
   scipy for the London reference); Chrome or chrome-headless-shell (`CHROME_PATH`) for the page
   driver. `baselines-4.2/env/` lists the Section 4.2 environment.
3. Language models: runs that plan questions need a model. Set `HYDROINQUIRE_INFER_URL` to a
   model service or choose one in HydroInquire's Settings. The paper used `gemma4:e4b` to draft and
   `qwen3.8:27b` to review, and Gemini 3.8 Flash for the comparison in Figure 10. The Gemini runs
   read the key from `GEMINI_API_KEY`; no key is stored here.
4. Each script's first lines say how to run it and where it writes.

Timed runs started with an empty cache. Times on a rerun depend on the network and the model
server.

## Testing the scripts

The scripts' own tests need no network and no model:

```bash
for f in scripts/test-*.mjs; do node "$f"; done
cd scripts && python3 -m unittest test_*.py
```

## Notes

- Files are JSON, JSON Lines (one JSON object per line), CSV or plain text. Sizes are in bytes and
  times in milliseconds unless a field name says otherwise.
- Local paths in the raw outputs are shortened to placeholders such as `<results>` and
  `<hydroinquire>`.
- Data came from public archives: ERA5 (Copernicus Climate Data Store and ARCO-ERA5 on Google
  Cloud), AORC v1.1, HRRR, GFS, NAM, RAP and NLDAS-3 (NOAA Open Data Dissemination), GHCN-Daily and
  CMIP6 (AWS Open Data), HadCRUT5 (Met Office Hadley Centre), NOAA Storm Events (files
  `d2015_c20260323` and `d2016`–`d2023_c20261119`), and place outlines from OpenStreetMap.

## Licence

MIT, as for the rest of the repository (see `LICENSE` at its root).
