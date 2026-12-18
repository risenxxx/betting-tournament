import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Env } from '../src/config.ts';
import { BetRollback, BetSettled, RejectedEventError } from '../src/events.ts';
import { describeMismatches, explainPlayerScore, inspectBet, tournamentWindow } from '../src/scoring/diagnostics.ts';
import { findMismatches, rebuildScores } from '../src/scoring/reconcile.ts';
import type { Db } from '../src/db/database.ts';
import { ScoringService } from '../src/scoring/scoring.service.ts';
import { claimDatabase } from '../src/scoring/tournament.ts';
import {
  at,
  bet,
  config,
  connect,
  finishAll,
  permutations,
  rollback,
  scores,
  settled,
  truncate,
  waitForBlockedQueries,
  whileBlocked,
  withScoresLocked,
} from './support/fixtures.ts';

// Scoring against PostgreSQL without the queue. Stryker runs this file for every mutant.
// The service has to choose its isolation level itself: with REPEATABLE READ, the concurrency tests below fail.
const db = connect('repeatable read');
const scoring = new ScoringService(db, config);

beforeEach(() => truncate(db));
afterAll(() => db.destroy());

async function expectScore(total_usd: string, last_changed_at: string) {
  expect(await scores(db)).toEqual([{ player_id: 'alice', total_usd, last_changed_at: new Date(last_changed_at) }]);
  expect(await findMismatches(db)).toEqual([]);
}

