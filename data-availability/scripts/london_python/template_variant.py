#!/usr/bin/env python3
"""Recompute completed cold downloads with the C3S notebook's area order."""
import json
from pathlib import Path
import statistics

import numpy as np
import xarray as xr

ROOT = Path(__file__).resolve().parents[2]


def weighted_series(data):
    weights = np.cos(np.deg2rad(data.latitude))
    return data.weighted(weights).mean(["latitude", "longitude"])


def open_variable(files, name):
    frames = []
    for file in files:
        if Path(file).name.startswith(name + "-"):
            with xr.open_dataset(file) as dataset:
                data = dataset[name]
                if "valid_time" in data.dims and "time" not in data.dims:
                    data = data.rename({"valid_time": "time"})
                lon = (data.longitude + 180) % 360 - 180
                data = data.sel(latitude=data.latitude[(data.latitude >= 51.212) & (data.latitude <= 51.812)],
                                longitude=data.longitude[(lon >= -0.76) & (lon <= 0.814)])
                if data.sizes["latitude"] * data.sizes["longitude"] != 21:
                    raise ValueError(f"expected 21 London cells in {file}")
                frames.append(data.load())
    if not frames:
        raise ValueError(f"no {name} files")
    return xr.concat(frames, dim="time").sortby("time")


def template_answer(qid, files):
    if qid == "q6":
        u = open_variable(files, "u10")
        v = open_variable(files, "v10")
        if u.shape != v.shape or not np.array_equal(u.time.values, v.time.values):
            raise ValueError("wind components do not align")
        return float(weighted_series(np.sqrt(u * u + v * v)).mean())
    name = "tp" if qid == "q3" else "t2m"
    data = open_variable(files, name)
    area = weighted_series(data)
    if qid == "q1":
        return float(area.mean())
    if qid == "q2":
        return float(area.max())
    if qid == "q3":
        return {f"{['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][month - 1]} 2021":
                float(area.sel(time=f"2021-{month:02d}").sum() * 1000)
                for month in range(1, 13)}
    if qid == "q4":
        series = {year: float(area.sel(time=str(year)).mean()) for year in range(2000, 2021)}
        years = np.array(list(series), dtype=float)
        return {"series": series,
                "slope_per_year": float(np.polyfit(years - years.mean(), list(series.values()), 1)[0])}
    daily = area.resample(time="1D").max(skipna=True)
    keys = daily.time.dt.month.values * 100 + daily.time.dt.day.values
    values = np.asarray(daily.values, dtype=float)
    return {int(key): float(np.percentile(values[(keys == key) & np.isfinite(values)], 95))
            for key in sorted(set(int(k) for k in keys))
            if np.isfinite(values[keys == key]).any()}


def difference(qid, template, script):
    if qid in ("q1", "q2", "q6"):
        return {"signed_error": template - script["answer"]}
    left = template["series"] if qid == "q4" else template
    right = script["series"]
    keys = set(map(str, left)) & set(map(str, right))
    if not keys or keys != set(map(str, right)):
        raise ValueError(f"series keys do not match for {qid}")
    errors = [dict((str(k), v) for k, v in left.items())[key] - right[key] for key in sorted(keys)]
    result = {"bias": statistics.fmean(errors), "mae": statistics.fmean(map(abs, errors)),
              "max_abs_diff": max(map(abs, errors))}
    if qid == "q4":
        result["slope_diff_per_year"] = template["slope_per_year"] - script["slope_per_year"]
    return result


def main():
    source = ROOT / "results/london-python.jsonl"
    out = ROOT / "results/london-template.json"
    completed = {}
    for line in source.read_text().splitlines():
        if line.strip():
            record = json.loads(line)
            if record.get("ok"):
                completed[record["id"]] = record
    results = {}
    for qid in sorted(completed):
        script = completed[qid]["output"]
        answer = template_answer(qid, script["files"])
        results[qid] = {"answer": answer, "difference": difference(qid, answer, script),
                        "units": script["units"]}
    out.write_text(json.dumps(results, indent=2) + "\n")
    print(f"wrote {len(results)} template results to {out}")


if __name__ == "__main__":
    main()
