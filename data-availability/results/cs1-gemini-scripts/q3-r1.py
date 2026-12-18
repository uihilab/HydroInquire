import calendar
import json
import os
import tarfile
import zipfile
import cdsapi
import numpy as np
import pandas as pd
import xarray as xr


def main():
    client = cdsapi.Client()
    dataset = "reanalysis-era5-single-levels-monthly-means"
    target_file = "era5_london_monthly_2021.nc"

    # Request monthly precipitation for 2021 around London (51.5074° N, 0.1278° W)
    # Support both new CADS format and legacy CDS format parameters
    try:
        client.retrieve(
            dataset,
            {
                "product_type": ["monthly_averaged_reanalysis"],
                "variable": ["total_precipitation"],
                "year": ["2021"],
                "month": [f"{m:02d}" for m in range(1, 13)],
                "time": ["00:00"],
                "data_format": "netcdf",
                "download_format": "unarchived",
                "area": [51.75, -0.5, 51.25, 0.25],  # North, West, South, East
            },
            target_file,
        )
    except Exception:
        client.retrieve(
            dataset,
            {
                "product_type": "monthly_averaged_reanalysis",
                "variable": "total_precipitation",
                "year": "2021",
                "month": [f"{m:02d}" for m in range(1, 13)],
                "time": "00:00",
                "format": "netcdf",
                "area": [51.75, -0.5, 51.25, 0.25],
            },
            target_file,
        )

    # Check if download is an archive (zip/tar) and unpack if necessary
    nc_files = []
    if zipfile.is_zipfile(target_file):
        with zipfile.ZipFile(target_file, "r") as z:
            z.extractall("extracted_data")
            for root, _, files in os.walk("extracted_data"):
                for f in sorted(files):
                    if f.endswith(".nc"):
                        nc_files.append(os.path.join(root, f))
    elif tarfile.is_tarfile(target_file):
        with tarfile.open(target_file, "r") as t:
            t.extractall("extracted_data")
            for root, _, files in os.walk("extracted_data"):
                for f in sorted(files):
                    if f.endswith(".nc"):
                        nc_files.append(os.path.join(root, f))

    if len(nc_files) > 1:
        datasets = [xr.open_dataset(f) for f in nc_files]
        time_dim = "valid_time" if "valid_time" in datasets[0].dims else "time"
        ds = xr.concat(datasets, dim=time_dim)
    elif len(nc_files) == 1:
        ds = xr.open_dataset(nc_files[0])
    else:
        ds = xr.open_dataset(target_file)

    # Identify precipitation variable
    var_name = None
    for candidate in ["tp", "total_precipitation"]:
        if candidate in ds.data_vars:
            var_name = candidate
            break
    if var_name is None:
        var_name = list(ds.data_vars)[0]

    da = ds[var_name]

    # Handle experiment version dimension if present
    if "expver" in da.dims:
        if da.sizes["expver"] > 1:
            da = (
                da.sel(expver=1)
                if 1 in da["expver"].values
                else da.isel(expver=0)
            )
        else:
            da = da.squeeze("expver")

    # Spatial selection: nearest grid point to central London
    lat_name = None
    for c in ["latitude", "lat"]:
        if c in da.coords:
            lat_name = c
            break

    lon_name = None
    for c in ["longitude", "lon"]:
        if c in da.coords:
            lon_name = c
            break

    actual_lat, actual_lon = 51.5, 0.0
    if lat_name and lon_name:
        lon_target = -0.1278
        if (da[lon_name] > 180).any():
            lon_target = 360.0 - 0.1278
        da = da.sel({lat_name: 51.5074, lon_name: lon_target}, method="nearest")
        actual_lat = float(da[lat_name])
        actual_lon = float(da[lon_name])

    # Time dimension handling
    time_name = None
    for c in ["valid_time", "time"]:
        if c in da.coords:
            time_name = c
            break
    if time_name is None:
        time_name = list(da.dims)[0]

    da = da.sortby(time_name)
    times = pd.to_datetime(da[time_name].values)
    values = da.values.flatten()

    # Determine unit scaling based on magnitude
    mean_val = float(np.mean(values))
    monthly_precip = {}

    for t, val in zip(times, values):
        year = t.year
        month = t.month
        days_in_month = calendar.monthrange(year, month)[1]

        if mean_val > 10.0:
            # Already mm/month
            mm = float(val)
        elif mean_val > 0.5:
            # mm/day
            mm = float(val) * days_in_month
        elif mean_val > 0.01:
            # m/month
            mm = float(val) * 1000.0
        elif mean_val > 0.0003:
            # m/day (standard ERA5 monthly averaged reanalysis)
            mm = float(val) * days_in_month * 1000.0
        else:
            # m/hour
            mm = float(val) * 24 * days_in_month * 1000.0

        month_name = calendar.month_name[month]
        monthly_precip[month_name] = round(mm, 2)

    output = {
        "answer": monthly_precip,
        "units": "mm",
        "region": f"London (ERA5 grid cell at {actual_lat:.2f}°N, {actual_lon:.2f}°E)",
        "notes": "ERA5 monthly averaged reanalysis mean daily rates converted to total monthly precipitation in mm.",
    }
    print(json.dumps(output))


if __name__ == "__main__":
    main()
