# Load test

`pnpm benchmark:mixed [profile...] [--option=value...]` runs the whole application under load. It needs a Git checkout with the dependencies from the README and a running Docker with its command line tool, on macOS or Linux. It starts its own PostgreSQL and RabbitMQ containers and removes them at the end. It never reads `.env`. It is optional and not part of CI, because the numbers depend on the machine.

```sh
pnpm benchmark:mixed smoke                          # 7 seconds, to see that it works
pnpm benchmark:mixed mixed contention --repeat=3
pnpm benchmark:mixed read --players=500000 --rps=100 --json=result.json
pnpm benchmark:mixed mixed --statements             # also the most expensive SQL statements
pnpm benchmark:mixed large --explain                # a diagnostic run, see Method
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

#13 changed the query and the autovacuum settings of `player_scores`. The final comparison below measures both together, the [steps](#the-two-steps) show what each one does.

#### Before and after, both changes

Alternating runs of the version before #13 and of the new one, `--duration=90 --statements`. Each value is one run, in the order of the pairs. Latency is in ms.

| Profile      | Version | Position query, mean | Requests p50 | Requests p95    | Requests p99    | Events p50 | Events p95         | Events p99          | Max. backlog        | PostgreSQL CPU cores |
| ------------ | ------- | -------------------- | ------------ | --------------- | --------------- | ---------- | ------------------ | ------------------- | ------------------- | -------------------- |
| `mixed`      | before  | 15 / 15 / 16 ms      | 15 / 15 / 16 | 32 / 32 / 33    | 36 / 37 / 38    | 5 / 5 / 5  | 12 / 19 / 23       | 99 / 453 / 133      | 65 / 324 / 121      | 1.4 / 1.4 / 1.5      |
| `mixed`      | after   | 12 / 13 / 13 ms      | 13 / 13 / 13 | 26 / 28 / 27    | 30 / 48 / 33    | 5 / 5 / 5  | 11 / 43 / 70       | 36 / 229 / 268      | 35 / 140 / 147      | 1.2 / 1.2 / 1.2      |
| `contention` | before  | 52 / 49 / 50 ms      | 32 / 32 / 33 | 122 / 107 / 109 | 157 / 127 / 134 | 39 / 9 / 7 | 6,426 / 1,275 / 75 | 6,663 / 1,909 / 609 | 6,813 / 2,096 / 844 | 4.4 / 4.2 / 4.3      |
| `contention` | after   | 41 / 51 / 41 ms      | 23 / 43 / 23 | 93 / 96 / 95    | 115 / 116 / 124 | 6 / 9 / 7  | 22 / 2,978 / 1,365 | 94 / 3,873 / 2,049  | 265 / 4,119 / 2,156 | 3.6 / 4.4 / 3.7      |
| `large`      | before  | 109 / 109 / 112 ms   | 86 / 87 / 88 | 238 / 238 / 242 | 274 / 267 / 280 | 8 / 8 / 7  | 16 / 16 / 16       | 22 / 23 / 23        | 0 / 0 / 0           | 4.5 / 4.5 / 4.6      |
| `large`      | after   | 62 / 54 / 52 ms      | 49 / 44 / 42 | 150 / 126 / 129 | 180 / 154 / 150 | 7 / 7 / 6  | 12 / 12 / 12       | 19 / 17 / 19        | 0 / 0 / 0           | 2.6 / 2.3 / 2.2      |

In every run, the app answered the requested number of requests per second (100, 100 and 50) without a single error and processed the published number of events per second (500, 1,000 and 100). Every final state was correct.

- **Reads are faster** in every pair of every profile by requests p95.
- **Events:** no slowdown of scoring is visible in `mixed` and `large`. In `large`, the p95 went from 16 to 12 ms. In `mixed`, the p95 was higher after the change in two of these three pairs, so five more pairs were run. Over all eight, the p95 was 12 / 19 / 23 / 28 / 16 / 65 / 16 / 10 ms, median 18 ms before and 11 / 43 / 70 / 10 / 13 / 9 / 11 / 16 ms, median 12 ms after. The p99 was 99 / 453 / 133 / 173 / 154 / 330 / 104 / 92 ms, median 143 ms before and 36 / 229 / 268 / 41 / 68 / 14 / 113 / 113 ms, median 90 ms after. In `contention`, equal runs differ by a factor of 80 and more, because processing pauses at this rate also without reads. Three pairs cannot show a difference there, in either direction.
- **The gain depends on the profile.** In `large`, the position query takes about half of the time. In `mixed` and `contention` the gain is smaller, because nearly every index entry still needs a visit to the table. In `contention`, the share of such entries over the whole workload was even higher after the change, 92-95% instead of 71-72%. The reason was not measured; it could be the moment at which `VACUUM` runs.

#### The position query alone

`--explain` ran in separate runs, one per version and profile, because it adds load itself. While events were processed, it explained the query of the app for the same players all the time. The table has their positions at the start, which change only a little during a run. Medians of 35-44 samples:

| Profile      | Position at the start | Time: before |   after | Heap fetches: before |   after |
| ------------ | --------------------: | -----------: | ------: | -------------------: | ------: |
| `mixed`      |                50,000 |      12.9 ms | 11.2 ms |               50,050 |  50,053 |
| `mixed`      |               100,000 |      25.9 ms | 22.9 ms |              100,009 | 100,008 |
| `contention` |               150,000 |      48.2 ms | 41.8 ms |              149,738 | 148,615 |
| `contention` |               300,000 |      93.8 ms | 88.3 ms |              299,402 | 296,950 |
| `large`      |               500,000 |      90.4 ms | 41.7 ms |              180,559 |  72,090 |
| `large`      |             1,000,000 |     185.2 ms | 84.1 ms |              363,306 | 144,747 |

All scans were index-only scans and read one entry per player ahead, before and after. So the cost per player fell, not the number of players that are counted. In `mixed` and `contention` only the cheaper condition helps: the heap fetches are the same. In `large`, the earlier `VACUUM` also avoids 60% of them.

#### The two steps

Earlier alternating runs, each change alone. All final states were correct.

**1. Two counts instead of one.** The query checked the tie-break for every player ahead. Now it counts the players with a higher total, and separately those ahead among equal totals. Three pairs, `--duration=60`:

| Profile      | Position query, mean: before | after                 | Requests p95: before | after              |
| ------------ | ---------------------------- | --------------------- | -------------------- | ------------------ |
| `mixed`      | 17.6 / 15.2 / 15.2 ms        | 12.7 / 12.9 / 12.9 ms | 40 / 32 / 32 ms      | 30 / 28 / 28 ms    |
| `contention` | 209 / 69 / 61 ms             | 70 / 55 / 59 ms       | 5,505 / 130 / 114 ms | 156 / 104 / 117 ms |
| `large`      | 105 / 99 / 97 ms             | 79 / 75 / 78 ms       | 220 / 206 / 204 ms   | 172 / 164 / 172 ms |

`mixed` and `large` improve in every pair. `contention` does not show a clear difference: in the first run before the change, the CPU was used up and 14.5% of the requests failed with a 5xx, and the other two pairs are close to each other. The laptop was in normal use, and a test run overlapped with part of the third pair.

**2. Earlier `VACUUM` of `player_scores`,** after 1,000 updated rows instead of 20% of the table (migration `0007`). Inserted rows alone keep the default threshold. The count reads only the index as long as `VACUUM` has run since the last change of a page. Otherwise it also visits the table. The share of such entries comes from the statistics of the index. It covers the whole workload, also the top 100, and is a lower bound: PostgreSQL does not count visits that find an outdated row version. Both columns already have the first change, `--duration=90`:

| Profile               | Index entries that needed the table: before |  after | Position query, mean: before | after           | Requests p95: before | after              |
| --------------------- | ------------------------------------------: | -----: | ---------------------------- | --------------- | -------------------- | ------------------ |
| `large` (3 pairs)     |                                         36% | 19-21% | 100 / 102 / 96 ms            | 57 / 62 / 64 ms | 222 / 231 / 217 ms   | 136 / 134 / 136 ms |
| `mixed` (1 pair)      |                                         97% |    95% | 13.4 ms                      | 13.7 ms         | 28 ms                | 29 ms              |
| `contention` (1 pair) |                                         96% |    92% | 56 ms                        | 53 ms           | 104 ms               | 101 ms             |

In `large`, PostgreSQL used 2.4-2.7 CPU cores instead of 4.0-4.2. `mixed` and `contention` do not benefit: they change the table faster than autovacuum, which looks once a minute by default, can follow. The runs of the two tables have different durations and cannot be compared with each other.

**What stays.** The cost still grows with the number of players ahead. The changes move the limit and do not remove it.

### What is known and what is not

Measured:

- The position query dominates the SQL time (`--statements`). Reads become slower with the number of players and while events are processed: p95 is 18 ms without events and 31 ms in `mixed`, which also has twice the requests.
- The pauses of processing do not need HTTP traffic. They come at a load of PostgreSQL of about half a core, so a lack of CPU does not explain them. With reads, the median of the p95 is higher, but the runs differ a lot.
- Waiting for a score row is rare: at most 1 blocked connection in `contention` and 4 in `hot`, where five players get 90% of the bets. The pool of 20 connections was full in less than 1% of the samples.

Not proven: the pauses look like waiting for the disk, for example checkpoints of PostgreSQL with default settings or the log of the RabbitMQ queue, on the virtual disk of Docker. Neither was measured.

DECISIONS.md, entry 14, names a limit of about 50 ms at p95 for position queries. Their p95 was not measured directly. It is probably above the limit in `contention` and `large`: a fifth of the requests ask for one of the last 100 players, and the query for the last player took 84-88 ms at the median even after #13, in separate runs, see [The position query alone](#the-position-query-alone). The entry also names reads that compete with scoring. The second condition was met before #13 from 300,000 players on at this load, the first one probably still is.

## Method

- **Own runner instead of k6 or autocannon.** k6 cannot publish to RabbitMQ without a custom build, and autocannon waits for a response before it sends the next request. Neither can check the scores afterwards.
- **Open loop.** Every request and event has a planned time, and latency counts from it. A slow response does not delay the next request and cannot hide the waiting (coordinated omission). The delay of the generator itself was 1.1-1.6 ms at p95.
- **Event latency** ends with the log line of the app, after the commit. The confirmation of the broker for a publish is not counted as processing. Copies are not measured separately.
- **Load.** About 80% settlements (a fifth of them lost), 15% rollbacks and 5% copies, with a fixed seed. 20% of the requests ask for one of the last 100 players, the others mostly for a random one, some without a player. The first 10 s are warm-up and not measured.
- **Correctness.** After each run, every bet and every total is compared with a model that counts in integers, every event must have its outcome in the log exactly once per delivery, the dead-letter queue must be empty and reconciliation must find nothing. Reconciliation alone is not enough: it does not notice an event that is missing in both tables.
- **Answers.** Under load, every answer must be plausible: size and order of the top, and a position that fits. When the load has ended, the whole top and the positions of about 100 players are compared with the model. An implausible answer under load or a wrong one afterwards fails the run. A position that is wrong but plausible can go unnoticed under load, because the exact one changes all the time. This check was added after the runs of the first table.
- **Explain.** `--explain` takes the SQL from the code of the app and runs `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` for the players who were at 1%, 25%, 50% and 100% of the ranking at the start, every 2 s during the measured phase. It adds load, so its runs are not used for latency.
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
