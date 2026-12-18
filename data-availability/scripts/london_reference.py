#!/usr/bin/env python3
"""Independent hourly London reductions matching fixed HydroInquire semantics.

Use the native run's reported latitude/longitude Cartesian product when
available. Otherwise select bbox cell centres and apply the polygon mask,
falling back to the bbox if the mask is empty (lib/reduce.mjs). q1/q4/q6
mean over cell-hours, q2 takes the max over cell-hours, and q5 takes each
day's max over cells and hours before the calendar-day 95th percentile.
q5 uses NumPy's default linear percentile interpolation and a centred,
wrapping 31-day arithmetic mean. q3 is a depth: lib/reduce.mjs sets
sumDivisor to the selected cell count, lib/fold-chunk.mjs divides each
reading by sumDivisor before folding, and lib/stitch.mjs reports a sum as
depth. Thus each month's hourly area-average precipitation is summed and
ERA5 tp metres become mm. There is no area weighting. Missing readings are
omitted while the selected-cell divisor stays fixed. Temperature stays K;
WIND is sqrt(u10²+v10²) per cell-hour, then averaged.
"""

import argparse
import hashlib
import json
import time
from pathlib import Path
import numpy as np
import xarray as xr


def _selected(a, window):
    a = a.sel(time=slice(window["start"], window["end"]))
    if a.size == 0:
        raise ValueError(f"empty reference selection {window['start']} to {window['end']}")
    return a


def _finite(a):
    values = np.asarray(a.values, dtype=float)
    values = values[np.isfinite(values)]
    if not values.size:
        raise ValueError("reference selection contains no finite readings")
    return values


def compute_q1(temperature, window):
    return float(_finite(_selected(temperature, window)).mean())


def compute_q2(temperature, window):
    return float(_finite(_selected(temperature, window)).max())


def compute_q3(precipitation, window, windows):
    a = _selected(precipitation, window)
    cells = a.sizes["cell"]
    return {part["label"]: float(_finite(_selected(a, part)).sum() * 1000 / cells)
            for part in windows}


def compute_q4(temperature, window, windows):
    a = _selected(temperature, window)
    series = {part["label"]: float(_finite(_selected(a, part)).mean())
              for part in windows}
    if len(series) < 2:
        raise ValueError("q4 needs at least two annual means")
    years = np.array([int(y) for y in series], dtype=float)
    values = np.array(list(series.values()))
    slope = float(np.polyfit(years - years.mean(), values, 1)[0])
    return {"series": series, "slope_per_year": slope}


def compute_q5(temperature, window):
    a = _selected(temperature, window)
    daily = a.resample(time="1D").max(skipna=True)
    daily = daily.max(dim=[d for d in daily.dims if d != "time"], skipna=True)
    keys = daily.time.dt.month.values * 100 + daily.time.dt.day.values
    values = np.asarray(daily.values, dtype=float)
    threshold = {}
    for key in sorted(set(int(k) for k in keys)):
        group = values[keys == key]
        group = group[np.isfinite(group)]
        if group.size:
            threshold[key] = float(np.percentile(group, 95))
    if not threshold:
        raise ValueError("q5 has no daily maxima")
    ordered = list(threshold)
    smooth = {key: float(np.mean([threshold[ordered[(i + offset) % len(ordered)]]
                                    for offset in range(-15, 16)]))
              for i, key in enumerate(ordered)}
    return {"threshold": threshold, "smooth31": smooth}


def compute_q6(u10, v10, window):
    u = _selected(u10, window)
    v = _selected(v10, window)
    if u.shape != v.shape or not np.array_equal(u.time.values, v.time.values):
        raise ValueError("wind components do not align")
    return float(_finite(np.sqrt(u * u + v * v)).mean())


def saturation_vapour_pressure(t):
    return 611.2 * np.exp(17.67 * (t - 273.15) / (t - 29.65))


def relative_humidity(t, e):
    rh = 100 * e / saturation_vapour_pressure(t)
    return np.where(rh < 0, np.nan, np.minimum(100, rh))


