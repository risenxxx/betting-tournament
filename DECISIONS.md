# Decisions

What was decided and why. [TASK.md](TASK.md) holds the assignment; everything here is an interpretation of it or a
technical choice.

Entry numbers are stable identifiers, because tests refer to them. They are grouped by topic, so they are not in order.

**Source** says where a decision came from:

- **Engineer**: set in the brief for the implementation or confirmed later by the engineer responsible for it.
- **Agent proposal**: chosen by the coding agent where the brief was silent. It is documented and tested, but not a
  confirmed business rule.

## Monetary precision

### 2. When is the score rounded?

- **Context:** 1 point is 1 USD, but wins have fractions.
- **Decision:** `player_scores.total_usd` is exact. The API shows `floor(total)`. Ranking uses the exact total.
- **Alternatives:** rounding each bet. It loses value: ten wins of 0.5 USD must give 5 points, not 0.
- **Consequences:** two players can show the same points and have different ranks.
- **Source:** engineer.

### 3. Where does money math happen?

- **Context:** JavaScript numbers are binary floats.
- **Decision:** in PostgreSQL `numeric`, inside the query. The app passes decimal strings checked by a regex. Lint forbids
  `Number`, `parseFloat` and `parseInt` in the modules that handle money.
- **Alternatives:** a decimal library in Node.js; integer minor units, which need a table of decimals per currency.
- **Consequences:** `numeric` multiplication and addition are exact, and the value never leaves the database between
  conversion and total.
- **Source:** engineer.

### 20. How are points represented in the API?

- **Context:** one accepted bet can be worth 18 digits, but JavaScript clients read JSON numbers exactly only up to 2^53.
- **Decision:** a decimal string in `top` and `me`: `"points": "21"`. `rank` stays a number.
- **Alternatives:** a JSON number, which showed 9007199254740993 points as 9007199254740992; both forms side by side.
- **Consequences:** clients must parse the string. Event amounts are strings too, see entry 30: whole numbers are
  exact only up to 2^53, many decimal fractions are not exact at all, and precision that was lost before the service cannot be detected in it.
- **Source:** engineer.

### 30. Are event amounts strings or JSON numbers?

- **Context:** the assignment names `stake` and `winAmount` but not their JSON types. A producer may well send
  `"stake": 10, "winAmount": 20.5`. A JavaScript number cannot hold every decimal exactly: fractions such as 0.1 have no exact
  binary form, and whole numbers are exact only up to 2^53. Amounts may have 18 digits on each side of the point.
- **Decision:** decimal strings only, in events and in `USD_RATES`. A JSON number is never converted, not even one
  that would survive the conversion, such as `10`: an event with one is dead-lettered, and the app does not start with one in
  `USD_RATES`. The log `reason` names the field and the expected form:
  `must be a decimal string such as "20.50", not a JSON number`, then `at stake`. The quick start and a table in README.md
  state the format.
- **Alternatives:**
  - Accept numbers as `JSON.parse` returns them. `9007199254740993` becomes `9007199254740992`, and only about 17
    significant digits survive, without any error.
  - Accept number literals without loss, by reading their source text in a `JSON.parse` reviver (`context.source`, which the
    Node.js version of this repository has, so no dependency is needed). After normalisation `10`, `10.0` and `"10"` would
    give the same payload hash. Rejected for three reasons. It protects only the last step: a producer that calculated in
    floats sends `0.30000000000000004`, and that would be scored as written, while a producer that has to write a string is
    more likely to use a decimal type. There would be two wire forms to test and to document. And it changes the event
    contract, which is a decision for a person.
- **Consequences:** a producer that sends numbers has to change its serialisation, and until then all its events are in the
  dead-letter queue. They are not lost, and the producer can send them again as strings. The service
  cannot prove that a string was not calculated in floats either; it only does not add a loss of its own.
- **What "no floats" means here:** `JSON.parse` does create a JavaScript number for a numeric literal. The schema rejects it
  by its type, before the transaction. No arithmetic, rounding or comparison is done on it, it is not turned into a decimal
  string, and it never reaches PostgreSQL. It is still written to the dead-letter queue as the producer sent it, because the
  broker moves the original bytes. Accepted amounts are strings from the queue to `numeric` (entry 3).
- **Source:** engineer.

## Scoring semantics

### 1. What are points based on?

- **Context:** the assignment says "1 point for every 1 USD of a won bet".
- **Decision:** `winAmount` converted to USD. `stake` is stored for audit only. A lost bet (`winAmount = 0`) gives 0 points.
- **Alternatives:** net win (`winAmount − stake`), which the assignment does not mention and which needs a rule for wins
  smaller than the stake; `stake`.
- **Source:** engineer.

### 21. From what total is a player ranked?

- **Context:** 0.9 USD is 0 points, so ranking any total above 0 would show ranks with 0 points.
- **Decision:** from 1 full point, `total_usd >= 1`, in `top` and in `me`.
- **Alternatives:** any total above 0.
- **Consequences:** fractions keep accumulating, so two wins of 0.5 USD rank a player, and a rollback can take the rank away
  again. Among ranked players the exact total still decides.
- **Source:** engineer.

## Exchange rates

### 4. How do rates work?

