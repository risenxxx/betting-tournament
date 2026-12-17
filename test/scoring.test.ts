import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Env } from '../src/config.ts';
import { BetRollback, BetSettled, RejectedEventError } from '../src/events.ts';
import { findMismatches, rebuildScores } from '../src/scoring/reconcile.ts';
import { ScoringService } from '../src/scoring/scoring.service.ts';
import { claimDatabase } from '../src/scoring/tournament.ts';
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

// Scoring against PostgreSQL without the queue. Stryker runs this file for every mutant.
const db = connect();
const scoring = new ScoringService(db, config);

beforeEach(() => truncate(db));
afterAll(() => db.destroy());

async function expectScore(total_usd: string, last_changed_at: string) {
  expect(await scores(db)).toEqual([{ player_id: 'alice', total_usd, last_changed_at: new Date(last_changed_at) }]);
  expect(await findMismatches(db)).toEqual([]);
}

describe('settle', () => {
  it('stores the applied rate and the exact USD value', async () => {
    const winAmount = '123456789012345678.123456789012345678';
    expect(await scoring.settle(settled({ currency: 'EUR', winAmount }))).toBe('applied');

    expect(await bet(db)).toMatchObject({
      player_id: 'alice',
      currency: 'EUR',
      stake: '5',
      win_amount: winAmount,
      rate_applied: '1.08',
      win_usd: '133333332133333332.37333333213333333224',
      status: 'settled',
      settled_at: new Date(at(0)),
      rolled_back_at: null,
    });
    await expectScore('133333332133333332.37333333213333333224', at(0));
  });

  it('keeps fractions between bets', async () => {
    for (let n = 0; n < 10; n++) await scoring.settle(settled({ betId: `bet-${n}`, winAmount: '0.5' }));
    await expectScore('5', at(0));
  });

  it('records a lost bet without touching the score', async () => {
    await scoring.settle(settled());
    expect(await scoring.settle(settled({ betId: 'lost', winAmount: '0', settledAt: at(5) }))).toBe('applied');
    expect(await bet(db, 'lost')).toMatchObject({ win_usd: '0', stake: '5' });
    await expectScore('10', at(0));
  });

  it('keeps the latest change time when events arrive out of order', async () => {
    await scoring.settle(settled({ betId: 'late', settledAt: at(9) }));
    await scoring.settle(settled({ betId: 'early', settledAt: at(1) }));
    await expectScore('20', at(9));
  });

  it('rejects a currency without a rate and stores nothing', async () => {
    await expect(scoring.settle(settled({ currency: 'XXX' }))).rejects.toThrow(RejectedEventError);
    await expect(scoring.settle(settled({ currency: 'XXX' }))).rejects.toThrow(
      'no USD rate configured for currency "XXX"',
    );
    expect(await bet(db)).toBeUndefined();
  });

  it('detects duplicates and conflicts', async () => {
    await scoring.settle(settled());
    expect(await scoring.settle(settled())).toBe('duplicate');
    expect(await scoring.settle(settled({ winAmount: '11' }))).toBe('conflict');
    expect(await bet(db)).toMatchObject({ win_amount: '10' });
    await expectScore('10', at(0));
  });
});

