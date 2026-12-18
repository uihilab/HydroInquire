#!/usr/bin/env python3
"""Standalone CDS and xarray baseline for London q6."""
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


def answer(u10, v10):
    if u10.shape != v10.shape or not np.array_equal(u10.time.values, v10.time.values):
        raise ValueError("wind components do not align")
    speed = np.sqrt(u10 * u10 + v10 * v10)
    values = np.asarray(speed.values, dtype=float)
    values = values[np.isfinite(values)]
    if not values.size:
        raise ValueError("no finite wind speeds")
    return float(values.mean())

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path)
    args = parser.parse_args()
    data_dir = args.data_dir or Path(tempfile.mkdtemp(prefix="london-q6-"))
    data_dir.mkdir(parents=True, exist_ok=True)
    if any(data_dir.iterdir()):
        raise ValueError(f"data directory must be empty: {data_dir}")
    files = []
    client = cdsapi.Client()
    u10 = download(client, "10m_u_component_of_wind", "u10", 2020, 2021, 12, 2, data_dir, files)
    v10 = download(client, "10m_v_component_of_wind", "v10", 2020, 2021, 12, 2, data_dir, files)
    result = {"id": "q6", "answer": answer(u10, v10), "units": "m s-1", "files": files}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
