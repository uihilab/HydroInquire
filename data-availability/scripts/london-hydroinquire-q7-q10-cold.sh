#!/bin/zsh
# HydroInquire q8–q10 at the rung the paper reports, one fresh server with an
# empty series store each. Run it alone: another download on the same network
# slows every read.
set -u
REPO=${HYDROINQUIRE_REPO:-"$(cd "$(dirname "$0")/../.." && pwd)"}
PAPER="$(cd "$(dirname "$0")/.." && pwd)"
OUT=$PAPER/results/london-hydroinquire-q7-cold.jsonl
for pair in q8:native q9:0p7deg q10:0p7deg; do
  id=${pair%%:*}; r=${pair#*:}
  dir=$PAPER/cache/series-cold/$id-$r-$(date +%s)
  mkdir -p $dir
  (cd $REPO && PORT=5196 HYDROINQUIRE_CACHE_DIR=$dir node server.mjs > $PAPER/cache/series-cold/server-$id-$r.log 2>&1) &
  for i in {1..60}; do curl -s -o /dev/null localhost:5196/ && break; sleep 2; done
  echo "== $id $r (store $dir)"
  node $PAPER/scripts/london-hydroinquire.mjs http://localhost:5196 $OUT $id --rung $r --hand-built-query
  kill $(lsof -tiTCP:5196 -sTCP:LISTEN); sleep 3
done
