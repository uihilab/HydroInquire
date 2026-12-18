#!/usr/bin/env python3
"""Standalone CDS and xarray baseline for London q8."""
import argparse
import json
from pathlib import Path
import tempfile

import cdsapi
import numpy as np
import xarray as xr

WEST, SOUTH, EAST, NORTH = -0.76, 51.212, 0.814, 51.812


def select_london(data):
    if "valid_time" in data.dims and "time" not in data.dims:
        data = data.rename({"valid_time": "time"})
    lon = (data.longitude + 180) % 360 - 180
    data = data.sel(latitude=data.latitude[(data.latitude >= SOUTH) & (data.latitude <= NORTH)],
                    longitude=data.longitude[(lon >= WEST) & (lon <= EAST)])
    cells = data.sizes["latitude"] * data.sizes["longitude"]
    if cells != 21:
        raise ValueError(f"expected 21 London cells, got {cells}")
    return data


def download(client, variable, short_name, first_year, last_year, first_month, last_month, data_dir, files):
    frames = []
    for year in range(first_year, last_year + 1):
        months = range(first_month if year == first_year else 1,
                       (last_month if year == last_year else 12) + 1)
        target = data_dir / f"{short_name}-{year}.nc"
        if target.exists():
            raise FileExistsError(f"cold download target already exists: {target}")
        request = {
            "product_type": ["reanalysis"], "variable": [variable],
            "year": [str(year)], "month": [f"{month:02d}" for month in months],
            "day": [f"{day:02d}" for day in range(1, 32)],
            "time": [f"{hour:02d}:00" for hour in range(24)],
            "area": [NORTH, WEST, SOUTH, EAST],
            "data_format": "netcdf", "download_format": "unarchived",
        }
        client.retrieve("reanalysis-era5-single-levels", request, str(target))
        files.append(str(target))
        with xr.open_dataset(target) as dataset:
            frames.append(select_london(dataset[short_name]).load())
    return xr.concat(frames, dim="time").sortby("time")




def saturation_vapour_pressure(t):
    return 611.2 * np.exp(17.67 * (t - 273.15) / (t - 29.65))


def relative_humidity(t, d):
    rh = 100 * saturation_vapour_pressure(d) / saturation_vapour_pressure(t)
    return np.where(rh < 0, np.nan, np.minimum(100, rh))


def heat_index_k(t, rh):
    f = (t - 273.15) * 9 / 5 + 32
    simple = 0.5 * (f + 61 + (f - 68) * 1.2 + rh * 0.094)
    hi = (-42.379 + 2.04901523 * f + 10.14333127 * rh
          - 0.22475541 * f * rh - 0.00683783 * f * f - 0.05481717 * rh * rh
          + 0.00122874 * f * f * rh + 0.00085282 * f * rh * rh
          - 0.00000199 * f * f * rh * rh)
    low = (rh < 13) & (f >= 80) & (f <= 112)
    high = (rh > 85) & (f >= 80) & (f <= 87)
    hi = np.where(low, hi - (13 - rh) / 4 * np.sqrt(np.maximum(0, (17 - np.abs(f - 95)) / 17)), hi)
    hi = np.where(~low & high, hi + (rh - 85) / 10 * (87 - f) / 5, hi)
    return np.where((simple + f) / 2 < 80, (simple - 32) * 5 / 9 + 273.15,
                    (hi - 32) * 5 / 9 + 273.15)


def answer(temperature, dewpoint):
    if temperature.shape != dewpoint.shape or not np.array_equal(temperature.time.values, dewpoint.time.values):
        raise ValueError("components do not align")
    hi = xr.DataArray(heat_index_k(temperature.values, relative_humidity(temperature.values, dewpoint.values)),
                      dims=temperature.dims, coords=temperature.coords)
    result = {}
    for day in range(16, 21):
        date = f"2022-07-{day:02d}"
        values = np.asarray(hi.sel(time=slice(date, date)).values, dtype=float)
        values = values[np.isfinite(values)]
        if not values.size: raise ValueError(f"no heat index on {date}")
        result[date] = float(values.max())
    return result

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path)
    args = parser.parse_args()
    data_dir = args.data_dir or Path(tempfile.mkdtemp(prefix="london-q8-"))
    data_dir.mkdir(parents=True, exist_ok=True)
    if any(data_dir.iterdir()):
        raise ValueError(f"data directory must be empty: {data_dir}")
    files = []
    client = cdsapi.Client()
    temperature = download(client, "2m_temperature", "t2m", 2022, 2022, 7, 7, data_dir, files)
    dewpoint = download(client, "2m_dewpoint_temperature", "d2m", 2022, 2022, 7, 7, data_dir, files)
    result = {"id":"q8", "series":answer(temperature, dewpoint), "units":"K", "files":files}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