describe('a currency without a rate', () => {
  const withoutEur = new ScoringService(db, { ...config, USD_RATES: { USD: '1' } });

  const state = async () => ({ bet: await bet(db), scores: await scores(db) });
  const copyAndChangedCopy = async () => [
    await withoutEur.settle(settled({ currency: 'EUR' })),
    await withoutEur.settle(settled({ currency: 'EUR', winAmount: '11' })),
  ];

  it('still recognises a bet that was accepted with it', async () => {
    await scoring.settle(settled({ currency: 'EUR' }));
    const before = await state();
    expect(await copyAndChangedCopy()).toEqual(['duplicate', 'conflict']);
    expect(await state()).toEqual(before);
  });

  it('still recognises a bet that completed a tombstone with it', async () => {
    await scoring.rollback(rollback());
    await scoring.settle(settled({ currency: 'EUR' }));
    const before = await state();
    expect(await copyAndChangedCopy()).toEqual(['duplicate', 'conflict']);
    expect(await state()).toEqual(before);
  });

  it('reports a stored bet that comes back with an unknown currency as a conflict', async () => {
    await scoring.settle(settled());
    expect(await scoring.settle(settled({ currency: 'XXX' }))).toBe('conflict');
    expect(await bet(db)).toMatchObject({ currency: 'USD' });
    await expectScore('10', at(0));
  });

  it('rejects a bet that only has a tombstone and keeps the tombstone', async () => {
    await scoring.rollback(rollback());
    const tombstone = await bet(db);
    await expect(scoring.settle(settled({ currency: 'XXX' }))).rejects.toThrow(RejectedEventError);
    expect(await bet(db)).toEqual(tombstone);
    expect(await scores(db)).toEqual([]);
  });
});

// DECISIONS 4: the rate and win_usd are stored on the bet; a config change must not rewrite history.
describe('rate changes between deliveries', () => {
  const withoutEur = new ScoringService(db, { ...config, USD_RATES: { USD: '1' } });
  const eurAt2 = new ScoringService(db, { ...config, USD_RATES: { USD: '1', EUR: '2' } });

  it('recognises a copy after a rate change and keeps the stored rate', async () => {
    await scoring.settle(settled({ currency: 'EUR' }));
    const before = { bet: await bet(db), scores: await scores(db) };
    expect(before.bet).toMatchObject({ rate_applied: '1.08', win_usd: '10.80' });

    // "10.00" is the same amount as "10", so this is the same payload.
    expect(await eurAt2.settle(BetSettled.parse(settled({ currency: 'EUR', winAmount: '10.00' })))).toBe('duplicate');
    expect({ bet: await bet(db), scores: await scores(db) }).toEqual(before);
  });

  it('rolls back and moves the rollback time without the rate', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    await scoring.settle(settled({ currency: 'EUR' }));
    expect(await withoutEur.rollback(rollback())).toEqual({ outcome: 'applied', playerId: 'alice' });
    expect(await withoutEur.rollback(rollback({ rolledBackAt: at(30) }))).toEqual({
      outcome: 'applied',
      playerId: 'alice',
    });
    expect(await withoutEur.rollback(rollback({ rolledBackAt: at(30) }))).toEqual({
      outcome: 'duplicate',
      playerId: 'alice',
    });
    expect(await bet(db)).toMatchObject({ status: 'rolled_back', win_usd: '10.80', rolled_back_at: new Date(at(30)) });
    await expectScore('10', at(30));
  });

  it('completes a tombstone with the rate at processing time and keeps it afterwards', async () => {
    await scoring.rollback(rollback());
    expect(await eurAt2.settle(settled({ currency: 'EUR' }))).toBe('applied');
    expect(await withoutEur.rollback(rollback({ rolledBackAt: at(30) }))).toEqual({
      outcome: 'applied',
      playerId: 'alice',
    });
    expect(await scoring.settle(settled({ currency: 'EUR' }))).toBe('duplicate');
    expect(await bet(db)).toMatchObject({ rate_applied: '2', win_usd: '20', rolled_back_at: new Date(at(30)) });
    await expectScore('0', at(30));
  });
});

describe('tournament window', () => {
  it.each([
    ['2025-12-31T23:59:59.999Z', 'out_of_window'],
    ['2026-01-01T00:00:00.000Z', 'applied'],
    ['2026-01-31T23:59:59.999Z', 'applied'],
    ['2026-02-01T00:00:00.000Z', 'out_of_window'],
  ])('settledAt %s is %s', async (settledAt, outcome) => {
    expect(await scoring.settle(settled({ settledAt }))).toBe(outcome);
    expect((await bet(db)) === undefined).toBe(outcome === 'out_of_window');
  });

  it('reports a counted bet that comes back with a date outside the window as a conflict', async () => {
    await scoring.settle(settled());
    expect(await scoring.settle(settled({ settledAt: '2025-06-01T00:00:00.000Z' }))).toBe('conflict');
  });
});

