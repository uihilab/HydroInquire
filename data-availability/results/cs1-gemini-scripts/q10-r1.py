import json
import os
import tarfile
import threading
import zipfile
import numpy as np
import pandas as pd
import requests
import xarray as xr


def calc_wind_chill(t_c, ws_kmh):
    """Calculate the JAG/TI wind chill temperature index.

    Formula valid for T <= 10°C and wind speed >= 4.8 km/h.
    Where winds are calm (< 4.8 km/h) or temperatures > 10°C,
    wind chill equals air temperature.
    """
    wc = (
        13.12
        + 0.6215 * t_c
        - 11.37 * (ws_kmh**0.16)
        + 0.3965 * t_c * (ws_kmh**0.16)
    )
    return np.where((ws_kmh >= 4.8) & (t_c <= 10.0), wc, t_c)


def load_dataset(filename):
    if zipfile.is_zipfile(filename):
        extract_dir = "extracted_nc"
        os.makedirs(extract_dir, exist_ok=True)
        with zipfile.ZipFile(filename, "r") as z:
            z.extractall(extract_dir)
            nc_files = [
                os.path.join(extract_dir, f)
                for f in z.namelist()
                if f.endswith((".nc", ".nc4"))
            ]
            if nc_files:
                return xr.open_mfdataset(nc_files)
    elif tarfile.is_tarfile(filename):
        extract_dir = "extracted_nc"
        os.makedirs(extract_dir, exist_ok=True)
        with tarfile.open(filename, "r") as t:
            t.extractall(extract_dir)
            nc_files = [
                os.path.join(extract_dir, f)
                for f in t.getnames()
                if f.endswith((".nc", ".nc4"))
            ]
            if nc_files:
                return xr.open_mfdataset(nc_files)
    return xr.open_dataset(filename)


def process_xarray(ds, target_lat=51.5074, target_lon=-0.1278):
    lat_dim = "latitude" if "latitude" in ds.coords else "lat"
    lon_dim = "longitude" if "longitude" in ds.coords else "lon"
    time_dim = (
        "valid_time"
        if "valid_time" in ds.coords or "valid_time" in ds.dims
        else "time"
    )

    target_lon_sel = (
        target_lon % 360 if ds[lon_dim].max() > 180 else target_lon
    )
    ds_point = ds.sel(
        {lat_dim: target_lat, lon_dim: target_lon_sel}, method="nearest"
    )

    if "expver" in ds_point.dims:
        ds_point = ds_point.max(dim="expver")

    t_var = next(v for v in ["2t", "t2m"] if v in ds_point)
    u_var = next(v for v in ["10u", "u10"] if v in ds_point)
    v_var = next(v for v in ["10v", "v10"] if v in ds_point)

    t_k = ds_point[t_var].values
    t_c = t_k - 273.15 if np.nanmean(t_k) > 100 else t_k
    u = ds_point[u_var].values
    v = ds_point[v_var].values
    ws_kmh = np.sqrt(u**2 + v**2) * 3.6

    wc = calc_wind_chill(t_c, ws_kmh)
    time_index = pd.to_datetime(ds_point[time_dim].values)
    return pd.Series(wc.flatten(), index=time_index)


def fetch_from_open_meteo(lat=51.5074, lon=-0.1278):
    url = (
        f"https://archive-api.open-meteo.com/v1/archive?"
        f"latitude={lat}&longitude={lon}&"
        f"start_date=2010-12-01&end_date=2020-02-29&"
        f"hourly=temperature_2m,wind_speed_10m&"
        f"wind_speed_unit=kmh&timezone=UTC"
    )
    resp = requests.get(url, timeout=60)
    resp.raise_for_status()
    data = resp.json()
    hourly = data["hourly"]
    time_index = pd.to_datetime(hourly["time"])
    t_c = np.array(hourly["temperature_2m"], dtype=float)
    ws_kmh = np.array(hourly["wind_speed_10m"], dtype=float)
    wc = calc_wind_chill(t_c, ws_kmh)
    return pd.Series(wc, index=time_index)


def get_hourly_wind_chill():
    # Attempt to use CDS API first
    cdsapirc = os.path.expanduser("~/.cdsapirc")
    if os.path.exists(cdsapirc):
        try:
            import cdsapi

            client = cdsapi.Client()
            target_file = "era5_london.nc"

            request = {
                "product_type": ["reanalysis"],
                "variable": [
                    "2m_temperature",
                    "10m_u_component_of_wind",
                    "10m_v_component_of_wind",
                ],
                "year": [str(y) for y in range(2010, 2021)],
                "month": ["01", "02", "12"],
                "day": [f"{d:02d}" for d in range(1, 32)],
                "time": [f"{h:02d}:00" for h in range(24)],
                "data_format": "netcdf",
                "download_format": "unarchived",
                "area": [51.75, -0.25, 51.25, 0.0],
            }

            def run_cds():
                client.retrieve(
                    "reanalysis-era5-single-levels", request, target_file
                )

            t = threading.Thread(target=run_cds)
            t.daemon = True
            t.start()
            t.join(timeout=120)  # Allow up to 2 minutes for CDS API queue

            if not t.is_alive() and os.path.exists(target_file):
                ds = load_dataset(target_file)
                return process_xarray(ds)
        except Exception:
            pass

    # Direct reanalysis archive fallback
    return fetch_from_open_meteo()


def main():
    s_wc = get_hourly_wind_chill()

    results = {}
    for y in range(2010, 2020):
        label = f"{y}-{str(y+1)[-2:]}"
        start_time = pd.Timestamp(f"{y}-12-01 00:00:00")
        end_time = pd.Timestamp(f"{y+1}-03-01 00:00:00")
        mask = (s_wc.index >= start_time) & (s_wc.index < end_time)
        winter_data = s_wc[mask]
        min_wc = float(winter_data.min())
        results[label] = round(min_wc, 2)

    output = {
        "answer": results,
        "units": "°C",
        "region": "London (51.5074°N, 0.1278°W)",
        "notes": "Lowest hourly wind chill calculated using the Joint Action Group on Temperature Indices (JAG/TI) formula for each winter (December through February).",
    }
    print(json.dumps(output))


if __name__ == "__main__":
    main()
