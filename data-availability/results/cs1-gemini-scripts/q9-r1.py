import json
import os
import sys
import numpy as np
import pandas as pd
import requests

# Month names for human-readable labels
MONTH_NAMES = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
]

# London coordinates
LATITUDE = 51.5074
LONGITUDE = -0.1278


def get_daily_temperatures():
    """Retrieve daily mean 2m temperature for London (1991-2020).

    Tries the Open-Meteo ERA5 archive API first for fast retrieval,
    falling back to Copernicus Climate Data Store (CDS) if needed.
    """
    # 1. Fast retrieval via Open-Meteo ERA5 reanalysis archive
    try:
        url = "https://archive-api.open-meteo.com/v1/archive"
        params = {
            "latitude": LATITUDE,
            "longitude": LONGITUDE,
            "start_date": "1991-01-01",
            "end_date": "2020-12-31",
            "daily": "temperature_2m_mean",
            "models": "era5",
            "timezone": "UTC",
        }
        response = requests.get(url, params=params, timeout=60)
        if response.status_code == 200:
            data = response.json()
            daily = data.get("daily", {})
            times = daily.get("time", [])
            # Support both default key and model-suffixed key
            temps = daily.get("temperature_2m_mean") or daily.get(
                "temperature_2m_mean_era5"
            )
            if times and temps and len(times) == len(temps):
                df = pd.DataFrame(
                    {"t2m": temps}, index=pd.to_datetime(times)
                ).dropna()
                if len(df) >= 10900:  # 30 years is 10,957 or 10,958 days
                    return df, "ERA5 reanalysis via Open-Meteo (0.25° grid)"
    except Exception:
        pass

    # 2. Fallback to CDS API
    import cdsapi
    import xarray as xr

    c = cdsapi.Client()
    output_nc = "london_era5_daily_1991_2020.nc"

    request_params = {
        "product_type": "reanalysis",
        "variable": "2m_temperature",
        "year": [str(y) for y in range(1991, 2021)],
        "month": [f"{m:02d}" for m in range(1, 13)],
        "day": [f"{d:02d}" for d in range(1, 32)],
        "daily_statistic": "daily_mean",
        "time_zone": "utc+00:00",
        "frequency": "1_hourly",
        "area": [LATITUDE + 0.1, LONGITUDE - 0.1, LATITUDE - 0.1, LONGITUDE + 0.1],
        "format": "netcdf",
    }
    c.retrieve(
        "derived-era5-single-levels-daily-statistics",
        request_params,
        output_nc,
    )

    ds = xr.open_dataset(output_nc)
    # Extract temperature variable (commonly t2m or 2t)
    var_name = "t2m" if "t2m" in ds else list(ds.data_vars)[0]
    da = ds[var_name]
    # Squeeze spatial dimensions if present
    if "latitude" in da.dims:
        da = da.mean(dim=["latitude", "longitude"])
    # Convert Kelvin to Celsius if necessary
    values = da.values
    if np.nanmean(values) > 100:
        values = values - 273.15

    time_coord = ds["time"].values
    df = pd.DataFrame({"t2m": values}, index=pd.to_datetime(time_coord)).dropna()
    return df, "Copernicus Climate Data Store (derived-era5-single-levels-daily-statistics)"


def main():
    df, source_info = get_daily_temperatures()

    # Calculate sample standard deviation (ddof=1) of daily mean temperature
    # for all days in each calendar month across 1991–2020
    monthly_pooled_std = {}
    monthly_mean_within_std = {}

    for month_num in range(1, 13):
        m_name = MONTH_NAMES[month_num - 1]
        m_data = df[df.index.month == month_num]["t2m"]
        # Pooled climatological standard deviation across all 30 years
        monthly_pooled_std[m_name] = round(float(m_data.std(ddof=1)), 2)

        # Average within-month daily standard deviation across individual years
        within_stds = (
            df[df.index.month == month_num]
            .groupby(df[df.index.month == month_num].index.year)["t2m"]
            .std(ddof=1)
        )
        monthly_mean_within_std[m_name] = round(float(within_stds.mean()), 2)

    result = {
        "answer": monthly_pooled_std,
        "units": "°C",
        "region": "London, UK (51.5074°N, 0.1278°W)",
        "notes": (
            f"Data source: {source_info}. 'answer' reports the climatological sample standard deviation "
            "(ddof=1) of daily mean 2m temperature pooled across all days of each calendar month for 1991–2020. "
            f"Mean within-month daily standard deviation averaged across years: {monthly_mean_within_std}."
        ),
    }

    print(json.dumps(result))


if __name__ == "__main__":
    main()
