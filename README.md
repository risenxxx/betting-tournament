# Betting Tournament

A NestJS service that turns `bet.settled` and `bet.rollback` events from RabbitMQ into tournament points (1 point per 1 USD
won) and serves a leaderboard. The focus is correct totals under redelivery, reordering and concurrency.

- [TASK.md](TASK.md): the assignment
- [DECISIONS.md](DECISIONS.md): what was decided and why, and what is still open
- [AGENTS.md](AGENTS.md): invariants and rules for coding agents

## Architecture

```mermaid
flowchart LR
  P[Producer] -->|bet.settled, bet.rollback| X{{"exchange: bets"}}
  X --> Q[["tournament.bet-events<br/>quorum queue"]]
  Q -->|prefetch| C[Consumer]
  C -->|"one transaction, then ack"| DB[("PostgreSQL<br/>bets → player_scores")]
  Q -->|"rejected or delivery limit"| D[["tournament.bet-events.dlq"]]
  DB --> H["GET /leaderboard"]
```

`bets` is the source of truth. `player_scores` is a projection updated in the same transaction. The core is
[scoring.service.ts](src/scoring/scoring.service.ts).

## Quick start

Only Docker is needed:

```sh
docker compose up --build --detach --wait app
docker compose exec app node dist/cli/produce.js normal
curl -H 'X-Player-Id: carol' localhost:3000/leaderboard
```

This starts PostgreSQL and RabbitMQ, applies the migrations, starts the app on port 3000 and publishes a few events. The
RabbitMQ UI is at http://localhost:15672 (`tournament` / `tournament`).

## Example messages

Exchange `bets` (topic). The routing key is the event type.

```jsonc
// bet.settled
{ "betId": "b1", "playerId": "alice", "currency": "EUR", "stake": "5", "winAmount": "20.50", "settledAt": "2026-12-05T10:00:00Z" }
// bet.rollback
{ "betId": "b1", "rolledBackAt": "2026-12-05T11:00:00Z" }
```

**Amounts are decimal strings.** A JSON number such as `"winAmount": 20.5` is dead-lettered, because it may have lost precision
before it got here.

Every processed event produces one JSON log line with `event`, `betId`, `playerId` and `outcome`:

| Outcome         | Meaning                                                                           | Message     |
| --------------- | --------------------------------------------------------------------------------- | ----------- |
| `applied`       | Stored, and the score updated if needed                                           | acked       |
| `duplicate`     | Already processed, nothing changed                                                | acked       |
| `out_of_window` | `settledAt` is outside the tournament                                             | acked       |
| `conflict`      | Same `betId`, different payload                                                   | dead-letter |
| `dead_lettered` | Invalid event, a new bet in an unknown currency, or the delivery limit is reached | dead-letter |
| `retried`       | Temporary failure, for example the database is down                               | redelivered |

## Leaderboard API

`GET /leaderboard`, with an optional `X-Player-Id` header:

```json
{
  "top": [
    { "rank": 1, "playerId": "bob", "points": "21" },
    { "rank": 2, "playerId": "alice", "points": "10" },
    { "rank": 3, "playerId": "carol", "points": "1" }
  ],
  "me": { "rank": 3, "points": "1" }
}
```

- `top` has at most 100 players. `points` is an exact integer sent as a string, because totals can exceed 2^53.
- `me` is `null` without the header, for an unknown player and for a player below 1 point. A malformed header gives `400`.

## Correctness guarantees

- **At-least-once delivery, counted once.** The message is acknowledged after the commit. A redelivery finds the row in `bets`
  and changes nothing.
- **One transaction per event.** The bet row and the score change together, always `bets` first. The total is changed by an
  atomic increment, so parallel consumers cannot lose an update.
- **Exact arithmetic.** Amounts and rates are strings in TypeScript and `numeric` in PostgreSQL. Totals are never rounded; only
  the displayed points are floored.
- **Any order.** A rollback that arrives before its bet leaves a tombstone, and the later bet adds no points. Only conflicting
  payloads for one `betId` depend on order: the first one stored wins, and the other is dead-lettered.
- **Consistent leaderboard.** `top` and `me` come from one snapshot. The order is total, then who reached it first, then player
  id, so ranks are unique.
