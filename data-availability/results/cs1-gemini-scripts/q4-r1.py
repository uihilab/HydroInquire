import glob
import json
import os
import tarfile
import zipfile
import cdsapi
import numpy as np
import xarray as xr


def main():
    # 1. Download ERA5 monthly mean 2m temperature for the London area (2000–2020)
    c = cdsapi.Client()
    target_file = "era5_london_2000_2020_monthly.nc"

    # London center: 51.5074°N, 0.1278°W
    # Bounding box [North, West, South, East] covering Greater London
    area = [51.75, -0.5, 51.25, 0.25]

    years = [str(y) for y in range(2000, 2021)]
    months = [f"{m:02d}" for m in range(1, 13)]

    c.retrieve(
        "reanalysis-era5-single-levels-monthly-means",
        {
            "product_type": "monthly_averaged_reanalysis",
            "variable": "2m_temperature",
            "year": years,
            "month": months,
            "time": "00:00",
            "area": area,
            "format": "netcdf",
        },
        target_file,
    )

    # 2. Extract archive if CDS returned a zip or tar archive
    if zipfile.is_zipfile(target_file):
        with zipfile.ZipFile(target_file, "r") as z:
            z.extractall("extracted")
        nc_files = glob.glob("extracted/**/*.nc", recursive=True)
        if len(nc_files) == 1:
            ds = xr.open_dataset(nc_files[0])
        else:
            datasets = [xr.open_dataset(f) for f in sorted(nc_files)]
            tdim = "time" if "time" in datasets[0].dims else "valid_time"
            ds = xr.concat(datasets, dim=tdim)
    elif tarfile.is_tarfile(target_file):
        with tarfile.open(target_file, "r:*") as t:
            t.extractall("extracted")
        nc_files = glob.glob("extracted/**/*.nc", recursive=True)
        if len(nc_files) == 1:
            ds = xr.open_dataset(nc_files[0])
        else:
            datasets = [xr.open_dataset(f) for f in sorted(nc_files)]
            tdim = "time" if "time" in datasets[0].dims else "valid_time"
            ds = xr.concat(datasets, dim=tdim)
    else:
        ds = xr.open_dataset(target_file)

    # Handle optional expver dimension (if present in CDS output)
    if "expver" in ds.dims:
        ds = ds.mean(dim="expver", skipna=True)

    # Identify variable and coordinate names
    temp_var = None
    for var in ["t2m", "2t", "temperature_2m"]:
        if var in ds.data_vars:
            temp_var = var
            break
    if temp_var is None:
        temp_var = list(ds.data_vars)[0]

    lat_name = "latitude" if "latitude" in ds.coords else "lat"
    lon_name = "longitude" if "longitude" in ds.coords else "lon"
    time_name = "time" if "time" in ds.coords else "valid_time"

    # Select grid point closest to central London (51.5074°N, 0.1278°W)
    target_lat = 51.5074
    target_lon = -0.1278
    if ds[lon_name].max() > 180 and target_lon < 0:
        target_lon += 360

    t2m_pt = ds[temp_var].sel(
        {lat_name: target_lat, lon_name: target_lon}, method="nearest"
    )

    actual_lat = float(t2m_pt[lat_name].values)
    actual_lon = float(t2m_pt[lon_name].values)
    if actual_lon > 180:
        actual_lon -= 360

    # Convert from Kelvin to Celsius if necessary
    if float(t2m_pt.mean()) > 100:
        t2m_pt = t2m_pt - 273.15

    # 3. Calculate annual mean temperature
    annual_means = t2m_pt.groupby(f"{time_name}.year").mean(dim=time_name)

    yr_vals = annual_means["year"].values.astype(int)
    temp_vals = annual_means.values.astype(float)

    mask = (yr_vals >= 2000) & (yr_vals <= 2020)
    yr_vals = yr_vals[mask]
    temp_vals = temp_vals[mask]

    # 4. Calculate trend using ordinary least squares linear regression
    slope, intercept = np.polyfit(yr_vals, temp_vals, 1)

    lon_str = f"{abs(actual_lon):.2f}°W" if actual_lon < 0 else f"{actual_lon:.2f}°E"
    lat_str = f"{actual_lat:.2f}°N"

    result = {
        "answer": round(float(slope), 4),
        "units": "°C/year",
        "region": f"London ({lat_str}, {lon_str})",
        "notes": (
            f"Linear trend in annual mean 2m temperature over 2000–2020: "
            f"{slope:.4f} °C/year (or {slope * 10:.4f} °C/decade)."
        ),
    }

    print(json.dumps(result))


if __name__ == "__main__":
    main()
