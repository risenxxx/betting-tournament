import { sql } from 'kysely';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { createDb } from '../src/db/database.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { BetEventsConsumer } from '../src/messaging/bet-events.consumer.ts';
import { ScoringService } from '../src/scoring/scoring.service.ts';
import {
  at,
  bet,
  config,
  connect,
  rollback,
  scores,
  settled,
  truncate,
  waitForBlockedQueries,
  withScoresLocked,
} from './support/fixtures.ts';
import { startHarness } from './support/harness.ts';

// The whole path: exchange -> queue -> consumer -> PostgreSQL, or the dead-letter queue.
const db = connect();
let harness: Awaited<ReturnType<typeof startHarness>>;

beforeAll(async () => {
  harness = await startHarness();
});
beforeEach(async () => {
  await truncate(db);
  harness.log.length = 0;
});
afterAll(async () => {
  await harness.close();
  await db.destroy();
});

/** Publishes one event and waits until it is processed. */
async function deliver(type: string, body: unknown) {
  const seen = harness.log.length;
  await harness.publish(type, body);
  await harness.waitForLog(seen + 1);
  return harness.log[seen];
}

/** The number of retries depends on how long the failure lasts, so only the order is checked. */
async function expectRecovery(outcome: string) {
  await vi.waitFor(() => expect(harness.outcomes().at(-1)).toBe(outcome), { timeout: 10_000 });
  const [first, ...rest] = harness.outcomes().slice(0, -1);
  expect(first).toBe('retried');
  expect(rest.every((retry) => retry === 'retried')).toBe(true);
}

async function total() {
  return (await scores(db))[0]?.total_usd;
}

describe('bet events', () => {
  it('awards a won bet and logs who, what and the outcome', async () => {
    expect(await deliver('bet.settled', settled({ currency: 'EUR' }))).toMatchObject({
      event: 'bet.settled',
      betId: 'bet-1',
      playerId: 'alice',
      outcome: 'applied',
    });
    expect(await total()).toBe('10.8');
  });

  it('acknowledges a redelivered bet whose currency has lost its rate', async () => {
    await new ScoringService(db, { ...config, USD_RATES: { ...config.USD_RATES, GBP: '1.27' } }).settle(
      settled({ currency: 'GBP' }),
    );
    expect(await deliver('bet.settled', settled({ currency: 'GBP' }))).toMatchObject({ outcome: 'duplicate' });
    expect(await total()).toBe('12.7');
  });

  // DECISIONS 11: an earlier rollback changes the bet and is applied; a later one is a duplicate. Both are acked.
  it('logs an earlier rollback as applied and a later one as a duplicate', async () => {
    await deliver('bet.settled', settled());
    await deliver('bet.rollback', rollback());
    expect(await deliver('bet.rollback', rollback({ rolledBackAt: at(30) }))).toMatchObject({
      event: 'bet.rollback',
      betId: 'bet-1',
      playerId: 'alice',
      outcome: 'applied',
    });
    expect(await deliver('bet.rollback', rollback({ rolledBackAt: at(90) }))).toMatchObject({
      playerId: 'alice',
      outcome: 'duplicate',
    });
    expect(await bet(db)).toMatchObject({ rolled_back_at: new Date(at(30)) });
    expect(await scores(db)).toEqual([]);
    await sleep(300);
    expect(await harness.deadLetterCount()).toBe(0);
  });

  it('counts a redelivered bet once', async () => {
    await deliver('bet.settled', settled());
    expect(await deliver('bet.settled', settled())).toMatchObject({ outcome: 'duplicate' });
    expect(await total()).toBe('10');
  });

  it('rolls a bet back once', async () => {
    await deliver('bet.settled', settled());
    expect(await deliver('bet.rollback', rollback())).toMatchObject({
      event: 'bet.rollback',
      betId: 'bet-1',
      playerId: 'alice',
      outcome: 'applied',
    });
    expect(await deliver('bet.rollback', rollback())).toMatchObject({ outcome: 'duplicate' });
    expect(await scores(db)).toEqual([]);
  });

  it('awards nothing when the rollback came first', async () => {
    expect(await deliver('bet.rollback', rollback())).toMatchObject({ outcome: 'applied', playerId: null });
    await deliver('bet.settled', settled());
    expect(await scores(db)).toEqual([]);
    expect(await bet(db)).toMatchObject({ status: 'rolled_back', win_usd: '10' });
  });

  it('acknowledges and ignores a bet outside the window', async () => {
    const event = settled({ settledAt: '2025-12-31T23:59:59Z' });
    expect(await deliver('bet.settled', event)).toMatchObject({ outcome: 'out_of_window' });
    expect(await bet(db)).toBeUndefined();
    await sleep(300);
    expect(await harness.deadLetterCount()).toBe(0);
  });
});

