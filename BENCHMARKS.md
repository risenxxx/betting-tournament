# Load test

`pnpm benchmark:mixed [profile...] [--option=value...]` runs the whole application under load. It needs a Git checkout with the dependencies from the README and a running Docker with its command line tool, on macOS or Linux. It starts its own PostgreSQL and RabbitMQ containers and removes them at the end. It never reads `.env`. It is optional and not part of CI, because the numbers depend on the machine.

```sh
pnpm benchmark:mixed smoke                          # 7 seconds, to see that it works
pnpm benchmark:mixed mixed contention --repeat=3
pnpm benchmark:mixed read --players=500000 --rps=100 --json=result.json
pnpm benchmark:mixed mixed --statements             # also the most expensive SQL statements
```

## Summary

Measured on 2026-12-17 with one app instance. These are results of one laptop, not guarantees. This summary, [Results](#results) and [SQL time](#sql-time) describe the state before [#13](https://github.com/risenxxx/betting-tournament/issues/13). [Faster position query](#faster-position-query) has the numbers after it.

- **The position of a player is the limit for reads.** This one query used 95-99% of the SQL time in `mixed`, `contention` and `large`. It counts all players ahead, so its cost grows with the number of players, see [SQL time](#sql-time). With 1,000,000 players, 50 requests per second keep 4 CPU cores of PostgreSQL busy.
- **Reads can hold up scoring.** `contention` and `large` run close to the limit of this machine. When position queries used 6 or more of the 8 CPU cores of the containers, only about half of the events were processed in time, and the rest waited in the queue for up to 30 s.
- **Reading the top 100 is not a problem:** 0.06-0.13 ms.
- **Writes are cheap, but not steady.** 1,000 events per second need about half a CPU core of PostgreSQL. In a burst, one instance processed about 1,600-1,900 events per second. From 1,000 events per second on, processing sometimes pauses and a backlog of up to 3,200 events builds up and drains again. This also happens without any reads.
- **The final state was correct in every run.** No event was lost, counted twice or dead-lettered.

## Results

Latency is p50 / p95 / p99 in ms. HTTP had no errors or timeouts and reached the requested rate in every run. Profiles with three runs show the range.

| Profile                       |   Players |                 Events/s | Requests/s | HTTP latency              | Event latency                           |  Max. backlog | PostgreSQL CPU cores |
| ----------------------------- | --------: | -----------------------: | ---------: | ------------------------- | --------------------------------------- | ------------: | -------------------: |
| `read`                        |   100,000 |                        0 |         50 | 10 / 18 / 22              |                                         |               |                  0.3 |
| `bottom`                      |   100,000 |                        0 |         50 | 10 / 11 / 12              |                                         |               |                  0.4 |
| `write`                       |   100,000 |                      500 |          0 |                           | 4 / 9 / 31                              |            31 |                  0.2 |
| `mixed` (3 runs)              |   100,000 |                      500 |        100 | 15 / 31-32 / 35-36        | 5 / 11-19 / 57-162                      |        33-115 |                  1.4 |
| `hot`                         |   100,000 |                      500 |         50 | 11 / 23 / 26              | 4 / 64 / 165                            |            50 |                  0.7 |
| `ties`                        |   100,000 |                      100 |         50 | 13 / 26 / 30              | 6 / 11 / 15                             |             0 |                  0.6 |
| `burst` (3 runs)              |   100,000 | 200, then 3,000 for 10 s |         50 | 14-15 / 31 / 40-44        | 2,300-3,200 / 5,900-7,700 / 6,300-8,000 | 11,300-13,500 |                  0.9 |
| `contention` (3 runs)         |   300,000 |                    1,000 |        100 | 26-45 / 102-119 / 125-172 | 8-12 / 238-2,451 / 707-3,056            |     880-3,200 |              3.7-4.9 |
| `contention --rps=0` (3 runs) |   300,000 |                    1,000 |          0 |                           | 6 / 11-516 / 401-1,587                  |     790-2,080 |                  0.5 |
| `large`                       | 1,000,000 |                      100 |         50 | 81 / 197 / 217            | 7 / 15 / 22                             |             0 |                  4.0 |

The backlog is the highest number of ready messages. In addition, up to 10 messages (`PREFETCH`) are delivered and not acknowledged. The app finished the last event within 0.1 s after the end of each run, also after the burst, which ends 30 s before the run does.

### SQL time

Measured separately with `pnpm benchmark:mixed mixed contention large --duration=60 --repeat=3 --statements`. The values are differences between the end and the start of the measured phase, so neither the warm-up nor the checks of the benchmark are included.

| Profile      | Position query, mean per run | Its share of the SQL time | PostgreSQL CPU cores | Requests p95         | Events p95        |
| ------------ | ---------------------------- | ------------------------: | -------------------- | -------------------- | ----------------- |
| `mixed`      | 15 / 16 / 16 ms              |                       95% | 1.5 / 1.5 / 1.5      | 32-33 ms             | 19-129 ms         |
| `contention` | 68 / 83 / 71 ms              |                    97-98% | 5.7 / 6.0 / 5.5      | 128-195 ms           | 0.5 / 29 / 9 s    |
| `large`      | 230 / 114 / 100 ms           |                     99.5% | 6.6 / 4.7 / 4.2      | 1,138 / 229 / 207 ms | 32 / 0.1 / 0.02 s |

The laptop was in normal use during these runs, unlike during those above, and the first run of `large` also has a higher delay of the generator (7 ms at p95). They are therefore slower. They show what happens when the CPU runs out, and not a typical latency. All events were processed in the end, and all final states were correct.

### Faster position query

Two changes of #13, each compared in alternating runs on the same machine, with `--statements`. All final states were correct.

**1. Two counts instead of one.** The query checked the tie-break for every player ahead. Now it counts the players with a higher total, and separately those ahead among equal totals. Three pairs, `--duration=60`:

| Profile      | Position query, mean: before | after                 | Requests p95: before | after              |
| ------------ | ---------------------------- | --------------------- | -------------------- | ------------------ |
| `mixed`      | 17.6 / 15.2 / 15.2 ms        | 12.7 / 12.9 / 12.9 ms | 40 / 32 / 32 ms      | 30 / 28 / 28 ms    |
| `contention` | 209 / 69 / 61 ms             | 70 / 55 / 59 ms       | 5,505 / 130 / 114 ms | 156 / 104 / 117 ms |
| `large`      | 105 / 99 / 97 ms             | 79 / 75 / 78 ms       | 220 / 206 / 204 ms   | 172 / 164 / 172 ms |

`mixed` and `large` improve in every pair. `contention` does not show a clear difference: in the first run before the change, the CPU was used up and 14.5% of the requests failed with a 5xx, and the other two pairs are close to each other. The laptop was in normal use, and a test run overlapped with part of the third pair.

**2. Earlier `VACUUM` of `player_scores`,** after 1,000 updated rows instead of 20% of the table (migration `0007`). Inserted rows alone keep the default threshold. The count reads only the index as long as `VACUUM` has run since the last change of a page. Otherwise it also visits the table. The share of such entries is a lower bound: PostgreSQL does not count visits that find an outdated row version. Both columns already have the first change, `--duration=90`:

| Profile               | Index entries that needed the table: before |  after | Position query, mean: before | after           | Requests p95: before | after              |
| --------------------- | ------------------------------------------: | -----: | ---------------------------- | --------------- | -------------------- | ------------------ |
| `large` (3 pairs)     |                                         36% | 19-21% | 100 / 102 / 96 ms            | 57 / 62 / 64 ms | 222 / 231 / 217 ms   | 136 / 134 / 136 ms |
| `mixed` (1 pair)      |                                         97% |    95% | 13.4 ms                      | 13.7 ms         | 28 ms                | 29 ms              |
| `contention` (1 pair) |                                         96% |    92% | 56 ms                        | 53 ms           | 104 ms               | 101 ms             |

In `large`, PostgreSQL used 2.4-2.7 CPU cores instead of 4.0-4.2. `mixed` and `contention` do not benefit: they change the table faster than autovacuum, which looks once a minute by default, can follow. The runs of the two tables have different durations and cannot be compared with each other.

**Events.** In `large`, the event p95 stayed at 12-17 ms. In `mixed` and `contention` it varies more between equal runs than between the versions, so an effect on scoring is not shown.

**What stays.** The cost still grows with the number of players ahead. The changes move the limit and do not remove it.

### What is known and what is not

Measured:

- The position query dominates the SQL time (`--statements`). Reads become slower with the number of players and while events are processed: p95 is 18 ms without events and 31 ms in `mixed`, which also has twice the requests.
- The pauses of processing do not need HTTP traffic. They come at a load of PostgreSQL of about half a core, so a lack of CPU does not explain them. With reads, the median of the p95 is higher, but the runs differ a lot.
- Waiting for a score row is rare: at most 1 blocked connection in `contention` and 4 in `hot`, where five players get 90% of the bets. The pool of 20 connections was full in less than 1% of the samples.

Not proven: the pauses look like waiting for the disk, for example checkpoints of PostgreSQL with default settings or the log of the RabbitMQ queue, on the virtual disk of Docker. Neither was measured.

DECISIONS.md, entry 14, names a limit of about 50 ms at p95 for position queries. Their p95 was not measured separately, but in `contention` and `large` already their mean is above it. The entry also names reads that compete with scoring. Both conditions are met from 300,000 players on at this load.

## Method

- **Own runner instead of k6 or autocannon.** k6 cannot publish to RabbitMQ without a custom build, and autocannon waits for a response before it sends the next request. Neither can check the scores afterwards.
- **Open loop.** Every request and event has a planned time, and latency counts from it. A slow response does not delay the next request and cannot hide the waiting (coordinated omission). The delay of the generator itself was 1.1-1.6 ms at p95.
- **Event latency** ends with the log line of the app, after the commit. The confirmation of the broker for a publish is not counted as processing. Copies are not measured separately.
- **Load.** About 80% settlements (a fifth of them lost), 15% rollbacks and 5% copies, with a fixed seed. 20% of the requests ask for one of the last 100 players, the others mostly for a random one, some without a player. The first 10 s are warm-up and not measured.
- **Correctness.** After each run, every bet and every total is compared with a model that counts in integers, every event must have its outcome in the log exactly once per delivery, the dead-letter queue must be empty and reconciliation must find nothing. Reconciliation alone is not enough: it does not notice an event that is missing in both tables.
- **Answers.** Under load, every answer must be plausible: size and order of the top, and a position that fits. When the load has ended, the whole top and the positions of about 100 players are compared with the model. An implausible answer under load or a wrong one afterwards fails the run. A position that is wrong but plausible can go unnoticed under load, because the exact one changes all the time. This check was added after the runs of the first table.
- **Failed load.** Errors and timeouts are a result and are reported. A run in which no request or no event got through is marked as failed, and the command exits with an error.

## Environment

- Apple M3 Max with 14 cores and 36 GiB, OrbStack 29.8.2 with 8 CPUs and 24 GiB for containers. Generator, app and containers share the machine.
- Node.js 26.15.0, `postgres:19.0-alpine3.25` and `rabbitmq:4.4.2-management-alpine` with default settings and no resource limits.
- One app instance, `PREFETCH=10`, 20 database connections.
- Application code of commit `13b14fb`, except for [Faster position query](#faster-position-query).

## Limitations

- The load generator and the services share one machine, so their CPU use affects each other. There is no network latency.
- Each profile ran for one or two minutes. This says nothing about the growth of the tables over days.
- Most profiles ran once. Their numbers show the order of magnitude, not small differences.
