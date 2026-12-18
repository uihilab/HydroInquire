"""Offline checks for the London Python scripts and their runners."""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
import xarray as xr

HERE = Path(__file__).resolve().parent
QUESTIONS = {q["id"]: q for q in json.loads((HERE / "london-questions.json").read_text())["questions"]}


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


reference = load(HERE / "london_reference.py", "london_reference")


def sample(times, base=280.0):
    latitude = np.array([51.25, 51.5, 51.75])
    longitude = np.arange(-0.75, 0.76, 0.25)
    hours = np.arange(len(times))[:, None, None]
    values = base + hours * 0.03 + np.arange(3)[None, :, None] * 2 + np.arange(7)[None, None, :] * 0.1
    return xr.DataArray(values, coords={"time": np.array(times, dtype="datetime64[h]"),
                                         "latitude": latitude, "longitude": longitude},
                        dims=("time", "latitude", "longitude"))


def cell_view(data):
    return data.stack(cell=("latitude", "longitude")).transpose("time", "cell")


def close(actual, expected):
    if isinstance(expected, dict):
        assert set(actual) == set(expected), (set(actual), set(expected))
        for key in expected:
            close(actual[key], expected[key])
    else:
        assert abs(actual - expected) <= 1e-9, (actual, expected)


class LondonPythonTests(unittest.TestCase):
    def test_answers_match_reference(self):
        for qid, question in QUESTIONS.items():
            if qid not in {f'q{i}' for i in range(1, 7)}:
                continue
            with self.subTest(qid=qid):
                module = load(HERE / "london_python" / f"{qid}.py", qid)
                window = question["query"]["time"]
                if qid in ("q1", "q2"):
                    data = sample(["2019-07-01T00", "2019-07-31T23"])
                    expected = getattr(reference, f"compute_{qid}")(cell_view(data), window)
                    actual = module.answer(data)
                elif qid == "q3":
                    data = sample([f"2021-{month:02d}-15T12" for month in range(1, 13)], 0.001)
                    expected = reference.compute_q3(cell_view(data), window, question["query"]["windows"])
                    actual = module.answer(data)
                elif qid == "q4":
                    data = sample([f"{year}-07-01T12" for year in range(2000, 2021)])
                    expected = reference.compute_q4(cell_view(data), window, question["query"]["windows"])
                    expected["series"] = {int(k): v for k, v in expected["series"].items()}
                    actual = module.answer(data)
                elif qid == "q5":
                    days = np.arange(np.datetime64("2010-01-01"), np.datetime64("2021-01-01"),
                                     np.timedelta64(1, "D")).astype("datetime64[h]")
                    data = sample(days)
                    expected = reference.compute_q5(cell_view(data), window)["threshold"]
                    actual = module.answer(data)
                    self.assertEqual(len(actual), 366)
                else:
                    u = sample(["2020-12-01T00", "2021-01-01T00", "2021-02-28T23"], 2)
                    v = sample(["2020-12-01T00", "2021-01-01T00", "2021-02-28T23"], 3)
                    expected = reference.compute_q6(cell_view(u), cell_view(v), window)
                    actual = module.answer(u, v)
                self.assertGreater(data.size if qid != "q6" else u.size, 0)
                close(actual, expected)

    def test_new_answers_match_reference_on_nonempty_selections(self):
        for qid in ('q7', 'q8', 'q9', 'q10'):
            module = load(HERE / 'london_python' / f'{qid}.py', qid)
            query = QUESTIONS[qid]['query']
            if qid == 'q7':
                times = ['2022-06-01T00', '2022-08-31T23']
                t, d = sample(times, 300), sample(times, 290)
                self.assertGreater(t.sel(time=slice(*query['time'].values())).size, 0)
                expected = reference.compute_q7(cell_view(t), cell_view(d), query['time'])
                actual = module.answer(t, d)
            elif qid == 'q8':
                times = [f'2022-07-{day:02d}T12' for day in range(16, 21)]
                t, d = sample(times, 305), sample(times, 295)
                for part in query['windows']:
                    self.assertGreater(t.sel(time=slice(part['start'], part['end'])).size, 0)
                expected = reference.compute_q8(cell_view(t), cell_view(d), query['time'], query['windows'])
                actual = module.answer(t, d)
            elif qid == 'q9':
                times = [f'2020-{m:02d}-{day:02d}T12' for m in range(1, 13) for day in (1, 2)]
                t = sample(times, 280)
                for m in range(1, 13):
                    self.assertGreater(t.sel(time=t.time.dt.month == m).size, 0)
                expected = reference.compute_q9(cell_view(t), query['time'])
                actual = module.answer(t)
            else:
                times = [f'{year}-{month:02d}-01T12' for year in range(2010, 2020) for month in (12,)] + \
                        [f'{year+1}-02-28T12' for year in range(2010, 2020)]
                times.sort()
                t, u, v = sample(times, 270), sample(times, 5), sample(times, 2)
                for part in query['windows']:
                    self.assertGreater(t.sel(time=slice(part['start'], part['end'])).size, 0)
                expected = reference.compute_q10(cell_view(t), cell_view(u), cell_view(v), query['time'], query['windows'])
                actual = module.answer(t, u, v)
            close(actual, expected)

    def test_london_cell_guard_and_valid_time(self):
        module = load(HERE / "london_python" / "q1.py", "q1_guard")
        data = sample(["2019-07-01T00"]).rename(time="valid_time")
        self.assertEqual(module.select_london(data).sizes["latitude"] *
                         module.select_london(data).sizes["longitude"], 21)
        with self.assertRaises(ValueError):
            module.select_london(data.isel(longitude=slice(0, 6)))

    def test_template_weighted_mean_has_known_gap(self):
        variant = load(HERE / "london_python" / "template_variant.py", "template_variant")
        data = sample(["2019-07-01T00"])
        data.values[0, :, :] = np.array([1., 2., 4.])[:, None]
        weights = np.cos(np.deg2rad(data.latitude.values))
        expected = np.dot(weights, [1., 2., 4.]) / weights.sum()
        self.assertAlmostEqual(variant.weighted_series(data).item(), expected)
        self.assertNotAlmostEqual(expected, float(data.mean()))

    def test_cold_run_directory_is_new_and_loc_counts_whole_script(self):
        harness = load(HERE / "london_python" / "run_cold.py", "run_cold")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first = harness.new_data_dir(root, "q1")
            second = harness.new_data_dir(root, "q1")
            self.assertNotEqual(first, second)
            self.assertEqual(list(first.iterdir()), [])
        source = (HERE / "london_python" / "q1.py").read_text()
        expected = sum(bool(line.strip()) and not line.lstrip().startswith("#")
                       for line in source.splitlines())
        self.assertEqual(harness.script_loc(HERE / "london_python" / "q1.py"), expected)

    def test_cold_resume_only_skips_successful_ids(self):
        harness = load(HERE / "london_python" / "run_cold.py", "run_cold_resume")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "runs.jsonl"
            path.write_text('{"id":"q1","ok":true}\n{"id":"q2","ok":false}\n')
            self.assertEqual(harness.completed_ids(path), {"q1"})

    def test_download_requests_only_needed_months_and_checks_cells(self):
        module = load(HERE / "london_python" / "q6.py", "q6_download")

        class LocalClient:
            def __init__(self):
                self.requests = []

            def retrieve(self, dataset, request, target):
                self.requests.append((dataset, request))
                year = request["year"][0]
                month = request["month"][0]
                fixture = sample([f"{year}-{month}-01T00"], 2).rename(time="valid_time")
                fixture.rename("u10").to_dataset().to_netcdf(target)

        client = LocalClient()
        with tempfile.TemporaryDirectory() as directory:
            files = []
            data = module.download(client, "10m_u_component_of_wind", "u10",
                                   2020, 2021, 12, 2, Path(directory), files)
            self.assertEqual(len(files), 2)
            self.assertEqual(data.sizes["time"], 2)
        self.assertEqual(client.requests[0][0], "reanalysis-era5-single-levels")
        self.assertEqual(client.requests[0][1]["month"], ["12"])
        self.assertEqual(client.requests[1][1]["month"], ["01", "02"])
        self.assertEqual(client.requests[0][1]["area"], [51.812, -0.76, 51.212, 0.814])

    def test_q10_download_requests_one_window_at_a_time(self):
        module = load(HERE / 'london_python' / 'q10.py', 'q10_download')
        class LocalClient:
            def __init__(self): self.requests = []
            def retrieve(self, dataset, request, target):
                self.requests.append(request)
                year = request['year'][0]
                sample([f'{year}-12-01T00'], 270).rename('t2m').to_dataset().to_netcdf(target)
        client = LocalClient()
        with tempfile.TemporaryDirectory() as directory:
            files = []
            selected = module.download_winters(client, '2m_temperature', 't2m', Path(directory), files)
            self.assertGreater(selected.size, 0)
            self.assertEqual(len(files), 10)
        self.assertEqual(len(client.requests), 10)
        self.assertEqual(client.requests[0]['year'], ['2010', '2011'])
        self.assertEqual(client.requests[-1]['year'], ['2019', '2020'])
        self.assertTrue(all(r['month'] == ['12','01','02'] for r in client.requests))


if __name__ == "__main__":
    unittest.main()
