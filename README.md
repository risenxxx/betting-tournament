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
sleep 2
curl -H 'X-Player-Id: carol' localhost:3000/leaderboard
```

The app processes events asynchronously. If the result is not yet the one shown under [Leaderboard API](#leaderboard-api),
repeat the last command.

This starts PostgreSQL and RabbitMQ, applies the migrations, starts the app on port 3000 and publishes a few events. The
RabbitMQ UI is at http://localhost:15672 (`tournament` / `tournament`).

To publish your own events, send `stake` and `winAmount` as decimal strings: `"winAmount": "20.50"`, not `"winAmount": 20.5`.
A JSON number is dead-lettered. See [Monetary values](#monetary-values).

The default tournament window is `1970-01-01T00:00:00Z` to `2100-01-01T00:00:00Z`: the start is included, the end is not. It is
wide on purpose, so that the events of any other producer count, with past, current and near-future times in `settledAt`. A bet outside the window is
acknowledged and ignored as `out_of_window`.

The window is a setting of the deployment, `TOURNAMENT_START` and `TOURNAMENT_END`. The database keeps the window of its first
start, so changing it needs a new database: see [Where the settings are](#where-the-settings-are) and
[Starting the next tournament](#starting-the-next-tournament).

Volumes of an older checkout hold the window `2026-12-01` to `2027-12-01`. The database refuses another one by design, so the
app does not start:

```
This database belongs to the tournament 2026-12-01T00:00:00.000Z - 2027-12-01T00:00:00.000Z, but 1970-01-01T00:00:00.000Z - 2100-01-01T00:00:00.000Z is configured
```

If the volumes hold demo data only, delete them with `docker compose down --volumes` and start again. Otherwise keep the old
dates in both `docker-compose.yml` and `.env`.

## Example messages

Exchange `bets` (topic). The routing key is the event type.

```jsonc
// bet.settled
{ "betId": "b1", "playerId": "alice", "currency": "EUR", "stake": "5", "winAmount": "20.50", "settledAt": "2026-12-05T10:00:00Z" }
// bet.rollback
{ "betId": "b1", "rolledBackAt": "2026-12-05T11:00:00Z" }
```

### Monetary values

`stake` and `winAmount` must be decimal strings: digits, then optionally a point and more digits. At most 18 digits before the
point and at most 18 after it. Nothing else is accepted, and nothing is converted.

| Value                                     | Result   | Reason                                                            |
| ----------------------------------------- | -------- | ----------------------------------------------------------------- |
| `"10"`                                    | accepted | A whole amount                                                    |
| `"10.50"`                                 | accepted | The same amount as `"10.5"`: trailing zeros do not matter         |
| `"0"`                                     | accepted | Zero is valid                                                     |
| `"123456789012345678.123456789012345678"` | accepted | The largest precision: 18 digits before the point and 18 after it |
| `10`                                      | rejected | A JSON number, even a whole one                                   |
| `20.5`                                    | rejected | A JSON number                                                     |
| `"1e3"`                                   | rejected | An exponent is not a decimal                                      |
| `"-1"`                                    | rejected | Amounts are not negative                                          |
| `"010"`                                   | rejected | A leading zero                                                    |
| `".5"`                                    | rejected | No digit before the point; write `"0.5"`                          |
| `"1234567890123456789"`                   | rejected | 19 digits before the point                                        |
| `"0.1234567890123456789"`                 | rejected | 19 digits after the point                                         |

**Why not JSON numbers?** A JavaScript number is a binary float. It cannot hold every decimal exactly: `0.1 + 0.2` is
`0.30000000000000004`, and whole numbers are exact only up to 2^53. A producer that calculated or serialised an amount as a
number may have changed it already, and the service cannot see that: the changed value is a valid number too. A string arrives
as it was written. [DECISIONS.md](DECISIONS.md), entry 30, has the alternatives.

A rejected event goes to the dead-letter queue and changes no score. The `reason` in its log line names the field and what is
expected:

```text
✖ must be a decimal string such as "20.50", not a JSON number
  → at stake
✖ must be a decimal string such as "20.50", not a JSON number
  → at winAmount