describe('dead-lettering', () => {
  it('keeps the first payload and dead-letters a different one', async () => {
    await deliver('bet.settled', settled());
    expect(await deliver('bet.settled', settled({ winAmount: '1000000' }))).toMatchObject({ outcome: 'conflict' });
    expect(await harness.nextDeadLetter()).toMatchObject({
      routingKey: 'bet.settled',
      body: { winAmount: '1000000' },
      headers: { 'x-first-death-reason': 'rejected' },
    });
    expect(await total()).toBe('10');
  });

  it.each([
    ['an unknown currency', { ...settled(), currency: 'XXX' }, { betId: 'bet-1', playerId: 'alice' }],
    ['a numeric amount', { ...settled(), winAmount: 10 }, { betId: 'bet-1', playerId: 'alice' }],
    ['a body that is not JSON', 'not json', {}],
  ])('sends %s to the dead-letter queue without retries and logs its ids', async (_, body, ids) => {
    expect(await deliver('bet.settled', body)).toMatchObject({
      event: 'bet.settled',
      outcome: 'dead_lettered',
      ...ids,
    });
    expect(await harness.nextDeadLetter()).toMatchObject({ body, headers: { 'x-first-death-reason': 'rejected' } });
    expect(await bet(db)).toBeUndefined();
  });

  // DECISIONS 30: amounts are decimal strings. A JSON number is not converted, not even one that looks exact.
  it.each([
    ['stake', { stake: 10 }, ['stake'], ['winAmount']],
    ['winAmount', { winAmount: 20.5 }, ['winAmount'], ['stake']],
    ['stake and winAmount', { stake: 10, winAmount: 20.5 }, ['stake', 'winAmount'], []],
  ])(
    'dead-letters a JSON number in %s, names the field and the expected form, and leaves the score alone',
    async (_, amounts, named, notNamed) => {
      await deliver('bet.settled', settled());
      const body = { ...settled({ betId: 'bet-2' }), ...amounts };

      const line = await deliver('bet.settled', body);

      expect(line).toMatchObject({ event: 'bet.settled', betId: 'bet-2', playerId: 'alice', outcome: 'dead_lettered' });
      for (const field of named) {
        expect(line?.reason).toContain(`must be a decimal string such as "20.50", not a JSON number\n  → at ${field}`);
      }
      for (const field of notNamed) expect(line?.reason).not.toContain(field);
      expect(await harness.nextDeadLetter()).toMatchObject({ body, headers: { 'x-first-death-reason': 'rejected' } });
      expect(await bet(db, 'bet-2')).toBeUndefined();
      expect(await scores(db)).toMatchObject([{ player_id: 'alice', total_usd: '10' }]);
    },
  );

  // DECISIONS 31: digits below a millisecond are not cut off. Before, both events were applied
  // with the time cut to .000.
  it.each([
    ['bet.settled', 'settledAt', { ...settled({ betId: 'precise' }), settledAt: '2026-01-10T00:00:00.000100Z' }],
    ['bet.rollback', 'rolledBackAt', { betId: 'precise', rolledBackAt: '2026-01-10T01:01:00.0001+01:00' }],
  ])('dead-letters a %s whose %s is more precise than a millisecond', async (type, field, body) => {
    await deliver('bet.settled', settled());
    const line = await deliver(type, body);
    expect(line).toMatchObject({ event: type, betId: 'precise', outcome: 'dead_lettered' });
    expect(line?.reason).toContain(field);
    expect(line?.reason).toContain('at most millisecond precision');
    expect(await harness.nextDeadLetter()).toMatchObject({
      routingKey: type,
      body,
      headers: { 'x-first-death-reason': 'rejected' },
    });
    expect(await bet(db, 'precise')).toBeUndefined();
    expect(await scores(db)).toEqual([{ player_id: 'alice', total_usd: '10', last_changed_at: new Date(at(0)) }]);
  });
});

