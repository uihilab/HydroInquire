#!/bin/zsh
# Figure 10, HydroInquire side of the Gemini comparison.
# Each question cold: a fresh server on 5196 with an empty series store, the local
# model plans live (no hand-built fallback), the first offer within budget runs.
# Usage: london-hydroinquire-cold.sh [q1 q2 ...]   (default: q1..q10)
set -u
REPO=${HYDROINQUIRE_REPO:-"$(cd "$(dirname "$0")/../.." && pwd)"}
PAPER="$(cd "$(dirname "$0")/.." && pwd)"
OUT=$PAPER/results/cs1-hydroinquire-cold.jsonl
PORT=5196
ids=(${@:-q1 q2 q3 q4 q5 q6 q7 q8 q9 q10})
if lsof -tiTCP:$PORT -sTCP:LISTEN >/dev/null; then echo "port $PORT is busy"; exit 1; fi
for id in $ids; do
  dir=$PAPER/cache/series-cold/cs1-$id-$(date +%s)
  mkdir -p $dir
  (cd $REPO && PORT=$PORT HYDROINQUIRE_CACHE_DIR=$dir node server.mjs > $PAPER/cache/series-cold/server-cs1-$id.log 2>&1) &
  # Liveness is GET / only: an empty POST to /api/* starts a real model job.
  for i in {1..60}; do curl -s -o /dev/null localhost:$PORT/ && break; sleep 2; done
  echo "== $id (store $dir)"
  node $PAPER/scripts/london-hydroinquire.mjs http://localhost:$PORT $OUT $id --no-fallback --auto-rung
  kill $(lsof -tiTCP:$PORT -sTCP:LISTEN) 2>/dev/null; sleep 3
done
