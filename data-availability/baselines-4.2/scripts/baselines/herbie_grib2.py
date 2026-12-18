import sys; from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from harness import measure

import argparse


def helper_check_id(value):
    import re
    # q5, q6 (Table 3) or a Figure 8 query s-<archive>-<window> (scaling.json)
    if not re.match(r"^(q[56]|s-(gfs|hrrr)-(1d|1w|1m|3m|1y))$", value):
        raise argparse.ArgumentTypeError(f"unknown id {value}")
    return value


def helper_model_args(r, url):
    import re
    # the cycle's own date and hour, read from the file URL (a multi-day window has many dates)
    day, stamp = re.search(r"(?:hrrr|gfs)\.(\d{8})/(?:conus|\d{2}/atmos)/(?:hrrr|gfs)\.t(\d{2})z", url).groups()
    date = f"{day[:4]}-{day[4:6]}-{day[6:]} {stamp}:00"
    if r["family"] == "hrrr":
        return dict(date=date, model="hrrr", product="sfc", fxx=1)
    return dict(date=date, model="gfs", product="pgrb2.0p25", fxx=6)


def helper_data_array(ds):
    candidates = [v for v in ds.data_vars if v != "gribfile_projection" and ds[v].ndim >= 2]
    if len(candidates) != 1:
        raise RuntimeError(f"expected one decoded GRIB field, found {candidates}")
    return ds[candidates[0]]


def helper_cell_mean(data, indices, nx):
    import numpy as np
    import xarray as xr
    ydim, xdim = data.dims[-2:]
    flat = np.asarray(indices, dtype=np.int64)
    cells = data.isel({ydim: xr.DataArray(flat // nx, dims="cell"),
                       xdim: xr.DataArray(flat % nx, dims="cell")})
    return float(cells.mean(dim="cell", skipna=True).compute().values)


def helper_query(r):
    import re
    from herbie import Herbie
    s = r["selection"]
    search = ":" + ":".join(re.escape(x) for x in
                              (s["variable"], s["level"], s["message_example"]["kind"])) + ":"
    total = 0.0
    for url in s["files"]:
        h = Herbie(**helper_model_args(r, url), priority=["aws"],
                   save_dir=measure.cache_dir("herbie"), verbose=False)
        if str(h.grib) != url:
            raise RuntimeError(f"Herbie resolved {h.grib}, expected {url}")
        ds = h.xarray(search=search, remove_grib=False, save_dir=measure.cache_dir("herbie"))
        try:
            total += helper_cell_mean(helper_data_array(ds), s["kept_grid_index_rowmajor"], s["grid"]["nx"])
        finally:
            ds.close()
    return total


def query_q5(r):
    return helper_query(r)


def query_q6(r):
    return helper_query(r)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("id", type=helper_check_id)
    parser.add_argument("--phase", choices=("query",), default="query")
    parser.add_argument("--out")
    args = parser.parse_args()
    with measure.Measure("herbie_grib2", args.id, phase="query") as m:
        r = measure.load_resolved(args.id)
        values = globals().get(f"query_{args.id}", query_q5)(r)
        answer = measure.answer_from_array(values, r["units"]["target"], r["units"]["factor"])
    measure.emit(m, answer)


if __name__ == "__main__":
    main()
