import { sql } from 'kysely';
import type { Db } from '../db/database.ts';

export interface Mismatch {
  player_id: string;
  expected_usd: string | null;
  actual_usd: string | null;
  expected_changed_at: Date | null;
  actual_changed_at: Date | null;
}

export interface MismatchOptions {
  /** Only this player. Without it, the whole tournament. */
  playerId?: string;
  /** The largest number of rows, in the order of the player ids. */
  limit?: number;
}

/** What `player_scores` must contain according to `bets`: only players with a winning bet that is not rolled back. */
export function expectedScores(db: Db, playerId?: string) {
  let wins = db.selectFrom('bets').where('status', '=', 'settled').where('win_usd', '>', '0');
  if (playerId !== undefined) wins = wins.where('player_id', '=', playerId);
  return wins
    .select(['player_id', sql<string>`SUM(win_usd)`.as('total_usd'), sql<Date>`MAX(settled_at)`.as('last_changed_at')])
    .groupBy('player_id')
    .$narrowType<{ player_id: string }>();
}

/**
 * The players whose row differs from what `bets` says, without a column list. For one player both sides are
 * filtered, so the other players are not read; a player with nothing on both sides is consistent.
 */
export function mismatches(db: Db, playerId?: string) {
  let actual = db.selectFrom('player_scores').selectAll();
  if (playerId !== undefined) actual = actual.where('player_id', '=', playerId);
  return db
    .with('expected', () => expectedScores(db, playerId))
    .selectFrom('expected')
    .fullJoin(actual.as('actual'), 'actual.player_id', 'expected.player_id')
    .where((eb) =>
      eb.or([
        eb('expected.total_usd', 'is distinct from', eb.ref('actual.total_usd')),
        sql<boolean>`expected.last_changed_at IS DISTINCT FROM actual.last_changed_at`,
      ]),
    );
}

/** The player of a row of `mismatches`, whichever side has it. */
export const mismatchPlayerId = sql<string>`COALESCE(expected.player_id, actual.player_id)`;

/** One statement, so it sees one snapshot and is safe to run while events are processed. */
export async function findMismatches(db: Db, options: MismatchOptions = {}): Promise<Mismatch[]> {
  const rows = mismatches(db, options.playerId)
    .select([
      mismatchPlayerId.as('player_id'),
      'expected.total_usd as expected_usd',
      'actual.total_usd as actual_usd',
      sql<Date | null>`expected.last_changed_at`.as('expected_changed_at'),
      'actual.last_changed_at as actual_changed_at',
    ])
    .orderBy('player_id');
  return (options.limit === undefined ? rows : rows.limit(options.limit)).execute();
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
