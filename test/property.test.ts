import fc from 'fast-check';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { findMismatches } from '../src/scoring/reconcile.ts';
import { at, connect, truncate } from './support/fixtures.ts';
import { startHarness } from './support/harness.ts';

const CONSUMERS = 3;
const db = connect();
let harness: Awaited<ReturnType<typeof startHarness>>;

beforeAll(async () => {
  harness = await startHarness(CONSUMERS);
});
afterAll(async () => {
  await harness.close();
  await db.destroy();
});

// Small ranges on purpose: they make equal totals and equal timestamps likely.
const betArbitrary = fc.record({
  playerId: fc.constantFrom('alice', 'bob', 'carol', 'dave', 'erin'),
  currency: fc.constantFrom('USD', 'EUR', 'JPY'),
  winCents: fc.oneof(fc.constantFrom(0n, 50n, 100n), fc.bigInt(0n, 100_000n)),
  settledAt: fc.integer({ min: 0, max: 5 }),
  inWindow: fc.oneof({ weight: 9, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  // Two timestamps model two rollbacks of one bet; they may be equal.
  rolledBackAt: fc.option(fc.array(fc.integer({ min: 0, max: 10 }), { minLength: 1, maxLength: 2 })),
  settledCopies: fc.integer({ min: 1, max: 3 }),
  rollbackCopies: fc.integer({ min: 1, max: 3 }),
});
type Bet = typeof betArbitrary extends fc.Arbitrary<infer T> ? T : never;

/** The bets plus a random delivery order of all their events, copies included. */
const streamArbitrary = fc.array(betArbitrary, { minLength: 1, maxLength: 40 }).chain((bets) => {
  const events = bets.flatMap(toEvents);
  return fc.record({
    bets: fc.constant(bets),
    events: fc.shuffledSubarray(events, { minLength: events.length }),
  });
});

function toEvents(bet: Bet, index: number) {
  const betId = `bet-${index}`;
  const cents = bet.winCents.toString().padStart(3, '0');
  const settled = {
    type: 'bet.settled',
    body: {
      betId,
      playerId: bet.playerId,
      currency: bet.currency,
      stake: '1',
      winAmount: `${cents.slice(0, -2)}.${cents.slice(-2)}`,
      settledAt: bet.inWindow ? at(bet.settledAt) : '2030-01-01T00:00:00Z',
    },
  };
  const rollbacks = (bet.rolledBackAt ?? []).flatMap((second) =>
    Array.from({ length: bet.rollbackCopies }, () => ({
      type: 'bet.rollback',
      body: { betId, rolledBackAt: at(second) },
    })),
  );
  return [...Array.from({ length: bet.settledCopies }, () => settled), ...rollbacks];
}

/** Independent model in exact integers: 1 USD = 1_000_000 units (cents * rate with 4 decimals). */
const UNITS_PER_USD = 1_000_000n;
const RATE_UNITS = { USD: 10_000n, EUR: 10_800n, JPY: 67n };

function referenceScores(bets: Bet[]) {
  const players = new Map<string, { total: bigint; changedAt: number }>();
  for (const bet of bets) {
    // Only active winning bets count, for the total and for the time. A player without one has no score.
    if (!bet.inWindow || bet.winCents === 0n || bet.rolledBackAt !== null) continue;
    const player = players.get(bet.playerId) ?? { total: 0n, changedAt: 0 };
    player.total += bet.winCents * RATE_UNITS[bet.currency];
    player.changedAt = Math.max(player.changedAt, bet.settledAt);
    players.set(bet.playerId, player);
  }
  return players;
}

/** The earliest rollback of each bet is kept for audit, whatever the delivery order. */
function referenceRollbacks(bets: Bet[]) {
  return new Map(
    bets.flatMap(({ rolledBackAt }, index) =>
      rolledBackAt === null ? [] : [[`bet-${index}`, new Date(at(Math.min(...rolledBackAt)))] as const],
    ),
  );
}

function referenceRanking(players: ReturnType<typeof referenceScores>) {
  // Ranked from 1 full point. Points are exact integer strings.
  return [...players]
    .filter(([, player]) => player.total >= UNITS_PER_USD)
    .toSorted(([idA, a], [idB, b]) => {
      if (a.total !== b.total) return a.total > b.total ? -1 : 1;
      return a.changedAt - b.changedAt || (idA < idB ? -1 : 1);
    })
    .map(([playerId, { total }], index) => ({
      rank: index + 1,
      playerId,
      points: (total / UNITS_PER_USD).toString(),
    }));
}

/** The stored totals in units, so that also fractions and players below 1 point are compared. */
async function storedScores() {
  const rows = await db
    .selectFrom('player_scores')
    .select(['player_id', 'last_changed_at', sql<string>`trim_scale(total_usd * ${UNITS_PER_USD})::text`.as('units')])
    .execute();
  return new Map(rows.map((row) => [row.player_id, { units: row.units, changedAt: row.last_changed_at }]));
}

async function storedRollbacks() {
  const rows = await db
    .selectFrom('bets')
    .select(['bet_id', 'rolled_back_at'])
    .where('status', '=', 'rolled_back')
    .execute();
  return new Map(rows.map((row) => [row.bet_id, row.rolled_back_at]));
}

it('reaches the reference leaderboard for any order, duplication and concurrency', { timeout: 180_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(streamArbitrary, async ({ bets, events }) => {
      await truncate(db);
      harness.log.length = 0;
      await Promise.all(events.map(({ type, body }) => harness.publish(type, body)));
      await harness.waitForLog(events.length);

      expect(await storedRollbacks()).toEqual(referenceRollbacks(bets));
      const reference = referenceScores(bets);
      expect(await storedScores()).toEqual(
        new Map(
          [...reference].map(([playerId, { total, changedAt }]) => [
            playerId,
            { units: total.toString(), changedAt: new Date(at(changedAt)) },
          ]),
        ),
      );
      const response = await harness.app.inject({ url: '/leaderboard' });
      expect(response.json().top).toEqual(referenceRanking(reference));
      expect(await findMismatches(db)).toEqual([]);
      expect(new Set(harness.outcomes())).not.toContain('retried');
    }),
    { numRuns: 50 },
  );
});
