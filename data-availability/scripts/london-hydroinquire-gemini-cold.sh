#!/bin/zsh
# Figure 10, HydroInquire with Gemini Flash as both planner models.
# Same as london-hydroinquire-cold.sh (cold, fresh server per question, --no-fallback --auto-rung)
# but the server loads openai-to-gemini.mjs and the runner sends both roles to
# $MODEL through the app's openai provider. Tokens per question are logged to
# results/cs1-hydroinquire-gemini-usage/<id>.jsonl; the $10 cap counts the Gemini-alone runs too.
# Run from a shell that has GEMINI_API_KEY (zsh -ic '...').
# Usage: london-hydroinquire-gemini-cold.sh [q1 q2 ...]   (default: q1..q10)
set -u
REPO=${HYDROINQUIRE_REPO:-"$(cd "$(dirname "$0")/../.." && pwd)"}
PAPER="$(cd "$(dirname "$0")/.." && pwd)"
BENCH=$PAPER/scripts
OUT=$PAPER/results/cs1-hydroinquire-gemini.jsonl
USAGE=$PAPER/results/cs1-hydroinquire-gemini-usage
MODEL=${CS1_PLANNER_MODEL:-gemini-flash-latest}
PORT=5196
ids=(${@:-q1 q2 q3 q4 q5 q6 q7 q8 q9 q10})
[[ -n ${GEMINI_API_KEY:-} ]] || { echo "GEMINI_API_KEY not set"; exit 1; }
if lsof -tiTCP:$PORT -sTCP:LISTEN >/dev/null; then echo "port $PORT is busy"; exit 1; fi
mkdir -p $USAGE
for id in $ids; do
  # Spend so far: the Gemini-alone runs + every planner call logged before this question.
  before=$(node -e "
    const fs=require('fs');let s=0;
    const g='$PAPER/results/cs1-gemini.jsonl';
    if(fs.existsSync(g))for(const l of fs.readFileSync(g,'utf8').split('\n'))if(l.trim())for(const r of JSON.parse(l).rounds||[])s+=r.usd||0;
    for(const f of fs.readdirSync('$USAGE'))if(f!=='$id.jsonl')for(const l of fs.readFileSync('$USAGE/'+f,'utf8').split('\n'))if(l.trim())s+=JSON.parse(l).usd||0;
    console.log(s.toFixed(4))")
  dir=$PAPER/cache/series-cold/cs1g-$id-$(date +%s)
  mkdir -p $dir
  (cd $REPO && PORT=$PORT HYDROINQUIRE_CACHE_DIR=$dir CS1_GEMINI_USAGE_LOG=$USAGE/$id.jsonl \
    CS1_GEMINI_SPENT_BEFORE=$before CS1_GEMINI_MAX_USD=10 GEMINI_API_KEY= \
    node --import $BENCH/openai-to-gemini.mjs server.mjs > $PAPER/cache/series-cold/server-cs1g-$id.log 2>&1) &
  # Liveness is GET / only: an empty POST to /api/* starts a real model job.
  for i in {1..60}; do curl -s -o /dev/null localhost:$PORT/ && break; sleep 2; done
  echo "== $id (spent before \$$before, store $dir)"
  CS1_PLANNER_MODEL=$MODEL node $BENCH/london-hydroinquire.mjs http://localhost:$PORT $OUT $id --no-fallback --auto-rung
  kill $(lsof -tiTCP:$PORT -sTCP:LISTEN) 2>/dev/null; sleep 3
done
