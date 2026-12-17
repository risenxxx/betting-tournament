import { type ControlledTransaction, sql } from 'kysely';
import { expect, inject, vi } from 'vitest';
import { type Config, Env } from '../../src/config.ts';
import { createDb, type Database, type Db } from '../../src/db/database.ts';
import type { BetRollback, BetSettled } from '../../src/events.ts';

export const config: Config = Env.parse({
  DATABASE_URL: inject('databaseUrl'),
  RABBITMQ_URL: inject('rabbitmqUrl'),
  PORT: '3000',
  PREFETCH: '10',
  DELIVERY_LIMIT: '3',
  RETRY_DELAY_MS: '100',
  LOCK_TIMEOUT_MS: '5000',
  STATEMENT_TIMEOUT_MS: '10000',
  TOURNAMENT_START: '2026-01-01T00:00:00Z',
  TOURNAMENT_END: '2026-02-01T00:00:00Z',
  USD_RATES: '{"USD":"1","EUR":"1.08","JPY":"0.0067"}',
});

/** `defaultIsolation` stands for a server whose default is not READ COMMITTED. */
export function connect(defaultIsolation?: 'repeatable read'): Db {
  const url = new URL(config.DATABASE_URL);
  if (defaultIsolation) {
    url.searchParams.set('options', `-c default_transaction_isolation=${defaultIsolation.replace(' ', '\\ ')}`);
  }
  return createDb(url.href);
}

export async function truncate(db: Db): Promise<void> {
  await sql`TRUNCATE bets, player_scores`.execute(db);
}

/** A moment inside the test tournament. */
export function at(second: number): string {
  return new Date(Date.UTC(2026, 0, 10) + second * 1_000).toISOString();
}

export function settled(overrides: Partial<BetSettled> = {}): BetSettled {
  return {
    betId: 'bet-1',
    playerId: 'alice',
    currency: 'USD',
    stake: '5',
    winAmount: '10',
    settledAt: at(0),
    ...overrides,
  };
}

export function rollback(overrides: Partial<BetRollback> = {}): BetRollback {
  return { betId: 'bet-1', rolledBackAt: at(60), ...overrides };
}

/** Every delivery order of the given events. */
export function permutations<T>(items: T[]): T[][] {
  if (items.length === 0) return [[]];
  return items.flatMap((item, index) => permutations(items.toSpliced(index, 1)).map((rest) => [item].concat(rest)));
}

export function bet(db: Db, betId = 'bet-1') {
  return db.selectFrom('bets').selectAll().where('bet_id', '=', betId).executeTakeFirst();
}

export function scores(db: Db) {
  return db
    .selectFrom('player_scores')
    .select(['player_id', sql<string>`trim_scale(total_usd)::text`.as('total_usd'), 'last_changed_at'])
    .orderBy('player_id')
    .execute();
}

/** Waits until exactly `count` queries wait for a lock. */
export async function waitForBlockedQueries(db: Db, count: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const { rows } = await sql`SELECT pid FROM pg_locks WHERE NOT granted`.execute(db);
      expect(rows).toHaveLength(count);
    },
    { timeout: 10_000 },
  );
}

/** Waits until all operations are finished, then returns their results or throws the first error. */
export async function finishAll<T>(operations: Promise<T>[]): Promise<T[]> {
  await Promise.allSettled(operations);
  return Promise.all(operations);
}

/**
 * Runs `work` while another transaction holds the locks that `block` takes, and always releases them.
 * Pass every operation that waits for them through `start`. All of them are finished when this returns or throws, so
 * nothing runs into the next test, and an error of `work` is the one that is reported.
 * Return pending operations inside an array: a bare promise would be awaited while the locks are still held.
 */
export async function whileBlocked<T>(
  db: Db,
  block: (blocker: ControlledTransaction<Database>) => Promise<unknown>,
  work: (start: <R>(operation: Promise<R>) => Promise<R>, blocker: ControlledTransaction<Database>) => Promise<T>,
): Promise<T> {
  const started: Promise<unknown>[] = [];
  const blocker = await db.startTransaction().execute();
  try {
    await block(blocker);
    return await work((operation) => {
      operation.catch(() => {}); // it may fail before anyone awaits it
      started.push(operation);
      return operation;
    }, blocker);
  } finally {
    // Nothing here may throw, or it would replace the error of `work`. A lost connection releases the locks too.
    if (!blocker.isCommitted) await Promise.allSettled([blocker.rollback().execute()]);
    await Promise.allSettled(started);
  }
}

/** Blocks all writes to `player_scores`, see `whileBlocked`. */
export function withScoresLocked<T>(
  db: Db,
  work: (start: <R>(operation: Promise<R>) => Promise<R>) => Promise<T>,
): Promise<T> {
  return whileBlocked(db, (blocker) => sql`LOCK TABLE player_scores IN EXCLUSIVE MODE`.execute(blocker), work);
}
