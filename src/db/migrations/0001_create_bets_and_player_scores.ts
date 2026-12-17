import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE bets (
      bet_id         text COLLATE "C" PRIMARY KEY,
      player_id      text COLLATE "C",
      currency       text,
      stake          numeric CHECK (stake >= 0),
      win_amount     numeric CHECK (win_amount >= 0),
      rate_applied   numeric CHECK (rate_applied > 0),
      win_usd        numeric CHECK (win_usd >= 0),
      status         text NOT NULL CHECK (status IN ('settled', 'rolled_back')),
      settled_at     timestamptz,
      rolled_back_at timestamptz,
      payload_hash   text,
      created_at     timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT bets_win_usd_matches_rate CHECK (win_usd = win_amount * rate_applied),
      CONSTRAINT bets_rolled_back_at_matches_status
        CHECK ((status = 'rolled_back') = (rolled_back_at IS NOT NULL)),
      -- A row has all details or, only for a rollback that came first, none of them.
      CONSTRAINT bets_details_complete CHECK (
        num_nulls(player_id, currency, stake, win_amount, rate_applied, win_usd, settled_at, payload_hash)
          = CASE WHEN status = 'rolled_back' AND payload_hash IS NULL THEN 8 ELSE 0 END
      )
    )
  `.execute(db);

  await sql`
    CREATE TABLE player_scores (
      player_id       text COLLATE "C" PRIMARY KEY,
      total_usd       numeric NOT NULL CHECK (total_usd >= 0),
      last_changed_at timestamptz NOT NULL
    )
  `.execute(db);

  await sql`
    CREATE INDEX player_scores_ranking_idx
      ON player_scores (total_usd DESC, last_changed_at ASC, player_id ASC)
  `.execute(db);
}
