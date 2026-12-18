#!/bin/zsh
# HydroInquire q5, one rung per fresh server with an empty series store.
set -u
mkdir -p "$(cd "$(dirname "$0")/.." && pwd)/cache/series-cold"
REPO=${HYDROINQUIRE_REPO:-"$(cd "$(dirname "$0")/../.." && pwd)"}
PAPER="$(cd "$(dirname "$0")/.." && pwd)"
OUT=$PAPER/results/london-hydroinquire-q5-cold.jsonl
for r in 6h 12h 0p7deg 1p5deg; do
  dir=$PAPER/cache/series-cold/q5-$r-$(date +%s)
  mkdir -p $dir
  [ -z "$(ls -A $dir)" ] || { echo "not empty: $dir"; exit 1; }
  (cd $REPO && PORT=5196 HYDROINQUIRE_CACHE_DIR=$dir node server.mjs > $PAPER/cache/series-cold/server-$r.log 2>&1) &
  for i in {1..60}; do curl -s -o /dev/null localhost:5196/ && break; sleep 2; done
  echo "== $r (store $dir)"
  node $PAPER/scripts/london-hydroinquire.mjs http://localhost:5196 $OUT q5 --rung $r --hand-built-place
  echo "store files after: $(ls $dir | wc -l)"
  kill $(lsof -tiTCP:5196 -sTCP:LISTEN); sleep 3
done