- **Context:** rates come from config, and config changes between deployments.
- **Decision:** config holds USD per unit as decimal strings. The applied rate and the resulting `win_usd` are stored on the bet.
  A new bet in an unknown currency is dead-lettered.
- **Rates are fixed for the tournament:** the first start records them in `tournament_rates`, and later starts must agree. A
  recorded rate can be neither changed nor left out. A new currency can be added and is fixed from then on, so that its dead
  letters can still be replayed. Values are compared as `numeric`, so `"1.080"` equals `"1.08"`.
- **Alternatives:** converting with the current rate when reading, which rewrites history; 0 points for an unknown currency,
  which hides lost points; unchecked config, which gives equal bets different points during a rolling deployment without
  reconciliation noticing; versioned rates, which need a rate history; a closed set of currencies, which loses the bets in a
  forgotten one.
- **Consequences:** a rollback subtracts exactly what was added. A wrong rate cannot be corrected by config during the
  tournament. The check runs at startup: an instance that still runs without a new currency dead-letters its bets, but never
  applies another rate.
- **Existing databases:** as for the window in entry 22, the next start records the configured rates. They are not compared with
  the rates on stored bets, so the operator has to do that first:
  `SELECT DISTINCT currency, rate_applied FROM bets WHERE rate_applied IS NOT NULL`. Two rates for one currency mean that the
  totals are already inconsistent, and a person has to decide what to do.
- **Source:** engineer. The two details below are agent proposals.
- **USD:** its rate must be present and equal to 1, otherwise the app does not start. A wrong value would multiply every USD
  win, and neither the constraints nor reconciliation could notice, because they trust the stored rate.
- **Missing rates:** a bet that is already stored is recognised as a duplicate or conflict without a rate. This matters for an
  instance that does not have a new currency yet.

## Tournament boundaries

### 5. Which bets belong to the tournament?

- **Decision:** `TOURNAMENT_START <= settledAt < TOURNAMENT_END`. Others are acknowledged, logged as `out_of_window` and not
  stored.
- **Why:** they are valid events that do not concern this tournament. `settledAt` is used, not the arrival time, so a late
  delivery still counts.
- **Exception:** if a stored bet arrives again with a date outside the window, it is a `conflict`.
- **Limitation:** if the copy outside the window comes first, it is ignored and the other copy is counted. The score is the
  same in both orders, but only one of them reports the conflict.
- **Source:** engineer. The exception is an agent proposal.

### 22. What if the tournament dates change?

- **Context:** a new tournament on the old database would add its points to the old totals, and reconciliation would find
  nothing wrong.
- **Decision:** the first start records the window in a one-row table. A start with other dates fails before it consumes
  events.
- **Alternatives:** relying on documentation; a `tournament_id` on all rows, which is needed for several tournaments per
  database.
- **Consequences:** the app needs the database to start. Dates cannot change during a tournament: bets outside the window are
  not stored, so a wider window could not bring them back.
- **Next tournament:** let the queue run empty, resolve the dead-letter queue, keep the database as the archive and start with a
  new one. README.md has the steps. Events of old bets that arrive later cannot correct the old result: a settlement is ignored as
  `out_of_window`, and a rollback becomes a tombstone in the new database.
- **Existing databases:** a database created before migration `0002` gets an empty table, and the next start records the
  configured window. Stop old instances first, and make sure that it is still the window of the stored bets; this is not
  checked.
- **Source:** agent proposal.

### 29. What is the default tournament window?

- **Decision:** `docker-compose.yml` and `.env.example` set `TOURNAMENT_START=1970-01-01T00:00:00Z` and
  `TOURNAMENT_END=2100-01-01T00:00:00Z`. The application itself has no default: both settings stay required, and the rules of
  entries 5 and 22 are unchanged.
- **Why:** the assignment names no dates. With the former default, December 2026 to December 2027, a valid event of a reviewer's
  own producer with an earlier `settledAt` was acknowledged and ignored, and nothing but a log line showed it. The bundled producer
  hid this, because it uses `TOURNAMENT_START` as the time of its events.
- **Alternatives:** a default in the code, which would let a real deployment start without dates; a window around the current
  date, which still ignores older events.
- **Consequences:** the demo shows `out_of_window` only for times before 1970 or from 2100 on, unless a narrower window is set. A real tournament sets its own dates. Narrowing
  or otherwise changing the window later needs a new database (entry 22), and so does a start on volumes that recorded the former
  default. A test
  compares the two files, and the compose smoke test publishes an event with a `settledAt` of 2020.
- **Source:** engineer.

## Idempotency

### 6. How is an event counted exactly once?

- **Context:** RabbitMQ delivers at least once.
- **Decision:** `bets` is the source of truth with `bet_id` as the key. `player_scores` is a projection updated in the same
  transaction. The message is acknowledged after the commit.
- **Alternatives:** a table of processed message ids. It does not protect against a producer that publishes the same bet
  twice.
- **Consequences:** a crash between commit and ack leads to a redelivery, which finds the bet row and changes nothing.
- **Source:** engineer.

### 7. What if the same `betId` arrives with a different payload?

- **Decision:** it is a conflict: logged and dead-lettered, and the first stored payload stays. A hash on the bet row detects
  it.
