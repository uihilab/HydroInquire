# Run-or-extrapolate decisions

Cap: 2 GB or 15 min per run. Expected bytes: HydroInquire = its cost card; baselines = units x measured bytes per unit. Expected time = least-squares line (proportional with one measured window); n/a = first window, nothing shorter to extrapolate from.

| Cell | Tool | Decision | Units | Expected bytes (MB) | Expected time (s) | Gate | Reason |
|---|---|---|---|---|---|---|---|
| s-aorc-1d | HydroInquire | run | 1 | 6.3 | n/a | ok | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-aorc-1d | xarray + Zarr | run | 1 | n/a | n/a |  | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-aorc-1w | HydroInquire | run | 2 | 12.6 | 49.1 | ok | within the cap |
| s-aorc-1w | xarray + Zarr | run | 2 | 0.7 | 21.6 |  | within the cap |
| s-aorc-1m | HydroInquire | run | 6 | 37.7 | 7.7 | ok | within the cap |
| s-aorc-1m | xarray + Zarr | run | 6 | 1.3 | 3.3 |  | within the cap |
| s-aorc-3m | HydroInquire | run | 15 | 94.4 | 7.4 | ok | within the cap |
| s-aorc-3m | xarray + Zarr | run | 15 | 2.8 | 3.1 |  | within the cap |
| s-aorc-1y | HydroInquire | run | 61 | 383.8 | 8.2 | ok | within the cap |
| s-aorc-1y | xarray + Zarr | run | 61 | 8.8 | 3.4 |  | within the cap |
| s-era5-1d | HydroInquire | run | 24 | 8.3 | n/a | ok | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-era5-1d | xarray + Zarr | run | 24 | n/a | n/a |  | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-era5-1w | HydroInquire | run | 168 | 58.1 | 18.7 | ok | within the cap |
| s-era5-1w | xarray + Zarr | run | 168 | 393.3 | 20.9 |  | within the cap |
| s-era5-1m | HydroInquire | run | 744 | 257.5 | 10.4 | offer | within the cap; the gate only OFFERED it (This reads 744 chunks and decodes 3.1 GB. Expect 60 seconds.) - run because the cap allows it |
| s-era5-1m | xarray + Zarr | run | 744 | 1731.6 | 25.3 |  | within the cap |
| s-era5-3m | HydroInquire | run | 2208 | 764.1 | 37.2 | offer | within the cap; the gate only OFFERED it (This reads 2,208 chunks and decodes 9.2 GB. Expect about 3 minutes.) - run because the cap allows it |
| s-era5-3m | xarray + Zarr | extrapolate | 2208 | 5132.1 | 71.4 |  | bytes 5.13 GB > 2.0 GB |
| s-era5-1y | HydroInquire | extrapolate | 8784 | 3040.0 | 144.1 | offer | bytes 3.04 GB > 2.0 GB |
| s-era5-1y | xarray + Zarr | extrapolate | 8784 | 20416.9 | 277.5 |  | bytes 20.42 GB > 2.0 GB |
| s-gfs-1d | HydroInquire | run | 4 | 1.4 | n/a | ok | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-gfs-1d | Herbie (GRIB2) | run | 4 | n/a | n/a |  | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-gfs-1d | Kerchunk / VirtualiZarr | run | 4 | n/a | n/a |  | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-gfs-1w | HydroInquire | run | 28 | 9.7 | 5.1 | ok | within the cap |
| s-gfs-1w | Herbie (GRIB2) | run | 28 | 20.7 | 49.2 |  | within the cap |
| s-gfs-1w | Kerchunk / VirtualiZarr | run | 28 | 20.7 | 38.0 |  | within the cap |
| s-gfs-1m | HydroInquire | run | 124 | 43.1 | 3.0 | ok | within the cap |
| s-gfs-1m | Herbie (GRIB2) | run | 124 | 92.6 | 181.2 |  | within the cap |
| s-gfs-1m | Kerchunk / VirtualiZarr | run | 124 | 92.6 | 108.4 |  | within the cap |
| s-gfs-3m | HydroInquire | run | 364 | 126.7 | 6.5 | ok | within the cap |
| s-gfs-3m | Herbie (GRIB2) | run | 364 | 272.4 | 538.2 |  | within the cap |
| s-gfs-3m | Kerchunk / VirtualiZarr | run | 364 | 272.4 | 329.9 |  | within the cap |
| s-gfs-1y | HydroInquire | run | 1464 | 509.4 | 24.5 | offer | within the cap; the gate only OFFERED it (This reads 1,464 chunks and decodes 6.1 GB. Expect about 2 minutes.) - run because the cap allows it |
| s-gfs-1y | Herbie (GRIB2) | extrapolate | 1464 | 1095.5 | 2162.0 |  | time 36.0 min > 15.0 min |
| s-gfs-1y | Kerchunk / VirtualiZarr | extrapolate | 1464 | 1103.4 | 1328.4 |  | time 22.1 min > 15.0 min |
| s-hrrr-1d | HydroInquire | run | 24 | 5.2 | n/a | ok | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-hrrr-1d | Herbie (GRIB2) | run | 24 | n/a | n/a |  | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-hrrr-1d | Kerchunk / VirtualiZarr | run | 24 | n/a | n/a |  | within the cap (1-day cell: the first window, no shorter window to extrapolate from) |
| s-hrrr-1w | HydroInquire | run | 168 | 36.4 | 9.9 | ok | within the cap |
| s-hrrr-1w | Herbie (GRIB2) | run | 168 | 32.9 | 231.4 |  | within the cap |
| s-hrrr-1w | Kerchunk / VirtualiZarr | run | 168 | 64.2 | 180.2 |  | within the cap |
| s-hrrr-1m | HydroInquire | run | 744 | 161.4 | 21.4 | offer | within the cap; the gate only OFFERED it (This reads 744 chunks and decodes 5.7 GB. Expect 62 seconds.) - run because the cap allows it |
| s-hrrr-1m | Herbie (GRIB2) | extrapolate | 744 | 271.2 | 1007.7 |  | time 16.8 min > 15.0 min |
| s-hrrr-1m | Kerchunk / VirtualiZarr | run | 744 | 534.9 | 757.1 |  | within the cap |
| s-hrrr-3m | HydroInquire | run | 2184 | 473.8 | 58.5 | offer | within the cap; the gate only OFFERED it (This reads 2,184 chunks and decodes 16.6 GB. Expect about 3 minutes.) - run because the cap allows it |
| s-hrrr-3m | Herbie (GRIB2) | extrapolate | 2184 | 796.1 | 2957.1 |  | time 49.3 min > 15.0 min |
| s-hrrr-3m | Kerchunk / VirtualiZarr | extrapolate | 2184 | 1862.4 | 2279.6 |  | time 38.0 min > 15.0 min |
| s-hrrr-1y | HydroInquire | refused | 8784 | 3233.9 | 235.0 |  | planner refused the window before any estimate: that window needs 8,784 files from NOAA HRRR and I will not read more than 4,000 at once. About 166 days fits. Ask about a shorter window. |
| s-hrrr-1y | Herbie (GRIB2) | extrapolate | 8784 | 3202.0 | 11891.7 |  | bytes 3.20 GB > 2.0 GB; time 198.2 min > 15.0 min |
| s-hrrr-1y | Kerchunk / VirtualiZarr | extrapolate | 8784 | 7490.5 | 9172.1 |  | bytes 7.49 GB > 2.0 GB; time 152.9 min > 15.0 min |