describe('rollback', () => {
  it('subtracts exactly what was added, even after a rate change', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    await scoring.settle(settled({ currency: 'EUR', winAmount: '0.1' }));
    const newRates = new ScoringService(db, { ...config, USD_RATES: { USD: '1', EUR: '2' } });

    expect(await newRates.rollback(rollback())).toEqual({ outcome: 'applied', playerId: 'alice' });
    expect(await bet(db)).toMatchObject({ status: 'rolled_back', win_usd: '0.108', rolled_back_at: new Date(at(60)) });
    await expectScore('10', at(60));
  });

  it('subtracts the points once, and the bet cannot be settled again', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    await scoring.settle(settled());
    await scoring.rollback(rollback());
    expect(await scoring.rollback(rollback({ rolledBackAt: at(90) }))).toEqual({
      outcome: 'duplicate',
      playerId: 'alice',
    });
    expect(await scoring.rollback(rollback({ rolledBackAt: at(30) }))).toEqual({
      outcome: 'applied',
      playerId: 'alice',
    });
    expect(await scoring.settle(settled())).toBe('duplicate');
    await expectScore('10', at(30));
  });

  it.each([
    ['after the bet, earlier first', true, [at(60), at(90)], ['applied', 'duplicate']],
    ['after the bet, later first', true, [at(90), at(60)], ['applied', 'applied']],
    ['before the bet, earlier first', false, [at(60), at(90)], ['applied', 'duplicate']],
    ['before the bet, later first', false, [at(90), at(60)], ['applied', 'applied']],
  ])('keeps the earliest rolledBackAt of two rollbacks %s', async (_, settleFirst, times, outcomes) => {
    await scoring.settle(settled({ betId: 'kept' }));
    if (settleFirst) await scoring.settle(settled());
    const results: string[] = [];
    for (const rolledBackAt of times) results.push((await scoring.rollback(rollback({ rolledBackAt }))).outcome);
    if (!settleFirst) await scoring.settle(settled());

    expect(results).toEqual(outcomes);
    expect(await bet(db)).toMatchObject({ status: 'rolled_back', rolled_back_at: new Date(at(60)) });
    await expectScore('10', at(60));
  });

  // The time of the player moves back only as far as the other bets allow.
  it('keeps the time of a later bet when an earlier rollback arrives', async () => {
    await scoring.settle(settled());
    await scoring.settle(settled({ betId: 'later', settledAt: at(70) }));
    await scoring.settle(settled({ betId: 'other-player', playerId: 'bob', settledAt: at(80) }));
    await scoring.settle(settled({ betId: 'lost', winAmount: '0', settledAt: at(85) }));
    await scoring.rollback(rollback({ rolledBackAt: at(90) }));
    await scoring.rollback(rollback({ rolledBackAt: at(60) }));
    expect(await scores(db)).toEqual([
      { player_id: 'alice', total_usd: '10', last_changed_at: new Date(at(70)) },
      { player_id: 'bob', total_usd: '10', last_changed_at: new Date(at(80)) },
    ]);
    expect(await findMismatches(db)).toEqual([]);
  });

  // A lost bet has no part in the score. Its player may not even have a score row that could be locked.
  it('does not write the score when an earlier rollback of a lost bet arrives', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    await scoring.settle(settled({ winAmount: '0' }));
    await scoring.rollback(rollback({ rolledBackAt: at(90) }));
    const version = () => sql<{ xmin: string }>`SELECT xmin::text FROM player_scores`.execute(db);
    const { rows: before } = await version();
    expect(await scoring.rollback(rollback())).toEqual({ outcome: 'applied', playerId: 'alice' });
    expect((await version()).rows).toEqual(before);
  });

  // The new time has to include a bet that was committed while the rollback waited for the score row.
  it('does not lose a parallel bet when an earlier rollback moves the time back', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    await scoring.settle(settled());
    await scoring.rollback(rollback({ rolledBackAt: at(90) }));
    // Stands for a `settle` that has written both rows and has not committed yet.
    const settling = await db.startTransaction().execute();
    try {
      await settling
        .insertInto('bets')
        .values({
          bet_id: 'parallel',
          status: 'settled',
          player_id: 'alice',
          currency: 'USD',
          stake: '5',
          win_amount: '10',
          rate_applied: '1',
          win_usd: '10',
          settled_at: at(80),
          payload_hash: 'parallel',
        })
        .execute();
      await settling.updateTable('player_scores').set({ total_usd: '20' }).execute();
      const rollingBack = scoring.rollback(rollback({ rolledBackAt: at(60) }));
      await waitForBlockedQueries(db, 1);
      await settling.commit().execute();
      expect(await rollingBack).toMatchObject({ outcome: 'applied' });
    } finally {
      if (!settling.isCommitted) await settling.rollback().execute();
    }
    await expectScore('20', at(80));
  });

  it('does not touch the score for a lost bet', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    await scoring.settle(settled({ winAmount: '0' }));
    expect(await scoring.rollback(rollback())).toEqual({ outcome: 'applied', playerId: 'alice' });
    await expectScore('10', at(0)); // before the next rollback could repair it
    expect(await scoring.rollback(rollback({ rolledBackAt: at(30) }))).toMatchObject({ outcome: 'applied' });
    await expectScore('10', at(0));
  });

  it('converges when different rollbacks and the bet are processed in parallel', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    const rollbacks = [5, 90, 40, 70].map((second) => scoring.rollback(rollback({ rolledBackAt: at(second) })));
    await Promise.all([...rollbacks, scoring.settle(settled())]);
    await expectScore('10', at(5));
  });

  // DECISIONS 7 and 11: equal instants are equal however they are written, and an equal rolledBackAt is a duplicate.
  it('treats the same rolledBackAt in another spelling as a duplicate', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    await scoring.settle(settled());
    await scoring.rollback(rollback());
    const before = await bet(db);
    for (const rolledBackAt of ['2026-01-10T00:01:00Z', '2026-01-10T01:01:00.000+01:00']) {
      expect(await scoring.rollback(BetRollback.parse({ betId: 'bet-1', rolledBackAt }))).toEqual({
        outcome: 'duplicate',
        playerId: 'alice',
      });
    }
    expect(await bet(db)).toEqual(before);
    await expectScore('10', at(60));
  });

  it('fails and changes nothing if the projection row is missing', async () => {
    await scoring.settle(settled());
    await db.deleteFrom('player_scores').execute();
    await expect(scoring.rollback(rollback())).rejects.toThrow('no result');
    expect(await bet(db)).toMatchObject({ status: 'settled' });
  });
});