/** DECISIONS 11: a player without an active winning bet has no row, not a row with 0. */
async function expectNoScore() {
  expect(await scores(db)).toEqual([]);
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
    await expect(scoring.settle(settled({ currency: 'XXX' }))).rejects.toThrow(
      new RejectedEventError('no USD rate configured for currency "XXX"'),
    );
    expect(await bet(db)).toBeUndefined();
  });

  it('detects duplicates and conflicts', async () => {
    await scoring.settle(settled());
    expect(await scoring.settle(settled())).toBe('duplicate');
    expect(await scoring.settle(settled({ winAmount: '11' }))).toBe('conflict');
    expect(await scoring.settle(settled({ stake: '6' }))).toBe('conflict'); // although it has no effect on the points
    expect(await bet(db)).toMatchObject({ win_amount: '10', stake: '5' });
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
    await expectScore('10', at(0));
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
    await expectNoScore();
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

  it('rolls a bet back even after the end of the tournament', async () => {
    await scoring.settle(settled());
    const rolledBackAt = '2026-03-01T00:00:00.000Z';
    expect(await scoring.rollback(rollback({ rolledBackAt }))).toMatchObject({ outcome: 'applied' });
    expect(await bet(db)).toMatchObject({ status: 'rolled_back', rolled_back_at: new Date(rolledBackAt) });
    await expectNoScore();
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
    await expectScore('10', at(0));
  });

  // DECISIONS 11: a rolled back bet has no effect on the tie-break, as if it had never been placed.
  it.each([
    ['the latest win', 'late', at(20)],
    ['an earlier win', 'middle', at(40)],
  ])('sets the time to the latest remaining win after a rollback of %s', async (_, betId, changedAt) => {
    await scoring.settle(settled({ betId: 'early' }));
    await scoring.settle(settled({ betId: 'middle', settledAt: at(20) }));
    await scoring.settle(settled({ betId: 'late', settledAt: at(40) }));
    await scoring.settle(settled({ betId: 'lost', winAmount: '0', settledAt: at(50) }));
    await scoring.rollback(rollback({ betId }));
    await expectScore('20', changedAt);
  });

  it('removes the row with the last active win and starts again with the next one', async () => {
    const bob = { player_id: 'bob', total_usd: '10', last_changed_at: new Date(at(0)) };
    await scoring.settle(settled({ settledAt: at(40) }));
    await scoring.settle(settled({ betId: 'lost', winAmount: '0', settledAt: at(50) }));
    await scoring.settle(settled({ betId: 'other-player', playerId: 'bob' }));
    await scoring.rollback(rollback());
    expect(await scores(db)).toEqual([bob]);

    // Without a row to update, an earlier rollback still changes the bet, and a lost bet can still be rolled back.
    const applied = { outcome: 'applied', playerId: 'alice' };
    expect(await scoring.rollback(rollback({ rolledBackAt: at(45) }))).toEqual(applied);
    expect(await bet(db)).toMatchObject({ rolled_back_at: new Date(at(45)) });
    expect(await scoring.rollback(rollback({ betId: 'lost' }))).toEqual(applied);
    expect(await scores(db)).toEqual([bob]);
    expect(await findMismatches(db)).toEqual([]);

    await scoring.settle(settled({ betId: 'next', settledAt: at(20) }));
    expect(await scores(db)).toEqual([{ player_id: 'alice', total_usd: '10', last_changed_at: new Date(at(20)) }, bob]);
    expect(await findMismatches(db)).toEqual([]);
  });

  it.each([
    ['next to another win', [settled({ betId: 'kept' })], () => expectScore('10', at(0))],
    ['as the only win', [], expectNoScore],
  ])('ends in the same state for every order of a bet and two rollbacks, %s', async (_, others, expectResult) => {
    const events = [
      ...[settled({ settledAt: at(40) }), ...others].map((event) => () => scoring.settle(event)),
      ...[at(90), at(60)].map((rolledBackAt) => () => scoring.rollback(rollback({ rolledBackAt }))),
    ];
    for (const order of permutations(events)) {
      await truncate(db);
      for (const deliver of order) await deliver();
      expect(await bet(db)).toMatchObject({ status: 'rolled_back', rolled_back_at: new Date(at(60)) });
      await expectResult();
    }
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
    expect(await bet(db)).toMatchObject({ rolled_back_at: new Date(at(30)) });
    await expectScore('10', at(0));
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
    await expectScore('10', at(0));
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
  it('does not lose a parallel bet when a rollback moves the time back', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    await scoring.settle(settled({ settledAt: at(50) }));
    // Stands for a `settle` that has written both rows and has not committed yet.
    const writeBoth = async (settling: Db) => {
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
          settled_at: at(40),
          payload_hash: 'parallel',
        })
        .execute();
      await settling.updateTable('player_scores').set({ total_usd: '30' }).execute();
    };
    await whileBlocked(db, writeBoth, async (start, settling) => {
      const rollingBack = start(scoring.rollback(rollback()));
      await waitForBlockedQueries(db, 1);
      await settling.commit().execute();
      expect(await rollingBack).toMatchObject({ outcome: 'applied' });
    });
    await expectScore('20', at(40));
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
    await finishAll<unknown>([...rollbacks, scoring.settle(settled())]);
    expect(await bet(db)).toMatchObject({ status: 'rolled_back', rolled_back_at: new Date(at(5)) });
    await expectScore('10', at(0));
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
    await expectScore('10', at(0));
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
    await expectNoScore();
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
    const [settling, rollingBack] = await withScoresLocked(db, async (start) => {
      const first = start(scoring.settle(settled()));
      await waitForBlockedQueries(db, 1);
      const second = start(scoring.rollback(rollback()));
      await waitForBlockedQueries(db, 2);
      return [first, second] as const;
    });

    expect(await settling).toBe('applied');
    expect(await rollingBack).toEqual({ outcome: 'applied', playerId: 'alice' });
    await expectNoScore();
  });

  // DECISIONS 11 and 12: a rollback takes the time from the remaining bets or removes the row. Whatever waits for the
  // same score before or after it, the row must be the one that `bets` gives in the end, without a deadlock.
  const undoA = () => scoring.rollback(rollback({ betId: 'a' }));
  const undoB = () => scoring.rollback(rollback({ betId: 'b' }));
  const newBet = () => scoring.settle(settled({ betId: 'new', settledAt: at(20) }));
  const rebuild = () => rebuildScores(db);
  const kept = settled({ betId: 'kept', settledAt: at(10) });
  const a = settled({ betId: 'a', settledAt: at(30) });
  const b = settled({ betId: 'b', settledAt: at(40) });
  const onlyKept = [{ player_id: 'alice', total_usd: '10', last_changed_at: new Date(at(10)) }];
  const keptAndNew = [{ player_id: 'alice', total_usd: '20', last_changed_at: new Date(at(20)) }];
  const onlyNew = [{ player_id: 'alice', total_usd: '10', last_changed_at: new Date(at(20)) }];
  it.each([
    ['a rebuild, then two rollbacks', [kept, a, b], [rebuild, undoB, undoA], onlyKept],
    ['a rollback, a rebuild, then a rollback', [kept, a, b], [undoB, rebuild, undoA], onlyKept],
    ['two rollbacks, then a new bet', [kept, a, b], [undoB, undoA, newBet], keptAndNew],
    ['a new bet, then two rollbacks', [kept, a, b], [newBet, undoB, undoA], keptAndNew],
    ['rollbacks of the last two bets', [a, b], [undoA, undoB], []],
    ['a rollback of the last bet, then a new bet', [a], [undoA, newBet], onlyNew],
    ['a new bet, then a rollback of the last other bet', [a], [newBet, undoA], onlyNew],
    ['a rebuild, then a rollback of the last bet', [a], [rebuild, undoA], []],
    ['a rollback of the last bet, then a rebuild', [a], [undoA, rebuild], []],
    ['a rollback of the last bet, a rebuild, then a new bet', [a], [undoA, rebuild, newBet], onlyNew],
    ['a new bet, a rebuild, then a rollback of the last other bet', [a], [newBet, rebuild, undoA], onlyNew],
  ])('ends with the right score after %s', async (_, bets, work, expected) => {
    for (const event of bets) await scoring.settle(event);

    // A row lock and not a table lock: the first rollback already has its table lock when the rebuild asks for one.
    const lockRow = (blocker: Db) => blocker.selectFrom('player_scores').select('player_id').forUpdate().execute();
    const pending = await whileBlocked(db, lockRow, async (start) => {
      const operations: Promise<unknown>[] = [];
      for (const operation of work) {
        operations.push(start<unknown>(operation()));
        await waitForBlockedQueries(db, operations.length);
      }
      return operations;
    });
    await finishAll(pending);
    expect(await scores(db)).toEqual(expected);
    expect(await findMismatches(db)).toEqual([]);
  });

  it('counts parallel copies once and parallel bets all', async () => {
    const copies = await finishAll(Array.from({ length: 10 }, () => scoring.settle(settled())));
    expect(copies.filter((outcome) => outcome === 'applied')).toHaveLength(1);

    await finishAll(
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

  // DECISIONS 11: `--fix` updates a database whose scores still count rolled back bets for the time.
  it('repairs rows written by the rule that counted rolled back bets', async () => {
    await scoring.settle(settled({ betId: 'kept' }));
    await scoring.settle(settled({ settledAt: at(40) }));
    await scoring.settle(settled({ betId: 'only', playerId: 'bob' }));
    await scoring.rollback(rollback());
    await scoring.rollback(rollback({ betId: 'only' }));
    await db.deleteFrom('player_scores').execute();
    await db
      .insertInto('player_scores')
      .values([
        { player_id: 'alice', total_usd: '10', last_changed_at: at(60) },
        { player_id: 'bob', total_usd: '0', last_changed_at: at(60) },
      ])
      .execute();

    expect(await findMismatches(db)).toEqual([
      expect.objectContaining({
        player_id: 'alice',
        expected_changed_at: new Date(at(0)),
        actual_changed_at: new Date(at(60)),
      }),
      expect.objectContaining({ player_id: 'bob', expected_usd: null, actual_usd: '0' }),
    ]);
    await rebuildScores(db);
    await expectScore('10', at(0));
  });

  it('can rebuild while events are processed', async () => {
    const events = Array.from({ length: 100 }, (_, n) => scoring.settle(settled({ betId: `bet-${n}` })));
    const rebuilds = Array.from({ length: 5 }, () => rebuildScores(db));
    await finishAll<unknown>([...events, ...rebuilds]);
    await expectScore('1000', at(0));
  });

  // README "Reconciliation": the check and --fix are safe while events, including later rollbacks, are processed.
  it('checks and rebuilds while rollbacks subtract points, move times and remove rows', async () => {
    for (let n = 0; n < 20; n++) {
      await scoring.settle(settled({ betId: `undone-${n}`, settledAt: at(30 + n) }));
      await scoring.settle(settled({ betId: `moved-${n}`, settledAt: at(30 + n) }));
      await scoring.settle(settled({ betId: `only-${n}`, playerId: `player-${n}` }));
    }
    await finishAll(
      Array.from({ length: 20 }, (_, n) => scoring.rollback(rollback({ betId: `moved-${n}`, rolledBackAt: at(100) }))),
    );

    const work = Array.from({ length: 20 }, (_, n) => [
      scoring.rollback(rollback({ betId: `undone-${n}`, rolledBackAt: at(150) })),
      scoring.rollback(rollback({ betId: `moved-${n}`, rolledBackAt: at(60 + n) })),
      scoring.rollback(rollback({ betId: `only-${n}` })),
      scoring.settle(settled({ betId: `new-${n}`, settledAt: at(n) })),
    ]).flat();
    const rebuilds = Array.from({ length: 5 }, () => rebuildScores(db));
    const checks = Array.from({ length: 10 }, () => findMismatches(db));
    const [found] = await finishAll<unknown>([Promise.all(checks), ...work, ...rebuilds]);
    // Each check is one snapshot, so it never sees a half-applied event.
    expect(found).toEqual(Array.from({ length: 10 }, () => []));
    expect(await bet(db, 'moved-19')).toMatchObject({ rolled_back_at: new Date(at(79)) });
    await expectScore('200', at(19));
  });
});

/** Wrong total, wrong time, missing row and extra row, next to a consistent player. */
async function breakProjection() {
  for (const playerId of ['wrong-total', 'wrong-time', 'missing', 'fine']) {
    await scoring.settle(settled({ betId: playerId, playerId, currency: 'EUR', winAmount: '0.5' }));
  }
  await db.updateTable('player_scores').set({ total_usd: '11.5' }).where('player_id', '=', 'wrong-total').execute();
  await db
    .updateTable('player_scores')
    .set({ last_changed_at: sql`last_changed_at + interval '1 microsecond'` })
    .where('player_id', '=', 'wrong-time')
    .execute();
  await db.deleteFrom('player_scores').where('player_id', '=', 'missing').execute();
  await db
    .insertInto('player_scores')
    .values({ player_id: 'extra', total_usd: '1.50', last_changed_at: at(7) })
    .execute();
}

describe('reconciliation of a part', () => {
  beforeEach(breakProjection);
  const players = async (options: Parameters<typeof findMismatches>[1]) =>
    (await findMismatches(db, options)).map((row) => row.player_id);

  it('checks one player on both sides and ignores the others', async () => {
    expect(await findMismatches(db, { playerId: 'wrong-total' })).toEqual([
      {
        player_id: 'wrong-total',
        expected_usd: '0.540',
        actual_usd: '11.5',
        expected_changed_at: new Date(at(0)),
        actual_changed_at: new Date(at(0)),
      },
    ]);
    expect(await players({ playerId: 'missing' })).toEqual(['missing']);
    expect(await players({ playerId: 'extra' })).toEqual(['extra']);
    expect(await players({ playerId: 'wrong-time' })).toEqual(['wrong-time']);
    expect(await players({ playerId: 'fine' })).toEqual([]);
  });

  it('treats a player with nothing on both sides as consistent', async () => {
    await scoring.settle(settled({ betId: 'lost', playerId: 'loser', winAmount: '0' }));
    expect(await players({ playerId: 'loser' })).toEqual([]);
    expect(await players({ playerId: 'nobody' })).toEqual([]);
  });

  it('returns the first rows by player id up to the limit', async () => {
    expect(await players({})).toEqual(['extra', 'missing', 'wrong-time', 'wrong-total']);
    expect(await players({ limit: 3 })).toEqual(['extra', 'missing', 'wrong-time']);
    expect(await players({ limit: 1 })).toEqual(['extra']);
    expect(await players({ limit: 1, playerId: 'missing' })).toEqual(['missing']);
  });
});

describe('diagnostics', () => {
  describe('of the projection', () => {
    beforeEach(breakProjection);

    it('names the kind of every difference with exact values', async () => {
      expect(await describeMismatches(db, { limit: 10 })).toEqual({
        mismatchCount: 4,
        mismatches: [
          {
            playerId: 'extra',
            expectedUsd: null,
            actualUsd: '1.5',
            expectedChangedAt: null,
            actualChangedAt: '2026-01-10T00:00:07.000000Z',
            kind: 'unexpected_row',
          },
          {
            playerId: 'missing',
            expectedUsd: '0.54',
            actualUsd: null,
            expectedChangedAt: '2026-01-10T00:00:00.000000Z',
            actualChangedAt: null,
            kind: 'missing_row',
          },
          {
            playerId: 'wrong-time',
            expectedUsd: '0.54',
            actualUsd: '0.54',
            expectedChangedAt: '2026-01-10T00:00:00.000000Z',
            actualChangedAt: '2026-01-10T00:00:00.000001Z',
            kind: 'timestamp_differs',
          },
          {
            playerId: 'wrong-total',
            expectedUsd: '0.54',
            actualUsd: '11.5',
            expectedChangedAt: '2026-01-10T00:00:00.000000Z',
            actualChangedAt: '2026-01-10T00:00:00.000000Z',
            kind: 'total_differs',
          },
        ],
      });
    });

    it('reports a different total as such when the time differs too', async () => {
      await db.updateTable('player_scores').set({ total_usd: '2' }).where('player_id', '=', 'wrong-time').execute();
      const { mismatches } = await describeMismatches(db, { playerId: 'wrong-time', limit: 10 });
      expect(mismatches.map((row) => row.kind)).toEqual(['total_differs']);
    });

    it('counts all differences and lists the first ones by player id', async () => {
      const { mismatchCount, mismatches } = await describeMismatches(db, { limit: 2 });
      expect(mismatchCount).toBe(4);
      expect(mismatches.map((row) => row.playerId)).toEqual(['extra', 'missing']);
    });

    it('checks one player only', async () => {
      const one = await describeMismatches(db, { playerId: 'missing', limit: 10 });
      expect(one.mismatchCount).toBe(1);
      expect(one.mismatches.map((row) => row.playerId)).toEqual(['missing']);
      expect(await describeMismatches(db, { playerId: 'fine', limit: 10 })).toEqual({
        mismatchCount: 0,
        mismatches: [],
      });
    });
  });

  describe('of a bet', () => {
    const winAmount = '20.123456789012345678';
    const details = {
      betId: 'bet-1',
      playerId: 'alice',
      currency: 'EUR',
      stake: '5.5',
      winAmount,
      rateApplied: '1.08',
      winUsd: '21.73333333213333333224',
      settledAt: '2026-01-10T00:00:00.000000Z',
      storedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
    };
    const settle = () => scoring.settle(settled({ currency: 'EUR', stake: '5.50', winAmount }));

    it('finds nothing for an unknown bet', async () => {
      await settle();
      expect(await inspectBet(db, 'bet-2')).toBeUndefined();
    });

    it('shows a settled winning bet with its exact contribution', async () => {
      await settle();
      await scoring.settle(settled({ betId: 'other', winAmount: '3' }));
      expect(await inspectBet(db, 'bet-1')).toEqual({
        ...details,
        state: 'settled',
        rolledBackAt: null,
        contributionUsd: '21.73333333213333333224',
        contributionReason: 'active_win',
      });
    });

    it('shows a lost bet, which adds nothing', async () => {
      await scoring.settle(settled({ winAmount: '0' }));
      expect(await inspectBet(db, 'bet-1')).toMatchObject({
        state: 'settled',
        winAmount: '0',
        winUsd: '0',
        contributionUsd: '0',
        contributionReason: 'lost_bet',
      });
    });

    it('shows a tombstone without details', async () => {
      await scoring.rollback(rollback());
      expect(await inspectBet(db, 'bet-1')).toEqual({
        betId: 'bet-1',
        state: 'tombstone',
        playerId: null,
        currency: null,
        stake: null,
        winAmount: null,
        rateApplied: null,
        winUsd: null,
        settledAt: null,
        rolledBackAt: '2026-01-10T00:01:00.000000Z',
        storedAt: details.storedAt,
        contributionUsd: '0',
        contributionReason: 'tombstone',
      });
    });

    it('shows the same rolled back bet whether the rollback came last or first', async () => {
      const rolledBack = {
        ...details,
        state: 'rolled_back',
        rolledBackAt: '2026-01-10T00:01:00.000000Z',
        contributionUsd: '0',
        contributionReason: 'rolled_back',
      };
      await settle();
      await scoring.rollback(rollback());
      expect(await inspectBet(db, 'bet-1')).toEqual(rolledBack);

      await truncate(db);
      await scoring.rollback(rollback());
      await settle();
      expect(await inspectBet(db, 'bet-1')).toEqual(rolledBack);
    });

    it('keeps the microseconds and ignores the time zone of the session', async () => {
      await settle();
      await sql`UPDATE bets SET settled_at = settled_at + interval '1 microsecond'`.execute(db);
      const elsewhere = connect();
      try {
        const inTokyo = await elsewhere.connection().execute(async (session) => {
          await sql`SET TIME ZONE 'Asia/Tokyo'`.execute(session);
          return inspectBet(session, 'bet-1');
        });
        expect(inTokyo?.settledAt).toBe('2026-01-10T00:00:00.000001Z');
      } finally {
        await elsewhere.destroy();
      }
    });
  });

  describe('of the tournament window', () => {
    const forget = () => db.deleteFrom('tournament').execute();
    beforeEach(forget);
    afterAll(forget);

    it('is unknown before the first start and exact after it', async () => {
      expect(await tournamentWindow(db)).toBeNull();
      await claimDatabase(db, config);
      expect(await tournamentWindow(db)).toEqual({
        startsAt: '2026-01-01T00:00:00.000000Z',
        endsAt: '2026-02-01T00:00:00.000000Z',
      });
    });
  });

  describe('of a score', () => {
    const empty = {
      projectedTotalUsd: null,
      projectedChangedAt: null,
      expectedTotalUsd: null,
      expectedChangedAt: null,
      consistent: true,
      points: '0',
      fractionalRemainderUsd: '0',
      byCurrency: [],
      currencyCount: 0,
      activeWinCount: 0,
      rolledBackCount: 0,
      lostBetCount: 0,
      activeWins: [],
      rolledBack: [],
    };
    const line = (
      betId: string,
      currency: string,
      winAmount: string,
      rateApplied: string,
      winUsd: string,
      s: number,
    ) => ({
      betId,
      currency,
      winAmount,
      rateApplied,
      winUsd,
      settledAt: new Date(at(s)).toISOString().replace('Z', '000Z'),
    });

    async function play() {
      await scoring.settle(settled({ betId: 'usd-1', winAmount: '10.5', settledAt: at(1) }));
      await scoring.settle(settled({ betId: 'eur-1', currency: 'EUR', winAmount: '20', settledAt: at(2) }));
      await scoring.settle(settled({ betId: 'eur-2', currency: 'EUR', winAmount: '0.25', settledAt: at(3) }));
      await scoring.settle(settled({ betId: 'jpy-1', currency: 'JPY', winAmount: '100', settledAt: at(3) }));
      await scoring.settle(settled({ betId: 'lost-1', winAmount: '0', settledAt: at(4) }));
      await scoring.settle(settled({ betId: 'lost-2', currency: 'EUR', winAmount: '0', settledAt: at(4) }));
      await scoring.settle(settled({ betId: 'undone-1', currency: 'EUR', winAmount: '7', settledAt: at(5) }));
      await scoring.settle(settled({ betId: 'undone-2', winAmount: '9', settledAt: at(6) }));
      await scoring.settle(settled({ betId: 'undone-lost', winAmount: '0', settledAt: at(6) }));
      await scoring.rollback(rollback({ betId: 'undone-1', rolledBackAt: at(70) }));
      await scoring.rollback(rollback({ betId: 'undone-2', rolledBackAt: at(80) }));
      await scoring.rollback(rollback({ betId: 'undone-lost', rolledBackAt: at(60) }));
      await scoring.rollback(rollback({ betId: 'tombstone' }));
      // Another player, who must not appear anywhere.
      await scoring.settle(settled({ betId: 'bob-1', playerId: 'bob', currency: 'JPY', winAmount: '5000' }));
      await scoring.settle(settled({ betId: 'bob-2', playerId: 'bob', winAmount: '0' }));
      await scoring.settle(settled({ betId: 'bob-3', playerId: 'bob' }));
      await scoring.rollback(rollback({ betId: 'bob-3' }));
    }

    it('is empty and consistent for a player without bets', async () => {
      await play();
      expect(await explainPlayerScore(db, 'nobody', 10)).toEqual(empty);
    });

    it('counts lost and rolled back bets without a score', async () => {
      await scoring.settle(settled({ betId: 'lost', winAmount: '0' }));
      await scoring.settle(settled({ betId: 'undone', winAmount: '3' }));
      await scoring.rollback(rollback({ betId: 'undone' }));
      expect(await explainPlayerScore(db, 'alice', 10)).toEqual({
        ...empty,
        rolledBackCount: 1,
        lostBetCount: 1,
        rolledBack: [{ ...line('undone', 'USD', '3', '1', '3', 0), rolledBackAt: '2026-01-10T00:01:00.000000Z' }],
      });
    });

    it('breaks an exact total down by currency and bet', async () => {
      await play();
      expect(await explainPlayerScore(db, 'alice', 10)).toEqual({
        projectedTotalUsd: '33.04',
        projectedChangedAt: '2026-01-10T00:00:03.000000Z',
        expectedTotalUsd: '33.04',
        expectedChangedAt: '2026-01-10T00:00:03.000000Z',
        consistent: true,
        points: '33',
        fractionalRemainderUsd: '0.04',
        byCurrency: [
          { currency: 'EUR', activeWinCount: 2, winAmount: '20.25', winUsd: '21.87' },
          { currency: 'JPY', activeWinCount: 1, winAmount: '100', winUsd: '0.67' },
          { currency: 'USD', activeWinCount: 1, winAmount: '10.5', winUsd: '10.5' },
        ],
        currencyCount: 3,
        activeWinCount: 4,
        rolledBackCount: 3,
        lostBetCount: 2,
        activeWins: [
          line('eur-2', 'EUR', '0.25', '1.08', '0.27', 3),
          line('jpy-1', 'JPY', '100', '0.0067', '0.67', 3),
          line('eur-1', 'EUR', '20', '1.08', '21.6', 2),
          line('usd-1', 'USD', '10.5', '1', '10.5', 1),
        ],
        rolledBack: [
          { ...line('undone-2', 'USD', '9', '1', '9', 6), rolledBackAt: '2026-01-10T00:01:20.000000Z' },
          { ...line('undone-1', 'EUR', '7', '1.08', '7.56', 5), rolledBackAt: '2026-01-10T00:01:10.000000Z' },
          { ...line('undone-lost', 'USD', '0', '1', '0', 6), rolledBackAt: '2026-01-10T00:01:00.000000Z' },
        ],
      });
    });

    it('lists the latest bets up to the limit and keeps the counts exact', async () => {
      await play();
      // The earliest rollback time is kept, so this makes two equal ones.
      await scoring.rollback(rollback({ betId: 'undone-2', rolledBackAt: at(70) }));
      const explained = await explainPlayerScore(db, 'alice', 2);
      expect(explained.activeWins.map((row) => row.betId)).toEqual(['eur-2', 'jpy-1']);
      expect(explained.rolledBack.map((row) => row.betId)).toEqual(['undone-1', 'undone-2']);
      expect(explained.byCurrency.map((row) => row.currency)).toEqual(['EUR', 'JPY']);
      expect(explained).toMatchObject({
        currencyCount: 3,
        activeWinCount: 4,
        rolledBackCount: 3,
        projectedTotalUsd: '33.04',
      });
    });

    it('keeps a total with 18 integer and 20 fractional digits', async () => {
      await scoring.settle(settled({ currency: 'EUR', winAmount: '123456789012345678.123456789012345678' }));
      expect(await explainPlayerScore(db, 'alice', 10)).toMatchObject({
        projectedTotalUsd: '133333332133333332.37333333213333333224',
        expectedTotalUsd: '133333332133333332.37333333213333333224',
        points: '133333332133333332',
        fractionalRemainderUsd: '0.37333333213333333224',
      });
    });

    it('shows a projection that disagrees with the bets', async () => {
      await play();
      await db.updateTable('player_scores').set({ total_usd: '0.99' }).where('player_id', '=', 'alice').execute();
      expect(await explainPlayerScore(db, 'alice', 10)).toMatchObject({
        projectedTotalUsd: '0.99',
        expectedTotalUsd: '33.04',
        consistent: false,
        points: '0',
        fractionalRemainderUsd: '0.99',
      });

      await db.deleteFrom('player_scores').where('player_id', '=', 'alice').execute();
      expect(await explainPlayerScore(db, 'alice', 10)).toMatchObject({
        projectedTotalUsd: null,
        projectedChangedAt: null,
        expectedTotalUsd: '33.04',
        expectedChangedAt: '2026-01-10T00:00:03.000000Z',
        consistent: false,
        points: '0',
        fractionalRemainderUsd: '0',
      });
    });

    it('shows a row without an active winning bet as inconsistent', async () => {
      await db
        .insertInto('player_scores')
        .values({ player_id: 'alice', total_usd: '2.50', last_changed_at: at(1) })
        .execute();
      expect(await explainPlayerScore(db, 'alice', 10)).toEqual({
        ...empty,
        projectedTotalUsd: '2.5',
        projectedChangedAt: '2026-01-10T00:00:01.000000Z',
        consistent: false,
        points: '2',
        fractionalRemainderUsd: '0.5',
      });
    });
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
      const holdCommit = (blocker: Db) => sql`SELECT pg_advisory_xact_lock(1)`.execute(blocker);
      const starts = await whileBlocked(db, holdCommit, async (start) => {
        const first = start(claimDatabase(db, withRates({ ...config.USD_RATES, GBP: '1.27' })));
        await waitForBlockedQueries(db, 1);
        const second = start(claimDatabase(db, withRates({ ...config.USD_RATES, CAD: '0.73' })));
        await waitForBlockedQueries(db, 2); // the second start waits for the first one
        return [first, second];
      });
      const results = await Promise.allSettled(starts);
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
