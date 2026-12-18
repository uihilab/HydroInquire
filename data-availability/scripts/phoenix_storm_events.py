"""Check Phoenix storm days against NOAA Storm Events detail reports.

Usage: python -I phoenix_storm_events.py <paper-dir> [--cache DIR]
"""
import argparse
import csv
from datetime import datetime, timedelta, timezone
import gzip
import json
from pathlib import Path
import re
from urllib.request import urlopen

BASE = "https://www.ncei.noaa.gov/pub/data/swdi/stormevents/csvfiles/"
TYPES = {"Thunderstorm Wind", "Dust Storm", "Heavy Rain", "Flash Flood"}
MST = timezone(timedelta(hours=-7))


def source_files(years, cache):
    cache.mkdir(parents=True, exist_ok=True)
    listing = urlopen(BASE).read().decode("utf-8")
    paths = []
    for year in years:
        names = re.findall(rf"StormEvents_details-ftp_v1\.0_d{year}_c\d+\.csv\.gz", listing)
        if not names:
            raise ValueError(f"No NOAA Storm Events detail file listed for {year}")
        name = sorted(set(names))[-1]
        path = cache / name
        if not path.exists():
            path.write_bytes(urlopen(BASE + name).read())
        paths.append(path)
    return paths


def check_events(root, paths):
    root = Path(root)
    days = json.loads((root / "results/phoenix-storm-days.json").read_text())["seasons"]
    years = set(days)
    rows = []
    for path in paths:
        opener = gzip.open if str(path).endswith(".gz") else open
        with opener(path, "rt", newline="", encoding="utf-8-sig") as stream:
            rows.extend(csv.DictReader(stream))
    # NOAA zone reports often omit coordinates. Keep only named Phoenix/Maricopa zones.
    zones = {row["CZ_NAME"].strip().upper() for row in rows
             if row.get("STATE", "").upper() == "ARIZONA" and row.get("CZ_TYPE") == "Z"
             and ("PHOENIX" in row.get("CZ_NAME", "").upper() or
                  "MARICOPA" in row.get("CZ_NAME", "").upper())}
    selected = {year: [] for year in years}
    zones_used, types = set(), set()
    for row in rows:
        if row.get("STATE", "").upper() != "ARIZONA" or row.get("EVENT_TYPE") not in TYPES:
            continue
        zone = row.get("CZ_NAME", "").strip().upper()
        county = row.get("CZ_TYPE") == "C" and zone == "MARICOPA"
        zone_match = row.get("CZ_TYPE") == "Z" and zone in zones
        if not (county or zone_match):
            continue
        try:
            local = datetime.strptime(row["BEGIN_DATE_TIME"].strip(), "%d-%b-%y %H:%M:%S").replace(tzinfo=MST)
        except (KeyError, ValueError):
            continue
        year = str(local.year)
        if year not in years or local.month not in (7, 8, 9):
            continue
        selected[year].append((local.astimezone(timezone.utc).date().isoformat(), row["EVENT_TYPE"]))
        if zone_match:
            zones_used.add(zone)
        types.add(row["EVENT_TYPE"])

    def counts(year, tolerance):
        reports = selected[year]
        report_dates = {datetime.fromisoformat(day).date() for day, _ in reports}
        def matched(day, candidates):
            date = datetime.fromisoformat(day).date()
            return any(abs((date - report).days) <= tolerance for report in candidates)
        storm = days[year].get("storm", [])
        gust = days[year].get("gustOnly", [])
        rain = days[year].get("rainOnly", [])
        dust_dates = {datetime.fromisoformat(day).date() for day, kind in reports if kind == "Dust Storm"}
        return {"reports": len(reports), "report_days": sorted(day.isoformat() for day in report_dates),
                "storm_hit": sum(matched(day, report_dates) for day in storm), "storm_days": len(storm),
                "gust_only_hit": sum(matched(day, report_dates) for day in gust),
                "gust_only_days": len(gust), "rain_only_hit": sum(matched(day, report_dates) for day in rain),
                "rain_only_days": len(rain), "dust_report_days": len(dust_dates),
                "report_days_flagged": sum(any(matched(day, {report}) for day in storm + gust + rain)
                                           for report in report_dates)}

    result = {"source_files": [str(path) for path in paths], "zones_used": sorted(zones_used),
              "types": sorted(types), "per_season": {year: counts(year, 0) for year in sorted(years)},
              "plus_minus_one_day": {year: counts(year, 1) for year in sorted(years)}}
    (root / "results/phoenix-storm-events.json").write_text(json.dumps(result, indent=2) + "\n")
    print("Phoenix zones:", ", ".join(result["zones_used"]) or "none")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("paper_dir", type=Path)
    parser.add_argument("--cache", type=Path)
    args = parser.parse_args()
    payload = json.loads((args.paper_dir / "results/phoenix-storm-days.json").read_text())
    cache = args.cache or args.paper_dir / "cache/storm-events"
    check_events(args.paper_dir, source_files(payload["seasons"], cache))
