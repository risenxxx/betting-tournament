import { type ColumnType, type Generated, Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';

/** `numeric` columns are read as strings (the `pg` default) and must stay strings. */
type Timestamptz = ColumnType<Date, string, string>;
type NullableTimestamptz = ColumnType<Date | null, string | null | undefined, string | null>;

/**
 * Source of truth. The nullable columns are null only for a tombstone: a rollback
 * whose `bet.settled` has not arrived yet.
 */
export interface BetsTable {
  bet_id: string;
  player_id: string | null;
  currency: string | null;
  stake: string | null;
  win_amount: string | null;
  rate_applied: string | null;
  win_usd: string | null;
  status: 'settled' | 'rolled_back';
  settled_at: NullableTimestamptz;
  rolled_back_at: NullableTimestamptz;
  payload_hash: string | null;
  created_at: Generated<Date>;
}

/** Projection of `bets`; see scoring/reconcile.ts. */
export interface PlayerScoresTable {
  player_id: string;
  total_usd: string;
  last_changed_at: Timestamptz;
}

/** One row: the window this database was created for. */
export interface TournamentTable {
  id: Generated<boolean>;
  starts_at: Timestamptz;
  ends_at: Timestamptz;
}

/** The fixed USD rates of the tournament. */
export interface TournamentRatesTable {
  currency: string;
  usd_rate: string;
}

export interface Database {
  bets: BetsTable;
  player_scores: PlayerScoresTable;
  tournament: TournamentTable;
  tournament_rates: TournamentRatesTable;
}

export type Db = Kysely<Database>;
export const DB = Symbol('DB');

/** Milliseconds. PostgreSQL cancels the statement, which rolls its transaction back. */
export interface TimeLimits {
  lock_timeout: number;
  statement_timeout: number;
}

/** The tables of the application, without those of the migration tool. A read-only login may read exactly these. */
export const APPLICATION_TABLES = [
  'bets',
  'player_scores',
  'tournament',
  'tournament_rates',
] as const satisfies readonly (keyof Database)[];

/**
 * The app passes limits. Migrations and reconciliation pass none, because they may take long. `poolSize` is the
 * largest number of connections.
 */
export function createDb(connectionString: string, limits?: TimeLimits, poolSize = 20): Db {
  const url = new URL(connectionString);
  // `pg` prefers parameters of the URL to its options, so they could switch the validated limits off.
  for (const name of Object.keys(limits ?? {})) url.searchParams.delete(name);
  const pool = new Pool({ connectionString: url.href, max: poolSize, connectionTimeoutMillis: 5_000, ...limits });
  // Without a listener, a connection dropped while idle would crash the process.
  pool.on('error', console.error);
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
