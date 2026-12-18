import sys; from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from harness import measure

import argparse


def helper_check_id(value):
    import re
    # q5..q7 (Table 3) or a Figure 8 query s-<archive>-<window> (scaling.json)
    if not re.match(r"^(q[5-7]|s-(gfs|hrrr)-(1d|1w|1m|3m|1y))$", value):
        raise argparse.ArgumentTypeError(f"unknown id {value}")
    return value


def helper_ref_path(qid):
    return measure.refs_dir() / f"{qid}-references.json"


def helper_idx_message(url, variable, level):
    import re
    import requests
    response = requests.get(url + ".idx", timeout=120)
    response.raise_for_status()
    lines = response.text.splitlines()
    matches = []
    for pos, line in enumerate(lines):
        fields = line.split(":")
        if len(fields) < 6 or fields[3] != variable or fields[4] != level:
            continue
        span = re.search(r"(\d+)-(\d+) hour acc", fields[5])
        width = int(span.group(2)) - int(span.group(1)) if span else -1
        matches.append((width, pos, int(fields[1])))
    if not matches:
        raise RuntimeError(f"no {variable}:{level} message in {url}.idx")
    longest = max(x[0] for x in matches)
    _, pos, start = next(x for x in matches if x[0] == longest)
    if pos + 1 < len(lines):
        end = int(lines[pos + 1].split(":", 2)[1]) - 1
    else:
        head = requests.head(url, timeout=120)
        head.raise_for_status()
        end = int(head.headers["Content-Length"]) - 1
    return start, end


def helper_scan_message(url, variable, level, ordinal):
    import requests
    from kerchunk.grib2 import scan_grib
    start, end = helper_idx_message(url, variable, level)
    response = requests.get(url, headers={"Range": f"bytes={start}-{end}"}, timeout=180)
    response.raise_for_status()
    if len(response.content) != end - start + 1:
        raise RuntimeError(f"range response length mismatch for {url}")
    temporary = measure.refs_dir() / f"scan-{ordinal}.grib2"
    temporary.write_bytes(response.content)
    try:
        scanned = scan_grib(str(temporary))
    finally:
        temporary.unlink(missing_ok=True)
    if len(scanned) != 1:
        raise RuntimeError(f"expected one scanned message from {url}, found {len(scanned)}")
    ref = scanned[0]
    ref["templates"]["u"] = url
    for key, value in ref["refs"].items():
        if isinstance(value, list) and len(value) == 3 and value[0] == "{{u}}":
            value[1] += start
    return ref


def helper_build_grib(r):
    import json
    from kerchunk.combine import MultiZarrToZarr, drop
    s = r["selection"]
    messages = [helper_scan_message(url, s["variable"], s["level"], i)
                for i, url in enumerate(s["files"])]
    combined = MultiZarrToZarr(messages, remote_protocol="https", remote_options={},
                               preprocess=drop(("valid_time", "step")), concat_dims=["time"],
                               identical_dims=["latitude", "longitude"]).translate()
    helper_ref_path(r["id"]).write_text(json.dumps(combined), encoding="utf-8")
    return {"reference_files": 1, "messages": len(messages)}


def helper_build_netcdf(r):
    import json
    from kerchunk.hdf import SingleHdf5ToZarr
    translator = SingleHdf5ToZarr(r["selection"]["store"], inline_threshold=500)
    try:
        refs = translator.translate()
    finally:
        translator.close()
    helper_ref_path(r["id"]).write_text(json.dumps(refs), encoding="utf-8")
    return {"reference_files": 1, "source_files": 1}


def helper_open_reference(r):
    import fsspec
    import xarray as xr
    from zarr.storage import FsspecStore
    fs = fsspec.filesystem("reference", fo=str(helper_ref_path(r["id"])),
                           remote_protocol="https", remote_options={"asynchronous": True},
                           asynchronous=True)
    store = FsspecStore(fs, read_only=True)
    return xr.open_dataset(store, engine="zarr", consolidated=False, zarr_format=2,
                           chunks={}, mask_and_scale=True)


def helper_data_array(ds):
    candidates = [v for v in ds.data_vars if v != "gribfile_projection" and ds[v].ndim >= 2]
    if len(candidates) != 1:
        raise RuntimeError(f"expected one virtual data field, found {candidates}")
    return ds[candidates[0]]


def helper_query_grib(r):
    import numpy as np
    import xarray as xr
    ds = helper_open_reference(r)
    try:
        data = helper_data_array(ds)
        ydim, xdim = data.dims[-2:]
        flat = np.asarray(r["selection"]["kept_grid_index_rowmajor"], dtype=np.int64)
        cells = data.isel({ydim: xr.DataArray(flat // r["selection"]["grid"]["nx"], dims="cell"),
                           xdim: xr.DataArray(flat % r["selection"]["grid"]["nx"], dims="cell")})
        return cells.mean(dim="cell", skipna=True).sum(dim="time", skipna=True).compute().values
    finally:
        ds.close()


def helper_query_netcdf(r):
    import numpy as np
    import xarray as xr
    s = r["selection"]
    axes = s["axis_order_in_store"]
    ds = helper_open_reference(r)
    try:
        data = ds[s["array"]].isel({
            axes["time"]: slice(s["time"]["first_index"], s["time"]["last_index"] + 1, s["time"]["step"]),
            axes["lat"]: slice(s["lat"]["first_index"], s["lat"]["last_index"] + 1),
            axes["lon"]: slice(s["lon"]["index_runs"][0]["i0"], s["lon"]["index_runs"][0]["i1"] + 1),
        })
        mask = np.zeros((len(s["lat"]["values"]), len(s["lon"]["values_signed"])), dtype=bool)
        kept = np.asarray(s["polygon_mask"]["kept_yx"], dtype=int)
        mask[kept[:, 0], kept[:, 1]] = True
        data = data.where(xr.DataArray(mask, dims=(axes["lat"], axes["lon"])))
        return data.mean(dim=(axes["time"], axes["lat"], axes["lon"]), skipna=True).compute().values
    finally:
        ds.close()


def query_q5(r):
    return helper_query_grib(r)


def query_q6(r):
    return helper_query_grib(r)


def query_q7(r):
    return helper_query_netcdf(r)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("id", type=helper_check_id)
    parser.add_argument("--phase", choices=("build", "query"), default="query")
    parser.add_argument("--out")
    args = parser.parse_args()
    phase = "reference_build" if args.phase == "build" else "query"
    with measure.Measure("kerchunk_virtual", args.id, phase=phase) as m:
        r = measure.load_resolved(args.id)
        if args.phase == "build":
            extra = helper_build_netcdf(r) if args.id == "q7" else helper_build_grib(r)
            answer = {"shape": [1], "units": None, "value": float(extra["reference_files"]), "values": None}
        else:
            values = globals().get(f"query_{args.id}", query_q5)(r)
            answer = measure.answer_from_array(values, r["units"]["target"], r["units"]["factor"])
            extra = None
    measure.emit(m, answer, extra)


if __name__ == "__main__":
    main()