- **Alternatives:** ignoring it as a duplicate; overwriting. Either copy could be the wrong one, so a person has to decide.
- **Consequences:** this is the one case where arrival order matters. The hash is taken after normalisation, so `"10.0"` and
  `"10"`, or the same instant in another time zone, are equal. Timestamps have millisecond precision, and a more precise one is
  rejected before it is hashed (entry 31). Their year in UTC must be 0001-9999.
- **Source:** engineer.

## Concurrent updates

### 26. How do concurrent transactions stay correct?

- **Context:** several consumers process events of the same bet and of the same player at the same time.
- **Decision:** every transaction writes its `bets` row first and then the `player_scores` row. The unique `bet_id` makes
  copies of one bet wait for each other. The total changes with an atomic `total_usd + x`, never with read-modify-write.
- **Why `READ COMMITTED`:** after waiting for a concurrent transaction, the next statement must see its result. The level is
  set explicitly, so a changed database default cannot break this.
- **Consequences:** one lock order rules out deadlocks between events. Events of one player are serialised on that player's
  row, which limits the throughput of a single very active player.
- **Source:** engineer (atomic updates in one transaction); the isolation level is an agent proposal.

## Rollback ordering

### 8. What does `bet.rollback` look like?

- **Decision:** `{ betId, rolledBackAt }`. The assignment does not define it, so this is an assumption.
- **Why:** the bet row has everything else. `rolledBackAt` is stored for audit.
- **Source:** engineer.

### 9. What if the rollback comes before the settled bet?

- **Decision:** insert a tombstone: a row with status `rolled_back` and no details. The later `bet.settled` fills in the
  details but keeps the status, so it adds no points.
- **Alternatives:** requeueing until the bet arrives. It gives up at the delivery limit and then counts a cancelled bet.
- **Consequences:** both orders end in the same state. The rollback first tries to insert the tombstone and only then updates a
  settled bet. The insert waits for a concurrent `bet.settled`, so there is no gap in which neither statement sees it.
- **Source:** engineer.

### 23. How long are tombstones kept?

- **Decision:** as long as the database, which means one tournament.
- **Why:** a tombstone is the only thing that stops a later `bet.settled` from counting a cancelled bet, and the event contract
  sets no maximum delivery delay.
- **Alternatives:** deleting after a time limit, which is unsafe; filtering early, which is impossible because `bet.rollback`
  has no `settledAt`.
- **Consequences:** on a shared event stream, every rollback of a bet from outside the tournament leaves a small row. It does
  not affect scores or ranks.
- **Source:** agent proposal.

## Retry and dead-letter policy

### 10. What happens on failures?

- **Context:** some errors can never succeed, others disappear when the database is back.
- **Decision:** an invalid payload, an unknown currency or a conflict is dead-lettered at once. Other errors are redelivered
  with a growing delay (5 s, 10 s, …) up to `x-delivery-limit` = 10, then dead-lettered. The delays are a feature of quorum
  queues since RabbitMQ 4.3.
- **Alternatives:** immediate requeue, which uses up the limit within milliseconds of a database outage; a separate retry queue
  with a TTL, which is more topology to operate.
- **Consequences:**
  - The delays cover about 4.5 minutes of downtime. After a longer outage, messages must be replayed from the dead-letter
    queue.
  - Dead-lettering is `at-least-once`, and the dead-letter queue has no delivery limit: the default would drop a message that
    was looked at too many times.
  - The settings are queue arguments, so changing them needs the queue to be deleted and declared again. README.md has the steps
    that lose no messages. In production they would be a broker policy.
  - The app declares the queues before it listens, so it does not start without RabbitMQ. An outage while it runs affects only
    the events.
- **Source:** engineer (ack after commit, delivery limit, dead-lettering); the delayed retries are an agent proposal.

### 27. How long may the app wait for the database?

- **Context:** a lock held by someone else would block consumers without end. They occupy pool connections that HTTP requests need
  too, and their messages stay unacknowledged.
- **Decision:** connections of the app have a `lock_timeout` (3 s) and a `statement_timeout` (10 s), both configurable. A timeout
  rolls the transaction back and is a temporary failure as in entry 10. `0` is refused, because it means "no limit".
- **Not limited:** `pnpm migrate` and `pnpm reconcile`, which may take long. They use their own connections.
- **Alternatives:** limits for the database role, which would also apply to administrative commands, because both use the same login
  here; a separate pool for HTTP, which isolates the leaderboard but leaves consumers blocked.
- **Consequences:** every timeout uses one delivery. A lock held for longer than the retries last (entry 10), for example by a very
  long `reconcile --fix`, dead-letters events. The leaderboard answers 500 after a timeout. The server enforces the limits, so
  they do not cover a dead network connection.
- **Source:** engineer. The values are an agent proposal.

## Leaderboard ordering

### 11. How are ties ordered?

- **Decision:** `total_usd DESC, last_changed_at ASC, player_id ASC`. Ranks are unique, and whoever reached the total first is
  ahead.
- **Detail:** `last_changed_at` is the latest `settledAt` among the active winning bets: settled, not rolled back, with a win
  above 0. It is not the time of processing, which would give different ranks for the same events and could not be rebuilt from
  `bets`.
