import json
import os
import tarfile
import zipfile
import cdsapi
import xarray as xr

# Bounding box for Greater London: North, West, South, East
NORTH, WEST, SOUTH, EAST = 51.7, -0.5, 51.3, 0.3
target = "era5_london_july_2019.nc"

c = cdsapi.Client()

request_params = {
    "product_type": ["reanalysis"],
    "variable": ["2m_temperature"],
    "year": ["2019"],
    "month": ["07"],
    "day": [f"{d:02d}" for d in range(1, 32)],
    "time": [f"{h:02d}:00" for h in range(24)],
    "area": [NORTH, WEST, SOUTH, EAST],
}

# Retrieve data, handling both new CDS API and legacy CDS API syntax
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
    try:
        c.retrieve(
            "reanalysis-era5-single-levels",
            {**request_params, "data_format": "netcdf"},
            target,
        )
    except Exception:
        c.retrieve(
            "reanalysis-era5-single-levels",
            {
                "product_type": "reanalysis",
                "variable": "2m_temperature",
                "year": "2019",
                "month": "07",
                "day": [f"{d:02d}" for d in range(1, 32)],
                "time": [f"{h:02d}:00" for h in range(24)],
                "area": [NORTH, WEST, SOUTH, EAST],
                "format": "netcdf",
            },
            target,
        )

# Unpack archive if CDS returned a zip or tar archive
nc_file = target
if zipfile.is_zipfile(target):
    with zipfile.ZipFile(target, "r") as z:
        z.extractall("extracted")
        for f in os.listdir("extracted"):
            if f.endswith(".nc"):
                nc_file = os.path.join("extracted", f)
                break
elif tarfile.is_tarfile(target):
    with tarfile.open(target, "r:*") as t:
        t.extractall("extracted")
        for f in os.listdir("extracted"):
            if f.endswith(".nc"):
                nc_file = os.path.join("extracted", f)
                break

ds = xr.open_dataset(nc_file)

# Find 2m temperature variable
temp_var = None
for var in ["t2m", "2t", "temperature_2m"]:
    if var in ds.data_vars:
        temp_var = var
        break
if temp_var is None:
    temp_var = list(ds.data_vars)[0]

t2m = ds[temp_var]

# Calculate highest temperature
max_k = float(t2m.max().values)
max_c = max_k - 273.15

# Find time of occurrence
time_coord = [c for c in ["time", "valid_time"] if c in t2m.coords][0]
spatial_dims = [
    d for d in t2m.dims if d in ["latitude", "longitude", "lat", "lon"]
]
t_series = t2m.max(dim=spatial_dims)
peak_time = str(t_series.idxmax().values)[:16]

output = {
    "answer": round(max_c, 2),
    "units": "°C",
    "region": f"London ({SOUTH}°N to {NORTH}°N, {abs(WEST)}°W to {EAST}°E)",
    "notes": f"Highest 2m temperature was {max_k:.2f} K ({max_c:.2f} °C), occurring around {peak_time} UTC during the late July 2019 European heat wave.",
}

print(json.dumps(output))
