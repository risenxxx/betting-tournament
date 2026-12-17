import { type Kysely, sql } from 'kysely';

/**
 * For every rollback: the latest active bet of a player is one index entry, however many bets the player has.
 * Replaces the index of 0004, which had to read all of them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX bets_active_player_settled_idx
      ON bets (player_id, settled_at) WHERE status = 'settled' AND win_usd > 0
  `.execute(db);
  await sql`DROP INDEX bets_winning_player_idx`.execute(db);
}