def heat_index_k(t, rh):
    t, rh = np.broadcast_arrays(np.asarray(t, dtype=float), np.asarray(rh, dtype=float))
    f = (t - 273.15) * 9 / 5 + 32
    simple = 0.5 * (f + 61 + (f - 68) * 1.2 + rh * 0.094)
    hi = (-42.379 + 2.04901523 * f + 10.14333127 * rh
          - 0.22475541 * f * rh - 0.00683783 * f * f - 0.05481717 * rh * rh
          + 0.00122874 * f * f * rh + 0.00085282 * f * rh * rh
          - 0.00000199 * f * f * rh * rh)
    low = (rh < 13) & (f >= 80) & (f <= 112)
    high = (rh > 85) & (f >= 80) & (f <= 87)
    hi = np.where(low, hi - (13 - rh) / 4 * np.sqrt(np.maximum(0, (17 - np.abs(f - 95)) / 17)), hi)
    hi = np.where(~low & high, hi + (rh - 85) / 10 * (87 - f) / 5, hi)
    return np.where((simple + f) / 2 < 80, (simple - 32) * 5 / 9 + 273.15,
                    (hi - 32) * 5 / 9 + 273.15)


def wind_chill_k(t, speed):
    t, speed = np.broadcast_arrays(np.asarray(t, dtype=float), np.asarray(speed, dtype=float))
    f = (t - 273.15) * 9 / 5 + 32
    mph = speed / 0.44704
    v = np.power(mph, 0.16)
    chill = (35.74 + 0.6215 * f - 35.75 * v + 0.4275 * f * v - 32) * 5 / 9 + 273.15
    return np.where((f > 50) | (mph <= 3), t, chill)


def _aligned(*arrays):
    chosen = [arrays[0]]
    for a in arrays[1:]:
        if a.shape != arrays[0].shape or not np.array_equal(a.time.values, arrays[0].time.values):
            raise ValueError("derived components do not align")
        chosen.append(a)
    return chosen


def compute_q7(temperature, dewpoint, window):
    t, d = _aligned(_selected(temperature, window), _selected(dewpoint, window))
    return float(_finite(xr.DataArray(relative_humidity(t.values, saturation_vapour_pressure(d.values)))).mean())


def compute_q8(temperature, dewpoint, window, windows):
    t, d = _aligned(_selected(temperature, window), _selected(dewpoint, window))
    hi = xr.DataArray(heat_index_k(t.values, relative_humidity(t.values, saturation_vapour_pressure(d.values))),
                      dims=t.dims, coords=t.coords)
    return {part["start"]: float(_finite(_selected(hi, part)).max()) for part in windows}


def compute_q9(temperature, window):
    a = _selected(temperature, window)
    daily = a.resample(time="1D").map(lambda day: day.mean(skipna=True))
    months = daily.time.dt.month.values
    values = np.asarray(daily.values, dtype=float)
    result = {}
    for month in range(1, 13):
        group = values[months == month]
        group = group[np.isfinite(group)]
        if not group.size:
            raise ValueError(f"q9 has no readings for month {month}")
        result[month] = float(np.std(group, ddof=0))
    return result


def compute_q10(temperature, u10, v10, window, windows):
    t, u, v = _aligned(*(_selected(a, window) for a in (temperature, u10, v10)))
    chill = xr.DataArray(wind_chill_k(t.values, np.sqrt(u.values * u.values + v.values * v.values)),
                         dims=t.dims, coords=t.coords)
    return {part["label"]: float(_finite(_selected(chill, part)).min()) for part in windows}


ARCO_STORE = "gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3"
CDS_NAMES = {"TMP": ("2m_temperature", "t2m"), "APCP": ("total_precipitation", "tp"),
             "DPT": ("2m_dewpoint_temperature", "d2m"),
             "UGRD": ("10m_u_component_of_wind", "u10"),
             "VGRD": ("10m_v_component_of_wind", "v10")}
CACHE = Path(__file__).resolve().parents[1] / "cache" / "cds"


def request_key(request):
    return hashlib.sha256(json.dumps(request, sort_keys=True, separators=(",", ":")).encode()).hexdigest()[:20]


def select_cells(da, cells):
    """Select exact native centres and retain time × cell, without interpolation."""
    if not cells:
        raise ValueError("no cells selected")
    lat_name = next(d for d in ("latitude", "lat") if d in da.dims)
    lon_name = next(d for d in ("longitude", "lon") if d in da.dims)
    longitudes = np.asarray(da[lon_name].values)
    parts = []
    for lat, lon in cells:
        matches = np.flatnonzero(np.isclose((longitudes - lon + 180) % 360 - 180, 0, atol=1e-8))
        if not matches.size:
            raise ValueError(f"longitude {lon} is absent from target grid")
        parts.append(da.sel({lat_name: lat, lon_name: float(longitudes[matches[0]])}).reset_coords(drop=True))
    return xr.concat(parts, dim="cell").assign_coords(cell=np.arange(len(parts))).transpose("time", "cell")


