#!/bin/zsh
# q11 (storm question, multi-step) on HydroInquire, cold: fresh server and empty cache.
# Usage: storm-hydroinquire-cold.sh lab|gemini [--plan-only]
#   lab    : the default self-hosted models     -> results/cs1-q11-hydroinquire.jsonl
#   gemini : both roles on gemini-flash-latest  -> results/cs1-q11-hydroinquire-gemini.jsonl
#            (needs GEMINI_API_KEY; run from zsh -ic; usage log results/cs1-hydroinquire-gemini-usage/q11.jsonl)
set -u
REPO=${HYDROINQUIRE_REPO:-"$(cd "$(dirname "$0")/../.." && pwd)"}
PAPER="$(cd "$(dirname "$0")/.." && pwd)"
BENCH=$PAPER/scripts
PORT=5196
mode=$1; shift
if lsof -tiTCP:$PORT -sTCP:LISTEN >/dev/null; then echo "port $PORT is busy"; exit 1; fi
dir=$PAPER/cache/series-cold/q11-$mode-$(date +%s); mkdir -p $dir
if [[ $mode == gemini ]]; then
  [[ -n ${GEMINI_API_KEY:-} ]] || { echo "GEMINI_API_KEY not set"; exit 1; }
  OUT=$PAPER/results/cs1-q11-hydroinquire-gemini.jsonl
  USAGE=$PAPER/results/cs1-hydroinquire-gemini-usage; mkdir -p $USAGE
  (cd $REPO && PORT=$PORT HYDROINQUIRE_CACHE_DIR=$dir CS1_GEMINI_USAGE_LOG=$USAGE/q11.jsonl \
    CS1_GEMINI_SPENT_BEFORE=${CS1_GEMINI_SPENT_BEFORE:-2} CS1_GEMINI_MAX_USD=10 GEMINI_API_KEY= \
    node --import $BENCH/openai-to-gemini.mjs server.mjs > $PAPER/cache/series-cold/server-q11-$mode.log 2>&1) &
  export CS1_PLANNER_MODEL=gemini-flash-latest
else
  OUT=$PAPER/results/cs1-q11-hydroinquire.jsonl
  (cd $REPO && PORT=$PORT HYDROINQUIRE_CACHE_DIR=$dir node server.mjs > $PAPER/cache/series-cold/server-q11-$mode.log 2>&1) &
  unset CS1_PLANNER_MODEL
fi
# Liveness is GET / only: an empty POST to /api/* starts a real model job.
for i in {1..60}; do curl -s -o /dev/null localhost:$PORT/ && break; sleep 2; done
echo "== q11 $mode (store $dir)"
node $BENCH/storm-hydroinquire.mjs http://localhost:$PORT $OUT "$@"
kill $(lsof -tiTCP:$PORT -sTCP:LISTEN) 2>/dev/null