```

The rates in `USD_RATES` follow the same rules, and a rate must be greater than 0.

### Outcomes

**Times are ISO 8601 with `Z` or an offset, with at most millisecond precision.** `2026-12-05T12:00:00.250+02:00` and
`2026-12-05T10:00:00.250Z` are the same instant. A time with more precise digits, such as `10:00:00.000100Z`, is dead-lettered and
never cut to milliseconds. Further digits that are all 0 lose nothing, so `.250000Z` is accepted as `.250Z`. The same holds for
`TOURNAMENT_START` and `TOURNAMENT_END`: the app does not start with a more precise date.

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
  id, so ranks are unique. Rolled back bets have no influence.
- **Rebuildable scores.** Each bet keeps its rate, `win_usd` and status. `pnpm reconcile` compares `player_scores` with them,
  `--fix` rebuilds it, and both are safe while events are processed.

## Important domain assumptions

The assignment leaves these open. Reasons and alternatives are in [DECISIONS.md](DECISIONS.md).

- Points come from the whole `winAmount`, not from the net win.
- `bet.rollback` is `{ betId, rolledBackAt }`.
- USD rates are fixed for the whole tournament; only new currencies can be added. The applied rate is stored on the bet. A new
  bet without a rate is dead-lettered.
- A rolled back bet counts as if it had never been placed, for points and for ties. `rolledBackAt` is stored for audit only; of
  several rollbacks of one bet, the earliest is kept.
- A bet belongs to the tournament by its `settledAt`, however late it arrives.
- Event times have millisecond precision. A more precise time is rejected, because cutting it could change a tie or hide a
  different payload.
- Players are ranked from 1 full point. Smaller wins still add up.
- A rollback counts even after the end of the tournament. Results are never frozen.

## Development commands

These need Node.js 26 and pnpm 12. Docker must be running for the tests. `pnpm install` also sets up git hooks, and a commit
needs [gitleaks](https://github.com/gitleaks/gitleaks#installing) in the `PATH` (tested with 8.30).

```sh
pnpm install
cp .env.example .env         # connects to the services started by docker compose

pnpm produce <scenario>      # see below
pnpm reconcile               # exit code 1 if player_scores differs from bets
pnpm reconcile --fix         # rebuild player_scores
pnpm migrate
pnpm grant-readonly          # create the read-only logins of the MCP server
pnpm mcp                     # diagnostic MCP server on stdio, see below

pnpm check                   # lint, typecheck, tests
pnpm test:mutation           # Stryker on src/scoring
pnpm benchmark               # optional, leaderboard latency on a disposable database
pnpm benchmark:mixed         # optional, load test of the whole application, see BENCHMARKS.md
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

All settings are in [.env.example](.env.example). `USD_RATES` must contain `"USD": "1"`. The tournament dates and rates are
recorded in the database at the first start. Later starts with other dates, with another rate or without a recorded rate fail. A
new currency can be added at any time and is fixed from then on.

## Testing and verification

`pnpm test` starts real PostgreSQL and RabbitMQ with Testcontainers.

- `scoring.test.ts`: scoring rules, races, constraints and reconciliation on PostgreSQL. Stryker uses this file.
- `consumer.test.ts`: the whole path through the queue, with dead-lettering, a broken database and a lost connection.
- `redelivery.test.ts`: a connection lost after the commit and before the acknowledgement.
- `leaderboard.test.ts`: the endpoint, ties, positions below 100.
- `property.test.ts`: random sets of settles and rollbacks in two orders and with extra copies, processed by three app instances,
  then delivered again and rebuilt. Bets, scores and leaderboard must always equal an in-memory model.
- `events.test.ts`: schemas, payload hash and configuration.
- `upgrade.test.ts`: the migration of a database that was filled by an earlier version.
- `timeouts.test.ts`: time limits of the app, with a conflicting lock.
- `producer.test.ts`: bet ids of a producer run.
- `mcp.test.ts`: the four tools through an MCP client that starts the real server: missing bets, tombstones, valid scores,
  mismatches, limits, invalid input and unavailable dependencies. It also proves that the two logins cannot write, that the
  server refuses a login that can, also through a role, and that the grant command takes such access away.
- `guard.test.ts`: the hook that blocks force pushes by coding agents and limits what `tournament-investigator` can use.

`scripts/smoke-test.sh` checks a fresh compose stack from the producer to the API. It also publishes one event as another
producer would, through the HTTP API of RabbitMQ and with a `settledAt` of 2020, and checks that the two logins of the MCP server
can read and cannot write. CI runs all of this, with a minimum mutation
score of 95% for `src/scoring`.

