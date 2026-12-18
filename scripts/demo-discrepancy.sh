#!/bin/sh
# Example for the tournament-investigator agent: makes one score in player_scores wrong on purpose.
# Usage: docker compose up --build --detach --wait app && scripts/demo-discrepancy.sh --disposable-stack
#
# It creates the read-only logins of the MCP server, publishes the `normal` scenario, waits until it is
# processed, and sets bob's total to 0 with the admin login of the compose database. The MCP server cannot do that: its login can only read.
# Never run this against data that matters. It needs a stack with empty volumes.
set -eu

if [ "${1:-}" != --disposable-stack ]; then
  echo "This changes player_scores in the database of the compose stack."
  echo "Run it only on a stack that can be thrown away: $0 --disposable-stack"
  exit 2
fi

timeout_seconds=${DEMO_TIMEOUT_SECONDS:-60}
player=bob
# Five settled bets, one settled and rolled back, as in scripts/smoke-test.sh.
expected_bets='5|1'
count_bets="SELECT COUNT(*) FILTER (WHERE status = 'settled'),
                   COUNT(*) FILTER (WHERE status = 'rolled_back' AND payload_hash IS NOT NULL) FROM bets"

query() {
  docker compose exec -T postgres psql -U tournament -v ON_ERROR_STOP=1 -qtAc "$1"
}

if [ "$(query 'SELECT COUNT(*) FROM bets')" != 0 ]; then
  echo "The database already has bets. Start with empty volumes:"
  echo "  docker compose down --volumes && docker compose up --build --detach --wait app"
  exit 1
fi

# The read-only logins of the MCP server. `up app` has not started this service; running it again is safe.
# The service passes --harden-public-privileges: this database serves only the tournament.
docker compose run --rm -T grant-readonly

docker compose exec -T app node dist/cli/produce.js normal

deadline=$(($(date +%s) + timeout_seconds))
until [ "$(query "$count_bets")" = "$expected_bets" ]; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "The events were not processed after ${timeout_seconds}s"
    exit 1
  fi
  sleep 1
done

# The only bet of bob in this scenario: EUR 20 at the rate 1.08, 21.6 USD.
bet_id=$(query "SELECT bet_id FROM bets WHERE player_id = '$player'")
before=$(query "SELECT total_usd FROM player_scores WHERE player_id = '$player'")
after=$(query "UPDATE player_scores SET total_usd = 0 WHERE player_id = '$player' RETURNING total_usd")
if [ -z "$bet_id" ] || [ "$after" != 0 ]; then
  echo "Could not change the score of $player"
  exit 1
fi

cat <<EOF2
The score of $player in player_scores was changed from $before to $after. His bet is unchanged.

Give this to the agent, for example with: claude --agent tournament-investigator

The MCP server needs .env.mcp in the project directory: cp .env.mcp.example .env.mcp
It reads the file at every tool call, so you can create it now, also while the client runs.
A tool that answers "not_configured" means that the file is still missing. If the server
does not run at all, reconnect it in the client (in Claude Code: /mcp).

  Player $player reports that a winning bet of EUR 20 with the id $bet_id
  was processed, but his leaderboard score did not increase. Investigate the discrepancy
  and report the most likely explanation.

The agent cannot repair it. Afterwards, rebuild the scores yourself:

  pnpm reconcile --fix
  (or without Node.js: docker compose exec app node dist/cli/reconcile.js --fix)
EOF2