def _in_ring(ring, lon, lat):
    inside = False
    for i in range(len(ring)):
        x1, y1 = ring[i]
        x2, y2 = ring[i - 1]
        if (y1 > lat) != (y2 > lat) and lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


def _in_geometry(geometry, lon, lat):
    polygons = geometry["coordinates"] if geometry["type"] == "MultiPolygon" else [geometry["coordinates"]]
    return any(_in_ring(rings[0], lon, lat) and
               not any(_in_ring(hole, lon, lat) for hole in rings[1:]) for rings in polygons)


def cells_for_bbox(da, box, geometry=None):
    lat_name = next(d for d in ("latitude", "lat") if d in da.dims)
    lon_name = next(d for d in ("longitude", "lon") if d in da.dims)
    west, south, east, north = box
    lats = [float(x) for x in da[lat_name].values if south <= x <= north]
    lons = [float(x) for x in da[lon_name].values if west <= (x - 360 if x > 180 else x) <= east]
    if not lats:
        lats = [float(da[lat_name].values[np.abs(da[lat_name].values - (south + north) / 2).argmin()])]
    if not lons:
        target = (west + east) / 2
        coords = np.asarray(da[lon_name].values)
        lons = [float(coords[np.abs((coords + 180) % 360 - 180 - target).argmin()])]
    all_cells = [[lat, lon] for lat in lats for lon in lons]
    if geometry:
        masked = [[lat, lon] for lat, lon in all_cells if _in_geometry(geometry, lon if lon <= 180 else lon - 360, lat)]
        if masked:
            return masked
    return all_cells


def arco_series(var, start, end, cells=None, box=None, geometry=None):
    """Read selected ERA5 cells from the same public ARCO store as HydroInquire."""
    import gcsfs
    fs = gcsfs.GCSFileSystem(token="anon")
    ds = xr.open_zarr(fs.get_mapper(ARCO_STORE), consolidated=False)
    da = ds[CDS_NAMES[var][0]].sel(time=slice(start, end))
    chosen = cells or cells_for_bbox(da, box, geometry)
    out = select_cells(da, chosen).load()
    ds.close()
    return out, {"cells": chosen, "source": "arco"}


def cds_series(var, start, end, box, cells=None, geometry=None, cache=CACHE):
    """CDS per year/variable; retrieve time includes queue and server preparation."""
    import cdsapi
    cache = Path(cache)
    cache.mkdir(parents=True, exist_ok=True)
    west, south, east, north = box
    frames, transfers = [], []
    for year in range(int(start[:4]), int(end[:4]) + 1):
        first_month = int(start[5:7]) if year == int(start[:4]) else 1
        last_month = int(end[5:7]) if year == int(end[:4]) else 12
        request = {
            "product_type": ["reanalysis"], "variable": [CDS_NAMES[var][0]],
            "year": [str(year)], "month": [f"{m:02d}" for m in range(first_month, last_month + 1)],
            "day": [f"{d:02d}" for d in range(1, 32)],
            "time": [f"{h:02d}:00" for h in range(24)],
            "area": [north, west, south, east], "data_format": "netcdf",
            "download_format": "unarchived",
        }
        target = cache / f"{request_key(request)}.nc"
        queue_s = download_s = 0.0
        if not target.exists():
            client = cdsapi.Client()
            t0 = time.monotonic()
            result = client.retrieve("reanalysis-era5-single-levels", request)
            queue_s = time.monotonic() - t0
            t0 = time.monotonic()
            result.download(str(target))
            download_s = time.monotonic() - t0
        transfers.append({"year": year, "variable": var, "cached": queue_s == download_s == 0,
                          "queue_s": queue_s, "download_s": download_s, "bytes": target.stat().st_size,
                          "queue_scope": "retrieve call: queue plus server preparation", "file": str(target)})
        with xr.open_dataset(target) as ds:
            if "valid_time" in ds.coords and "time" not in ds.coords:
                ds = ds.rename({"valid_time": "time"})
            da = ds[CDS_NAMES[var][1]].sel(time=slice(start, end))
            chosen = cells or cells_for_bbox(da, box, geometry)
            frames.append(select_cells(da, chosen).load())
    return xr.concat(frames, dim="time").sortby("time"), {"source": "cds", "cells": chosen,
                                                         "transfers": transfers}


