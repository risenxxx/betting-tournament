import { type Kysely, sql } from 'kysely';

/**
 * The position of a player is counted from the index alone only where VACUUM has run since the last change. By default
 * that happens after 20% of the rows have changed, here after 1,000 rows. See DECISIONS 13.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE player_scores SET (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 1000)
  `.execute(db);
}