describe('rollback before settle', () => {
  it('ends in the same state as settle before rollback', async () => {
    const finalState = async () => {
      const { created_at: _, ...row } = (await bet(db))!;
      return { bet: row, scores: await scores(db), mismatches: await findMismatches(db) };
    };
    await scoring.settle(settled({ betId: 'other' }));
    await scoring.settle(settled());
    await scoring.rollback(rollback());
    const expected = await finalState();

    await truncate(db);
    await scoring.settle(settled({ betId: 'other' }));
    expect(await scoring.rollback(rollback())).toEqual({ outcome: 'applied', playerId: null });
    expect(await bet(db)).toMatchObject({ status: 'rolled_back', player_id: null, payload_hash: null });
    expect(await scoring.settle(settled())).toBe('applied');
    expect(await finalState()).toEqual(expected);
    expect(expected.scores).toMatchObject([{ total_usd: '10' }]);
  });

  it('still recognises duplicates and conflicts afterwards', async () => {
    await scoring.rollback(rollback());
    expect(await scoring.rollback(rollback())).toEqual({ outcome: 'duplicate', playerId: null });
    await scoring.settle(settled());
    expect(await scoring.settle(settled())).toBe('duplicate');
    expect(await scoring.settle(settled({ winAmount: '99' }))).toBe('conflict');
    await expectScore('0', at(60));
  });

  it('keeps the tombstone when the settled bet is outside the window', async () => {
    await scoring.rollback(rollback());
    expect(await scoring.settle(settled({ settledAt: '2025-06-01T00:00:00.000Z' }))).toBe('out_of_window');
    expect(await bet(db)).toMatchObject({ payload_hash: null });
  });
});