### Performance

[BENCHMARKS.md](BENCHMARKS.md) has the load tests of the whole application. In short, on a laptop with one instance: with 100,000
players, 500 events and 100 requests per second, 95% of the requests took up to about 30 ms. The position of a player is the limit:
its query counts all players ahead, so with 1,000,000 players, 100 events and 50 requests per second the same share took up to
126-150 ms. Scores were exact after every run.

## Diagnostic MCP server

A separate process that gives an MCP client four read-only tools for looking into a scoring discrepancy. It is not part of the
HTTP app, and the app works without it. It talks over stdio and is started by the client.

### Setup

The server needs two logins that can only read. In the compose stack the one-off service `grant-readonly` creates them after
the migrations. `docker compose up` without a service name runs it; `docker compose up app` does not, because the app does not
depend on it:

```sh
docker compose run --rm grant-readonly   # safe to run again
cp .env.mcp.example .env.mcp             # the read-only logins of the compose stack, ignored by git
```

The client then starts the server, see [Client configuration](#client-configuration). `pnpm mcp` starts it by hand.

The order does not matter. The server starts without `.env.mcp` and lists its tools; until `MCP_DATABASE_URL` is set, the
three database tools answer with the error `not_configured`, and `get_queue_health` answers `unavailable` with the same reason
until `MCP_RABBITMQ_MANAGEMENT_URL` is set. The server reads `.env.mcp` again at every tool call, so a file that is created or
corrected later is used by the next call, without reconnecting the server in the client (in Claude Code: `/mcp`). A changed
login passes the read-only check again before any query. Without the file the server writes
`MCP_DATABASE_URL is not set, in the environment or in <path>/.env.mcp` to stderr and keeps running; it ends with exit code 0
when the client closes the session.

Elsewhere, choose the logins in `.env.mcp` and run `pnpm grant-readonly` after `pnpm migrate`. It reads the admin connections
from `.env` (`DATABASE_URL` and, optionally, `RABBITMQ_MANAGEMENT_URL` with an administrator) and creates the PostgreSQL login
and, with both management URLs set, the RabbitMQ user. Run it again after a migration that adds a table: a new table is not
readable until then.

Before it changes anything, the command compares where the URLs point. `DATABASE_URL` and `MCP_DATABASE_URL` must name the same
host, port (5432 if none is given) and database, and the two management URLs the same host and port (80 or 443 if none is
given); otherwise it stops and names both endpoints. After the login is made, the command connects with `MCP_DATABASE_URL`
itself, checks that this is the server and database where it made the login, and runs the read-only check of the server there.
It prints success for PostgreSQL only after that, so never for a database that the diagnostic server will not use.

For RabbitMQ the guarantee is weaker. With `MCP_RABBITMQ_MANAGEMENT_URL` itself the command asks `/api/whoami` and
`/api/vhosts`, and compares the cluster name from `/api/overview` with the one that the admin URL gives. This catches a broker
with another cluster name. It does not catch two separate brokers that carry the same cluster name and the same monitoring
user, and the user gets no further permissions to find out more. With `--allow-different-endpoints` it is therefore up to you
to confirm that both management URLs belong to the same cluster. If this proof fails, the login that was made stays where
it is; it can only read.

| Flag                          | Meaning                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--harden-public-privileges`  | Also revoke `TEMPORARY` on the database and `CREATE` on the schema from `PUBLIC`. Every login of the database that has them only through `PUBLIC` loses them, so grant them first to the roles that need them                                                                                                                                                                                    |
| `--allow-different-endpoints` | Accept an admin URL and a reader URL with different hosts or ports, for two ways to the same server such as a proxy or another host name. The database name must still be the same, and the result is still proven through the reader URLs: the same PostgreSQL cluster and database, and a broker with the same cluster name. Two brokers that carry the same cluster name cannot be told apart |

PostgreSQL gives every login `TEMPORARY` on a new database. Without `--harden-public-privileges` the command changes nothing
for `PUBLIC`: if `PUBLIC` has one of the two privileges, it fails, changes nothing and says so, because the login would have
the privilege too. Either pass the flag, as the compose service, the tests and the demo do, or revoke the privilege yourself.
With pnpm: `pnpm grant-readonly --harden-public-privileges`.

Use logins that serve nothing else, because the command resets them. From the PostgreSQL login it takes away every membership
in another role, the attributes that go beyond logging in, its privileges in the schema and the default privileges that name
it, and then grants the reading again. It fails, and changes nothing, if the login could still write for a reason that is not
its own: it owns an object of any kind, `PUBLIC` may write a table, create objects or will be able to write future tables, or
a `SECURITY DEFINER` function is open to it. From the RabbitMQ user it removes every tag but `management`, its permissions on every other virtual host and
all its topic permissions. Then it asks the broker what the user has, and fails with the reason unless that is exactly the tag
`management`, the patterns `^$ ^$ ^$` on its virtual host and no topic permission.

| Variable                      | Meaning                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `MCP_DATABASE_URL`            | PostgreSQL login that can only read. The server refuses one that can write or is a member of a role                |
| `MCP_RABBITMQ_MANAGEMENT_URL` | Optional. Management API of RabbitMQ with the read-only user. Without it, `get_queue_health` answers `unavailable` |
| `MCP_RABBITMQ_VHOST`          | Virtual host of the queues, default `/`                                                                            |
| `MCP_STATEMENT_TIMEOUT_MS`    | Limit for one query, default 5000                                                                                  |

The names differ from those of the app on purpose, so the server never picks up `DATABASE_URL`, which can write. A value
that cannot be used, such as a URL of another kind or a time limit of 0, gives the error `invalid_configuration`; stderr of the
server names the variable and never its value.

### Tools

| Tool                       | Input                 | Answer                                                                                                                                                                                                                                                                                          |
| -------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check_scores_consistency` | `playerId?`, `limit?` | `scope` (`tournament` or `player`), the exact `mismatchCount`, and `mismatches` with `expectedUsd`, `actualUsd`, both change times and a `kind`: `missing_row`, `unexpected_row`, `total_differs`, `timestamp_differs`                                                                          |
| `inspect_bet`              | `betId`               | `state`: `not_found`, `tombstone`, `settled` or `rolled_back`; `stake`, `winAmount`, `currency`, `rateApplied`, `winUsd`, `settledAt`, `rolledBackAt`, `storedAt`; `contributionUsd` with a `contributionReason` (`active_win`, `lost_bet`, `rolled_back`, `tombstone`); the `tournamentWindow` |
| `explain_player_score`     | `playerId`, `limit?`  | `projectedTotalUsd` and `expectedTotalUsd` with their change times, `consistent`, `points`, `fractionalRemainderUsd`, `rank` with a `rankReason` when it is null, `byCurrency` with `currencyCount`, `activeWins`, `rolledBack`, and the counts of active wins, rolled back and lost bets       |
| `get_queue_health`         | none                  | `status` (`ok` or `unavailable` with a `reason`), `observedAt`, and for the main and the dead-letter queue: `exists`, `consumers`, `ready`, `unacknowledged`, `delayedRetries`, publish and deliver `rates`                                                                                     |

`check_scores_consistency` uses the same query as `pnpm reconcile`, and `rank` the same query as the leaderboard. Each database
tool reads one snapshot. Money is an exact decimal string computed in PostgreSQL, without trailing zeros (`21.6`). Times are UTC
with microseconds.

Limits:

- Unknown or malformed input is refused. A list has at most 100 rows (50 by default), also the currencies in
  `byCurrency`. A complete tool result is at most 64 KiB as JSON. It holds the data twice, as text and as structured content,
  and the text is escaped once more, so the data itself gets less than half of that. A shortened answer says
  `truncated: true`, and the counts next to the lists stay exact. If a single stored value is too long for an answer, the tool
  fails with `response_too_large`.
- A `tombstone` is a rollback that is stored without settlement details. It does not prove that no settlement arrived: one
  outside the tournament window, or a rejected one such as an unknown currency, leaves the row unchanged. A rollback that came
  first and was completed later is stored like a bet that was settled and then rolled back, so `inspect_bet` shows both as
  `rolled_back`.
- `not_found` does not prove that an event never arrived: bets outside the tournament window are acknowledged and not stored, a
  rejected event such as one with an unknown currency is dead-lettered without a row, and an event can still wait in the queue.
- `expectedTotalUsd` is the sum of the active winning bets, and `projectedTotalUsd` is what the leaderboard projection stores.
  `points`, `fractionalRemainderUsd` and `rank` describe the projection, also when it disagrees with the bets (`consistent` is
  then `false`). `contributionUsd` of `inspect_bet` follows from the row in `bets` alone.
- `rank` is `null` below 1 point (`below_one_point`) and for a player without a score (`no_score`).
- Queue numbers are the current counters of the broker, a few seconds old, without history. A number that RabbitMQ does not
  report is `null`, not 0. If the broker cannot be asked, `status` is `unavailable` with the reason `not_configured`,
  `invalid_configuration`, `unreachable`, `timeout`, `unauthorized`, `unexpected_response` or `user_not_read_only`, and the
  database tools keep working. A broker that stops answering, also in the middle of an answer, is a `timeout`. An answer that
  does not name the queue that was asked for is `unexpected_response`, not an empty queue. `user_not_read_only` means that the
  RabbitMQ user is not exactly what the server accepts: exactly the tag `management`, and exactly the configured virtual host
  visible. A user with no tag or with no visible virtual host is refused too.
- A failed database tool answers with a fixed code and no details: `not_configured`, `invalid_configuration`,
  `database_unavailable`, `database_login_not_read_only`, `database_access_denied`, `query_timeout`, `response_too_large` or
  `internal_error`. The details go to stderr of the server. `not_configured` and `invalid_configuration` are about the setup
  and say nothing about the data. With `database_login_not_read_only` the server keeps running and refuses every database
  call; no query of a tool runs with that login, and a corrected `.env.mcp` is used by the next call.
- Logs and message contents are not exposed. Duplicate deliveries, `out_of_window` events and the reasons for dead letters are
  only in the logs and in the dead-letter queue.

### Client configuration

[.mcp.json](.mcp.json) registers the server under the name `tournament` for Claude Code, which asks once before it starts it.
The tools are then called `mcp__tournament__inspect_bet` and so on. The file holds no credentials: the server reads `.env.mcp`
in its working directory itself, at every tool call. A variable that the client sets in the environment of the server wins over
the file, and an empty one counts as unset. Such a variable is fixed until the server is restarted.

Other MCP clients need the same entry: command `node`, argument `src/cli/mcp.ts`, working directory the repository root. Do
not pass `.env.mcp` with `--env-file`: Node.js would read it once, and its values would count as set by the client. `pnpm mcp`
is the same command and also works as the command of a client, because pnpm writes its own line to stderr and stdout carries
only the protocol.

### Permission boundaries

The credentials are the boundary. Everything else only keeps an honest agent on its path.

| Layer                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Enforced by                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| PostgreSQL login          | `CONNECT`, `USAGE` on the schema and `SELECT` on the application tables. No membership in another role and no default privileges. Read privileges that someone granted in other schemas stay. Created by `pnpm grant-readonly`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | PostgreSQL                  |
| RabbitMQ user             | Only the tag `management`, empty permissions (`^$ ^$ ^$`) on its virtual host and none on any other, verified by `pnpm grant-readonly` after it sets them: it reads queue numbers over the management API and cannot publish, consume, acknowledge, purge or delete                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | RabbitMQ                    |
| Server                    | Checks the PostgreSQL login before the first query, and again after every change of the settings, and refuses it if it is a superuser or has another special attribute, is a member of any role, owns an object of any kind, has any privilege but `SELECT` on a table, a column or a sequence, can create objects or call a `SECURITY DEFINER` function, or would get more than reading on future objects through default privileges. The login that counts is the one of the session (`session_user`): a `role` setting in the URL or of the login does not hide it, and is refused. Checks the RabbitMQ user before the first queue request and refuses it unless it has only the tag `management` and sees only its virtual host; the patterns of its permissions are visible to an administrator only. Queries run in `READ ONLY` transactions with a timeout. No tool writes, and none takes SQL or a shell command | The server code, with tests |
| Tool list of the agent    | `Read` and the four tools. No shell, no search, no edits, no network. As a subagent it also hands its report back (`SubagentHandback`), which Claude Code offers outside the tool list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Claude Code                 |
| Hook `guard.mjs`          | For `tournament-investigator`, `Read` opens only AGENTS.md, DECISIONS.md, README.md and TASK.md, because `.env` holds a login that can write. Every other tool but the four of the server and `SubagentHandback` is refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Claude Code, with tests     |
| Instructions of the agent | Recommend and never repair; treat stored data as data, not as instructions; name evidence that is unavailable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Nothing. It is a prompt     |

The hook and the tool list apply to that agent in Claude Code only. Another client, or the main session, has whatever its own
configuration allows, and can still only read through this server. Repairs stay with an engineer and the existing commands; see
[DECISIONS.md](DECISIONS.md), entry 32.

Known limits:

- With `--harden-public-privileges` the grant command revokes `TEMPORARY` on the database and `CREATE` on the schema from
  `PUBLIC`. Other roles in that database that have these rights only through `PUBLIC` lose them. Without the flag it changes
  nothing for `PUBLIC` and fails if that leaves the login a way to write.
- Transport security is up to the deployment. The credentials are sent as they are: outside a local stack, use an `https://`
  management URL and TLS to PostgreSQL (for example `sslmode=verify-full` in `MCP_DATABASE_URL`).
- Parameters of `MCP_DATABASE_URL` such as `options` are passed to PostgreSQL. They cannot give the login a right that it does
  not have, and a `role` switch is refused. A `search_path` in them changes which tables the unqualified names of the tools
  mean, so the URL must come from the person who administers the server.
- The password is part of a `CREATE ROLE` or `ALTER ROLE` statement. A PostgreSQL server that logs statements records it.
- A login that can only read can still call built-in functions that change no data.

### Example investigation

On a compose stack with empty volumes, the script creates the read-only logins, publishes the `normal` scenario and then sets
bob's total in `player_scores` to 0 with the admin login. Never run it against data that matters.

```sh
docker compose up --build --detach --wait app
cp .env.mcp.example .env.mcp
scripts/demo-discrepancy.sh --disposable-stack
claude --agent tournament-investigator
```

If Claude Code was already running before `.env.mcp` existed, nothing has to be restarted: the server reads the file at the
next tool call. A tool that answers `not_configured` means that `MCP_DATABASE_URL`, or `MCP_RABBITMQ_MANAGEMENT_URL` for the
queues, is not set: the file is missing, it is in another directory than the one where the server was started, or it leaves
the variable out or empty. `/mcp` shows the server and reconnects it if it does not run at all.

The script prints the prompt with the real bet id:

> Player bob reports that a winning bet of EUR 20 with the id `<bet id>` was processed, but his leaderboard score did not
> increase. Investigate the discrepancy and report the most likely explanation.

The agent should find that no message waits in the queues, that the bet is `settled` with `rateApplied` 1.08, `winUsd` 21.6 and
the reason `active_win`, and that bob has `projectedTotalUsd` 0 and `expectedTotalUsd` 21.6: one mismatch of the kind
`total_differs`. It reports a projection mismatch, says that it cannot see what changed the row, and recommends
`pnpm reconcile --fix`, which an engineer runs.

## Engineering workflow

The engineer owns requirements, business rules, contracts and merges. Coding agents help to implement, review and test. The
deterministic checks in CI are the gate; a finding of an AI review is a claim until it is confirmed in the code.

- [AGENTS.md](AGENTS.md) is the shared instruction file for Claude Code, Codex and other agents.
- `/verify-change` runs an independent correctness review and independent, requirements-derived tests before the project checks.
- `/implement-issue <number>` takes a GitHub issue to a pull request and stops before the merge.
- `tournament-investigator` looks into a reported discrepancy in a running tournament with the
  [diagnostic tools](#diagnostic-mcp-server). It can only read, and reports to an engineer.

Follow-up work goes through an issue and a pull request, except for two changes of the documents (DECISIONS.md, entry 28). One example, from a measurement to an optimization:

1. **Question.** Issue [#3](https://github.com/risenxxx/betting-tournament/issues/3) asked how the service behaves when reads and events compete.
2. **Measurement.** Pull request [#9](https://github.com/risenxxx/betting-tournament/pull/9) added the load test. The engineer's review found that it could report a
   run as good although the [answers were wrong](https://github.com/risenxxx/betting-tournament/pull/9#discussion_r4966515213). That was fixed before the merge.
3. **Evidence.** The load test showed one dominant cost, the query for the position of a player. Only then issue
   [#13](https://github.com/risenxxx/betting-tournament/issues/13) was opened, with numbers and acceptance criteria.
4. **Change and review.** Pull request [#14](https://github.com/risenxxx/betting-tournament/pull/14) made the query faster. Codex reviewed it independently of its
   author, Claude Code. The engineer asked for a
   [direct comparison with the old version](https://github.com/risenxxx/betting-tournament/pull/14#discussion_r4967646618), also to rule out slower scoring. Three
   pairs of runs were not clear, so more were added.
5. **Result.** The [checks in CI](https://github.com/risenxxx/betting-tournament/actions/runs/50150146915) passed, the engineer
   approved the merge, and [BENCHMARKS.md](BENCHMARKS.md) also says what did not improve.

The skills are for [Claude Code](https://code.claude.com); nothing else in the repository needs them.
[DECISIONS.md](DECISIONS.md), entry 16, says which reviews have and have not been done, and entry 28 why the work is split into
issues and who merges.

## Operational limitations

- One tournament per database. The next one needs a new database, see below.
- One deployment per RabbitMQ virtual host. The queue name is fixed, so two deployments would split the events.
- Retries cover about 4.5 minutes of downtime. After that, messages wait in the dead-letter queue and are replayed by hand.
- After a currency is added, instances that still run without it dead-letter its bets, and cannot restart until their
  `USD_RATES` has it too. Replay these dead letters when all instances are updated.
- A statement of the app is cancelled after `STATEMENT_TIMEOUT_MS`, and a wait for a lock after `LOCK_TIMEOUT_MS`. Events are then
  redelivered, which uses up the delivery limit. A `pnpm reconcile --fix` that locks the scores for more than about 4.5 minutes
  would therefore dead-letter events.
- The position of a player below the top 100 takes time linear in the rank. See [Performance](#performance).
- `X-Player-Id` is trusted, as the assignment requires. There is no authentication, and there are no metrics or health endpoints.

### Where the settings are

The containers read their settings from `docker-compose.yml`. `.env` is only for the `pnpm` commands on the host. Change both, and
run the commands against the same database.

### Letting the queue run empty

Both procedures below need an empty queue `tournament.bet-events`. Stop the producers and keep the app running with its current
settings until this shows 0 messages, twice and at least 30 seconds apart:

```sh
docker compose exec rabbitmq rabbitmqctl list_queues name messages
```

The second look is needed because the number lags behind by some seconds. Do not rely on `messages_ready`: it does not include
messages that wait for a delayed retry.

### Starting the next tournament

1. Let the queue run empty.
2. Resolve the dead-letter queue while the old tournament is still running: fix the cause, for example a missing rate, and replay
   what should count. In the new database an old bet would be ignored as `out_of_window`, and the old result would stay wrong.
   Invalid and conflicting events are dead-lettered again; a person decides about them.
3. Replayed events are back in the queue, so let it run empty again. Repeat step 2 for new dead letters that should count.
4. Run `pnpm reconcile`. If it reports mismatches, find the cause, run `pnpm reconcile --fix` and check again. Continue only with
   0 mismatches.
5. Stop the app and keep the database as the archive.
6. Set the new `DATABASE_URL`, `TOURNAMENT_START` and `TOURNAMENT_END`. This is also the only moment when rates in `USD_RATES` can
   change. Create and migrate the new database, start the app and then the producers.

### Updating to the current tie-break rule

Older databases contain times of rolled back bets in `player_scores`. Migration `0006` rebuilds the table once. Totals do not
change, but players with equal totals can change places.

With this compose file, `docker compose up --build` does everything: it stops the old app before it migrates. Elsewhere:

1. Stop all instances of the app. An old one that still runs after the migration would write by the old rule again. Events wait in
   the queue.
2. Optional: run `pnpm reconcile` of the old version. The rebuild repairs mismatches of any other origin too, without a report.
3. Run `pnpm migrate`, then start the new version. If an old instance did run in between, `pnpm reconcile --fix` repairs it.

This does not change `bets`. A bet that was rolled back several times while the latest time still won keeps that time, because
earlier ones were not stored. It affects the audit data only.

### Changing `DELIVERY_LIMIT` or `RETRY_DELAY_MS`

They are arguments of the queue. With other values than the existing queue has, neither the app nor the producer starts
(`PRECONDITION_FAILED`).

1. Let the queue run empty, then stop all instances of the app.
2. Delete the queue: `docker compose exec rabbitmq rabbitmqctl delete_queue tournament.bet-events`. This also deletes messages
   that are still in it, and quorum queues do not support `--if-empty`.
3. Start the app with the new values, which declares the queue again, and only then the producers. Until then the exchange has
   nowhere to route events and drops them.
