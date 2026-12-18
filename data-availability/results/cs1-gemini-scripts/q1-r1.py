import json
import os
import zipfile
import cdsapi
import numpy as np
import xarray as xr

# Initialize CDS API client
c = cdsapi.Client()

dataset = "reanalysis-era5-single-levels-monthly-means"
target = "era5_london_july_2019.nc"
north, west, south, east = 51.75, -0.5, 51.25, 0.25

request_base = {
    "product_type": "monthly_averaged_reanalysis",
    "variable": "2m_temperature",
    "year": "2019",
    "month": "07",
    "time": "00:00",
    "area": [north, west, south, east],
}

# CDS API retrieval with compatibility for CADS and legacy interfaces
try:
    c.retrieve(
        dataset,
        {
            **request_base,
            "data_format": "netcdf",
            "download_format": "unarchived",
        },
        target,
    )
except Exception:
    try:
        c.retrieve(dataset, {**request_base, "format": "netcdf"}, target)
    except Exception:
        c.retrieve(dataset, {**request_base, "data_format": "netcdf"}, target)

# Handle zip archive if returned
if zipfile.is_zipfile(target):
    extract_dir = "extracted_nc"
    with zipfile.ZipFile(target, "r") as zip_ref:
        zip_ref.extractall(extract_dir)
    for root, _, files in os.walk(extract_dir):
        for f in files:
            if f.endswith(".nc"):
                target = os.path.join(root, f)
                break

# Open dataset
ds = xr.open_dataset(target)

# Identify 2m temperature variable
var_name = None
for candidate in ["t2m", "2t", "var167"]:
    if candidate in ds.data_vars:
        var_name = candidate
        break

if var_name is None:
    for v in ds.data_vars:
        long_name = ds[v].attrs.get("long_name", "").lower()
        if "temperature" in long_name or "2m" in long_name:
            var_name = v
            break
    if var_name is None:
        var_name = list(ds.data_vars.keys())[0]

da = ds[var_name]

# Identify spatial dimension names
lat_dim = next((d for d in ["latitude", "lat"] if d in da.dims), None)
lon_dim = next((d for d in ["longitude", "lon"] if d in da.dims), None)

# Compute area-weighted mean over the London bounding box
if lat_dim and lon_dim:
    weights = np.cos(np.deg2rad(da[lat_dim]))
    weighted = da.weighted(weights)
    mean_temp = weighted.mean(dim=[lat_dim, lon_dim])
else:
    mean_temp = da.mean()

mean_val = float(mean_temp.values.squeeze())

raw_units = da.attrs.get("units", "K")
if raw_units == "K":
    temp_k = mean_val
    temp_c = temp_k - 273.15
    ans = round(temp_k, 2)
    units = "K"
    notes = f"ERA5 monthly averaged 2m temperature for July 2019. Equivalent to {temp_c:.2f} °C."
else:
    ans = round(mean_val, 2)
    units = raw_units
    notes = "ERA5 monthly averaged 2m temperature for July 2019."

result = {
    "answer": ans,
    "units": units,
    "region": f"Greater London [{south}°N - {north}°N, {abs(west)}°W - {east}°E]",
    "notes": notes,
}

print(json.dumps(result))
