import { type Kysely, sql } from 'kysely';

/** For the rare rollback that has to recompute `last_changed_at` from the bets of one player. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE INDEX bets_winning_player_idx ON bets (player_id) WHERE win_usd > 0`.execute(db);
}