- **Rolled back bets** have no effect on points or ties, as if they had never been placed. The time of a player can therefore
  move back. A player without an active winning bet has no row in `player_scores`.
- **Alternatives:** counting the time of a rolled back bet, the rule before
  [issue #2](https://github.com/risenxxx/betting-tournament/issues/2): also deterministic, but a cancelled bet could cost the
  player a rank among equal totals. Ignoring it only when the rollback comes first: ranks would depend on delivery order.
- **Consequences:** every rollback of a winning bet looks up the latest remaining one, under a lock on the score row. If there is
  none, it deletes the row; a settlement that arrives meanwhile waits for the commit and inserts the row again. The index of
  migration `0005` gives the latest bet without reading the others: for a player with 100,000 bets the lookup took 59 ms with the
  index of `0004`, which had to read all of them, and 0.05 ms with the new one (`EXPLAIN ANALYZE`, 1,000,000 bets, PostgreSQL
  19.0). Entries of bets that were just rolled back stay in the index until PostgreSQL cleans them up. Right after one statement
  had rolled back the latest 99,999 bets of a player, the first lookup took 8 ms, the second 0.3 ms.
- **Existing databases:** migration `0006` rebuilds `player_scores` once, so that the new version cannot serve ranks of the old
  rule unnoticed. It runs in one transaction with the new index, before the app starts, and blocks scoring writes meanwhile:
  together 7 s for 5,000,000 bets of 1,000,000 players (PostgreSQL 19.0 in a container, Apple M3 Max).
  - A version of the projection that the app checks at startup was rejected. Refusing to start needs a manual step and leaves the
    service down until someone does it. Rebuilding at startup needs its own exception from the time limits of entry 27, and delays
    the first start. Both add a state that every later version has to maintain.
  - A rebuild at every start was rejected: its cost grows with the number of bets, for something that is needed once.
  - Remaining gap: an old instance that still runs after the migration writes by the old rule. No alternative above prevents this,
    because old versions do not know about a check. README.md, "Updating to the current tie-break rule", has the steps.
- **Source:** engineer. The index and the form of the upgrade are agent proposals.

**Several rollbacks of one bet with different `rolledBackAt`** (engineer): the earliest one is stored, because it is when the bet
stopped counting. It is for audit only and does not affect points or ranks. A repeated or later one is a `duplicate`. An earlier
one is `applied`, because it changes the stored bet. First processed wins was rejected, because the stored bet would depend on
delivery order. Times that were stored before this rule stay, because earlier ones were not kept.

### 31. How precise are event times?

- **Context:** timestamps are normalised with a JavaScript date, which holds milliseconds. Until
  [issue #18](https://github.com/risenxxx/betting-tournament/issues/18) any number of fraction digits was accepted and the digits
  after the third were cut off without a trace. `.000100Z` and `.000900Z` both became `.000Z`: two different settlement times were
  equal in the tie-break, two payloads that differed only there had one hash and the second was a `duplicate`, and the earliest
  `rolledBackAt` could lose its order.
- **Decision:** milliseconds are the supported precision of `settledAt` and `rolledBackAt`. A timestamp with a digit other than 0
  after the third fraction digit is rejected: dead-lettered and logged with the reason, like every invalid event. Further digits
  that are all 0 are accepted, because nothing is lost: `.123000Z` is `.123Z`, with the same normalised value and the same hash.
  `TOURNAMENT_START` and `TOURNAMENT_END` use the same schema, so the app refuses to start with a more precise date.
- **Why:** nothing in the assignment needs more than milliseconds, and one millisecond already decides a tie. Rejecting keeps
  invariant 8: precision is never dropped silently, and a person sees the event in the dead-letter queue.
- **Alternatives:**
  - Rejecting every fraction longer than three digits. Simpler to describe, but it turns away producers that only pad with zeros
    and lose nothing.
  - Keeping microseconds from validation to comparison, which PostgreSQL can store. It needs an own time parser, because a
    JavaScript date cannot hold them. Rows that are already stored stay cut to milliseconds, so a redelivery of an old event with
    microseconds would get another hash and look like a conflict. Not worth it without a business need.
  - Rounding instead of cutting. It still changes the time that the producer sent.
- **Consequences:**
  - Hashes of events with up to millisecond precision do not change, so their redeliveries stay duplicates.
  - A producer that sends microseconds or nanoseconds is now dead-lettered instead of being cut silently. Common sources are
    Python `isoformat()`, Java `Instant.toString()`, Go `RFC3339Nano` and the .NET `"O"` format. Such a producer has to cut or
    round to milliseconds itself, and then the choice is visible on its side.
  - A redelivery of an event that was stored before this rule with digits below a millisecond is dead-lettered too, where it was a
    `duplicate` before. The stored row stays as it is, with the time cut to milliseconds, and the score does not change.
  - Rejected events can be published again with a supported time after a person has decided which one is right.
- **Source:** engineer.

### 13. How is the position calculated?

- **Context:** the endpoint returns the top 100 and the position of one player.
- **Decision:** the top 100 is read from the index on the ordering columns. The position is the number of players ahead + 1.
  Players with a higher total and those ahead among equal totals are counted separately, so the tie-break is not checked for
  everybody (agent proposal). Both queries use one `REPEATABLE READ` snapshot, so `me` cannot contradict `top`.
- **Alternatives:** stored ranks, which change for many rows on every event; a window function over all players.
- **Consequences:** for a player below the top 100, counting is linear in the rank.
- **Vacuum:** the count reads only the index where `VACUUM` has run since the last change. Migration `0007` starts it after 1,000
  updated rows instead of 20% of the table (agent proposal). With 1,000,000 players and 100 events per second this took the mean
  from about 100 to about 60 ms. In the profiles with
  more events and fewer players it has no clear effect.
- **Measured** with `pnpm benchmark` on 2026-12-17: the whole service call, 200 sequential samples per row after 20 warm-up
  calls, PostgreSQL 19.0 in a container with default settings and warm cache, Apple M3 Max. This is latency without concurrent
  load.

| Players   | Request                  | p50     | p95     | p99     |
| --------- | ------------------------ | ------- | ------- | ------- |
| 100,000   | top 100 + rank 100,000   | 5.1 ms  | 5.9 ms  | 6.2 ms  |
| 300,000   | top 100 + rank 300,000   | 13.0 ms | 16.2 ms | 17.1 ms |
| 1,000,000 | top 100                  | 0.4 ms  | 0.6 ms  | 0.8 ms  |
| 1,000,000 | top 100 + rank 500,000   | 21.6 ms | 26.0 ms | 28.8 ms |
| 1,000,000 | top 100 + rank 1,000,000 | 44.1 ms | 51.1 ms | 52.0 ms |

- **Under load:** [BENCHMARKS.md](BENCHMARKS.md). The position query takes nearly all of the SQL time of mixed traffic.
  The load generator is an own script (agent proposal): k6 cannot publish to RabbitMQ without a custom build, autocannon waits
  for responses, and neither can check the scores afterwards.

- **Source:** engineer.

### 14. Why not a Redis sorted set?

- **Decision:** not now. PostgreSQL with an index is enough for the top 100, a second store needs its own consistency story, and
  sorted set scores are floats.
- **Revisit when:** position queries take more than about 50 ms at p95, or reads compete with scoring writes. Redis would then be
  a read cache, never the source of truth.
- **State:** under the load of [BENCHMARKS.md](BENCHMARKS.md), reads competed with
  scoring from 300,000 players on, and the p95 of position queries was probably above the limit. Issue #13 made the query faster,
  but did not change how its cost grows. Whether reads still hold up scoring after it was not measured. What to do next is an open question below.
- **Source:** engineer.

### 15. Can `X-Player-Id` be trusted?

- **Decision:** yes, only because the assignment says so. It is checked for format and nothing else.
- **Consequences:** anyone can send any header. In production the player would come from a JWT verified at the gateway.
- **Source:** engineer.

## Reconciliation

### 12. How do we know the projection is right?

- **Decision:** `pnpm reconcile` compares it with `bets`; `--fix` rebuilds it. `CHECK` constraints refuse negative totals and a
  `win_usd` that does not match the stored rate.
- **Consequences:** the check is one statement and sees one snapshot. The rebuild blocks scoring writes while it runs, and the
  leaderboard keeps showing the old rows until it commits. Reconciliation trusts `bets`, so it cannot find a wrong rate.
- **Source:** engineer.

## Operational limitations

### 19. Who runs the migrations?

- **Decision:** a one-off `migrate` service that the app waits for. There are no `down` migrations; mistakes are fixed with a new
  one.
- **Why:** several app instances should not migrate on startup, and the app does not need DDL rights.
- **Limitation:** in the compose file both use the same PostgreSQL login. In production the app would get its own role that
  cannot change the schema or delete from `bets`.
- **Source:** agent proposal.

Out of scope on purpose: authentication, Swagger UI, Kubernetes manifests, an outbox in the producer (it is a test tool),
metrics, health endpoints and leaderboard pagination.

## Open questions

The assignment does not answer these. Each has the simplest safe choice and its alternatives. Changing one is a decision for a
person.

| Question                                              | Current choice                                                  | Alternatives                                                                   |
| ----------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Are amounts strings or JSON numbers?                  | Strings only; numbers are dead-lettered                         | Accept numbers as floats, or read their literals without loss; see entry 30    |
| Does a rollback count after the tournament has ended? | Yes, always                                                     | Freeze results at the end, or after a grace period, before prizes are paid     |
| Can a rolled back bet be settled again?               | No: the same payload is a duplicate, a different one a conflict | A version number in the events                                                 |
| Can the dates change during a tournament?             | No                                                              | Allow a later end, if ignored bets can be sent again                           |
| What do ids look like?                                | 1–64 characters of `A-Z a-z 0-9 . _ : -`                        | UUID only                                                                      |
| Which rate applies: at settlement or at processing?   | One fixed rate per currency for the whole tournament            | A rate history looked up by `settledAt`                                        |
| How are dead letters replayed?                        | By hand. They keep their routing key and reprocessing is safe   | A replay command, alerting on the queue length                                 |
| More than one tournament?                             | One per deployment                                              | A `tournaments` table and a `tournament_id` in the projection key              |
| How to serve positions to many more players?          | Count the players ahead, see entries 13 and 14                  | Redis as a read cache, counters per range of totals, a limit on parallel reads |

## Development workflow

### 16. Who reviews the code?

Five different things are easily mixed up:

| Kind                                                         | Status in this repository                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Review by the engineer responsible for the implementation    | Done for the initial implementation and its tests. Required before every merge        |
| Independent review by a second person                        | Not done. Nobody else has checked this code                                           |
| Independent AI-assisted review, in a context of its own      | Claude Code agents and Codex reviewed the initial implementation. Findings are claims |
| Third-party AI review: CodeRabbit                            | Comments on pull requests, in addition to the reviews above. Findings are claims      |
| Automated verification: lint, types, tests, mutations, smoke | Runs in CI on every pull request                                                      |

In a team, paths that move money (scoring, rollback, currency conversion, migrations) would need code-owner approval from a
second person. Automated checks and AI reviews reduce the risk of its absence, but do not replace it.

CodeRabbit is a second opinion from outside: it does not share the instructions, the agents or the conversation that produced the
change. It does not approve anything, and a pull request can be merged without waiting for it. In a company, an internal review
agent could have this role, for example one that knows the standards of the company and keeps private code inside.

### 18. How is the code built without the Nest CLI?

`swc` builds and `tsc` only checks types, because the Nest CLI brings its own TypeScript 6. Dependencies are injected with
explicit `@Inject()`, so no decorator metadata is needed. TypeScript 7 has no JS API, so the `tsconfig.json` rewrite of Stryker
is switched off in `stryker.config.json`.

### 24. How are agents used?

- **Decision:** three project agents and two skills, all native to Claude Code. `consistency-reviewer` can only read.
  `test-engineer` derives expected results from the requirements. The main session judges their findings and fixes what is
  confirmed. `tournament-investigator` is not part of the development loop: it looks into a running tournament through the
  read-only MCP server (entry 32) and reports to an engineer. AGENTS.md holds the rules for any agent.
- **Why:** an author tends to test what the code does instead of what it should do. Separate contexts keep the review and the
  tests independent of the fix and of each other.
- **Limits:** the tool lists of the reviewer and the investigator are enforced. "Test files only" is enforced for edits by a
  hook, and is only an instruction for shell commands. The same hook limits which files the investigator can read. None of
  this is a security boundary; for the investigator, the credentials are (entry 32).

### 25. What decides that a change is good?

- **The checks in CI** decide whether it can be merged. They give the same answer every time and cannot be argued with. An AI
  review can miss a defect or report one that does not exist, so it is an addition, not a gate.
- **The engineer** decides about requirements, business rules, contracts and the merge itself. An agent that finds an undefined
  rule keeps the documented behaviour and asks.

### 28. Why issues and separate pull requests with one engineer?

- **Decision:** after the initial implementation, every follow-up got an issue and a pull request of its own. An issue states the
  problem, the evidence and the acceptance criteria before the work starts. The pull request holds the results, the discussion and
  the checks. An issue for an optimization needs a measurement first.
- **Why:** an agent starts with little context, so the goal must be written down where the engineer can correct it. Small pull
  requests can be reviewed and rejected one by one. Independent tasks could also run in parallel, each in its own Git worktree.
- **Merges:** the engineer decides about every merge. For the follow-up pull requests the engineer gave the permission in the
  chat with the agent, naming them, and the agent then ran the merge command. AGENTS.md forbids this to an agent and names no
  exception, on purpose: only the engineer can make one, for a named pull request. GitHub shows the account of the engineer in
  both cases, because the agent uses it.
- **Exceptions:** two changes of the documents have no issue, pull requests #10 and #15. The commit of #10 was pushed to `main`
  directly, as the engineer allowed, and GitHub then marked the pull request as merged.
- **Source:** engineer.

### 32. How can an agent investigate a running tournament?

- **Context:** finding out why a score looks wrong needs the schema, several queries and the queue state. A shell or the
  database login of the app would give an agent far more than that.
- **Decision:** a separate MCP server over stdio with four read-only domain tools, and the agent `tournament-investigator`
  that uses them. The server is not part of the HTTP app, which works without it. `check_scores_consistency` shares its query
  with `pnpm reconcile`.
- **Read-only by credentials, not by instructions.** The server gets a PostgreSQL login with `SELECT` on the application
  tables. The grant command does not remove read privileges in other schemas. The server refuses to query with a login that could write: a superuser or another special attribute, a
  membership in any role whatever its `INHERIT` and `SET` options are (`SET ROLE` reaches what is not inherited, and the
  predefined roles such as `pg_write_all_data` are roles too), the ownership of an object of any kind (PostgreSQL records every owner in `pg_shdepend` for `DROP OWNED`, so relations, functions, types, collations, publications, large objects, other databases and the rest are covered in one pass), any privilege but `SELECT` on a table, a column
  or a sequence, also through `PUBLIC` (`REFERENCES` and `TRIGGER` change how a table behaves for its writers, `MAINTAIN`
  refreshes a materialized view), the right to create objects, a `SECURITY DEFINER` function it may call, or default
  privileges that would give it or `PUBLIC` more than reading on objects created later. The login that is checked is the one
  of the session, `session_user`: a `role` setting in the options of the URL or of the login changes `current_user` only, the
  session can undo it with `RESET ROLE`, and it is refused by itself. `session_authorization` cannot be set at connection
  start. Its
  RabbitMQ user has only the tag `management`, empty permissions on its virtual host and none on any other, so it reads queue
  numbers over the management API and cannot publish, consume, acknowledge, purge or delete. The grant command reads this
  state back from the broker and fails unless it is exact. The server checks before its first queue request what the user
  can see of itself: `/api/whoami` for the tags and `/api/vhosts`, which lists the virtual hosts where it has permissions.
  The patterns of the permissions are readable by an administrator only, so the server cannot check them. Its variables have their own names (`MCP_DATABASE_URL`), so it never uses the login of the app. The same CLI creates the
  RabbitMQ user when it gets the management API with an administrator.
- **Why corrective operations stay outside:** rebuilding scores or replaying dead letters through an agent would need an
  approval for every single action, by a person, bound to the exact operation, environment and parameters, short-lived and
  usable once, and given with credentials the agent never has, for example a signature from another device or a security key.
  That is infrastructure of its own, with authentication, audit and recovery. Without it, a tool that writes is only as safe as
  a prompt. Repairs stay with an engineer and the existing commands.
- **Alternatives:**
  - _Tools inside the HTTP app:_ ties diagnostics to the lifecycle and the write login of the app.
  - _The v1 SDK package:_ it is in maintenance. The server uses the v2 packages of the official TypeScript SDK
    (`@modelcontextprotocol/server`), in version 2.5.0: 2.6.0 was one day old, and the check of pnpm for the age of a release
    refuses it. The check was not relaxed.
  - _Creating the login in a migration:_ roles belong to the whole cluster, not to the database, and the password would be in
    a committed file. _In an init script of the image:_ it runs only on empty volumes, and before the tables exist. So a CLI,
    `pnpm grant-readonly`, creates it, and the one-off compose service `grant-readonly` runs that after the migrations. The
    app does not depend on the service, so `docker compose up app` does not run it.
  - _Refusing a login that is a member of a role, instead of revoking the membership:_ the logins are dedicated to the server,
    and the command already revokes everything before it grants, so it revokes memberships, other tags and permissions on
    other virtual hosts too, and default privileges that name the login. It refuses only what does not belong to the login and may be needed by others: a privilege of
    `PUBLIC`, also a default one, the ownership of an object, a `SECURITY DEFINER` function. Then it changes nothing and names
    the reason. The default right of everyone to run new functions is not refused: PostgreSQL gives it without any entry, and a
    function runs with the rights of its caller unless it is `SECURITY DEFINER`, which the check sees once it exists.
  - _Relying on role defaults such as `default_transaction_read_only`:_ a session can switch them off. Grants cannot be
    changed by the login they limit. The defaults are set too, and the server opens `READ ONLY` transactions with its own
    timeout, but only the grants count.
  - _The RabbitMQ tag `monitoring`:_ it sees all connections and channels. `management` with empty permissions is enough for
    the queue numbers.
  - _A tool that runs any `SELECT`:_ it cannot be bounded or tested, it lets the agent do money math outside the scoring rules,
    and it reads every column that is added later.
  - _Exposing logs:_ they hold what the tools lack (duplicates, `out_of_window`, reasons for dead letters), but there is no log
    store here, and raw event text is untrusted input. The agent names them as evidence for an engineer to get.
- **Consequences:**
  - `inspect_bet` has three stored states and `not_found`, not the four cases the issue asks for. A rollback that came first
    and was completed later is stored exactly like a bet that was settled and then rolled back (entry 9), so it is reported as
    `rolled_back`. Telling them apart would need a new column, which changes how bets are written.
  - `not_found` proves nothing: a bet outside the window is acknowledged and not stored (entry 5).
  - Queue numbers are the current counters of the broker, a few seconds old, without history. A missing number is `null`,
    not 0.
  - Answers are bounded: at most 100 rows in every list and 64 KiB for the complete tool result as JSON, with
    `truncated: true`, and a statement timeout. The result holds the data as text and as structured content, for clients
    that read only one of them, so the data itself gets less than half of the limit. A single
    stored value that is too long gives the error `response_too_large`, not a larger answer. An error is a fixed code without
    the message of the database.
  - A queue answer must name the queue that was asked for. Anything else is `unexpected_response`, not a queue without
    numbers.
  - The login reads an explicit list of tables. A new table is not readable until it is added and the grant runs again.
  - PostgreSQL gives everyone `TEMPORARY` on a database, so a new login has it through `PUBLIC`. Revoking it changes other
    applications of the same database, so the grant command does it only with `--harden-public-privileges`, together with
    `CREATE` on the schema. Without the flag it changes nothing for `PUBLIC`, fails, is rolled back and says what to do. The
    compose service, the test setup and the demo pass the flag: their database serves nothing else.
  - The grant command compares the hosts and effective ports of its admin and reader URLs before it changes anything, and
    refuses a difference unless `--allow-different-endpoints` is given. Equal URLs are not proof either, so it always proves
    the result with the reader URLs: it connects with `MCP_DATABASE_URL`, compares the system identifier of the cluster and
    the database name with those of the admin connection, and runs the check of the server there; it asks RabbitMQ who the
    user is with `MCP_RABBITMQ_MANAGEMENT_URL` and compares the cluster name with the one of the admin URL. For the broker
    this is a check and not a proof: two brokers with the same cluster name pass, and the monitoring user gets no wider
    permissions for a stronger one. With different endpoints the operator confirms that they are one cluster. The grant is one transaction and is rolled back when it fails. The proof
    runs after the commit, because an uncommitted login cannot connect; if it fails, the command fails without a success
    message and the login stays where it was made, able to read only. The broker has no transaction: its user is set up
    after PostgreSQL, step by step, so a failure in between leaves the PostgreSQL login made and the broker user partly
    changed. The command is idempotent, and running it again is the repair.
  - The server starts without a configuration and reads `.env.mcp` at every tool call. A client shows only "Connection
    closed" for a server that exits, and the client is often started before the file exists. Until `MCP_DATABASE_URL` is set
    the database tools answer `not_configured`; a value that cannot be used gives `invalid_configuration`, with the name of
    the variable on stderr only. A variable that the client sets wins over the file. Reading at every call, not only while
    unconfigured, is the simpler rule: the settings in use are always those of the file as it is now. A connection is
    replaced when its own settings change, and the new one must pass the read-only check before any query.
  - A login that can write no longer ends the process. It is refused at every call with `database_login_not_read_only`, so
    a corrected file is picked up. The only statement that runs with such a login is the check itself, which reads the
    catalogs; no query of a tool does.
  - Transport security is up to the deployment. The server sends the credentials as the URLs say, like the app does with
    `DATABASE_URL` and `RABBITMQ_URL`: plain HTTP to the management API is fine inside the compose network and not across
    hosts. Outside a local stack, use an `https://` management URL and TLS to PostgreSQL.
  - The password is part of a `CREATE ROLE` or `ALTER ROLE` statement, so a server
    that logs statements records it. A login that can only read can still call built-in functions that change no application data, such as `lo_creat`.
  - The limit of the checks: they cover the ways to write that are known here, in the current database, at the time of the
    grant and of the first query after each server start or change of the settings. An administrator can add a new one
    afterwards, and it is found only at the next start.
    Other databases of the cluster are not checked: `PUBLIC` can connect to them unless that is revoked there.
  - A `tombstone` is a rollback stored without settlement details, not proof that no settlement arrived: one outside the
    window or a rejected one leaves it unchanged (entries 5, 9). `points`, the fractional remainder and `rank` of
    `explain_player_score` describe the projection, also when it disagrees with the bets.
  - The agent's tool list and the hook that limits its `Read` are guardrails of Claude Code. The hook also allows
    `SubagentHandback`, with which a subagent returns its report; without it the investigation ends without an answer. Another MCP client has neither
    and still cannot write.
- **Source:** engineer for the goal, the four tools and the read-only rule. Agent proposal for the technical choices and for
  the three bet states.

### How the workflow developed

The engineer's brief fixed the data model, the main rules above and the guardrails. The code, tests and documents were written
with Claude Code from that brief.

The initial implementation focused on transactional correctness, event processing and reliable scoring. The engineer then
reviewed it by hand and, in parallel, with other models. That led to nine findings and to the workflow in entry 24. A later
review with Codex found no error in the totals, but gaps in the tests, the validation and the producer.

One finding shows how it works. A bet that was already accepted was dead-lettered on redelivery if its currency had been removed
from the rates. `consistency-reviewer` traced the sequence, and `test-engineer` independently wrote a test that failed with
`no USD rate configured for currency "EUR"`. Then `settle` was changed to look for a stored bet before it rejects a missing rate.
In the same round the reviewer also reported that tests contradicted the code. That was rejected: it had read the unfinished work
of the other agent, and the skill now tells it to ignore that.

After the implementation was published as a pull request, it went through two kinds of review there. CodeRabbit comments were
checked against the code one by one: most were accepted, and one was rejected, because it would have made ranks depend on delivery
order. The engineer's own review then changed two rules, the fixed exchange rates (entry 4) and the earliest rollback (entry 11),
and added the time limits (entry 27). Where a comment left a business question open, the agent presented the options and the
engineer chose.

The work after that went through issues (entry 28). Two of them were about the tests themselves: the audit in
[#6](https://github.com/risenxxx/betting-tournament/issues/6) and the property test in [#5](https://github.com/risenxxx/betting-tournament/issues/5). New checks were tried against
deliberate defects, to see that they fail. The load test of [#3](https://github.com/risenxxx/betting-tournament/issues/3) led to the only optimization,
[#13](https://github.com/risenxxx/betting-tournament/issues/13). The engineer asked for a direct comparison of the versions before it was merged. The README follows
this example step by step.

The agent ran on the engineer's machine and was started by hand after each round of comments. That was the simplest setup for a
project of this size. The loop itself, from review comment to failing test, fix, independent review, CI and reply in the thread,
does not depend on that: an implementation agent in the cloud could be triggered by the same comments. This repository shows the
process, not such an automation.
