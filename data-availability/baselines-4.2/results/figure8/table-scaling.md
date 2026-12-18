# Table 4.2b - speed and bytes against window length

Cap per run: 2 GB or 15 min. Windows of a month or less: median (min-max) of 3 cold runs; 3 months and 1 year: 1 run. **Wire bytes** (headline) are the minimum over the runs of the non-loopback NIC delta; **own bytes** are the tool's own count (HydroInquire: compressed chunk/message bytes its reader reports; baselines: HTTP body bytes at the client). Time runs from the start of the work to the answer, imports included. Kerchunk time and bytes are build plus query. Rows marked *extrapolated* were not run: bytes are chunk or message arithmetic (units x measured bytes per unit), time is the least-squares line through the same tool's measured windows (see decisions.md for the inputs). *refused* means HydroInquire declined the window.

## AORC (Zarr): New Orleans rain total

| Window | Tool | Status | n | Wire bytes (MB) | Own bytes (MB) | Time (s) | Units | Gate / note |
|---|---|---|---|---|---|---|---|---|
| 1 day | HydroInquire | measured | 3 | 0.7 | 0.2 | 7.02 (6.98-7.27) | 1 | gate ok, card 6.3 MB / 0.2 s |
| 1 day | xarray + Zarr | measured | 3 | 0.6 | 0.3 | 3.08 (3.08-3.12) | 1 |  |
| 1 week | HydroInquire | measured | 3 | 0.8 | 0.3 | 7.14 (7.04-7.22) | 2 | gate ok, card 12.6 MB / 0.3 s |
| 1 week | xarray + Zarr | measured | 3 | 0.7 | 0.4 | 3.13 (3.11-3.19) | 2 |  |
| 1 month | HydroInquire | measured | 3 | 1.5 | 1.0 | 7.17 (6.91-7.25) | 6 | gate ok, card 37.7 MB / 1.0 s |
| 1 month | xarray + Zarr | measured | 3 | 1.4 | 1.1 | 3.09 (3.08-3.11) | 6 |  |
| 3 months | HydroInquire | measured | 1 | 2.6 | 2.0 | 7.35 | 15 | gate ok, card 94.4 MB / 2.5 s |
| 3 months | xarray + Zarr | measured | 1 | 2.8 | 2.2 | 3.19 | 15 |  |
| 1 year | HydroInquire | measured | 1 | 10.1 | 9.1 | 7.72 | 61 | gate ok, card 383.8 MB / 10.0 s |
| 1 year | xarray + Zarr | measured | 1 | 9.9 | 9.2 | 3.66 | 61 |  |

## ERA5 (Zarr): Paris max temperature

| Window | Tool | Status | n | Wire bytes (MB) | Own bytes (MB) | Time (s) | Units | Gate / note |
|---|---|---|---|---|---|---|---|---|
| 1 day | HydroInquire | measured | 3 | 8.4 | 7.4 | 2.67 (2.45-2.82) | 24 | gate ok, card 8.3 MB / 1.9 s |
| 1 day | xarray + Zarr | measured | 3 | 58.7 | 56.2 | 2.98 (2.93-3.17) | 24 |  |
| 1 week | HydroInquire | measured | 3 | 54.9 | 51.7 | 4.22 (4.19-4.69) | 168 | gate ok, card 58.1 MB / 13.6 s |
| 1 week | xarray + Zarr | measured | 3 | 407.0 | 391.0 | 7.45 (7.38-7.47) | 168 |  |
| 1 month | HydroInquire | measured | 3 | 240.3 | 228.7 | 13.90 (12.92-14.46) | 744 | gate offer, card 257.5 MB / 60.1 s |
| 1 month | xarray + Zarr | measured | 3 | 1799.4 | 1729.3 | 25.54 (25.48-26.37) | 744 |  |
| 3 months | HydroInquire | measured | 1 | 709.3 | 676.4 | 37.68 | 2208 | gate offer, card 764.1 MB / 178.3 s |
| 3 months | xarray + Zarr | *extrapolated* | 0 | ~5340.1 | ~5132.1 | ~71.4 | 2208 | bytes 5.13 GB > 2.0 GB |
| 1 year | HydroInquire | *extrapolated* | 0 | ~2821.8 | ~3040.0 | ~144.1 | 8784 | gate offer; bytes 3.04 GB > 2.0 GB |
| 1 year | xarray + Zarr | *extrapolated* | 0 | ~21244.4 | ~20416.9 | ~277.5 | 8784 | bytes 20.42 GB > 2.0 GB |

## GFS (GRIB2): Nairobi rain total

