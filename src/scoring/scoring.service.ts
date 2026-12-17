import { Inject, Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { CONFIG, type Config } from '../config.ts';
import { DB, type Database, type Db } from '../db/database.ts';
import { type BetRollback, type BetSettled, payloadHash, RejectedEventError } from '../events.ts';
import { usdRateFor } from './rates.ts';

type Trx = Transaction<Database>;

export type SettleOutcome = 'applied' | 'duplicate' | 'conflict' | 'out_of_window';
export interface RollbackResult {
  outcome: 'applied' | 'duplicate';
  /** Null while the settled bet has not been seen. */
  playerId: string | null;
}

/**
 * Each method is one transaction that first writes `bets` and then `player_scores`.
 * The bet row decides whether an event counts, so redelivery in any order is safe.
 */
@Injectable()
export class ScoringService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async settle(event: BetSettled): Promise<SettleOutcome> {
    const hash = payloadHash(event);
    if (!this.isInTournament(event.settledAt)) {
      // Not stored, but a changed copy of a bet that was counted is still a conflict.
      return (await this.compareWithStored(this.db, event.betId, hash)) ?? 'out_of_window';
    }

    const rate = usdRateFor(event.currency, this.config.USD_RATES);
    if (rate === undefined) {
      // Another instance may already know the currency and have accepted this bet.
      const known = await this.compareWithStored(this.db, event.betId, hash);
      if (known) return known;
      throw new RejectedEventError(`no USD rate configured for currency "${event.currency}"`);
    }
    const details = {
      player_id: event.playerId,
      currency: event.currency,
      stake: event.stake,
      win_amount: event.winAmount,
      rate_applied: rate,
      win_usd: sql<string>`${event.winAmount}::numeric * ${rate}::numeric`,
      settled_at: event.settledAt,
      payload_hash: hash,
    };

    return this.inTransaction(async (trx) => {
      const inserted = await trx
        .insertInto('bets')
        .values({ bet_id: event.betId, status: 'settled', ...details })
        .onConflict((oc) => oc.column('bet_id').doNothing())
        .returning('bet_id')
        .executeTakeFirst();
      if (inserted) {
        await this.addToScore(trx, event.betId);
        return 'applied';
      }

      // The rollback came first: complete its tombstone. The status stays `rolled_back`.
      const completed = await trx
        .updateTable('bets')
        .set(details)
        .where('bet_id', '=', event.betId)
        .where('payload_hash', 'is', null)
        .returning('bet_id')
        .executeTakeFirst();
      if (completed) {
        await this.addToScore(trx, event.betId);
        return 'applied';
      }

      // The row has a hash by now. The fallback only satisfies the type checker and fails safe.
      return (await this.compareWithStored(trx, event.betId, hash)) ?? 'conflict';
    });
  }

  async rollback(event: BetRollback): Promise<RollbackResult> {
    return this.inTransaction(async (trx) => {
      // Insert first: if a concurrent `bet.settled` is in flight, this waits for its commit,
      // so the UPDATE below cannot miss it.
      const tombstone = await trx
        .insertInto('bets')
        .values({ bet_id: event.betId, status: 'rolled_back', rolled_back_at: event.rolledBackAt })
        .onConflict((oc) => oc.column('bet_id').doNothing())
        .returning('bet_id')
        .executeTakeFirst();
      if (tombstone) return { outcome: 'applied', playerId: null };

      const rolledBack = await trx
        .updateTable('bets')
        .set({ status: 'rolled_back', rolled_back_at: event.rolledBackAt })
        .where('bet_id', '=', event.betId)
        .where('status', '=', 'settled')
        .returning((eb) => ['player_id', eb('win_usd', '>', '0').as('had_points')])
        .executeTakeFirst();
      if (rolledBack) {
        if (rolledBack.had_points) await this.subtractFromScore(trx, event.betId);
        return { outcome: 'applied', playerId: rolledBack.player_id };
      }

      // Already rolled back. The earliest timestamp counts: the result does not depend on delivery order,
      // and repeating a cancellation cannot cost the player a rank.
      const moved = await trx
        .updateTable('bets')
        .set({ rolled_back_at: event.rolledBackAt })
        .where('bet_id', '=', event.betId)
        .where('rolled_back_at', '>', sql<Date>`${event.rolledBackAt}::timestamptz`)
        .returning((eb) => ['player_id', eb('win_usd', '>', '0').as('had_points')])
        .executeTakeFirst();
      if (moved) {
        if (moved.player_id !== null && moved.had_points) await this.recomputeLastChange(trx, moved.player_id);
        return { outcome: 'applied', playerId: moved.player_id };
      }

      const existing = await trx
        .selectFrom('bets')
        .select('player_id')
        .where('bet_id', '=', event.betId)
        .executeTakeFirstOrThrow();
      return { outcome: 'duplicate', playerId: existing.player_id };
    });
  }

  /**
   * Adds the bet's `win_usd`, or 0 if the bet is already rolled back. In that case only
   * `last_changed_at` moves, so both arrival orders of settle and rollback end in the same state.
   * A lost bet or a tombstone selects no row and leaves the score untouched.
   */
  private async addToScore(trx: Trx, betId: string): Promise<void> {
    await trx
      .insertInto('player_scores')
      .columns(['player_id', 'total_usd', 'last_changed_at'])
      .expression((eb) =>
        eb
          .selectFrom('bets')
          .select([
            'player_id',
            sql<string>`CASE status WHEN 'settled' THEN win_usd ELSE 0 END`.as('total_usd'),
            sql<Date>`GREATEST(settled_at, rolled_back_at)`.as('last_changed_at'),
          ])
          .where('bet_id', '=', betId)
          .where('win_usd', '>', '0')
          .$narrowType<{ player_id: string }>(),
      )
      .onConflict((oc) =>
        oc.column('player_id').doUpdateSet((eb) => ({
          total_usd: eb('player_scores.total_usd', '+', eb.ref('excluded.total_usd')),
          last_changed_at: sql`GREATEST(player_scores.last_changed_at, excluded.last_changed_at)`,
        })),
      )
      .execute();
  }

  /** Subtracts the stored `win_usd`, so a rate change in config cannot affect a rollback. */
  private async subtractFromScore(trx: Trx, betId: string): Promise<void> {
    await trx
      .updateTable('player_scores')
      .from('bets')
      .set((eb) => ({
        total_usd: eb('player_scores.total_usd', '-', eb.ref('bets.win_usd').$notNull()),
        last_changed_at: sql`GREATEST(player_scores.last_changed_at, bets.rolled_back_at)`,
      }))
      .whereRef('player_scores.player_id', '=', 'bets.player_id')
      .where('bets.bet_id', '=', betId)
      .returning('player_scores.player_id')
      .executeTakeFirstOrThrow();
  }

  /**
   * The only change that can move `last_changed_at` back, so it is recomputed from all bets that count.
   * The row lock comes first, in a statement of its own: the next statement then sees every bet whose
   * transaction changed this score before. Later ones wait and apply their own change. Call it for a winning
   * bet only: its score row exists, so there is something to lock.
   */
  private async recomputeLastChange(trx: Trx, playerId: string): Promise<void> {
    await trx
      .selectFrom('player_scores')
      .select('player_id')
      .where('player_id', '=', playerId)
      .forUpdate()
      .executeTakeFirst();
    await trx
      .updateTable('player_scores')
      .set((eb) => ({
        last_changed_at: eb
          .selectFrom('bets')
          .select(sql<string>`MAX(GREATEST(settled_at, rolled_back_at))`.as('last_changed_at'))
          .where('bets.player_id', '=', playerId)
          .where(sql<boolean>`win_usd > 0`)
          .$asScalar()
          .$notNull(),
      }))
      .where('player_id', '=', playerId)
      .execute();
  }

  /** Undefined when there is nothing to compare with: no row, or only a tombstone. */
  private async compareWithStored(db: Db, betId: string, hash: string): Promise<'duplicate' | 'conflict' | undefined> {
    const stored = await db
      .selectFrom('bets')
      .select('payload_hash')
      .where('bet_id', '=', betId)
      .where('payload_hash', 'is not', null)
      .executeTakeFirst();
    if (!stored) return undefined;
    return stored.payload_hash === hash ? 'duplicate' : 'conflict';
  }

  private isInTournament(settledAt: string): boolean {
    const at = new Date(settledAt);
    return at >= this.config.TOURNAMENT_START && at < this.config.TOURNAMENT_END;
  }

  /** READ COMMITTED is required: after waiting on a conflict, the next statement must see the winner. */
  private inTransaction<T>(work: (trx: Trx) => Promise<T>): Promise<T> {
    return this.db.transaction().setIsolationLevel('read committed').execute(work);
  }
}
