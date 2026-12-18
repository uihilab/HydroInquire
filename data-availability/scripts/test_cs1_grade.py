"""Figure 10 grader: units, label shapes, slopes and the two sides on one reference."""
import importlib.util
import json
from pathlib import Path
import sys
import unittest

spec = importlib.util.spec_from_file_location("cs1_grade", Path(__file__).with_name("cs1_grade.py"))
cs1_grade = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = cs1_grade
spec.loader.exec_module(cs1_grade)
from cs1_grade import convert, month_key, date_key, doy_keys, winter_keys, normalise, grade

RESULTS = Path(__file__).resolve().parents[1] / "results"


class UnitTests(unittest.TestCase):
    def test_temperature(self):
        self.assertEqual(convert(291.5, "K", "temp"), (291.5, False))
        self.assertAlmostEqual(convert(18.5, "°C", "temp")[0], 291.65)
        self.assertAlmostEqual(convert(18.5, "degrees Celsius", "temp")[0], 291.65)
        self.assertAlmostEqual(convert(212, "°F", "temp")[0], 373.15)
        self.assertEqual(convert(18.5, "", "temp"), (291.65, True))
        # a spread or a slope has no offset
        self.assertEqual(convert(3.0, "°C", "tempdiff"), (3.0, False))
        self.assertAlmostEqual(convert(9.0, "F", "tempdiff")[0], 5.0)

    def test_rain_wind_humidity(self):
        self.assertEqual(convert(0.05, "m", "rain"), (50.0, False))
        self.assertEqual(convert(50, "mm", "rain"), (50, False))
        self.assertAlmostEqual(convert(2, "inches", "rain")[0], 50.8)
        self.assertAlmostEqual(convert(36, "km/h", "wind")[0], 10)
        self.assertEqual(convert(4.6, "m s-1", "wind"), (4.6, False))
        self.assertEqual(convert(4.6, "m/s", "wind"), (4.6, False))
        self.assertAlmostEqual(convert(10, "knots", "wind")[0], 5.14444)
        self.assertEqual(convert(68.0, "%", "rh"), (68.0, False))
        self.assertEqual(convert(0.68, "fraction", "rh"), (68.0, False))


class KeyTests(unittest.TestCase):
    def test_months(self):
        for label in ["Jan 2021", "January", "2021-01", "1", "01", "january 2021"]:
            self.assertEqual(month_key(label), 1, label)
        self.assertEqual(month_key("2021-12"), 12)
        self.assertIsNone(month_key("13"))

    def test_dates(self):
        for label in ["2022-07-16", "16 July", "July 16", "July 16th", "07-16"]:
            self.assertEqual(date_key(label, 2022), "2022-07-16", label)

    def test_calendar_days(self):
        self.assertEqual(doy_keys(["01-01", "12-31", "Feb 29"]), {"01-01": 101, "12-31": 1231, "Feb 29": 229})
        self.assertEqual(doy_keys(["101", "229", "1231"]), {"101": 101, "229": 229, "1231": 1231})
        # day of year once any key is not a valid MMDD
        doy = doy_keys([str(i) for i in range(1, 367)])
        self.assertEqual((doy["1"], doy["60"], doy["366"]), (101, 229, 1231))

    def test_winters(self):
        ref = set(range(2011, 2021))
        self.assertEqual(winter_keys(["2010–11", "2010-11", "2010/2011", "DJF 2011"], ref),
                         {"2010–11": 2011, "2010-11": 2011, "2010/2011": 2011, "DJF 2011": 2011})
        # bare December years align by the better match
        self.assertEqual(winter_keys([str(y) for y in range(2010, 2020)], ref)["2010"], 2011)
        self.assertEqual(winter_keys([str(y) for y in range(2011, 2021)], ref)["2011"], 2011)


class NormaliseTests(unittest.TestCase):
    def test_trend_forms(self):
        series = {str(y): 283.0 + 0.02 * (y - 2000) for y in range(2000, 2021)}
        self.assertAlmostEqual(normalise("q4", series, "K", {})[0], 0.2)
        self.assertAlmostEqual(normalise("q4", 0.2, "°C per decade", {})[0], 0.2)
        self.assertAlmostEqual(normalise("q4", 0.02, "K/year", {})[0], 0.2)
        self.assertAlmostEqual(normalise("q4", {"slope_K_per_decade": 0.2, "series": series}, "K", {})[0], 0.2)
        value, guessed, _ = normalise("q4", 0.02, "K", {})
        self.assertTrue(guessed)

    def test_scalar_and_problems(self):
        self.assertAlmostEqual(normalise("q1", 18.6, "°C", {})[0], 291.75)
        self.assertAlmostEqual(normalise("q1", {"mean": 291.7}, "K", {})[0], 291.7)
        self.assertEqual(normalise("q1", [1, 2], "K", {})[2], "expected one number")
        self.assertEqual(normalise("q3", 5.0, "mm", {})[2], "expected labelled values")


