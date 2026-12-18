"""Offline checks: changing each reduction's spatial or temporal order must fail."""
import contextlib
import os
import io
import json
import tempfile
import unittest
import importlib.util
import sys
import subprocess
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pandas as pd
import xarray as xr

spec = importlib.util.spec_from_file_location("london_reference", Path(__file__).with_name("london_reference.py"))
london_reference = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = london_reference
spec.loader.exec_module(london_reference)
from london_reference import compute_q1, compute_q2, compute_q3, compute_q4, compute_q5, compute_q6
from london_reference import select_cells, cells_for_bbox, request_key, query_from_runs, should_skip_record


class DerivedParityTests(unittest.TestCase):
    def test_q10_reference_requests_only_winter_windows(self):
        requests = []
        class LocalResult:
            def __init__(self, request): self.request = request
            def download(self, target):
                year = self.request['year'][0]
                xr.DataArray(np.array([[[270., 271.], [272., 273.]]]),
                             coords={'time': pd.to_datetime([f'{year}-12-01']),
                                     'latitude': [51.25,51.5], 'longitude': [0.,0.25]},
                             dims=('time','latitude','longitude'), name='t2m').to_dataset().to_netcdf(target)
        class LocalClient:
            def retrieve(self, dataset, request):
                requests.append(request)
                return LocalResult(request)
        windows = [{'label': f'{y}–{str(y+1)[-2:]}', 'start': f'{y}-12-01',
                    'end': f'{y+1}-02-28'} for y in (2010, 2011)]
        with tempfile.TemporaryDirectory() as directory, patch.dict(sys.modules, {'cdsapi': SimpleNamespace(Client=LocalClient)}):
            got, meta = london_reference.cds_winter_series('TMP', windows, [-0.76,51.212,0.814,51.812],
                                                             cells=[[51.25,0.],[51.5,0.25]], cache=directory)
            self.assertGreater(got.size, 0)
            self.assertEqual(len(meta['transfers']), 2)
        self.assertEqual([r['year'] for r in requests], [['2010','2011'],['2011','2012']])
        self.assertTrue(all(r['month'] == ['12','01','02'] for r in requests))
    def test_derived_formulas_match_hydroinquire_javascript(self):
        source = Path(os.environ.get('HYDROINQUIRE_REPO', Path(__file__).resolve().parents[2])) / 'lib' / 'derived.mjs'
        cases = {'rh': [[290, 290], [300, 310], [290, 250]],
                 'hi': [[295, 50], [310, 40], [308, 5], [303, 95]],
                 'wc': [[285, 8], [275, 0], [260, 5], [282, 6]]}
        js = """import {DERIVED, heatIndexK, windChillK, saturationVapourPressure} from %s;
const cases = %s;
const rh = cases.rh.map(([t,d]) => {const out = new Float64Array(1);
  DERIVED.RH.recipes[0].compute(out, [Float64Array.of(t),Float64Array.of(d)]); return out[0]});
const negative = new Float64Array(1);
DERIVED.RH.recipes[1].compute(negative, [Float64Array.of(290),Float64Array.of(-0.001),Float64Array.of(100000)]);
console.log(JSON.stringify({rh,svp:[260,290,310].map(saturationVapourPressure),negative:negative[0],
  hi:cases.hi.map(([t,r])=>heatIndexK(t,r)),
  wc:cases.wc.map(([t,s])=>windChillK(t,s))}));""" % (json.dumps(source.as_uri()), json.dumps(cases))
        expected = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', js], text=True))
        actual = {'rh': [float(london_reference.relative_humidity(t, london_reference.saturation_vapour_pressure(d)))
                         for t,d in cases['rh']],
                  'svp': [float(london_reference.saturation_vapour_pressure(t)) for t in (260,290,310)],
                  'hi': [float(london_reference.heat_index_k(t,r)) for t,r in cases['hi']],
                  'wc': [float(london_reference.wind_chill_k(t,s)) for t,s in cases['wc']]}
        self.assertIsNone(expected['negative'])
        self.assertTrue(np.isnan(london_reference.relative_humidity(290, -0.001 * 100000 /
                                                                  (0.622 + 0.378 * -0.001))))
        for kind in ('rh', 'svp', 'hi', 'wc'):
            self.assertGreater(len(actual[kind]), 0)
            for got, want in zip(actual[kind], expected[kind]):
                self.assertLess(abs(got-want), 1e-9)

    def test_new_reductions_use_nonempty_periods(self):
        times = pd.to_datetime(['2022-07-16T00', '2022-07-16T12', '2022-07-17T00'])
        t = array(times, [[300, 301], [305, 306], [302, 303]])
        d = array(times, [[295, 296], [300, 301], [297, 298]])
        whole = {'start':'2022-07-16','end':'2022-07-17'}
        parts = [{'start':f'2022-07-{day}', 'end':f'2022-07-{day}'} for day in (16,17)]
        for part in parts:
            self.assertGreater(t.sel(time=slice(part['start'],part['end'])).size, 0)
        self.assertGreater(t.sel(time=slice(whole['start'],whole['end'])).size, 0)
        self.assertGreater(london_reference.compute_q7(t,d,whole), 0)
        peak = london_reference.compute_q8(t,d,whole,parts)
        self.assertEqual(len(peak), 2)
        self.assertGreater(peak['2022-07-16'], peak['2022-07-17'])
        month_times = pd.to_datetime([f'2020-{m:02d}-{day:02d}' for m in range(1,13)
                                      for day in (1, 2)])
        monthly = array(month_times, [[280 + (i % 2) * 12, 282 + (i % 2) * 12]
                                      for i in range(24)])
        for m in range(1,13):
            self.assertGreater(monthly.sel(time=monthly.time.dt.month == m).size, 0)
        std = london_reference.compute_q9(monthly, {'start':'2020-01-01','end':'2020-12-31'})
        self.assertEqual(len(std), 12)
        self.assertAlmostEqual(std[1], 6)
        winter_times = pd.to_datetime(['2019-12-01','2020-02-29'])
        wt = array(winter_times, [[270,271],[260,261]])
        u = array(winter_times, [[5,5],[6,6]])
        v = array(winter_times, [[0,0],[0,0]])
        part = {'label':'2019–20','start':'2019-12-01','end':'2020-02-29'}
        self.assertGreater(wt.sel(time=slice(part['start'],part['end'])).size, 0)
        self.assertLess(london_reference.compute_q10(wt,u,v,part,[part])['2019–20'], 260)