- **Rebuildable scores.** Each bet keeps its rate, `win_usd` and status. `pnpm reconcile` compares `player_scores` with them,
  `--fix` rebuilds it, and both are safe while events are processed.

## Important domain assumptions

The assignment leaves these open. Reasons and alternatives are in [DECISIONS.md](DECISIONS.md).

- Points come from the whole `winAmount`, not from the net win.
- `bet.rollback` is `{ betId, rolledBackAt }`.
- The configured rate at processing time applies and is stored on the bet. A new bet without a rate is dead-lettered.
- A bet belongs to the tournament by its `settledAt`, however late it arrives.
- Players are ranked from 1 full point. Smaller wins still add up.
- A rollback counts even after the end of the tournament. Results are never frozen.

## Development commands

These need Node.js 26 and pnpm 12. Docker must be running for the tests.

```sh
pnpm install
cp .env.example .env         # connects to the services started by docker compose

pnpm produce <scenario>      # see below
pnpm reconcile               # exit code 1 if player_scores differs from bets
pnpm reconcile --fix         # rebuild player_scores
pnpm migrate

pnpm check                   # lint, typecheck, tests
pnpm test:mutation           # Stryker on src/scoring
pnpm benchmark               # optional, leaderboard latency on a disposable database
```

| Scenario                 | Expected effect                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `normal`                 | alice +10, bob +21.6, carol +1, dave lost, erin undone                                      |
| `duplicates`             | 3 copies of one bet: alice +10                                                              |
| `rollback-before-settle` | no points                                                                                   |
| `double-rollback`        | no points                                                                                   |
| `unknown-currency`       | 1 message in the dead-letter queue                                                          |
| `conflicting-payload`    | the first one processed is counted (normally alice +10), 1 message in the dead-letter queue |
| `burst-one-player`       | 500 concurrent events: burst +500                                                           |

Bet ids are new on every run, so scenarios can be repeated.

All settings are in [.env.example](.env.example). `USD_RATES` must contain `"USD": "1"`. The tournament dates are recorded in the
database at the first start, and later starts with other dates fail.

## Testing and verification

`pnpm test` starts real PostgreSQL and RabbitMQ with Testcontainers.

- `scoring.test.ts`: scoring rules, races, constraints and reconciliation on PostgreSQL. Stryker uses this file.
- `consumer.test.ts`: the whole path through the queue, with dead-lettering, a broken database and a lost connection.
- `leaderboard.test.ts`: the endpoint, ties, positions below 100.
- `property.test.ts`: random streams of settles and rollbacks with copies, shuffled and processed by three app instances,
  compared with an in-memory model.
- `events.test.ts`: schemas, payload hash and configuration.

`scripts/smoke-test.sh` checks a fresh compose stack from the producer to the API. CI runs all of this, with a minimum mutation
score of 95% for `src/scoring`.

## Engineering workflow

The engineer owns requirements, business rules, contracts and merges. Coding agents help to implement, review and test. The
deterministic checks in CI are the gate; a finding of an AI review is a claim until it is confirmed in the code.

- [AGENTS.md](AGENTS.md) is the shared instruction file for Claude Code, Codex and other agents.
- `/verify-change` runs an independent correctness review and independent, requirements-derived tests before the project checks.
- `/implement-issue <number>` takes a GitHub issue to a pull request and stops before the merge.

The skills are for [Claude Code](https://code.claude.com); nothing else in the repository needs them.
[DECISIONS.md](DECISIONS.md), entry 16, says which reviews have and have not been done.

## Operational limitations

- One tournament per database. For the next one, let the queue run empty, keep the old database as the archive and start with a
  new one.
- One deployment per RabbitMQ virtual host. The queue name is fixed, so two deployments would split the events.
- Retries cover about 4.5 minutes of downtime. After that, messages wait in the dead-letter queue and are replayed by hand.
- All instances must have the same `USD_RATES`. This is not checked.
- The position of a player below the top 100 takes time linear in the rank. Latency was measured without concurrent load only.
- `X-Player-Id` is trusted, as the assignment requires. There is no authentication, and there are no metrics or health endpoints.
