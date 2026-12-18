"""scaling_lib.py - shared by run_scaling.py and summarize_scaling.py.

The size and time arithmetic for Figure 8:

  units   what a tool reads: Zarr chunks (counted from the resolved selection for xarray; HydroInquire's own
          chunk count for HydroInquire), GRIB messages (one per cycle file) for Herbie and Kerchunk.
  bytes   expected = units x (bytes per unit measured in the same tool's shorter windows of the same
          archive); HydroInquire's own figure is its cost card (estimate.bytes_compressed).
  time    least-squares line through the same tool's measured windows of the same archive, in days
          (one measured window: proportional through the origin). Never below the longest measured
          time.
"""
from __future__ import annotations

import json
import statistics
from pathlib import Path

HERE = Path(__file__).resolve().parent

WINDOWS = ["1d", "1w", "1m", "3m", "1y"]
WINDOW_LABEL = {"1d": "1 day", "1w": "1 week", "1m": "1 month", "3m": "3 months", "1y": "1 year"}
ARCHES = ["aorc", "era5", "gfs", "hrrr"]
ARCH_TITLE = {"aorc": "AORC (Zarr): New Orleans rain total", "era5": "ERA5 (Zarr): Paris max temperature",
              "gfs": "GFS (GRIB2): Nairobi rain total", "hrrr": "HRRR (GRIB2): Iowa rain total"}
MSG_PER_DAY = {"gfs": 4, "hrrr": 24}
TOOLS = ["hydroinquire", "xarray_zarr", "herbie_grib2", "kerchunk_virtual"]
SMALL_DAYS = 31          # windows of this many days or fewer get 3 runs; longer windows get 1


def load_spec() -> dict:
    """id -> scaling.json cell."""
    doc = json.loads((HERE / "scaling.json").read_text(encoding="utf-8"))
    return {q["id"]: q for q in doc["queries"]}


def cell_id(arch: str, window: str) -> str:
    return f"s-{arch}-{window}"


def runs_for(days: int, small: int = 3) -> int:
    return small if days <= SMALL_DAYS else 1


def load_resolved(raw_dir: Path, cid: str) -> dict | None:
    f = Path(raw_dir) / f"resolved-{cid}.json"
    return json.loads(f.read_text(encoding="utf-8")) if f.exists() else None


def load_refused(raw_dir: Path, cid: str) -> dict | None:
    f = Path(raw_dir) / f"refused-{cid}.json"
    return json.loads(f.read_text(encoding="utf-8")) if f.exists() else None


def count_chunks(resolved: dict) -> int:
    """Zarr chunks the selection touches (time step 1; lon summed over its index runs)."""
    s = resolved["selection"]
    ch = dict(zip(s["dims"], s["chunks"]))
    ax = s["axis_order_in_store"]

    def span(i0, i1, c):
        return i1 // c - i0 // c + 1
    nt = span(s["time"]["first_index"], s["time"]["last_index"], ch[ax["time"]])
    ny = span(s["lat"]["first_index"], s["lat"]["last_index"], ch[ax["lat"]])
    nx = sum(span(r["i0"], r["i1"], ch[ax["lon"]]) for r in s["lon"]["index_runs"])
    return nt * ny * nx


def units_for(tool: str, arch: str, spec_cell: dict, resolved: dict | None) -> tuple[int | None, str]:
    """(units, how). HydroInquire's units come from its own plan (chunks), not from here."""
    if tool == "hydroinquire":
        return None, "HydroInquire cost card chunk count"
    if tool == "xarray_zarr":
        if resolved is None:
            return None, "no resolved selection"
        return count_chunks(resolved), "Zarr chunks touched, counted from the resolved selection"
    if resolved is not None and resolved.get("selection", {}).get("messages_total"):
        return int(resolved["selection"]["messages_total"]), "GRIB messages (one per cycle file), from the resolved selection"
    return (spec_cell["scaling"]["days"] * MSG_PER_DAY[arch],
            f"GRIB messages = {spec_cell['scaling']['days']} days x {MSG_PER_DAY[arch]} cycles per day "
            "(no resolved selection: HydroInquire's planner refused the window)")


def fit_line(points: list[tuple[float, float]]):
    """Least-squares line y = a + b x through (x, y). One point: proportional. Returns (a, b, n)."""
    pts = [(float(x), float(y)) for x, y in points if y is not None]
    if not pts:
        return None
    if len(pts) == 1:
        x, y = pts[0]
        return (0.0, y / x, 1)
    n = len(pts)
    mx = sum(p[0] for p in pts) / n
    my = sum(p[1] for p in pts) / n
    sxx = sum((p[0] - mx) ** 2 for p in pts)
    if sxx == 0:
        return (0.0, my / mx, n)
    b = sum((p[0] - mx) * (p[1] - my) for p in pts) / sxx
    a = my - b * mx
    return (a, b, n)


def predict_time(points, x) -> float | None:
    f = fit_line(points)
    if f is None:
        return None
    a, b, _ = f
    return max(a + b * x, max(y for _, y in points))


def median(v):
    v = [x for x in v if x is not None]
    return statistics.median(v) if v else None
