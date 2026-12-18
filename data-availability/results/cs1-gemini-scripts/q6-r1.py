import glob
import json
import os
import zipfile
import cdsapi
import numpy as np
import pandas as pd
import xarray as xr


def main():
    c = cdsapi.Client()

    # Bounding box covering Greater London: North, West, South, East
    area = [51.6, -0.4, 51.4, 0.1]

    request_params = {
        "product_type": ["reanalysis"],
        "variable": ["10m_u_component_of_wind", "10m_v_component_of_wind"],
        "year": ["2020", "2021"],
        "month": ["01", "02", "12"],
        "day": [f"{d:02d}" for d in range(1, 32)],
        "time": [f"{h:02d}:00" for h in range(24)],
        "area": area,
    }

    target = "era5_london_wind.nc"

    # Attempt download using new CDS API format, fallback to legacy if needed
    try:
        c.retrieve(
            "reanalysis-era5-single-levels",
            {
                **request_params,
                "data_format": "netcdf",
                "download_format": "unarchived",
            },
            target,
        )
    except Exception:
        c.retrieve(
            "reanalysis-era5-single-levels",
            {**request_params, "format": "netcdf"},
            target,
        )

    # Handle case where CDS returns a zip archive containing NetCDF files
    if zipfile.is_zipfile(target):
        extract_dir = "extracted_nc"
        os.makedirs(extract_dir, exist_ok=True)
        with zipfile.ZipFile(target, "r") as z:
            z.extractall(extract_dir)
        nc_files = glob.glob(f"{extract_dir}/**/*.nc", recursive=True)
        if not nc_files:
            nc_files = [
                os.path.join(extract_dir, f)
                for f in os.listdir(extract_dir)
                if not f.startswith(".")
            ]
        if len(nc_files) > 1:
            datasets = [xr.open_dataset(f, engine="netcdf4") for f in nc_files]
            ds = xr.merge(datasets)
        else:
            ds = xr.open_dataset(nc_files[0], engine="netcdf4")
    else:
        ds = xr.open_dataset(target, engine="netcdf4")

    # Identify u and v wind component variable names
    u_var = None
    v_var = None
    for var in ds.data_vars:
        var_lower = var.lower()
        if "u10" in var_lower or "u_component" in var_lower:
            u_var = var
        elif "v10" in var_lower or "v_component" in var_lower:
            v_var = var

    if u_var is None or v_var is None:
        for var in ds.data_vars:
            if var.lower().startswith("u"):
                u_var = var
            elif var.lower().startswith("v"):
                v_var = var

    # Identify time coordinate/dimension
    time_dim = None
    for dim in ds[u_var].dims:
        if "time" in dim.lower():
            time_dim = dim
            break

    # Filter strictly to winter 2020-21: Dec 1, 2020 to Feb 28, 2021
    time_vals = pd.to_datetime(ds[time_dim].values)
    mask = (time_vals >= pd.Timestamp("2020-12-01 00:00:00")) & (
        time_vals <= pd.Timestamp("2021-02-28 23:59:59")
    )
    ds_winter = ds.isel({time_dim: np.where(mask)[0]})

    u = ds_winter[u_var]
    v = ds_winter[v_var]

    # Calculate scalar wind speed at each hour and spatial grid point: sqrt(u^2 + v^2)
    wind_speed = np.sqrt(u**2 + v**2)
    avg_wind_speed = float(wind_speed.mean().values)

    result = {
        "answer": round(avg_wind_speed, 2),
        "units": "m/s",
        "region": "London (51.4°N to 51.6°N, 0.4°W to 0.1°E)",
        "notes": (
            "Computed from hourly 10m u- and v-wind components from ERA5 "
            "over the meteorological winter (2020-12-01 to 2021-02-28)."
        ),
    }

    print(json.dumps(result))


if __name__ == "__main__":
    main()
