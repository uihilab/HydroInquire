#!/bin/zsh
# Run the storm question (Figures 11–14) for each city, one after another, through the page.
# Needs CHROME_PATH (a Chrome or chrome-headless-shell binary) and a HydroInquire server at BASE.
# Each city's page log goes to OUT (default: runs/ next to this script).
: ${CHROME_PATH:?set CHROME_PATH to a Chrome or chrome-headless-shell binary}
export CHROME_PATH
export BASE=${BASE:-http://localhost:5178/}
DRIVE="$(cd "$(dirname "$0")" && pwd)/storm-steps-drive.mjs"
mkdir -p "${OUT:=$(dirname "$0")/runs}" && cd "$OUT"
for city in "Phoenix" "Denver" "Oklahoma City" "Houston" "Miami" "Atlanta" "Chicago" "Minneapolis" "New York City" "Seattle"; do
  slug=${${city// /-}:l}
  [[ -n $(grep -l '"event":"done"' $slug.jsonl 2>/dev/null) ]] && { echo "$city already done"; continue; }
  rm -f $slug.jsonl
  echo "$(date +%T) start $city"
  node "$DRIVE" $slug "How many thunderstorm days, with a wind gust of at least 15 m/s and at least 20 mm of rain on the same day, did $city have within 25 km of its centre each May to September from 2015 to 2023, and did NOAA report them?" > /dev/null 2>&1
  echo "$(date +%T) end $city: $(grep -oE '"event":"(done|stopped|fell-back|error|run-failed)"' $slug.jsonl | tail -1)"
done
