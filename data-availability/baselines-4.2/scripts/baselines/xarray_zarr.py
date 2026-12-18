import sys; from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from harness import measure

import argparse
import os


def helper_check_id(value):
    import re
    # q1..q4 (Table 3) or a Figure 8 query s-<archive>-<window> (scaling.json)
    if not re.match(r"^(q[1-4]|s-(aorc|era5)-(1d|1w|1m|3m|1y))$", value):
        raise argparse.ArgumentTypeError(f"unknown id {value}")
    return value


def helper_store_location(url):
    from urllib.parse import urlsplit
    u = urlsplit(url)
    host, path = u.hostname or "", u.path.lstrip("/")
    if host.endswith(".amazonaws.com"):
        if host.startswith(("s3.", "s3-")):
            return "s3", path  # path-style: s3.<region>.amazonaws.com/<bucket>/<key>
        bucket = host.split(".s3", 1)[0]  # virtual-hosted: <bucket>.s3[.<region>].amazonaws.com/<key>
        return "s3", f"{bucket}/{path}"
    if host in ("storage.googleapis.com", "storage.cloud.google.com"):
        return "gs", path  # <bucket>/<object path>
    if host.endswith(".storage.googleapis.com"):
        return "gs", f"{host[: -len('.storage.googleapis.com')]}/{path}"
    raise ValueError(f"unrecognised store URL {url}")


def helper_open(r):
    import xarray as xr
    s = r["selection"]
    scheme, path = helper_store_location(s["store"])
    if r["family"] == "aorc":
        import s3fs
        chunks = dict(zip(s["dims"], s["chunks"]))
        store = s3fs.S3FileSystem(anon=True).get_mapper(path)
        return xr.open_zarr(store, chunks=chunks, consolidated=True, mask_and_scale=True)
    # ARCO-ERA5 README open: https://github.com/google-research/arco-era5
    return xr.open_zarr(f"gs://{path}", chunks=None, storage_options=dict(token="anon"))


def helper_subset(r, ds):
    import numpy as np
    import xarray as xr
    s = r["selection"]
    axes = s["axis_order_in_store"]
    indexers = {
        axes["time"]: slice(s["time"]["first_index"], s["time"]["last_index"] + 1, s["time"]["step"]),
        axes["lat"]: slice(s["lat"]["first_index"], s["lat"]["last_index"] + 1),
    }
    lon_parts = [ds[s["array"]].isel({**indexers, axes["lon"]: slice(run["i0"], run["i1"] + 1)})
                 for run in s["lon"]["index_runs"]]
    data = lon_parts[0] if len(lon_parts) == 1 else xr.concat(lon_parts, dim=axes["lon"])
    mask_spec = s["polygon_mask"]
    if mask_spec["applied"]:
        mask = np.zeros((len(s["lat"]["values"]), len(s["lon"]["values_signed"])), dtype=bool)
        kept = np.asarray(mask_spec["kept_yx"], dtype=int)
        mask[kept[:, 0], kept[:, 1]] = True
        data = data.where(xr.DataArray(mask, dims=(axes["lat"], axes["lon"])))
    return data


def helper_reduce(r, data):
    s = r["selection"]
    axes = s["axis_order_in_store"]
    spatial = (axes["lat"], axes["lon"])
    op = r["aggregation"]["op"]
    if r["aggregation"]["per_cell_map"]:
        result = getattr(data, op)(dim=axes["time"], skipna=True, min_count=1)
    elif op == "sum":
        result = data.mean(dim=spatial, skipna=True).sum(dim=axes["time"], skipna=True)
    else:
        result = getattr(data, op)(dim=(axes["time"], *spatial), skipna=True)
    return result.load().values


def query_q1(r):
    ds = helper_open(r)
    try:
        return helper_reduce(r, helper_subset(r, ds))
    finally:
        ds.close()


def query_q2(r):
    ds = helper_open(r)
    try:
        return helper_reduce(r, helper_subset(r, ds))
    finally:
        ds.close()


def query_q3(r):
    ds = helper_open(r)
    try:
        return helper_reduce(r, helper_subset(r, ds))
    finally:
        ds.close()


def query_q4(r):
    ds = helper_open(r)
    try:
        return helper_reduce(r, helper_subset(r, ds))
    finally:
        ds.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("id", type=helper_check_id)
    parser.add_argument("--phase", choices=("query",), default="query")
    parser.add_argument("--out")
    args = parser.parse_args()
    with measure.Measure("xarray_zarr", args.id, phase="query") as m:
        r = measure.load_resolved(args.id)
        values = globals().get(f"query_{args.id}", query_q1)(r)
        answer = measure.answer_from_array(values, r["units"]["target"], r["units"]["factor"])
    measure.emit(m, answer)
    sys.stdout.flush()
    os._exit(0)  # zarr/gcsfs event-loop cleanup hangs at interpreter exit on Windows (after the result is emitted)


if __name__ == "__main__":
    main()
