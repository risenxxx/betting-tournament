#!/bin/sh
# End-to-end check of a fresh compose stack: produce events, publish one more as an external producer
# would, wait for the final state, reconcile.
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
    { "rank": 3, "playerId": "frank", "points": "5" },
    { "rank": 4, "playerId": "carol", "points": "1" }
  ],
  "me": { "rank": 4, "points": "1" }
}'
# The leaderboard looks complete even before erin's bet arrives, so the bets are counted too:
# six settled, one settled and rolled back.
expected_bets='6|1'
count_bets="SELECT COUNT(*) FILTER (WHERE status = 'settled'),
                   COUNT(*) FILTER (WHERE status = 'rolled_back' AND payload_hash IS NOT NULL) FROM bets"

docker compose exec -T app node dist/cli/produce.js normal

# The bundled producer stamps its events with TOURNAMENT_START. An external producer chooses its own
# time, so this event has a fixed historical one and goes through the HTTP API of the broker. The
# exchange and the routing key are those of src/messaging/topology.ts.
# The login of the development broker in docker-compose.yml.
broker_login=${SMOKE_BROKER_LOGIN:-tournament:tournament}
external_bet='{"betId":"smoke-external-1","playerId":"frank","currency":"USD","stake":"2","winAmount":"5.75","settledAt":"2020-06-15T12:00:00Z"}'
publish=$(jq --null-input --compact-output --arg payload "$external_bet" \
  '{ properties: { delivery_mode: 2 }, routing_key: "bet.settled", payload: $payload, payload_encoding: "string" }')
published=$(curl --silent --show-error --fail --max-time 10 --user "$broker_login" \
  -H 'Content-Type: application/json' --data "$publish" \
  'http://localhost:15672/api/exchanges/%2F/bets/publish')
if [ "$(printf '%s' "$published" | jq --raw-output '.routed')" != true ]; then
  echo "Smoke test failed: the broker did not route the external event: $published"
  exit 1
fi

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
