import { sql } from 'kysely';
import type { Db } from '../db/database.ts';

export interface Mismatch {
  player_id: string;
  expected_usd: string | null;
  actual_usd: string | null;
  expected_changed_at: Date | null;
  actual_changed_at: Date | null;
}

/** What `player_scores` must contain according to `bets`. */
function expectedScores(db: Db) {
  return db
    .selectFrom('bets')
    .select([
      'player_id',
      sql<string>`COALESCE(SUM(win_usd) FILTER (WHERE status = 'settled'), 0)`.as('total_usd'),
      sql<string>`MAX(GREATEST(settled_at, rolled_back_at))`.as('last_changed_at'),
    ])
    .where('win_usd', '>', '0')
    .groupBy('player_id')
    .$narrowType<{ player_id: string }>();
}

/** One statement, so it sees one snapshot and is safe to run while events are processed. */
export async function findMismatches(db: Db): Promise<Mismatch[]> {
  return db
    .with('expected', () => expectedScores(db))
    .selectFrom('expected')
    .fullJoin('player_scores as actual', 'actual.player_id', 'expected.player_id')
    .select([
      sql<string>`COALESCE(expected.player_id, actual.player_id)`.as('player_id'),
      'expected.total_usd as expected_usd',
      'actual.total_usd as actual_usd',
      sql<Date | null>`expected.last_changed_at`.as('expected_changed_at'),
      'actual.last_changed_at as actual_changed_at',
    ])
    .where((eb) =>
      eb.or([
        eb('expected.total_usd', 'is distinct from', eb.ref('actual.total_usd')),
        sql<boolean>`expected.last_changed_at IS DISTINCT FROM actual.last_changed_at`,
      ]),
    )
    .orderBy('player_id')
    .execute();
}

/** Writers wait for the lock; leaderboard readers keep seeing the old rows until commit. */
export async function rebuildScores(db: Db): Promise<void> {
  await db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (trx) => {
      await sql`LOCK TABLE player_scores IN EXCLUSIVE MODE`.execute(trx);
      await trx.deleteFrom('player_scores').execute();
      await trx
        .insertInto('player_scores')
        .columns(['player_id', 'total_usd', 'last_changed_at'])
        .expression(expectedScores(trx))
        .execute();
    });
}