def cds_winter_series(var, windows, box, cells=None, geometry=None, cache=CACHE):
    """One CDS request per winter; filter the cross-product to its actual dates."""
    import cdsapi
    cache = Path(cache)
    cache.mkdir(parents=True, exist_ok=True)
    west, south, east, north = box
    frames, transfers = [], []
    for part in windows:
        year = int(part["start"][:4])
        request = {
            "product_type": ["reanalysis"], "variable": [CDS_NAMES[var][0]],
            "year": [str(year), str(year + 1)], "month": ["12", "01", "02"],
            "day": [f"{d:02d}" for d in range(1, 32)],
            "time": [f"{h:02d}:00" for h in range(24)],
            "area": [north, west, south, east], "data_format": "netcdf",
            "download_format": "unarchived",
        }
        target = cache / f"{request_key(request)}.nc"
        queue_s = download_s = 0.0
        if not target.exists():
            client = cdsapi.Client()
            t0 = time.monotonic()
            result = client.retrieve("reanalysis-era5-single-levels", request)
            queue_s = time.monotonic() - t0
            t0 = time.monotonic()
            result.download(str(target))
            download_s = time.monotonic() - t0
        transfers.append({"winter": part["label"], "variable": var,
                          "cached": queue_s == download_s == 0, "queue_s": queue_s,
                          "download_s": download_s, "bytes": target.stat().st_size,
                          "queue_scope": "retrieve call: queue plus server preparation", "file": str(target)})
        with xr.open_dataset(target) as ds:
            if "valid_time" in ds.coords and "time" not in ds.coords:
                ds = ds.rename({"valid_time": "time"})
            da = ds[CDS_NAMES[var][1]].sel(time=slice(part["start"], part["end"]))
            chosen = cells or cells_for_bbox(da, box, geometry)
            frames.append(select_cells(da, chosen).load())
    return xr.concat(frames, dim="time").sortby("time"), {"source": "cds", "cells": chosen,
                                                         "transfers": transfers}


def _compute(question, arrays):
    query = question["query"]
    window = query["time"]
    question_id = question["id"]
    if question_id == "q1": return compute_q1(arrays["TMP"], window)
    if question_id == "q2": return compute_q2(arrays["TMP"], window)
    if question_id == "q3": return compute_q3(arrays["APCP"], window, query["windows"])
    if question_id == "q4": return compute_q4(arrays["TMP"], window, query["windows"])
    if question_id == "q5": return compute_q5(arrays["TMP"], window)
    if question_id == "q6": return compute_q6(arrays["UGRD"], arrays["VGRD"], window)
    if question_id == "q7": return compute_q7(arrays["TMP"], arrays["DPT"], window)
    if question_id == "q8": return compute_q8(arrays["TMP"], arrays["DPT"], window, query["windows"])
    if question_id == "q9": return compute_q9(arrays["TMP"], window)
    if question_id == "q10": return compute_q10(arrays["TMP"], arrays["UGRD"], arrays["VGRD"], window, query["windows"])
    raise ValueError(question_id)


def _variables(question_id):
    if question_id == "q3": return ["APCP"]
    if question_id == "q6": return ["UGRD", "VGRD"]
    if question_id in ("q7", "q8"): return ["TMP", "DPT"]
    if question_id == "q10": return ["TMP", "UGRD", "VGRD"]
    return ["TMP"]


def _agreement(arco, cds):
    left, right = xr.align(arco, cds, join="exact")
    if left.size == 0:
        raise ValueError("empty CDS-ARCO hourly overlap")
    return float(np.nanmax(np.abs(left.values - right.values)))


def query_from_runs(qid, fallback, runs):
    candidates = [r for r in runs if r.get("id") == qid and r.get("status") == "ok" and r.get("runQuery")]
    candidates.sort(key=lambda r: r.get("rung") != "native")
    if candidates:
        return {**fallback, **{key: value for key, value in candidates[0]["runQuery"].items()
                              if key in ("bbox", "geometry", "bboxSource")}}
    return fallback


