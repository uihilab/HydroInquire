import json
import os
import zipfile
import cdsapi
import numpy as np
import pandas as pd
import xarray as xr


def download_era5_data(target_file):
    c = cdsapi.Client()

    # Request hourly 2m temperature and 2m dewpoint temperature for 16-20 July 2022 around London
    request_params = {
        "product_type": "reanalysis",
        "variable": ["2m_temperature", "2m_dewpoint_temperature"],
        "year": "2022",
        "month": "07",
        "day": ["16", "17", "18", "19", "20"],
        "time": [f"{h:02d}:00" for h in range(24)],
        "area": [51.65, -0.35, 51.35, 0.10],  # North, West, South, East
        "format": "netcdf",
    }

    try:
        c.retrieve("reanalysis-era5-single-levels", request_params, target_file)
    except Exception:
        # Fallback for updated CDS interface
        request_params["data_format"] = "netcdf"
        request_params["download_format"] = "unarchived"
        request_params["product_type"] = ["reanalysis"]
        request_params["year"] = ["2022"]
        request_params["month"] = ["07"]
        c.retrieve("reanalysis-era5-single-levels", request_params, target_file)


def open_dataset(filename):
    if zipfile.is_zipfile(filename):
        with zipfile.ZipFile(filename, "r") as z:
            extracted_files = []
            for name in z.namelist():
                if not name.endswith("/"):
                    p = z.extract(name, "extracted_cds")
                    extracted_files.append(p)
            datasets = [xr.open_dataset(f) for f in extracted_files]
            if len(datasets) == 1:
                return datasets[0]
            return xr.merge(datasets)
    return xr.open_dataset(filename)


def compute_relative_humidity(t_c, td_c):
    """Calculate relative humidity (%) using the Magnus-Tetens approximation."""
    rh = 100.0 * np.exp(
        (17.67 * td_c) / (td_c + 243.5) - (17.67 * t_c) / (t_c + 243.5)
    )
    return np.clip(rh, 0.0, 100.0)


def compute_heat_index(t_c, rh):
    """Calculate US National Weather Service Heat Index in Celsius."""
    t_f = t_c * 9.0 / 5.0 + 32.0

    # Steadman simple formula
    hi_simple = 0.5 * (t_f + 61.0 + ((t_f - 68.0) * 1.2) + (rh * 0.094))

    # Rothfusz regression equation
    c1, c2, c3 = -42.379, 2.04901523, 10.14333127
    c4, c5, c6 = -0.22475541, -0.00683783, -0.05481717
    c7, c8, c9 = 0.00122874, 0.00085282, -0.00000199

    hi_rothfusz = (
        c1
        + c2 * t_f
        + c3 * rh
        + c4 * t_f * rh
        + c5 * (t_f**2)
        + c6 * (rh**2)
        + c7 * (t_f**2) * rh
        + c8 * t_f * (rh**2)
        + c9 * (t_f**2) * (rh**2)
    )

    # Low humidity adjustment
    adj1 = np.where(
        (rh < 13.0) & (t_f >= 80.0) & (t_f <= 112.0),
        -((13.0 - rh) / 4.0)
        * np.sqrt(
            np.maximum(0.0, (17.0 - np.abs(t_f - 95.0)) / 17.0)
        ),
        0.0,
    )

    # High humidity adjustment
    adj2 = np.where(
        (rh > 85.0) & (t_f >= 80.0) & (t_f <= 87.0),
        ((rh - 85.0) / 10.0) * ((87.0 - t_f) / 5.0),
        0.0,
    )

    hi_roth_adj = hi_rothfusz + adj1 + adj2

    # If average of HI_simple and T_f >= 80°F, use full Rothfusz regression
    hi = np.where(0.5 * (hi_simple + t_f) >= 80.0, hi_roth_adj, hi_simple)

    # Convert back to Celsius
    return (hi - 32.0) * 5.0 / 9.0


def main():
    target_nc = "era5_london_heatwave.nc"
    if not os.path.exists(target_nc):
        download_era5_data(target_nc)

    ds = open_dataset(target_nc)

    # Identify coordinate and variable names
    lat_coord = [c for c in ds.coords if "lat" in c.lower()][0]
    lon_coord = [c for c in ds.coords if "lon" in c.lower()][0]
    time_coord = [c for c in ds.coords if "time" in c.lower()][0]

    t_var = next(
        v
        for v in ["t2m", "2t", "temperature_2m", "var167"]
        if v in ds.data_vars
    )
    td_var = next(
        v
        for v in ["d2m", "2d", "dewpoint_temperature_2m", "var168"]
        if v in ds.data_vars
    )

    # Standardize longitudes to [-180, 180]
    if (ds[lon_coord] > 180).any():
        ds = ds.assign_coords(
            {lon_coord: (((ds[lon_coord] + 180) % 360) - 180)}
        )
    ds = ds.sortby(lon_coord).sortby(lat_coord)

    # Central London location
    london_lat = 51.5074
    london_lon = -0.1278

    try:
        london_ds = ds.interp(
            {lat_coord: london_lat, lon_coord: london_lon}, method="linear"
        )
    except Exception:
        london_ds = ds.sel(
            {lat_coord: london_lat, lon_coord: london_lon}, method="nearest"
        )

    t_k = london_ds[t_var].values
    td_k = london_ds[td_var].values

    # Convert to Celsius
    t_c = t_k - 273.15 if np.nanmean(t_k) > 100 else t_k
    td_c = td_k - 273.15 if np.nanmean(td_k) > 100 else td_k

    rh = compute_relative_humidity(t_c, td_c)
    hi_c = compute_heat_index(t_c, rh)

    times = pd.to_datetime(london_ds[time_coord].values)
    df = pd.DataFrame(
        {"time": times, "heat_index_c": np.asarray(hi_c).flatten()}
    )
    df["date"] = df["time"].dt.strftime("%Y-%m-%d")

    target_dates = [
        "2022-07-16",
        "2022-07-17",
        "2022-07-18",
        "2022-07-19",
        "2022-07-20",
    ]
    df = df[df["date"].isin(target_dates)]
    daily_max = df.groupby("date")["heat_index_c"].max().round(2).to_dict()

    result = {
        "answer": daily_max,
        "units": "°C",
        "region": "London (51.51°N, 0.13°W)",
        "notes": "Daily maximum heat index computed from hourly ERA5 2m temperature and dewpoint temperature using the NOAA NWS Rothfusz heat index algorithm.",
    }

    print(json.dumps(result))


if __name__ == "__main__":
    main()
