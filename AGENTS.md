# AGENTS.md

Scores here are money-like data. Correct totals matter more than speed or features. TASK.md holds the requirements,
DECISIONS.md their interpretation.

## Commands

| Task                               | Command                                                     |
| ---------------------------------- | ----------------------------------------------------------- |
| Install                            | `pnpm install`                                              |
| Lint, typecheck and tests          | `pnpm check`                                                |
| One test file                      | `pnpm vitest run test/scoring.test.ts`                      |
| Mutation tests                     | `pnpm test:mutation`                                        |
| Format                             | `pnpm format`                                               |
| Run everything                     | `docker compose up --build`                                 |
| Publish events, reconcile, migrate | `pnpm produce <scenario>`, `pnpm reconcile`, `pnpm migrate` |

Tests need a running Docker daemon. The last row needs a `.env` (copy `.env.example`).

## Project map

- `src/events.ts`: Zod schemas shared by the consumer, HTTP and config; payload hash
- `src/config.ts`: environment schema
- `src/scoring/scoring.service.ts`: settle and rollback transactions. The core of the service.
- `src/scoring/rates.ts`: currency rate lookup
- `src/scoring/tournament.ts`: binds the database to one tournament window and its USD rates at startup
- `src/scoring/reconcile.ts`: recomputes `player_scores` from `bets`
- `src/messaging/topology.ts`: exchanges, queues, retry and dead-letter settings
- `src/messaging/bet-events.consumer.ts`: maps outcomes and errors to ack, retry or dead-letter; logs outcomes
- `src/leaderboard/`: `GET /leaderboard`
- `src/db/migrations/`: append-only migrations
- `src/cli/`: entry points for migrate, produce and reconcile
- `test/support/`: containers, fixtures, and a harness that runs the real app
- `.claude/skills/`: `/verify-change` and `/implement-issue`. Other agents can follow the same steps from the files.
- `scripts/`: migration check, compose smoke test, optional benchmarks of the leaderboard and of the whole app

Files in `src/cli` and everything they import run directly in Node.js, which only strips types. Do not use decorators,
enums or parameter properties there.

## Invariants

1. **No floats for money.** Amounts and rates are decimal strings in TypeScript. All arithmetic, rounding and
   comparison happens in PostgreSQL `numeric`. Never use `Number`, `parseFloat`, unary `+` or `Math` on them.
2. **Ack only after commit.** The consumer handler returns only after the scoring transaction has finished. Never start
   work in it without awaiting it.
3. **Idempotency by `betId`.** The row in `bets` decides whether an event counts. Change `player_scores` only in the
   transaction that changed the bet row.
4. **Arrival order does not matter.** The same set of events must end in the same `bets` and `player_scores` state. The
   exception is conflicting payloads for one `betId`: the first one stored wins.
5. **`player_scores` is rebuildable from `bets`.** Do not store anything in it that `bets` cannot reproduce. If you
   change how scores are written, change `expectedScores` in `reconcile.ts` too, and
   add a migration that rebuilds existing rows.
6. **Committed migrations are immutable.** Add a new numbered file. A hook and CI block edits.
7. **Write `bets` first, then `player_scores`.** A different order can deadlock.
8. **Never drop an event silently.** It is applied, logged as ignored, or dead-lettered.
9. **The field order in `payloadHash` is fixed.** Changing it turns every redelivery into a conflict.
10. **One database, one tournament.** The window and the USD rates are recorded at the first start. A recorded rate never
    changes; only new currencies are added. Do not add a way around the check.

## Verification

- A change that can affect an invariant needs a review that is independent of its author. With Claude Code, run
  `/verify-change`: `consistency-reviewer` reads the code and reports, `test-engineer` derives tests from the requirements
  and edits `test/` only. With another agent, use a fresh context with the same split.
- A bug fix, and any change to scoring, delivery, ranking, configuration validation or the API, needs a regression test
  that was seen to fail first. If that is not possible, say why.
- Agent findings are claims. Trace each one through the code before accepting it. If agents disagree, a failing test or a
  documented requirement decides, not a majority or the more confident one.
- These decisions belong to a person: who gets points, what happens to finished results, changes to the event or API
  contract, repairing production data, and anything under "Open questions" in DECISIONS.md. Keep the documented behaviour
  and ask.

## Definition of done

- `pnpm check` is green, including the property test.
- `pnpm test:mutation` stays above the threshold. Do not lower it or exclude code to pass.
- `docker compose up --build --detach --wait app && scripts/smoke-test.sh` passes on empty volumes if you touched the
  Dockerfile, compose file, config, migrations, topology, API or producer.
- New behaviour has a test that fails without the change.
- A decision or trade-off is recorded in DECISIONS.md with its source (engineer or agent proposal), and README.md matches
  the behaviour.
- The report lists failed and skipped checks.
- Do not bypass git hooks, force-push, or merge or approve your own pull request.
