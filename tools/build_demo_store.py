"""build_demo_store.py -- generate HydroInquire's bundled demo dataset.

A daily precipitation grid over the US Gulf coast, 1990-2020, at 0.25 degrees.
Chunked SPATIALLY so the sub-spatial selector has something to select, which is
the whole point of the demo.

Synthetic but not arbitrary: a seasonal cycle, a west-to-east moisture gradient,
gamma-distributed wet-day intensity and a realistic dry-day fraction, so a 95th
percentile is a meaningful number rather than noise.

Run with the pybench venv:
  .venv/Scripts/python.exe tools/build_demo_store.py data/gulf-precip.zarr.zip
"""
import os
import shutil
import sys
import tempfile
import zipfile

import numpy as np
import pandas as pd
import xarray as xr

LAT0, LAT1, LON0, LON1, STEP = 37.0, 25.0, -100.0, -80.0, 0.25
START, END = "1990-01-01", "2020-12-31"
SEED = 20260820


def main(out_path):
    lat = np.arange(LAT0, LAT1 - 1e-9, -STEP)          # DESCENDING, as products are
    lon = np.arange(LON0, LON1 + 1e-9, STEP)
    time = pd.date_range(START, END, freq="D")
    nt, ny, nx = len(time), len(lat), len(lon)
    print(f"grid: {nt} days x {ny} lat x {nx} lon = {nt*ny*nx/1e6:.1f} M values")

    rng = np.random.default_rng(SEED)
    doy = time.dayofyear.to_numpy()

    # Seasonality: Gulf coast is wettest in summer.
    season = 0.55 + 0.45 * np.sin(2 * np.pi * (doy - 100) / 365.25)
    # Moisture gradient: wetter toward the east/southeast.
    gx = np.linspace(0.55, 1.35, nx)[None, :]
    gy = np.linspace(1.25, 0.70, ny)[:, None]
    field = gy * gx                                     # (ny, nx)

    data = np.zeros((nt, ny, nx), dtype="float32")
    block = 512
    for s in range(0, nt, block):
        e = min(s + block, nt)
        w = season[s:e, None, None] * field[None, :, :]
        wet = rng.random((e - s, ny, nx)) < (0.10 + 0.22 * w)
        amount = rng.gamma(shape=0.75, scale=9.0 * w, size=(e - s, ny, nx))
        data[s:e] = np.where(wet, amount, 0.0).astype("float32")
        print(f"  filled {e}/{nt} days", end="\r")
    print()

    ds = xr.Dataset(
        {"precip": (("time", "lat", "lon"), data,
                    {"units": "mm/day", "long_name": "daily total precipitation"})},
        coords={"time": time, "lat": lat, "lon": lon},
        attrs={"title": "HydroInquire demo — synthetic Gulf coast daily precipitation",
               "note": "Synthetic. Realistic in shape, not an observational record."},
    )
    ds["lat"].attrs.update(units="degrees_north", standard_name="latitude")
    ds["lon"].attrs.update(units="degrees_east", standard_name="longitude")

    # Spatially tiled: ~2 years of time, quarter of the domain per chunk.
    chunks = (730, max(1, ny // 2), max(1, nx // 2))
    print(f"chunks: {chunks}")

    tmp = tempfile.mkdtemp()
    store = os.path.join(tmp, "s.zarr")
    ds.to_zarr(store, zarr_format=2, consolidated=False,
               encoding={"precip": {"chunks": chunks}})

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    if os.path.exists(out_path):
        os.remove(out_path)
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for root, _dirs, files in os.walk(store):
            for f in files:
                full = os.path.join(root, f)
                zf.write(full, os.path.relpath(full, store).replace("\\", "/"))
    shutil.rmtree(tmp, ignore_errors=True)

    mb = os.path.getsize(out_path) / 1e6
    print(f"wrote {out_path}  ({mb:.1f} MB on disk, "
          f"{nt*ny*nx*4/1e6:.0f} MB decoded)")
    print(f"lat {lat[0]}..{lat[-1]}  lon {lon[0]}..{lon[-1]}  "
          f"time {time[0].date()}..{time[-1].date()}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "data/gulf-precip.zarr.zip")
