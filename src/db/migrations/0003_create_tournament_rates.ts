import { type Kysely, sql } from 'kysely';

/** The USD rates of the tournament. App starts fill it; see scoring/tournament.ts. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE tournament_rates (
      currency text COLLATE "C" PRIMARY KEY,
      usd_rate numeric NOT NULL CHECK (usd_rate > 0)
    )
  `.execute(db);
}