QUESTIONS = {
    "q1": {"query": {"time": {"start": "2019-07-01", "end": "2019-07-31"}}},
    "q2": {"query": {"time": {"start": "2019-07-01", "end": "2019-07-31"}}},
    "q3": {"query": {"time": {"start": "2021-01-01", "end": "2021-02-28"},
                     "windows": [{"label": "Jan 2021", "start": "2021-01-01", "end": "2021-01-31"},
                                 {"label": "Feb 2021", "start": "2021-02-01", "end": "2021-02-28"}]}},
    "q4": {"query": {"time": {"start": "2018-01-01", "end": "2020-12-31"},
                     "windows": [{"label": str(y), "start": f"{y}-01-01", "end": f"{y}-12-31"}
                                 for y in range(2018, 2021)]}},
    "q5": {"query": {"time": {"start": "2019-01-01", "end": "2020-12-31"}}},
    "q6": {"query": {"time": {"start": "2020-12-01", "end": "2021-02-28"}}},
}


def array(times, values):
    return xr.DataArray(np.asarray(values, dtype=float), dims=("time", "cell"),
                        coords={"time": times, "cell": range(np.shape(values)[1])})


def window_slice(window):
    return slice(window["start"], window["end"])


class LondonComputeTests(unittest.TestCase):
    def test_q1_pools_hours_and_cells(self):
        t = pd.date_range("2019-07-01", periods=2, freq="h")
        a = array(t, [[280, 282], [284, 286]])
        self.assertGreater(a.sel(time=window_slice(QUESTIONS["q1"]["query"]["time"])).size, 0)
        self.assertEqual(compute_q1(a, QUESTIONS["q1"]["query"]["time"]), 283)

    def test_q2_takes_peak_over_cells_and_hours(self):
        t = pd.date_range("2019-07-01", periods=24, freq="h")
        vals = np.column_stack((280 + np.sin(np.arange(24)), np.full(24, 279.0)))
        vals[19, 1] = 313.15
        a = array(t, vals)
        self.assertGreater(a.sel(time=window_slice(QUESTIONS["q2"]["query"]["time"])).size, 0)
        self.assertAlmostEqual(compute_q2(a, QUESTIONS["q2"]["query"]["time"]), 313.15)

    def test_q3_sums_area_average_depth_in_mm_for_named_windows(self):
        t = pd.to_datetime(["2021-01-01 00:00", "2021-01-01 01:00",
                            "2021-01-01 02:00", "2021-02-01 00:00"])
        a = array(t, [[0.001, 0.001], [0.001, 0.001],
                      [0.001, 0.001], [0.002, 0.002]])
        query = QUESTIONS["q3"]["query"]
        self.assertGreater(a.sel(time=window_slice(query["time"])).size, 0)
        self.assertEqual(compute_q3(a, query["time"], query["windows"]),
                         {"Jan 2021": 3.0, "Feb 2021": 2.0})

    def test_q4_annual_means_and_ols_slope(self):
        t = pd.to_datetime([f"{y}-07-01" for y in range(2018, 2021)])
        a = array(t, [[280 + 0.2 * (y - 2018), 282 + 0.2 * (y - 2018)] for y in range(2018, 2021)])
        query = QUESTIONS["q4"]["query"]
        self.assertGreater(a.sel(time=window_slice(query["time"])).size, 0)
        out = compute_q4(a, query["time"], query["windows"])
        self.assertEqual(len(out["series"]), 3)
        self.assertAlmostEqual(out["series"]["2018"], 281)
        self.assertAlmostEqual(out["slope_per_year"], 0.2)

    def test_q5_daily_max_before_calendar_percentile_and_wrap(self):
        t = pd.date_range("2019-01-01", "2021-01-01", freq="h", inclusive="left")
        vals = np.zeros((len(t), 2))
        vals[t.year == 2020, :] = 20
        vals[:, 1] += 1
        a = array(t, vals)
        self.assertGreater(a.sel(time=window_slice(QUESTIONS["q5"]["query"]["time"])).size, 0)
        out = compute_q5(a, QUESTIONS["q5"]["query"]["time"])
        self.assertEqual(len(out["threshold"]), 366)
        self.assertAlmostEqual(out["threshold"][101], 20)
        self.assertAlmostEqual(out["threshold"][229], 21)
        self.assertAlmostEqual(out["smooth31"][101], 20)

    def test_q6_magnitude_precedes_mean(self):
        t = pd.date_range("2020-12-01", periods=2, freq="h")
        u = array(t, [[3, -3], [3, -3]])
        v = array(t, [[4, -4], [4, -4]])
        self.assertGreater(u.sel(time=window_slice(QUESTIONS["q6"]["query"]["time"])).size, 0)
        self.assertEqual(compute_q6(u, v, QUESTIONS["q6"]["query"]["time"]), 5)

    def test_reader_selects_only_named_native_centres(self):
        a = xr.DataArray(np.arange(8).reshape(2, 2, 2), dims=("time", "latitude", "longitude"),
                         coords={"time": pd.date_range("2019-07-01", periods=2, freq="h"),
                                 "latitude": [51.5, 51.25], "longitude": [-0.25, 0]})
        self.assertGreater(a.size, 0)
        out = select_cells(a, [[51.25, 0]])
        self.assertEqual(out.shape, (2, 1))
        self.assertEqual(out.values[:, 0].tolist(), [3, 7])

    def test_reader_matches_longitude_across_zero_to_360_and_signed_grids(self):
        a = xr.DataArray(np.array([[[7, 9]]]), dims=("time", "latitude", "longitude"),
                         coords={"time": pd.to_datetime(["2019-07-01"]),
                                 "latitude": [51.5], "longitude": [-0.25, 0]})
        self.assertGreater(a.size, 0)
        self.assertEqual(select_cells(a, [[51.5, 359.75]]).item(), 7)

    def test_cds_cache_key_changes_with_request(self):
        one = {"year": "2022", "variable": "2m_temperature"}
        two = {"year": "2023", "variable": "2m_temperature"}
        self.assertNotEqual(request_key(one), request_key(two))
        self.assertEqual(request_key(one), request_key(dict(reversed(list(one.items())))))

    def test_reference_uses_actual_run_bbox_when_available(self):
        fallback = {"bbox": [0, 0, 1, 1]}
        runs = [{"id": "q1", "rung": "native", "status": "ok",
                 "runQuery": {"bbox": [-0.5, 51, 0.5, 52]}}]
        self.assertEqual(query_from_runs("q1", fallback, runs)["bbox"], [-0.5, 51, 0.5, 52])

    def test_native_run_cells_take_precedence_and_keep_cartesian_product(self):
        runs = [{"id": "q1", "rung": "native", "status": "ok",
                 "response": {"lats": [51.5, 51.25], "lons": [-0.25, 0]}}]
        cells, path = london_reference.cells_from_runs("q1", runs)
        self.assertEqual(path, "native-run")
        self.assertEqual(cells, [[51.5, -0.25], [51.5, 0],
                                 [51.25, -0.25], [51.25, 0]])
        a = xr.DataArray(np.arange(4).reshape(1, 2, 2), dims=("time", "latitude", "longitude"),
                         coords={"time": pd.to_datetime(["2019-07-01"]),
                                 "latitude": [51.5, 51.25], "longitude": [359.75, 0]})
        self.assertEqual(select_cells(a, cells).values.tolist(), [[0, 1, 2, 3]])

    def test_native_run_without_reported_cells_uses_geometry_fallback(self):
        runs = [{"id": "q5", "rung": "native", "status": "ok", "response": {"climatology": {}}},
                {"id": "q5", "rung": "6h", "status": "ok",
                 "response": {"lats": [51.5], "lons": [0]}}]
        self.assertEqual(london_reference.cells_from_runs("q5", runs), (None, "bbox-geometry"))

    def test_cli_records_cell_path_for_native_and_fallback(self):
        grid = xr.DataArray(np.array([[[280, 282], [284, 286]]]),
                            dims=("time", "latitude", "longitude"),
                            coords={"time": pd.to_datetime(["2019-07-01"]),
                                    "latitude": [51.5, 51.25], "longitude": [359.75, 0]})

        def offline_reader(var, start, end, cells=None, box=None, geometry=None):
            chosen = cells or cells_for_bbox(grid, box, geometry)
            return select_cells(grid, chosen), {"source": "arco", "cells": chosen}

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            questions = root / "questions.json"
            runs = root / "runs.jsonl"
            out = root / "reference.json"
            question_rows = [{"id": qid, "query": {**QUESTIONS[qid]["query"],
                                                       "bbox": [-0.25, 51.25, 0, 51.5]}}
                             for qid in ("q1", "q2")]
            questions.write_text(json.dumps({"questions": question_rows}))
            runs.write_text(json.dumps({"id": "q1", "rung": "native", "status": "ok",
                                        "response": {"lats": [51.5], "lons": [-0.25]}}) + "\n")
            argv = ["london_reference.py", "--questions", str(questions), "--runs", str(runs),
                    "--out", str(out), "--source", "arco"]
            with patch.object(london_reference, "arco_series", offline_reader), \
                 patch.object(sys, "argv", argv), contextlib.redirect_stdout(io.StringIO()):
                london_reference.main()
            result = json.loads(out.read_text())
        self.assertEqual(result["q1"]["answer"], 280)
        self.assertEqual(result["q1"]["cell_selection"], "native-run")
        self.assertEqual(result["q2"]["answer"], 286)
        self.assertEqual(result["q2"]["cell_selection"], "bbox-geometry")

    def test_both_mode_revisits_arco_only_record_for_agreement(self):
        arco_only = {"status": "ok", "source": "arco", "answer": 280}
        self.assertFalse(should_skip_record("q1", arco_only, "both"))
        self.assertTrue(should_skip_record("q1", {**arco_only, "agreement": {"max_abs_hourly": 0}}, "both"))


if __name__ == "__main__":
    unittest.main()