| Window | Tool | Status | n | Wire bytes (MB) | Own bytes (MB) | Time (s) | Units | Gate / note |
|---|---|---|---|---|---|---|---|---|
| 1 day | HydroInquire | measured | 3 | 1.7 | 1.4 | 0.72 (0.69-0.82) | 4 | gate ok, card 1.4 MB / 0.3 s |
| 1 day | Herbie (GRIB2) | measured | 3 | 3.2 | 3.0 | 7.03 (6.98-7.27) | 4 |  |
| 1 day | Kerchunk / VirtualiZarr | measured | 3 | 3.2 | 3.0 | 5.43 (5.24-5.59) | 4 | build 4.3 s + query 1.1 s |
| 1 week | HydroInquire | measured | 3 | 11.8 | 9.9 | 1.17 (1.16-1.35) | 28 | gate ok, card 9.7 MB / 1.8 s |
| 1 week | Herbie (GRIB2) | measured | 3 | 22.6 | 20.9 | 41.86 (41.22-42.14) | 28 |  |
| 1 week | Kerchunk / VirtualiZarr | measured | 3 | 22.8 | 20.9 | 26.02 (25.97-26.60) | 28 | build 24.6 s + query 1.4 s |
| 1 month | HydroInquire | measured | 3 | 51.4 | 43.9 | 2.66 (2.51-2.84) | 124 | gate ok, card 43.1 MB / 7.9 s |
| 1 month | Herbie (GRIB2) | measured | 3 | 102.6 | 92.8 | 183.97 (180.37-205.11) | 124 |  |
| 1 month | Kerchunk / VirtualiZarr | measured | 3 | 98.8 | 92.8 | 113.38 (110.70-113.45) | 124 | build 111.0 s + query 2.3 s |
| 3 months | HydroInquire | measured | 1 | 151.4 | 129.8 | 6.60 | 364 | gate ok, card 126.7 MB / 23.3 s |
| 3 months | Herbie (GRIB2) | measured | 1 | 306.9 | 274.3 | 560.67 | 364 |  |
| 3 months | Kerchunk / VirtualiZarr | measured | 1 | 296.9 | 274.3 | 331.26 | 364 | build 326.5 s + query 4.7 s |
| 1 year | HydroInquire | measured | 1 | 618.7 | 532.5 | 23.70 | 1464 | gate offer, card 509.4 MB / 93.6 s |
| 1 year | Herbie (GRIB2) | *extrapolated* | 0 | ~1211.3 | ~1095.5 | ~2162.0 | 1464 | time 36.0 min > 15.0 min |
| 1 year | Kerchunk / VirtualiZarr | *extrapolated* | 0 | ~1193.9 | ~1103.4 | ~1328.4 | 1464 | time 22.1 min > 15.0 min |

## HRRR (GRIB2): Iowa rain total

| Window | Tool | Status | n | Wire bytes (MB) | Own bytes (MB) | Time (s) | Units | Gate / note |
|---|---|---|---|---|---|---|---|---|
| 1 day | HydroInquire | measured | 3 | 5.2 | 4.5 | 1.41 (1.33-1.57) | 24 | gate ok, card 5.2 MB / 2.0 s |
| 1 day | Herbie (GRIB2) | measured | 3 | 5.7 | 4.7 | 33.06 (32.77-33.84) | 24 |  |
| 1 day | Kerchunk / VirtualiZarr | measured | 3 | 10.3 | 9.2 | 25.75 (25.35-25.82) | 24 | build 24.4 s + query 1.4 s |
| 1 week | HydroInquire | measured | 3 | 64.2 | 59.5 | 5.41 (4.97-5.59) | 168 | gate ok, card 36.4 MB / 14.1 s |
| 1 week | Herbie (GRIB2) | measured | 3 | 71.2 | 61.2 | 228.00 (225.63-231.37) | 168 |  |
| 1 week | Kerchunk / VirtualiZarr | measured | 3 | 131.1 | 120.8 | 172.03 (170.67-173.35) | 168 | build 168.9 s + query 3.0 s |
| 1 month | HydroInquire | measured | 3 | 335.3 | 313.4 | 20.48 (20.21-21.28) | 744 | gate offer, card 161.4 MB / 62.4 s |
| 1 month | Herbie (GRIB2) | *extrapolated* | 0 | ~315.4 | ~271.2 | ~1007.7 | 744 | time 16.8 min > 15.0 min |
| 1 month | Kerchunk / VirtualiZarr | measured | 3 | 682.9 | 634.4 | 777.53 (776.29-788.78) | 744 | build 768.0 s + query 9.9 s |
| 3 months | HydroInquire | measured | 1 | 864.9 | 804.1 | 59.07 | 2184 | gate offer, card 473.8 MB / 183.1 s |
| 3 months | Herbie (GRIB2) | *extrapolated* | 0 | ~925.7 | ~796.1 | ~2957.1 | 2184 | time 49.3 min > 15.0 min |
| 3 months | Kerchunk / VirtualiZarr | *extrapolated* | 0 | ~2004.7 | ~1862.4 | ~2279.6 | 2184 | time 38.0 min > 15.0 min |
| 1 year | HydroInquire | *refused* | 0 | ~3478.6 | ~3233.9 | ~235.0 | 8784 | planner refused the window before any estimate: that window needs 8,784 files from NOAA HRRR and I will not read more than 4,000 at once. About 166 days fits. Ask about a shorter window. |
| 1 year | Herbie (GRIB2) | *extrapolated* | 0 | ~3723.2 | ~3202.0 | ~11891.7 | 8784 | bytes 3.20 GB > 2.0 GB; time 198.2 min > 15.0 min |
| 1 year | Kerchunk / VirtualiZarr | *extrapolated* | 0 | ~8062.7 | ~7490.5 | ~9172.1 | 8784 | bytes 7.49 GB > 2.0 GB; time 152.9 min > 15.0 min |

## Extrapolation error at one year (measured 1-year cells)

What a fit through the same tool's measured windows from 1 day to 3 months would have predicted for the 1-year cell (time: least-squares line in days; bytes: units x own bytes per unit of the largest window used), against what was measured.

| Archive | Tool | Windows used | Time predicted (s) | Time measured (s) | Time error | Own bytes predicted (MB) | Own bytes measured (MB) | Bytes error |
|---|---|---|---|---|---|---|---|---|
| aorc | HydroInquire | 1d, 1w, 1m, 3m | 8.2 | 7.7 | +7% | 8.3 | 9.1 | -9% |
| aorc | xarray + Zarr | 1d, 1w, 1m, 3m | 3.4 | 3.7 | -6% | 8.8 | 9.2 | -5% |
| gfs | HydroInquire | 1d, 1w, 1m, 3m | 24.5 | 23.7 | +3% | 522.1 | 532.5 | -2% |
