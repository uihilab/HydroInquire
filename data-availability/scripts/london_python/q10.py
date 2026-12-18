#!/usr/bin/env python3
"""Standalone CDS and xarray baseline for London q10."""
import argparse
import calendar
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


def winter_end(year):
    return f"{year+1}-02-{calendar.monthrange(year+1, 2)[1]:02d}"


def download_winters(client, variable, short_name, data_dir, files):
    frames = []
    for year in range(2010, 2020):
        target = data_dir / f"{short_name}-{year}-{year+1}.nc"
        if target.exists(): raise FileExistsError(target)
        request = {
            "product_type": ["reanalysis"], "variable": [variable],
            "year": [str(year), str(year + 1)], "month": ["12", "01", "02"],
            "day": [f"{day:02d}" for day in range(1, 32)],
            "time": [f"{hour:02d}:00" for hour in range(24)],
            "area": [NORTH, WEST, SOUTH, EAST],
            "data_format": "netcdf", "download_format": "unarchived",
        }
        client.retrieve("reanalysis-era5-single-levels", request, str(target))
        files.append(str(target))
        with xr.open_dataset(target) as dataset:
            da = select_london(dataset[short_name])
            frames.append(da.sel(time=slice(f"{year}-12-01", winter_end(year))).load())
    return xr.concat(frames, dim="time").sortby("time")


def wind_chill_k(t, u, v):
    speed = np.sqrt(u * u + v * v)
    f = (t - 273.15) * 9 / 5 + 32
    mph = speed / 0.44704
    power = np.power(mph, 0.16)
    chill = (35.74 + 0.6215 * f - 35.75 * power + 0.4275 * f * power - 32) * 5 / 9 + 273.15
    return np.where((f > 50) | (mph <= 3), t, chill)


def answer(temperature, u10, v10):
    if any(a.shape != temperature.shape or not np.array_equal(a.time.values, temperature.time.values)
           for a in (u10, v10)):
        raise ValueError("components do not align")
    chill = xr.DataArray(wind_chill_k(temperature.values, u10.values, v10.values),
                         dims=temperature.dims, coords=temperature.coords)
    result = {}
    for year in range(2010, 2020):
        label = f"{year}–{str(year+1)[-2:]}"
        selected = chill.sel(time=slice(f"{year}-12-01", winter_end(year)))
        values = np.asarray(selected.values, dtype=float)
        values = values[np.isfinite(values)]
        if not values.size: raise ValueError(f"no wind chill for {label}")
        result[label] = float(values.min())
    return result

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path)
    args = parser.parse_args()
    data_dir = args.data_dir or Path(tempfile.mkdtemp(prefix="london-q10-"))
    data_dir.mkdir(parents=True, exist_ok=True)
    if any(data_dir.iterdir()):
        raise ValueError(f"data directory must be empty: {data_dir}")
    files = []
    client = cdsapi.Client()
    temperature = download_winters(client, "2m_temperature", "t2m", data_dir, files)
    u10 = download_winters(client, "10m_u_component_of_wind", "u10", data_dir, files)
    v10 = download_winters(client, "10m_v_component_of_wind", "v10", data_dir, files)
    result = {"id":"q10", "series":answer(temperature, u10, v10), "units":"K", "files":files}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
