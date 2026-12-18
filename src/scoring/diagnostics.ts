import { type RawBuilder, sql } from 'kysely';
import type { Db } from '../db/database.ts';
import { points } from '../leaderboard/standing.ts';
import { expectedScores, mismatches, mismatchPlayerId } from './reconcile.ts';

// Read-only queries that explain stored bets and scores. Every amount leaves PostgreSQL as text, and every
// comparison of amounts happens here in SQL. Call them inside one REPEATABLE READ transaction to get one snapshot.

/** The exact value without trailing zeros, in the form of the amounts in events. */
function money(column: string): RawBuilder<string> {
  return sql<string>`trim_scale(${sql.ref(column)})::text`;
}

/** UTC with microseconds, because a JavaScript date would cut the precision and the session time zone would change the text. */
function instant(column: string): RawBuilder<string> {
  return sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

export type MismatchKind = 'missing_row' | 'unexpected_row' | 'total_differs' | 'timestamp_differs';

export interface MismatchDetail {
  playerId: string;
  expectedUsd: string | null;
  actualUsd: string | null;
  expectedChangedAt: string | null;
  actualChangedAt: string | null;
  kind: MismatchKind;
}

/** The rows of `findMismatches` with exact text values and the kind of difference. A different total hides a different time. */
export async function describeMismatches(
  db: Db,
  options: { playerId?: string | undefined; limit: number },
): Promise<{ mismatchCount: number; mismatches: MismatchDetail[] }> {
  const { count } = await mismatches(db, options.playerId)
    .select(sql<number>`COUNT(*)::int`.as('count'))
    .executeTakeFirstOrThrow();
  const rows = await mismatches(db, options.playerId)
    .select([
      mismatchPlayerId.as('playerId'),
      sql<string | null>`trim_scale(expected.total_usd)::text`.as('expectedUsd'),
      sql<string | null>`trim_scale(actual.total_usd)::text`.as('actualUsd'),
      sql<string | null>`${instant('expected.last_changed_at')}`.as('expectedChangedAt'),
      sql<string | null>`${instant('actual.last_changed_at')}`.as('actualChangedAt'),
      sql<MismatchKind>`
        CASE
          WHEN expected.player_id IS NULL THEN 'unexpected_row'
          WHEN actual.player_id IS NULL THEN 'missing_row'
          WHEN expected.total_usd <> actual.total_usd THEN 'total_differs'
          ELSE 'timestamp_differs'
        END`.as('kind'),
    ])
    .orderBy('playerId')
    .limit(options.limit)
    .execute();
  return { mismatchCount: count, mismatches: rows };
}

export type BetState = 'tombstone' | 'settled' | 'rolled_back';
export type ContributionReason = 'active_win' | 'lost_bet' | 'rolled_back' | 'tombstone';

export interface BetInspection {
  betId: string;
  state: BetState;
  /** Null for a tombstone, like the next six. */
  playerId: string | null;
  currency: string | null;
  stake: string | null;
  winAmount: string | null;
  rateApplied: string | null;
  winUsd: string | null;
  settledAt: string | null;
  rolledBackAt: string | null;
  /** When the row was first stored, by the clock of the database. */
  storedAt: string;
  /** What the bet adds to the score of its player now. */
  contributionUsd: string;
  contributionReason: ContributionReason;
}

/**
 * A tombstone is a rollback whose bet has not arrived. Once the bet arrives the row looks exactly like a bet that
 * was settled first and rolled back later, so `rolled_back` covers both.
 */
export async function inspectBet(db: Db, betId: string): Promise<BetInspection | undefined> {
  return db
    .selectFrom('bets')
    .select([
      'bet_id as betId',
      sql<BetState>`
        CASE WHEN payload_hash IS NULL THEN 'tombstone' WHEN status = 'settled' THEN 'settled' ELSE 'rolled_back' END
      `.as('state'),
      'player_id as playerId',
      'currency',
      sql<string | null>`${money('stake')}`.as('stake'),
      sql<string | null>`${money('win_amount')}`.as('winAmount'),
      sql<string | null>`${money('rate_applied')}`.as('rateApplied'),
      sql<string | null>`${money('win_usd')}`.as('winUsd'),
      sql<string | null>`${instant('settled_at')}`.as('settledAt'),
      sql<string | null>`${instant('rolled_back_at')}`.as('rolledBackAt'),
      instant('created_at').as('storedAt'),
      sql<string>`trim_scale(CASE WHEN status = 'settled' AND win_usd > 0 THEN win_usd ELSE 0 END)::text`.as(
        'contributionUsd',
      ),
      sql<ContributionReason>`
        CASE
          WHEN payload_hash IS NULL THEN 'tombstone'
          WHEN status = 'rolled_back' THEN 'rolled_back'
          WHEN win_usd > 0 THEN 'active_win'
          ELSE 'lost_bet'
        END`.as('contributionReason'),
    ])
    .where('bet_id', '=', betId)
    .executeTakeFirst();
}

/** Null before the first start of the app, which records the window. */
export async function tournamentWindow(db: Db): Promise<{ startsAt: string; endsAt: string } | null> {
  const row = await db
    .selectFrom('tournament')
    .select([instant('starts_at').as('startsAt'), instant('ends_at').as('endsAt')])
    .executeTakeFirst();
  return row ?? null;
}

export interface BetLine {
  betId: string;
  currency: string;
  winAmount: string;
  rateApplied: string;
  winUsd: string;
  settledAt: string;
}

export interface ScoreExplanation {
  /** The row in `player_scores`; null without a row. */
  projectedTotalUsd: string | null;
  projectedChangedAt: string | null;
  /** The sum of the active winning bets; null without one. */
  expectedTotalUsd: string | null;
  expectedChangedAt: string | null;
  /** The same rule as the reconciliation: totals and change times agree, or both sides have nothing. */
  consistent: boolean;
  /** FLOOR of the projected total, "0" without a row. */
  points: string;
  /** What the projected total has above its points. */
  fractionalRemainderUsd: string;
  /** The first currencies by code, up to the limit. */
  byCurrency: { currency: string; activeWinCount: number; winAmount: string; winUsd: string }[];
  /** All currencies with an active winning bet. */
  currencyCount: number;
  activeWinCount: number;
  rolledBackCount: number;
  lostBetCount: number;
  /** The latest first. */
  activeWins: BetLine[];
  rolledBack: (BetLine & { rolledBackAt: string })[];
}

/** The stored bets of one player next to the projected score. A tombstone has no player, so it is in no list. */
export async function explainPlayerScore(db: Db, playerId: string, limit: number): Promise<ScoreExplanation> {
  const projected = await db
    .selectFrom('player_scores')
    .select([
      money('total_usd').as('total'),
      instant('last_changed_at').as('changedAt'),
      points,
      sql<string>`trim_scale(total_usd - FLOOR(total_usd))::text`.as('remainder'),
    ])
    .where('player_id', '=', playerId)
    .executeTakeFirst();
  const expected = await db
    .selectFrom(expectedScores(db, playerId).as('expected'))
    .select([money('total_usd').as('total'), instant('last_changed_at').as('changedAt')])
    .executeTakeFirst();
  const { differences } = await mismatches(db, playerId)
    .select(sql<number>`COUNT(*)::int`.as('differences'))
    .executeTakeFirstOrThrow();

  const ofPlayer = db.selectFrom('bets').where('player_id', '=', playerId);
  const activeWinsOfPlayer = ofPlayer.where('status', '=', 'settled').where('win_usd', '>', '0');
  const counts = await ofPlayer
    .select([
      sql<number>`(COUNT(DISTINCT currency) FILTER (WHERE status = 'settled' AND win_usd > 0))::int`.as(
        'currencyCount',
      ),
      sql<number>`(COUNT(*) FILTER (WHERE status = 'settled' AND win_usd > 0))::int`.as('activeWinCount'),
      sql<number>`(COUNT(*) FILTER (WHERE status = 'rolled_back'))::int`.as('rolledBackCount'),
      sql<number>`(COUNT(*) FILTER (WHERE status = 'settled' AND win_usd = 0))::int`.as('lostBetCount'),
    ])
    .executeTakeFirstOrThrow();
  const byCurrency = await activeWinsOfPlayer
    .select([
      'currency',
      sql<number>`COUNT(*)::int`.as('activeWinCount'),
      sql<string>`trim_scale(SUM(win_amount))::text`.as('winAmount'),
      sql<string>`trim_scale(SUM(win_usd))::text`.as('winUsd'),
    ])
    .groupBy('currency')
    .orderBy('currency')
    .limit(limit)
    .$narrowType<{ currency: string }>()
    .execute();

  const line = [
    'bet_id as betId',
    'currency',
    money('win_amount').as('winAmount'),
    money('rate_applied').as('rateApplied'),
    money('win_usd').as('winUsd'),
    instant('settled_at').as('settledAt'),
  ] as const;
  const activeWins = await activeWinsOfPlayer
    .select(line)
    .orderBy('settled_at', 'desc')
    .orderBy('bet_id')
    .limit(limit)
    .$narrowType<{ currency: string }>()
    .execute();
  const rolledBack = await ofPlayer
    .where('status', '=', 'rolled_back')
    .select([...line, instant('rolled_back_at').as('rolledBackAt')])
    .orderBy('rolled_back_at', 'desc')
    .orderBy('bet_id')
    .limit(limit)
    .$narrowType<{ currency: string }>()
    .execute();

  return {
    projectedTotalUsd: projected?.total ?? null,
    projectedChangedAt: projected?.changedAt ?? null,
    expectedTotalUsd: expected?.total ?? null,
    expectedChangedAt: expected?.changedAt ?? null,
    consistent: differences === 0,
    points: projected?.points ?? '0',
    fractionalRemainderUsd: projected?.remainder ?? '0',
    byCurrency,
    ...counts,
    activeWins,
    rolledBack,
  };
}
