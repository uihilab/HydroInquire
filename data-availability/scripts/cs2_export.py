"""Export the per-day values behind the storm-study figures (11–14) from HydroInquire's cache.

    python3 -I scripts/cs2_export.py <paper-dir> <hydroinquire-cache-dir>

Writes results/cs2-cities/daily.json: for each city, the daily
maximum over the 50 x 50 km square of HRRR gust and of AORC rain (the values
the storm rule tests), the dates of NOAA reports, and the cell centres of both
grids. Only grids with all 1,377 days (May-Sep 2015-2023) are used; where a
city has two such grids for one measure, the newest file wins.
"""
import json, sys
from pathlib import Path
import numpy as np

ROOT, CACHE = Path(sys.argv[1]), Path(sys.argv[2])
RES = ROOT / "results" / "cs2-cities"
cities = json.loads((RES / "cities.json").read_text())

grids = []
for meta_path in (CACHE / "events").glob("*.cells.json"):
    m = json.loads(meta_path.read_text())
    if len(m["days"]) != 1377:
        continue
    lats, lons = np.asarray(m["lats"], float), np.asarray(m["lons"], float)
    lons = np.where(lons > 180, lons - 360, lons)
    grids.append({"path": meta_path, "meta": m, "lat": float(np.nanmean(lats)),
                  "lon": float(np.nanmean(lons)), "mtime": meta_path.stat().st_mtime})

def centre(bbox):
    return (bbox[1] + bbox[3]) / 2, (bbox[0] + bbox[2]) / 2

out = []
for c in cities:
    lat, lon = centre(c["bbox"])
    near = [g for g in grids if abs(g["lat"] - lat) < 0.2 and abs(g["lon"] - lon) < 0.2]
    found = {}
    for g in sorted(near, key=lambda g: g["mtime"]):
        m = g["meta"]
        v = np.fromfile(g["path"].with_name(g["path"].name.replace(".cells.json", ".cells.f32")),
                        dtype="<f4").reshape(len(m["days"]), m["cells"])
        if m.get("mask"):
            v = np.where(np.asarray(m["mask"], bool)[None, :], v, np.nan)
        kind = "gust" if m["cells"] < 1000 else "rain"   # HRRR 3 km vs AORC 1 km in a 50 km square
        lats, lons = np.asarray(m["lats"], float), np.asarray(m["lons"], float)
        lons = np.where(lons > 180, lons - 360, lons)
        if len(lats) != m["cells"]:  # per-axis grid: expand to one centre per cell
            lons, lats = np.meshgrid(lons, lats); lats, lons = lats.ravel(), lons.ravel()
        with np.errstate(all="ignore"):
            daymax = np.nanmax(v, axis=1)
        found[kind] = {"days": [str(np.datetime64(int(d), "ms"))[:10] for d in m["days"]],
                       "max": [None if not np.isfinite(x) else round(float(x), 2) for x in daymax],
                       "cells": int(m["cells"]),
                       # days at or above the storm rule's threshold, per cell (mask/NaN -> null)
                       "daysAbove": [None if not np.isfinite(col).any() else int((col >= (15 if kind == "gust" else 20)).sum())
                                     for col in v.T],
                       "centres": [[round(float(a), 4), round(float(b), 4)] for a, b in zip(lons, lats)]}
    api = json.loads((RES / "runs" / f'{c["city"].lower().replace(" ", "-")}-api.json').read_text())
    reports = []
    for x in api:
        if "/api/steps/reports" in x["url"]:
            body = json.loads(x["body"].strip().split("\n")[-1])
            reports = sorted({r["date"] for r in body["result"]["reports"]})
    out.append({"city": c["city"], "bbox": c["bbox"], "reportDates": reports, **found})
    print(c["city"], {k: found[k]["cells"] for k in found}, "report days", len(reports))

(RES / "daily.json").write_text(json.dumps(out))
print("wrote", RES / "daily.json")