def cells_from_runs(qid, runs):
    for run in reversed(runs):
        if run.get("id") != qid or run.get("rung") != "native" or run.get("status") != "ok":
            continue
        response = run.get("response") or {}
        lats, lons = response.get("lats"), response.get("lons")
        if lats and lons:
            return [[lat, lon] for lat in lats for lon in lons], "native-run"
    return None, "bbox-geometry"


def should_skip_record(qid, record, source):
    if record.get("status") != "ok":
        return False
    if source == "both":
        if qid in ("q1", "q2", "q3", "q7", "q8"):
            return "max_abs_hourly" in record.get("agreement", {})
        if qid == "q6":
            return "arco" in record.get("read", {}) and "cds" in record.get("read", {})
        return record.get("source") == "cds"
    return record.get("source") == source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--questions", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--only", nargs="*", default=[])
    parser.add_argument("--source", choices=("arco", "cds", "both"), default="both")
    parser.add_argument("--runs", type=Path, default=Path(__file__).resolve().parents[1] / "results/london-hydroinquire.jsonl")
    args = parser.parse_args()
    questions = json.loads(args.questions.read_text())["questions"]
    output = json.loads(args.out.read_text()) if args.out.exists() else {}
    runs = [json.loads(line) for line in args.runs.read_text().splitlines() if line.strip()] if args.runs.exists() else []
    for question in questions:
        qid = question["id"]
        if (args.only and qid not in args.only) or should_skip_record(qid, output.get(qid, {}), args.source):
            continue
        query = query_from_runs(qid, question["query"], runs)
        reported_cells, cell_selection = cells_from_runs(qid, runs)
        if qid in ("q4", "q5", "q9", "q10") and args.source == "arco":
            output[qid] = {"status": "refused", "reason": "long-window ARCO reference is prohibitively large; use CDS after agreement"}
        elif qid in ("q4", "q5", "q9", "q10") and not all(
                output.get(x, {}).get("agreement", {}).get("max_abs_hourly", float("inf")) <
                (1e-5 if x == "q3" else 0.01) for x in ("q1", "q2", "q3")):
            output[qid] = {"status": "blocked", "reason": "q1-q3 CDS/ARCO hourly agreement missing or above tolerance"}
        else:
            started = time.monotonic()
            sources = (["cds"] if qid in ("q4", "q5", "q9", "q10") else
                       ["arco", "cds"] if args.source == "both" else [args.source])
            arrays, metadata = {}, {}
            for source in sources:
                arrays[source] = {}
                metadata[source] = []
                for var in _variables(qid):
                    kwargs = {"box": query["bbox"], "geometry": query.get("geometry"),
                              "cells": reported_cells}
                    if source == "arco":
                        a, meta = arco_series(var, query["time"]["start"], query["time"]["end"], **kwargs)
                    else:
                        native_cells = reported_cells or (metadata["arco"][0]["cells"]
                                                          if metadata.get("arco") else None)
                        if qid == "q10":
                            a, meta = cds_winter_series(var, query["windows"], query["bbox"],
                                                        cells=native_cells, geometry=query.get("geometry"))
                        else:
                            a, meta = cds_series(var, query["time"]["start"], query["time"]["end"],
                                                 query["bbox"], cells=native_cells, geometry=query.get("geometry"))
                    arrays[source][var] = a
                    metadata[source].append(meta)
            reference_source = "cds" if qid in ("q4", "q5", "q9", "q10") or args.source == "cds" else "arco"
            computed = time.monotonic()
            answer = _compute(question, arrays[reference_source])
            result = {"status": "ok", "source": reference_source, "cell_selection": cell_selection,
                      "units": "mm" if qid == "q3" else
                      "m s-1" if qid == "q6" else "%" if qid == "q7" else "K", "answer": answer,
                      "read": metadata, "compute_s": time.monotonic() - computed,
                      "wall_s": time.monotonic() - started}
            if qid in ("q1", "q2", "q3", "q7", "q8") and args.source == "both":
                result["agreement"] = {"max_abs_hourly": max(_agreement(arrays["arco"][v], arrays["cds"][v])
                                                              for v in _variables(qid))}
            output[qid] = result
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(output, indent=2) + "\n")
        print(qid, output[qid]["status"])


if __name__ == "__main__":
    main()