describe('concurrency', () => {
  it('does not lose a rollback that arrives while its bet is being settled', async () => {
    // Hold the settle transaction open between its writes to `bets` and `player_scores`.
    const [settling, rollingBack] = await withScoresLocked(db, async () => {
      const first = scoring.settle(settled());
      await waitForBlockedQueries(db, 1);
      const second = scoring.rollback(rollback());
      await waitForBlockedQueries(db, 2);
      return [first, second] as const;
    });

    expect(await settling).toBe('applied');
    expect(await rollingBack).toEqual({ outcome: 'applied', playerId: 'alice' });
    await expectScore('0', at(60));
  });

  // DECISIONS 11 and 12: an earlier rollback recomputes the time from `bets`. Whatever waits for the same score
  // before or after it, the time must be the one that `bets` gives in the end, without a deadlock.
  const earlier = () => scoring.rollback(rollback({ rolledBackAt: at(60) }));
  const earlierOther = () => scoring.rollback(rollback({ betId: 'other', rolledBackAt: at(50) }));
  const firstRollback = () => scoring.rollback(rollback({ betId: 'undone', rolledBackAt: at(70) }));
  const newBet = () => scoring.settle(settled({ betId: 'new', settledAt: at(80) }));
  const rebuild = () => rebuildScores(db);
  it.each([
    ['a rebuild, then an earlier rollback', [rebuild, earlier, earlierOther], '20', at(60)],
    ['an earlier rollback, then a rebuild', [earlier, rebuild, earlierOther], '20', at(60)],
    ['two earlier rollbacks of different bets', [earlierOther, earlier], '20', at(60)],
    ['earlier rollbacks, then a new bet', [earlier, earlierOther, newBet], '30', at(80)],
    ['earlier rollbacks, then the first rollback of a bet', [earlier, earlierOther, firstRollback], '10', at(70)],
  ])('ends with the right time after %s', async (_, work, total, changedAt) => {
    for (const betId of ['kept', 'undone', 'bet-1', 'other']) await scoring.settle(settled({ betId }));
    await scoring.rollback(rollback({ rolledBackAt: at(90) }));
    await scoring.rollback(rollback({ betId: 'other', rolledBackAt: at(95) }));

    // A row lock and not a table lock: the first rollback already has its table lock when the rebuild asks for one.
    const blocker = await db.startTransaction().execute();
    const pending: Promise<unknown>[] = [];
    try {
      await blocker.selectFrom('player_scores').select('player_id').forUpdate().execute();
      for (const start of work) {
        pending.push(start());
        await waitForBlockedQueries(db, pending.length);
      }
    } finally {
      await blocker.rollback().execute();
    }
    await Promise.all(pending);
    await expectScore(total, changedAt);
  });

  it('counts parallel copies once and parallel bets all', async () => {
    const copies = await Promise.all(Array.from({ length: 10 }, () => scoring.settle(settled())));
    expect(copies.filter((outcome) => outcome === 'applied')).toHaveLength(1);

    await Promise.all(
      Array.from({ length: 50 }, (_, n) => scoring.settle(settled({ betId: `parallel-${n}`, winAmount: '0.1' }))),
    );
    await expectScore('15', at(0));
  });
});

