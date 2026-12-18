import json
import os
import zipfile
import cdsapi
import numpy as np
import xarray as xr


def sat_vap_pres(temp_k):
    """ECMWF IFS / Tetens formula for saturation vapor pressure over water."""
    a1 = 611.21  # Pa
    a3 = 17.502
    a4 = 32.19  # K
    t0 = 273.16  # K
    return a1 * np.exp(a3 * (temp_k - t0) / (temp_k - a4))


def main():
    target = "era5_london_summer_2022.nc"

    # London bounding box: North, West, South, East
    north, west, south, east = 51.7, -0.5, 51.3, 0.3

    client = cdsapi.Client()

    # Request monthly averaged reanalysis for June, July, August 2022
    try:
        client.retrieve(
            "reanalysis-era5-single-levels-monthly-means",
            {
                "product_type": ["monthly_averaged_reanalysis"],
                "variable": ["2m_dewpoint_temperature", "2m_temperature"],
                "year": ["2022"],
                "month": ["06", "07", "08"],
                "time": ["00:00"],
                "data_format": "netcdf",
                "download_format": "unarchived",
                "area": [north, west, south, east],
            },
            target,
        )
    except Exception:
        # Fallback for legacy CDS API parameter format
        client.retrieve(
            "reanalysis-era5-single-levels-monthly-means",
            {
                "product_type": "monthly_averaged_reanalysis",
                "variable": ["2m_dewpoint_temperature", "2m_temperature"],
                "year": "2022",
                "month": ["06", "07", "08"],
                "time": "00:00",
                "format": "netcdf",
                "area": [north, west, south, east],
            },
            target,
        )

    # Handle zip archive if returned
    files_to_open = []
    if zipfile.is_zipfile(target):
        extract_dir = "extracted_data"
        os.makedirs(extract_dir, exist_ok=True)
        with zipfile.ZipFile(target, "r") as z:
            z.extractall(extract_dir)
        for root, _, files in os.walk(extract_dir):
            for f in sorted(files):
                if f.endswith((".nc", ".nc4")):
                    files_to_open.append(os.path.join(root, f))
    else:
        files_to_open = [target]

    # Open dataset without dask
    datasets = [xr.open_dataset(f) for f in files_to_open]
    ds = datasets[0] if len(datasets) == 1 else xr.merge(datasets)

    # Detect 2m temperature and dewpoint temperature variables
    t2m_name = None
    d2m_name = None
    for var in ds.data_vars:
        v_lower = var.lower()
        long_name = getattr(ds[var], "long_name", "").lower()
        if (
            "dewpoint" in long_name
            or "dew" in v_lower
            or "d2m" in v_lower
            or v_lower == "2d"
        ):
            d2m_name = var
        elif (
            "temperature" in long_name
            or "t2m" in v_lower
            or v_lower == "2t"
            or "temp" in v_lower
        ):
            t2m_name = var

    if t2m_name is None or d2m_name is None:
        raise ValueError(
            f"Could not identify t2m and d2m in dataset variables: {list(ds.data_vars.keys())}"
        )

    t2m = ds[t2m_name]
    d2m = ds[d2m_name]

    # Calculate relative humidity
    e_act = sat_vap_pres(d2m)
    e_sat = sat_vap_pres(t2m)
    rh = 100.0 * (e_act / e_sat)
    rh = rh.clip(min=0.0, max=100.0)

    # Compute summer 2022 mean over time and space
    mean_rh = float(rh.mean().values)

    # Compute monthly breakdown
    time_coord = "valid_time" if "valid_time" in rh.coords else "time"
    monthly_vals = {}
    if time_coord in rh.coords:
        months = ["June", "July", "August"]
        for i, m_name in enumerate(months):
            if i < len(rh[time_coord]):
                m_mean = float(
                    rh.isel({time_coord: i})
                    .mean(dim=[d for d in rh.dims if d != time_coord])
                    .values
                )
                monthly_vals[m_name] = round(m_mean, 2)

    notes_str = (
        f"Monthly mean RH: {monthly_vals}. Calculated from ERA5 monthly mean 2m temperature "
        "and 2m dewpoint temperature using the ECMWF IFS Tetens saturation vapor pressure formulation."
    )

    result = {
        "answer": round(mean_rh, 2),
        "units": "%",
        "region": f"London bounding box ({south}°N to {north}°N, {abs(west)}°W to {east}°E)",
        "notes": notes_str,
    }

    print(json.dumps(result))


if __name__ == "__main__":
    main()
