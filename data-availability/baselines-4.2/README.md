# Section 4.2: comparison with expert cloud-native access

This folder holds the scripts, raw outputs and environment for Section 4.2: Table 3, Table S3 and
Figure 8. HydroInquire and three expert tools answered the same seven questions: xarray with Zarr,
Herbie for GRIB2, and Kerchunk with VirtualiZarr.

The runs used an AMD Ryzen 7 7800X3D desktop (8 cores, Windows 11) on a residential network
## Which run gives which result

| Paper item | Run folder | File |
|---|---|---|
| Table 3, Table S3 | `results/table3/` | `table-4-2.md`, `results.csv`, one JSON per run in `raw/` |
| Agreement of the answers (relative difference at most 6.4 × 10⁻⁸) | `results/table3/` | `equivalence.md` |
| Kerchunk reference catalogs (760 MB for q7) | `results/table3/` | rows with phase `reference_build`; catalogs in `work/refs/` |
| Figure 8 | `results/figure8/` | `scaling.csv`, `table-scaling.md` |
| Figure 8 extrapolated points | `results/figure8/` | `decisions.md` gives the inputs; `check.txt` compares the measured one-year runs with the line (−9% to +7%) |

Table S5 (decoding workers) ran on a laptop; its data is
`../results/thread-sweep.jsonl`.


- `scripts/summarize.py` run on this folder's `raw/` gives the same `results.csv` and `table-4-2.md`.

## Scripts

```
node scripts/resolve.mjs                    # resolved-q1..q7.json: cells and times every tool reads
python scripts/run_all.py                   # Table 3: 3 rounds, every run cold, in a fresh process
python scripts/summarize.py --check         # results.csv, table-4-2.md, equivalence.md
python scripts/run_scaling.py --out-dir <folder>       # Figure 8 runs and extrapolations
python scripts/summarize_scaling.py --out-dir <folder>
```

Outputs go to `rerun/` inside this folder unless `BENCH_RAW_DIR` and `BENCH_WORK_DIR` are set. The
HydroInquire side (`hydroinquire_run.mjs`, `resolve.mjs`) loads the software from the repository root, or
from `HYDROINQUIRE_REPO`. Those two scripts call no language model. They
set the model address to a closed local port, so any model call fails at once.

- `resolve.mjs` resolves each of the seven questions to the exact cells and times that every tool reads.
- `hydroinquire_run.mjs` runs one resolved question through HydroInquire and records the bytes, time and memory used.
- `run_all.py` runs every question with every tool for three rounds. Each run starts in a new process with an empty cache.
- `summarize.py` builds results.csv, table-4-2.md and equivalence.md from the raw run files.
- `run_scaling.py` runs the Figure 8 window sizes and extrapolates the longer ones.
- `summarize_scaling.py` builds scaling.csv, table-scaling.md and decisions.md.
- `scaling_lib.py` holds the size and time arithmetic that run_scaling.py and summarize_scaling.py share.
- `harness/measure.py` measures network bytes, own bytes, wall time and peak memory for one run. `harness/smoke_measure.py` checks those measurements against reads of known size.
- `baselines/xarray_zarr.py` answers the questions with Xarray reading Zarr: q1–q4 for Table 3 and the s-… cells for Figure 8.
- `baselines/herbie_grib2.py` answers the questions with Herbie reading GRIB2.
- `baselines/kerchunk_virtual.py` answers the questions with Kerchunk and VirtualiZarr, including building their reference catalogs.


## Environment

- `env/requirements-4.2.txt`: `pip freeze` of the Python environment that ran the tools (Python
  3.14.3). Main versions: xarray 2026.9.0, zarr 3.4.1, herbie-data 2026.9.2, kerchunk 0.2.10,
  virtualizarr 2.8.0, cfgrib 0.9.15.1, eccodes 2.50.0, fsspec 2026.9.0.
- `env/node-version.txt`: Node.js 24.14.1.

Herbie and fsspec caches were cleared before every run. They are not included. Herbie downloads its
GRIB2 subsets again on a rerun.