describe('reconciliation', () => {
  it('finds and repairs wrong, missing and extra rows', async () => {
    for (const playerId of ['wrong-total', 'wrong-time', 'missing', 'fine']) {
      await scoring.settle(settled({ betId: playerId, playerId }));
    }
    await scoring.settle(settled({ betId: 'undone', playerId: 'fine' }));
    await scoring.rollback(rollback({ betId: 'undone' }));
    await scoring.settle(settled({ betId: 'lost', playerId: 'loser', winAmount: '0' }));
    await scoring.rollback(rollback({ betId: 'tombstone' }));
    const correct = await scores(db);
    expect(await findMismatches(db)).toEqual([]);

    await db.updateTable('player_scores').set({ total_usd: '11' }).where('player_id', '=', 'wrong-total').execute();
    await db
      .updateTable('player_scores')
      .set({ last_changed_at: at(1) })
      .where('player_id', '=', 'wrong-time')
      .execute();
    await db.deleteFrom('player_scores').where('player_id', '=', 'missing').execute();
    await db
      .insertInto('player_scores')
      .values({ player_id: 'extra', total_usd: '1', last_changed_at: at(0) })
      .execute();

    expect(await findMismatches(db)).toEqual([
      expect.objectContaining({ player_id: 'extra', expected_usd: null, actual_usd: '1' }),
      expect.objectContaining({ player_id: 'missing', expected_usd: '10', actual_usd: null }),
      expect.objectContaining({
        player_id: 'wrong-time',
        expected_changed_at: new Date(at(0)),
        actual_changed_at: new Date(at(1)),
      }),
      expect.objectContaining({ player_id: 'wrong-total', expected_usd: '10', actual_usd: '11' }),
    ]);

    await rebuildScores(db);
    expect(await findMismatches(db)).toEqual([]);
    expect(await scores(db)).toEqual(correct);
  });

  it('can rebuild while events are processed', async () => {
    const events = Array.from({ length: 100 }, (_, n) => scoring.settle(settled({ betId: `bet-${n}` })));
    const rebuilds = Array.from({ length: 5 }, () => rebuildScores(db));
    await Promise.all([...events, ...rebuilds]);
    await expectScore('1000', at(0));
  });

  // README "Reconciliation": the check and --fix are safe while events, including later rollbacks, are processed.
  it('checks and rebuilds while rollbacks subtract points and move their times', async () => {
    for (let n = 0; n < 20; n++) {
      await scoring.settle(settled({ betId: `undone-${n}`, settledAt: at(n) }));
      await scoring.settle(settled({ betId: `moved-${n}`, settledAt: at(n) }));
    }
    await Promise.all(
      Array.from({ length: 20 }, (_, n) => scoring.rollback(rollback({ betId: `moved-${n}`, rolledBackAt: at(100) }))),
    );

    const work = Array.from({ length: 20 }, (_, n) => [
      scoring.rollback(rollback({ betId: `undone-${n}`, rolledBackAt: at(150) })),
      scoring.rollback(rollback({ betId: `moved-${n}`, rolledBackAt: at(60 + n) })),
      scoring.settle(settled({ betId: `new-${n}`, settledAt: at(n) })),
    ]).flat();
    const rebuilds = Array.from({ length: 5 }, () => rebuildScores(db));
    const checks = Array.from({ length: 10 }, () => findMismatches(db));
    const settledWork = await Promise.allSettled([...work, ...rebuilds]);
    expect(settledWork.filter((result) => result.status === 'rejected')).toEqual([]);
    // Each check is one snapshot, so it never sees a half-applied event.
    expect(await Promise.all(checks)).toEqual(Array.from({ length: 10 }, () => []));
    await expectScore('200', at(150));
  });
});

