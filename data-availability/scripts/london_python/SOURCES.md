# Sources for the London Python scripts

Each London Python script follows a published, official workflow, so the
comparison measures what a scientist would write.

## Primary template (area request + xarray)

**C3S training notebook, "reanalysis-heatwave.ipynb"** (ECMWF / Copernicus Climate
Change Service). Lille heatwave, September 2020.
- https://github.com/ecmwf-projects/copernicus-training-c3s/blob/main/reanalysis-heatwave.ipynb
- Raw file: https://raw.githubusercontent.com/ecmwf-projects/copernicus-training-c3s/main/reanalysis-heatwave.ipynb
- Version used: commit `24d5639e039d13818c0eb90f3c01dbfa72845cb4` (2025-01-21)
- Licence: the GitHub repo declares none (API `license: null`). Cite and adapt; do not
  republish verbatim.

What it does, and which question it serves:
- `cdsapi.Client().retrieve('reanalysis-era5-single-levels', {product_type: reanalysis,
  variable: 2m_temperature, year/month/day/time lists, area: [N, W, S, E]})` → NetCDF.
  The request shape for every question.
- `xr.open_dataset`, `t2m - 273.15`, then a **cos(latitude)-weighted** area mean:
  `t2m.weighted(np.cos(np.deg2rad(lat))).mean(["longitude", "latitude"])`.
- Daily max: `resample(time='D').max()` (q2, q5 stage 1).
- Per-day climatology: `groupby(...).quantile(0.5)` / max / min (q5 stage 2 pattern,
  with q = 0.95 and month-day grouping instead of `time.day`).

## Per-variable recipes (single point, official)

**ERA Explorer notebooks** (ECMWF / C3S, Matthew Menary, © 2023; no licence stated on
the page). All use `earthkit.data.from_source("cds", "reanalysis-era5-single-levels-timeseries",
...)` at the nearest grid cell, not an area.
- Index: https://era-explorer.climate.copernicus.eu/notebooks/intro.html
- Daily climatology (daily max via `resample('D').max()`, group by month-day):
  https://era-explorer.climate.copernicus.eu/notebooks/content/temperature/temperature_daily_climatology.html — q2, q5
- Monthly precipitation (hourly `tp` × 1000 → mm, `resample('ME').sum()`):
  https://era-explorer.climate.copernicus.eu/notebooks/content/precipitation/precip_monthly_climatology.html — q3
- Annual mean temperature (`resample(valid_time='YE').mean()`; keeps only complete years;
  **no trend fit**): https://era-explorer.climate.copernicus.eu/notebooks/content/temperature/temperature_annual_timeseries.html — q4
- Wind (speed = sqrt(u10² + v10²) per hour; wind rose, no plain mean):
  https://era-explorer.climate.copernicus.eu/notebooks/content/wind/wind_annual_climatology.html — q6
- Monthly thresholds (fixed-value thresholds, not percentiles):
  https://era-explorer.climate.copernicus.eu/notebooks/content/temperature/temperature_monthly_thresholds_climatology.html

## Supporting references

- Digital Earth Africa ERA5 notebook (wind speed = sqrt(U² + V²); hourly tp summed then
  m → mm): https://docs.digitalearthafrica.org/en/latest/sandbox/notebooks/Datasets/Climate_Data_ERA5_AWS.html
- ECMWF forum, monthly-means `tp` is a daily-mean rate, not a monthly total (why the
  scripts use the hourly product): https://forum.ecmwf.int/t/interpreting-era5-monthly-precipitation-data-discrepancies-and-scaling-issues/3737
- Maryland State Climatologist, daily 95th-percentile climatology (windowed percentile
  per calendar day; context for q5's smoothing choice):
  https://mdsco.umd.edu/ClimateInfo/mdstcdco_climatology_95pctl_daily.php

## Steps with no published recipe

- **q4 trend.** No official notebook fits a slope. Add an OLS fit (`np.polyfit`) to the
  annual means.
- **q5 p95 per calendar day.** No official notebook computes a percentile threshold. Take
  the heatwave notebook's per-day `quantile` with q = 0.95 and month-day grouping.
- **q6 plain mean speed.** The official wind notebook only bins speeds. Average the hourly
  sqrt(u² + v²).

## Differences from HydroInquire

The C3S template (1) weights the area mean by cos(latitude), (2) takes daily/monthly max
of the **area mean**, and (3) uses every cell in the requested box. HydroInquire
(`london_reference.py` header): no area weighting, q2 = max over cell-hours, q5 = each
day's max over cells and hours, polygon-masked cells.
