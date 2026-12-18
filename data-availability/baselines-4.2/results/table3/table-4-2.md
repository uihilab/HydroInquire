# Table 4.2 - HydroInquire against expert cloud-native access

Median (min-max) of three cold runs, fresh process each. Bytes are HTTP body bytes counted at the client (HydroInquire: compressed chunk/message bytes its reader reports). Time is from the start of the work to the answer (imports and store opening included). Memory is the peak working set of the process. Lines of code are the non-blank, non-comment lines of the query's function (HydroInquire: the question's word count, 0 lines).

| Query | Tool | Bytes fetched (MB) | Time (s) | Peak memory (MB) | Lines of code | Cost stated before reading | n |
|---|---|---|---|---|---|---|---|
| q1 New Orleans, 1 month, rain total | HydroInquire | 1.0 | 7.36 (7.32-7.40) | 148 | 0 (8 words) | yes | 3 |
| q1 New Orleans, 1 month, rain total | xarray + Zarr | 1.1 | 3.31 (3.22-3.84) | 181 (180-185) | 61 | no | 3 |
| | HydroInquire estimate before reading | 37.7 | 1.0 | | | 6 chunks est. / 6 read | |
| q2 Louisiana, 1 month, rain map | HydroInquire | 22.8 | 9.53 (9.47-9.73) | 1055 (1027-1075) | 0 (7 words) | yes | 3 |
| q2 Louisiana, 1 month, rain map | xarray + Zarr | 22.9 | 4.79 (4.55-4.89) | 577 (478-578) | 61 | no | 3 |
| | HydroInquire estimate before reading | 755.0 | 19.7 | | | 120 chunks est. / 120 read | |
| q3 Hanoi, 1 day, mean temperature | HydroInquire | 7.2 | 3.92 (3.68-3.97) | 597 (594-600) | 0 (8 words) | yes | 3 |
| q3 Hanoi, 1 day, mean temperature | xarray + Zarr | 56.2 | 3.29 (3.15-3.53) | 219 | 61 | no | 3 |
| | HydroInquire estimate before reading | 8.3 | 1.9 | | | 24 chunks est. / 24 read | |
| q4 Paris, 1 month, max temperature | HydroInquire | 228.7 | 15.51 (14.32-15.92) | 724 (711-742) | 0 (7 words) | yes | 3 |
| q4 Paris, 1 month, max temperature | xarray + Zarr | 1729.3 | 27.53 (26.97-27.95) | 223 (222-223) | 61 | no | 3 |
| | HydroInquire estimate before reading | 257.5 | 60.1 | | | 744 chunks est. / 744 read | |
| q5 Iowa, 1 day, rain total | HydroInquire | 4.5 | 1.55 (1.52-1.58) | 1051 (1017-1163) | 0 (8 words) | yes | 3 |
| q5 Iowa, 1 day, rain total | Herbie (GRIB2) | 4.7 | 39.15 (38.87-39.21) | 277 | 40 | no | 3 |
| q5 Iowa, 1 day, rain total | Kerchunk / VirtualiZarr | 4.5 | 1.46 (1.43-1.48) | 209 | 32 | no | 3 |
| | HydroInquire estimate before reading | 5.2 | 2.0 | | | 24 chunks est. / 24 read | |
| q6 Nairobi, 1 day, rain total | HydroInquire | 1.4 | 0.96 (0.80-1.00) | 114 (114-115) | 0 (8 words) | yes | 3 |
| q6 Nairobi, 1 day, rain total | Herbie (GRIB2) | 3.0 | 8.03 (7.96-8.05) | 226 | 40 | no | 3 |
| q6 Nairobi, 1 day, rain total | Kerchunk / VirtualiZarr | 1.4 | 1.20 (1.17-1.22) | 174 (174-175) | 32 | no | 3 |
| | HydroInquire estimate before reading | 1.4 | 0.3 | | | 4 chunks est. / 4 read | |
| q7 Iowa City, 1 day, mean temperature | HydroInquire | 21.1 | 6.65 (6.43-8.71) | 164 (146-178) | 0 (9 words) | yes | 3 |
| q7 Iowa City, 1 day, mean temperature | Kerchunk / VirtualiZarr | 21.1 | 2.22 (2.18-2.23) | 183 (182-189) | 33 | no | 3 |
| | HydroInquire estimate before reading | 21.1 | 0.6 | | | 4 chunks est. / 4 read | |

## Kerchunk / VirtualiZarr reference building (one-off, not part of the query read)

| Query | Build time (s) | Bytes fetched (MB) | Peak memory (MB) | n |
|---|---|---|---|---|
| q5 | 27.50 (27.03-27.97) | 4.7 | 253 (253-254) | 3 |
| q6 | 4.79 (4.45-4.94) | 1.6 | 197 (197-198) | 3 |
| q7 | 49.95 (49.67-56.78) | 722.9 | 121 (120-123) | 3 |
