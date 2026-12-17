import { type Kysely, sql } from 'kysely';

/** At most one row. The first app start fills it; see scoring/tournament.ts. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE tournament (
      id        boolean PRIMARY KEY DEFAULT true CHECK (id),
      starts_at timestamptz NOT NULL,
      ends_at   timestamptz NOT NULL,

      CHECK (starts_at < ends_at)
    )
  `.execute(db);
}
