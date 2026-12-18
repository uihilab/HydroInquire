"""Fetch each storm-study city's OpenStreetMap outline (Nominatim), once.

    python3 -I scripts/cs2_outlines.py <paper-dir>

Writes results/cs2-cities/outlines.json. One request a second, as
Nominatim's policy asks. Only the city names are sent.
"""
import json, sys, time, urllib.parse, urllib.request
from pathlib import Path
R = Path(sys.argv[1]) / "results" / "cs2-cities"
cities = json.loads((R / "cities.json").read_text())
QUERY = {"New York City": "New York City, New York", "Oklahoma City": "Oklahoma City, Oklahoma"}
out = {}
for c in cities:
    q = QUERY.get(c["city"], c["city"] + ", United States")
    url = ("https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
        {"q": q, "format": "json", "limit": 1, "polygon_geojson": 1, "polygon_threshold": 0.002}))
    req = urllib.request.Request(url, headers={"User-Agent": "paper-figure-script/1.0"})
    hit = json.loads(urllib.request.urlopen(req, timeout=30).read())[0]
    out[c["city"]] = {"name": hit["display_name"], "geojson": hit["geojson"]}
    print(c["city"], "->", hit["display_name"][:60], hit["geojson"]["type"])
    time.sleep(1.2)
(R / "outlines.json").write_text(json.dumps(out))
