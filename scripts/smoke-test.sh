#!/bin/sh
# End-to-end check of a fresh compose stack: produce events, wait for the final state, reconcile.
# Usage: docker compose up --build --detach --wait app && scripts/smoke-test.sh
#
# A publisher confirm only means that the broker has the message, so this polls for the expected
# state. Incomplete responses, refused connections and 5xx are retried; a 4xx fails at once.
set -eu

timeout_seconds=${SMOKE_TIMEOUT_SECONDS:-60}
url=http://localhost:3000/leaderboard
expected='{
  "top": [
    { "rank": 1, "playerId": "bob", "points": "21" },
    { "rank": 2, "playerId": "alice", "points": "10" },
    { "rank": 3, "playerId": "carol", "points": "1" }
  ],
  "me": { "rank": 3, "points": "1" }
}'
# The leaderboard looks complete even before erin's bet arrives, so the bets are counted too:
# five settled, one settled and rolled back.
expected_bets='5|1'
count_bets="SELECT COUNT(*) FILTER (WHERE status = 'settled'),
                   COUNT(*) FILTER (WHERE status = 'rolled_back' AND payload_hash IS NOT NULL) FROM bets"

docker compose exec -T app node dist/cli/produce.js normal

body=$(mktemp)
trap 'rm -f "$body"' EXIT
deadline=$(($(date +%s) + timeout_seconds))
while :; do
  status=$(curl --silent --max-time 5 --output "$body" --write-out '%{http_code}' -H 'X-Player-Id: carol' "$url") || true
  bets=$(docker compose exec -T postgres psql -U tournament -tAc "$count_bets") || true

  if [ "$status" = 200 ] && [ "$bets" = "$expected_bets" ] &&
    jq --exit-status --argjson expected "$expected" '. == $expected' "$body" >/dev/null; then
    echo "The leaderboard shows the expected result"
    break
  fi
  case $status in
    4??) reason="permanent error" ;;
    *) reason="" ;;
  esac
  if [ -z "$reason" ] && [ "$(date +%s)" -ge "$deadline" ]; then reason="no expected result after ${timeout_seconds}s"; fi
  if [ -n "$reason" ]; then
    echo "Smoke test failed: $reason"
    echo "Last response: HTTP $status $(cat "$body")"
    echo "Settled|rolled back bets: $bets, expected $expected_bets"
    exit 1
  fi
  sleep 1
done

docker compose exec -T app node dist/cli/reconcile.js