describe('one tournament per database', () => {
  const next = { ...config, TOURNAMENT_END: new Date('2026-03-01T00:00:00Z') };
  const forget = async () => {
    await db.deleteFrom('tournament').execute();
    await db.deleteFrom('tournament_rates').execute();
  };
  const withRates = (USD_RATES: Record<string, string>) => ({ ...config, USD_RATES });
  const recordedRates = () =>
    db.selectFrom('tournament_rates').select(['currency', 'usd_rate']).orderBy('currency').execute();
  beforeEach(forget);
  afterAll(forget);

  it('records the first window and names both windows when it refuses another one', async () => {
    await claimDatabase(db, config);
    await claimDatabase(db, config);
    await expect(claimDatabase(db, next)).rejects.toThrow(
      'This database belongs to the tournament 2026-01-01T00:00:00.000Z - 2026-02-01T00:00:00.000Z, ' +
        'but 2026-01-01T00:00:00.000Z - 2026-03-01T00:00:00.000Z is configured',
    );
  });

  it('accepts only one of two different windows that start together', async () => {
    const results = await Promise.allSettled([claimDatabase(db, config), claimDatabase(db, next)]);
    expect(results.map((result) => result.status).toSorted()).toEqual(['fulfilled', 'rejected']);
  });

  // DECISIONS 22: the same window is the same instants, however the configuration writes them.
  it('accepts the recorded window and rates written in another way', async () => {
    await claimDatabase(db, config);
    const sameWindow = Env.parse({
      DATABASE_URL: config.DATABASE_URL,
      RABBITMQ_URL: config.RABBITMQ_URL,
      PORT: '3000',
      PREFETCH: '10',
      DELIVERY_LIMIT: '3',
      RETRY_DELAY_MS: '100',
      TOURNAMENT_START: '2026-01-01T01:00:00+01:00',
      TOURNAMENT_END: '2026-01-31T19:00:00.000-05:00',
      LOCK_TIMEOUT_MS: '5000',
      STATEMENT_TIMEOUT_MS: '10000',
      USD_RATES: '{"JPY":"0.00670","EUR":"1.080","USD":"1.00"}',
    });
    await expect(claimDatabase(db, sameWindow)).resolves.toBeUndefined();
  });

  it.each([
    ['a start 1 ms later', { TOURNAMENT_START: new Date('2026-01-01T00:00:00.001Z') }],
    ['an end 1 ms earlier', { TOURNAMENT_END: new Date('2026-01-31T23:59:59.999Z') }],
  ])('refuses %s', async (_, change) => {
    await claimDatabase(db, config);
    await expect(claimDatabase(db, { ...config, ...change })).rejects.toThrow(
      'This database belongs to the tournament',
    );
  });

  // DECISIONS 4: equal bets must be worth the same on every instance, so recorded rates are fixed.
  it.each([
    ['another rate', { USD: '1', EUR: '1.12', JPY: '0.0067' }, 'EUR is 1.08, configured: 1.12'],
    ['missing rates', { USD: '1' }, 'EUR is 1.08, configured: none; JPY is 0.0067, configured: none'],
    ['another rate next to a new currency', { USD: '1', EUR: '1.080001', JPY: '0.0067', GBP: '1.27' }, 'EUR is 1.08'],
  ])('refuses %s and records nothing', async (_, rates, message) => {
    await claimDatabase(db, config);
    const before = await recordedRates();
    await expect(claimDatabase(db, withRates(rates))).rejects.toThrow(message);
    expect(await recordedRates()).toEqual(before);
    expect(before).toEqual([
      { currency: 'EUR', usd_rate: '1.08' },
      { currency: 'JPY', usd_rate: '0.0067' },
      { currency: 'USD', usd_rate: '1' },
    ]);
  });

  it('accepts a new currency, whose rate is fixed from then on', async () => {
    await claimDatabase(db, config);
    await claimDatabase(db, withRates({ ...config.USD_RATES, GBP: '1.27' }));
    await expect(claimDatabase(db, withRates({ ...config.USD_RATES, GBP: '1.3' }))).rejects.toThrow(
      'GBP is 1.27, configured: 1.3',
    );
    await expect(claimDatabase(db, config)).rejects.toThrow('GBP is 1.27, configured: none');
  });

  it('accepts only one of two different rates that start together', async () => {
    const results = await Promise.allSettled([
      claimDatabase(db, withRates({ USD: '1', EUR: '1.08', JPY: '0.0067' })),
      claimDatabase(db, withRates({ JPY: '0.0067', EUR: '1.12', USD: '1' })),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual(['fulfilled', 'rejected']);
  });

  // DECISIONS 4: a recorded currency may not be missing. One after the other, the second start would be refused, so
  // two parallel starts that add different currencies must not both succeed either.
  it('accepts only one of two starts that add different currencies together', async () => {
    await claimDatabase(db, config);
    // Holds the first start at its commit, when it has already compared the rates.
    await sql`
      CREATE FUNCTION wait_at_commit() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_advisory_xact_lock_shared(1); RETURN NULL; END $$
    `.execute(db);
    await sql`
      CREATE CONSTRAINT TRIGGER wait_at_commit AFTER INSERT ON tournament_rates DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.currency = 'GBP') EXECUTE FUNCTION wait_at_commit()
    `.execute(db);
    try {
      const blocker = await db.startTransaction().execute();
      const starts: Promise<void>[] = [];
      let results;
      try {
        await sql`SELECT pg_advisory_xact_lock(1)`.execute(blocker);
        starts.push(claimDatabase(db, withRates({ ...config.USD_RATES, GBP: '1.27' })));
        await waitForBlockedQueries(db, 1);
        starts.push(claimDatabase(db, withRates({ ...config.USD_RATES, CAD: '0.73' })));
        await waitForBlockedQueries(db, 2); // the second start waits for the first one
      } finally {
        await blocker.rollback().execute();
        results = await Promise.allSettled(starts);
      }
      expect(results).toMatchObject([
        { status: 'fulfilled' },
        { status: 'rejected', reason: { message: expect.stringContaining('GBP is 1.27, configured: none') } },
      ]);
      expect((await recordedRates()).map((rate) => rate.currency)).toEqual(['EUR', 'GBP', 'JPY', 'USD']);
    } finally {
      await sql`DROP FUNCTION wait_at_commit CASCADE`.execute(db);
    }
  });

  // DECISIONS 4, "Existing databases": a database from before the rates were recorded has a window and no rates.
  it('records the rates of a database that only has a window, but not in a refused start', async () => {
    await claimDatabase(db, config);
    await db.deleteFrom('tournament_rates').execute();
    await expect(claimDatabase(db, next)).rejects.toThrow('This database belongs to the tournament');
    expect(await recordedRates()).toEqual([]);

    await claimDatabase(db, config);
    await expect(claimDatabase(db, withRates({ ...config.USD_RATES, EUR: '1.12' }))).rejects.toThrow(
      'EUR is 1.08, configured: 1.12',
    );
  });

  it('stores at most one window, and only one with start before end', async () => {
    const window = { starts_at: '2026-01-01T00:00:00Z', ends_at: '2026-02-01T00:00:00Z' };
    await expect(
      db.insertInto('tournament').values({ starts_at: window.ends_at, ends_at: window.ends_at }).execute(),
    ).rejects.toThrow(/violates check constraint/);
    await claimDatabase(db, config);
    await expect(db.insertInto('tournament').values(window).execute()).rejects.toThrow(/duplicate key/);
    await expect(
      db
        .insertInto('tournament')
        .values({ id: false, ...window })
        .execute(),
    ).rejects.toThrow(/violates check constraint/);
    expect(await db.selectFrom('tournament').selectAll().execute()).toHaveLength(1);
  });
});

describe('database constraints', () => {
  it('refuse a negative total', async () => {
    await scoring.settle(settled());
    await expect(db.updateTable('player_scores').set({ total_usd: '-1' }).execute()).rejects.toThrow('total_usd');
  });

  it('refuse a win_usd that does not match the stored rate', async () => {
    await scoring.settle(settled());
    await expect(db.updateTable('bets').set({ win_usd: '11' }).execute()).rejects.toThrow('bets_win_usd_matches_rate');
  });
});