class GradeTests(unittest.TestCase):
    def setUp(self):
        self.reference = json.loads((RESULTS / "london-reference.json").read_text())
        self.python = [json.loads(l) for l in (RESULTS / "london-python.jsonl").read_text().splitlines() if l.strip()]

    def test_reference_scores_itself_right(self):
        """Gemini answers that are the reference itself, in other units and labels, are right."""
        ref = self.reference
        q3 = {k.split()[0]: v / 1000 for k, v in ref["q3"]["answer"].items()}  # metres, month names
        q5 = {f"{int(k) // 100:02d}-{int(k) % 100:02d}": v - 273.15 for k, v in ref["q5"]["answer"]["threshold"].items()}
        q8 = {f"{int(k[-2:])} July": v for k, v in ref["q8"]["answer"].items()}
        q9 = {["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][int(k) - 1]: v
              for k, v in ref["q9"]["answer"].items()}
        q10 = next(r for r in self.python if r["id"] == "q10" and r["ok"])["output"]["series"]
        answers = {
            "q1": (ref["q1"]["answer"] - 273.15, "°C"), "q2": (ref["q2"]["answer"], "K"),
            "q3": (q3, "m"), "q4": (ref["q4"]["answer"]["slope_per_year"], "K per year"),
            "q5": (q5, "°C"), "q6": (ref["q6"]["answer"] * 3.6, "km/h"), "q7": (ref["q7"]["answer"], "%"),
            "q8": (q8, "K"), "q9": (q9, "°C"), "q10": (q10, "K"),
        }
        gemini = [{"id": q, "status": "ok", "totalMs": 1000, "capMs": 2000, "rounds": [{}],
                   "answer": {"answer": a, "units": u}} for q, (a, u) in answers.items()]
        rows = grade([], gemini, ref, self.python)["rows"]
        for row in rows:
            self.assertTrue(row["gemini"]["correct"], (row["id"], row["gemini"]))
            self.assertFalse(row["gemini"]["units_guessed"], row["id"])

    def test_wrong_and_partial_answers(self):
        ref = self.reference
        half = dict(list({k: v for k, v in ref["q9"]["answer"].items()}.items())[:6])
        gemini = [
            {"id": "q1", "status": "ok", "totalMs": 1, "rounds": [], "answer": {"answer": ref["q1"]["answer"] + 1, "units": "K"}},
            {"id": "q9", "status": "ok", "totalMs": 1, "rounds": [], "answer": {"answer": half, "units": "K"}},
            {"id": "q2", "status": "timed-out", "totalMs": 9, "rounds": [{}]},
        ]
        rows = {r["id"]: r for r in grade([], gemini, ref, self.python)["rows"]}
        self.assertFalse(rows["q1"]["gemini"]["correct"])
        self.assertAlmostEqual(rows["q1"]["gemini"]["diff"], 1.0)
        self.assertEqual(rows["q9"]["gemini"]["coverage"], 0.5)
        self.assertFalse(rows["q9"]["gemini"]["correct"])
        self.assertNotIn("correct", rows["q2"]["gemini"])
        self.assertNotIn("gemini", rows["q3"])

    def test_hydroinquire_records_read_from_their_response_shapes(self):
        """Hand-built HydroInquire runs, read as auto-rung records, grade right."""
        runs = []
        for name in ["london-hydroinquire-merged.jsonl", "london-hydroinquire-q7-cold.jsonl"]:
            for line in (RESULTS / name).read_text().splitlines():
                rec = json.loads(line)
                if rec.get("status") == "ok" and rec.get("rung") in ("native", "0p7deg") and rec.get("chosen") == "hand-built":
                    runs.append({**rec, "autoRung": True, "totalMs": rec.get("wallMs")})
        rows = {r["id"]: r for r in grade(runs, [], self.reference, self.python)["rows"] if "hydroinquire" in r}
        for qid in ["q3", "q5", "q8", "q9"]:
            self.assertIn(qid, rows)
            self.assertIsNone(rows[qid]["hydroinquire"].get("problem"), qid)
            self.assertGreaterEqual(rows[qid]["hydroinquire"]["coverage"], 0.9, qid)


if __name__ == "__main__":
    unittest.main()
