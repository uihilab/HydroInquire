import json
import numpy as np
import pandas as pd
import requests

# Coordinates for London
latitude = 51.5074
longitude = -0.1278
start_date = "2010-01-01"
end_date = "2020-12-31"

# Query ERA5 reanalysis daily maximum 2m temperature via Open-Meteo Historical Weather API
url = "https://archive-api.open-meteo.com/v1/archive"
params = {
    "latitude": latitude,
    "longitude": longitude,
    "start_date": start_date,
    "end_date": end_date,
    "daily": "temperature_2m_max",
    "timezone": "UTC",
    "models": "era5",
}

try:
    response = requests.get(url, params=params, timeout=60)
    response.raise_for_status()
    data = response.json()
except Exception:
    # Fallback to default reanalysis model if explicit 'era5' parameter fails
    params.pop("models", None)
    response = requests.get(url, params=params, timeout=60)
    response.raise_for_status()
    data = response.json()

daily = data.get("daily", {})
times = daily.get("time", [])
tmax_values = (
    daily.get("temperature_2m_max_era5")
    or daily.get("temperature_2m_max")
)

if not times or tmax_values is None:
    raise ValueError("Failed to retrieve daily maximum temperature data.")

# Create DataFrame of daily maximum temperatures
df = pd.DataFrame({
    "date": pd.to_datetime(times),
    "tmax": np.array(tmax_values, dtype=float)
})

# Construct 366 calendar days using a leap year (2020) to include February 29
calendar_days = pd.date_range("2020-01-01", "2020-12-31", freq="D")
answer = {}

for cd in calendar_days:
    month = cd.month
    day = cd.day
    label = f"{cd.strftime('%B')} {day}"
    subset = df.loc[(df["date"].dt.month == month) & (df["date"].dt.day == day), "tmax"].dropna()
    p95 = float(np.percentile(subset.values, 95))
    answer[label] = round(p95, 2)

units = data.get("daily_units", {}).get("temperature_2m_max", "°C")

result = {
    "answer": answer,
    "units": units,
    "region": f"London ({latitude}°N, {abs(longitude)}°W)",
    "notes": "95th percentile of daily maximum 2m temperature for each calendar day (including Feb 29) for London across 2010–2020 using ERA5 reanalysis data."
}

print(json.dumps(result))