describe('infrastructure failures', () => {
  const breakScores = () => sql`ALTER TABLE player_scores RENAME TO player_scores_broken`.execute(db);
  const repairScores = () => sql`ALTER TABLE player_scores_broken RENAME TO player_scores`.execute(db);

  it('retries until the database works again and counts the bet once', async () => {
    await breakScores();
    try {
      await deliver('bet.settled', settled());
      expect(await bet(db)).toBeUndefined(); // the insert into `bets` was rolled back too
    } finally {
      await repairScores();
    }
    await expectRecovery('applied');
    expect(await total()).toBe('10');
  });

  // DECISIONS 4 and 10: without a rate, only the database can tell a stored bet from a new one. While it is
  // down that is a temporary failure, not an unknown currency.
  it('retries a bet without a rate while the database is down, then recognises the stored copy', async () => {
    await new ScoringService(db, { ...config, USD_RATES: { ...config.USD_RATES, GBP: '1.27' } }).settle(
      settled({ currency: 'GBP' }),
    );
    await sql`ALTER TABLE bets RENAME TO bets_broken`.execute(db);
    try {
      expect(await deliver('bet.settled', settled({ currency: 'GBP' }))).toMatchObject({ outcome: 'retried' });
    } finally {
      await sql`ALTER TABLE bets_broken RENAME TO bets`.execute(db);
    }
    await expectRecovery('duplicate');
    expect(await total()).toBe('12.7');
  });

  // DECISIONS 10: without the delays, a short outage would use up the delivery limit within milliseconds.
  it('waits before every retry and dead-letters the event when the delivery limit is reached', async () => {
    await breakScores();
    try {
      await harness.publish('bet.settled', settled());
      expect(await harness.nextDeadLetter()).toMatchObject({
        body: { betId: 'bet-1' },
        headers: { 'x-first-death-reason': 'delivery_limit' },
      });
    } finally {
      await repairScores();
    }
    expect(harness.outcomes()).toEqual(['retried', 'retried', 'retried', 'dead_lettered']);
    const times = harness.log.map((line) => line.time);
    // The broker waits 100, 200 and 300 ms. Only lower bounds, with a margin for its timer: a slow machine is later.
    for (const [index, minimum] of [80, 160, 240].entries()) {
      expect(times[index + 1]! - times[index]!).toBeGreaterThanOrEqual(minimum);
    }
  });

  it('gets a message again if the connection is lost before the commit', async () => {
    await withScoresLocked(db, async () => {
      await harness.publish('bet.settled', settled());
      await waitForBlockedQueries(db, 1);

      // An acknowledgement sent before the commit would leave nothing to redeliver here.
      harness.app.get(BetEventsConsumer)['rabbit']!.unsafeDestroy();
      await harness.startApp();
      await waitForBlockedQueries(db, 2);
    });

    await harness.waitForLog(2);
    expect(harness.outcomes().toSorted()).toEqual(['applied', 'duplicate']);
    expect(await total()).toBe('10');
  });
});

// One database belongs to one tournament.
describe('tournament window of the database', () => {
  const quiet = { write() {} };
  const otherStart = { TOURNAMENT_START: new Date('2026-01-02T00:00:00Z') };
  const otherEnd = { TOURNAMENT_END: new Date('2026-03-01T00:00:00Z') };
  let databases = 0;

  /** A new migrated database, because the shared one has already seen the fixture window. */
  async function freshDatabase() {
    const name = `tournament_window_${++databases}`;
    await sql`CREATE DATABASE ${sql.id(name)}`.execute(db);
    const url = new URL(config.DATABASE_URL);
    url.pathname = `/${name}`;
    const fresh = createDb(url.href);
    await migrateToLatest(fresh);
    return { url: url.href, db: fresh };
  }

  /** Starts the real app and stops it again. Rejects if `init` fails. */
  async function start(databaseUrl: string, window: Partial<Config> = {}) {
    const app = await createApp({ ...config, DATABASE_URL: databaseUrl, ...window }, quiet);
    try {
      await app.init();
    } finally {
      await app.close().catch(() => {});
    }
  }

  it.each([
    ['TOURNAMENT_START', otherStart],
    ['TOURNAMENT_END', otherEnd],
    ['EUR rate', { USD_RATES: { ...config.USD_RATES, EUR: '1.12' } }],
  ])('refuses to start with another %s and changes nothing', async (_, other) => {
    const fresh = await freshDatabase();
    try {
      await start(fresh.url);
      await new ScoringService(fresh.db, config).settle(settled());
      const state = async () => ({
        bets: await fresh.db.selectFrom('bets').selectAll().execute(),
        scores: await scores(fresh.db),
      });
      const before = await state();

      await expect(start(fresh.url, other)).rejects.toThrow('This database belongs to the tournament');
      expect(await state()).toEqual(before);
      // The failed start did not replace the recorded window.
      await start(fresh.url);
      await expect(start(fresh.url, other)).rejects.toThrow('This database belongs to the tournament');
    } finally {
      await fresh.db.destroy();
    }
  });

  // DECISIONS 22: a start with other dates fails before it consumes events. With an unreachable broker, any
  // attempt to consume first would fail differently or hang.
  it('refuses another window before it connects to RabbitMQ', async () => {
    const fresh = await freshDatabase();
    try {
      await start(fresh.url);
      await expect(start(fresh.url, { ...otherEnd, RABBITMQ_URL: 'amqp://guest:guest@127.0.0.1:1' })).rejects.toThrow(
        'This database belongs to the tournament',
      );
    } finally {
      await fresh.db.destroy();
    }
  });

  it('starts with the same window, also when the first starts run in parallel', async () => {
    const fresh = await freshDatabase();
    try {
      await Promise.all([start(fresh.url), start(fresh.url), start(fresh.url)]);
      await start(fresh.url);
      // The parallel first starts did record the window.
      await expect(start(fresh.url, otherEnd)).rejects.toThrow('This database belongs to the tournament');
    } finally {
      await fresh.db.destroy();
    }
  });
});
