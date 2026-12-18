"""NOAA event dates and Phoenix area matching."""
import csv
import json
from pathlib import Path
import tempfile
import unittest

from phoenix_storm_events import check_events


class PhoenixStormEventsTests(unittest.TestCase):
    def test_utc_day_zone_and_event_filters(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "results").mkdir()
            (root / "results/phoenix-storm-days.json").write_text(json.dumps({
                "rule": "gust and rain", "seasons": {"2021": {
                    "storm": ["2021-07-26", "2021-07-28"],
                    "gustOnly": ["2021-07-27"], "rainOnly": []}}}))
            path = root / "events.csv"
            fields = ["STATE", "CZ_TYPE", "CZ_NAME", "EVENT_TYPE", "BEGIN_DATE_TIME",
                      "BEGIN_LAT", "BEGIN_LON"]
            with path.open("w", newline="") as stream:
                writer = csv.DictWriter(stream, fieldnames=fields)
                writer.writeheader()
                for row in [
                    ("ARIZONA", "C", "MARICOPA", "Thunderstorm Wind", "25-JUL-21 19:30:00", "33.4", "-112.1"),
                    ("ARIZONA", "Z", "GREATER PHOENIX AREA", "Dust Storm", "27-JUL-21 10:00:00", "", ""),
                    ("ARIZONA", "C", "MARICOPA", "Hail", "25-JUL-21 19:30:00", "33.4", "-112.1"),
                    ("ARIZONA", "C", "MARICOPA", "Heavy Rain", "25-OCT-21 19:30:00", "33.4", "-112.1"),
                ]:
                    writer.writerow(dict(zip(fields, row)))
            result = check_events(root, [path])
            season = result["per_season"]["2021"]
            self.assertEqual(season["reports"], 2)
            self.assertEqual(season["report_days"], ["2021-07-26", "2021-07-27"])
            self.assertEqual(season["storm_hit"], 1)
            self.assertEqual(season["storm_days"], 2)
            self.assertEqual(season["gust_only_hit"], 1)
            self.assertEqual(season["dust_report_days"], 1)
            self.assertEqual(result["plus_minus_one_day"]["2021"]["storm_hit"], 2)
            self.assertIn("GREATER PHOENIX AREA", result["zones_used"])
            self.assertEqual(result["types"], ["Dust Storm", "Thunderstorm Wind"])


if __name__ == "__main__":
    unittest.main()
