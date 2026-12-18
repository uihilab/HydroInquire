"""A tiny fixed pair catches key alignment, signed error, and missing runs."""
import importlib.util
from pathlib import Path
import sys
import unittest

spec = importlib.util.spec_from_file_location("london_compare", Path(__file__).with_name("london_compare.py"))
london_compare = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = london_compare
spec.loader.exec_module(london_compare)
from london_compare import compare


class CompareTests(unittest.TestCase):
    def test_new_shapes_report_both_max_errors(self):
        ref = {"q7": {"status":"ok","units":"%","answer":60},
               "q8": {"status":"ok","units":"K","answer":{"2022-07-16":305,"2022-07-17":306}},
               "q9": {"status":"ok","units":"K","answer":{"1":2,"2":3}},
               "q10":{"status":"ok","units":"K","answer":{"2019–20":260}}}
        runs = [{"id":"q7","rung":"native","status":"ok","response":{"units":"%","values":[61]}},
                {"id":"q8","rung":"native","status":"ok","response":{"units":"K","series":[
                    {"label":"2022-07-16","value":307},{"label":"2022-07-17","value":305}]}},
                {"id":"q9","rung":"native","status":"ok","response":{"units":"K","climatology":
                    {"keys":[1,2],"values":[2.5,4]}}},
                {"id":"q10","rung":"native","status":"ok","response":{"units":"K","series":[
                    {"label":"2019–20","value":259}]}}]
        scripts = [{"id":"q7","ok":True,"output":{"answer":59}},
                   {"id":"q8","ok":True,"output":{"series":{"2022-07-16":306,"2022-07-17":306}}},
                   {"id":"q9","ok":True,"output":{"series":{"1":2,"2":4}}},
                   {"id":"q10","ok":True,"output":{"series":{"2019–20":262}}}]
        self.assertGreater(len(runs), 0)
        rows = compare(ref, runs, scripts)['rows']
        self.assertEqual([r['max_abs_error'] for r in rows], [1,2,1,1])
        self.assertEqual([r['script_max_abs_error'] for r in rows], [1,1,1,2])
        self.assertEqual(rows[1]['script_errors'], {'2022-07-16': 1, '2022-07-17': 0})

    def test_scalar_and_monthly_metrics(self):
        ref = {"q1": {"status": "ok", "units": "K", "answer": 280},
               "q3": {"status": "ok", "units": "mm", "answer": {"Jan 2021": 1, "Feb 2021": 3}}}
        runs = [
            {"id": "q1", "rung": "native", "status": "ok", "response": {"units": "K", "values": [279]}},
            {"id": "q3", "rung": "6h", "status": "ok", "cost": {"estimate": {"bytesCompressed": 123}}, "response": {"units": "mm", "series": [
                {"label": "Jan 2021", "value": 2}, {"label": "Feb 2021", "value": 1}]}},
            {"id": "q3", "rung": "12h", "status": "refused", "reason": "coverage"},
            {"id": "q1", "rung": "native", "status": "failed", "reason": "old timeout"},
            {"id": "q1", "rung": "native", "status": "ok", "response": {"units": "K", "values": [279]}},
        ]
        python_runs = [{"id": "q1", "ok": True, "wall_s": 12.5,
                        "bytes_on_disk": 321, "loc": 75}]
        rows = compare(ref, runs, python_runs)["rows"]
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0]["signed_error"], -1)
        self.assertEqual(rows[1]["bias"], -0.5)
        self.assertEqual(rows[1]["mae"], 1.5)
        self.assertEqual(rows[1]["max_abs_error"], 2)
        self.assertEqual(rows[1]["effort"]["hydroinquire_bytes"], 123)
        self.assertEqual(rows[1]["effort"]["hydroinquire_bytes_basis"], "estimated")
        self.assertEqual(rows[0]["effort"]["python_wall_s"], 12.5)
        self.assertEqual(rows[0]["effort"]["python_bytes_on_disk"], 321)
        self.assertEqual(rows[0]["effort"]["python_loc"], 75)
        self.assertNotIn("python_queue_s", rows[0]["effort"])
        self.assertNotIn("python_compute_loc", rows[0]["effort"])
        self.assertEqual(rows[1]["effort"]["python_status"], "missing")
        self.assertIsNone(rows[1]["effort"]["python_wall_s"])
        self.assertEqual(rows[2]["status"], "refused")

    def test_q3_rejects_legacy_metres_even_if_both_sides_agree(self):
        ref = {"q3": {"status": "ok", "units": "m", "answer": {"Jan 2021": 0.003}}}
        runs = [{"id": "q3", "rung": "native", "status": "ok",
                 "response": {"units": "m", "series": [{"label": "Jan 2021", "value": 0.003}]}}]
        self.assertEqual(compare(ref, runs)["rows"][0]["status"], "unit-mismatch")


if __name__ == "__main__":
    unittest.main()
