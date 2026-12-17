import { type Kysely, sql } from 'kysely';

/**
 * Once: scores written by earlier versions still contain the times of rolled back bets. See DECISIONS 11.
 * The rule is written out, because a migration must not change with the code. Writers wait for the lock, and readers
 * see the old rows until the commit.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`LOCK TABLE player_scores IN EXCLUSIVE MODE`.execute(db);
  await sql`DELETE FROM player_scores`.execute(db);
  await sql`
    INSERT INTO player_scores (player_id, total_usd, last_changed_at)
    SELECT player_id, SUM(win_usd), MAX(settled_at)
    FROM bets
    WHERE status = 'settled' AND win_usd > 0
    GROUP BY player_id
  `.execute(db);
}
