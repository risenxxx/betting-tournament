import fc from 'fast-check';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { findMismatches, rebuildScores } from '../src/scoring/reconcile.ts';
import { at, connect, truncate } from './support/fixtures.ts';
import { startHarness } from './support/harness.ts';

const CONSUMERS = 3;
const db = connect();
let harness: Awaited<ReturnType<typeof startHarness>>;
/** Part of the bet ids, so that an event can never belong to two streams. */
let stream = 0;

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
  // Two timestamps model two rollbacks of one bet; they may be equal. Most bets stay active: by default, fast-check
  // would roll back five of six, and hardly any player would keep the two wins that an error in the order needs.
  rolledBackAt: fc.oneof(
    { weight: 2, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.array(fc.integer({ min: 0, max: 10 }), { minLength: 1, maxLength: 2 }) },
  ),
});
type Bet = typeof betArbitrary extends fc.Arbitrary<infer T> ? T : never;
type Event = ReturnType<typeof toEvents>[number];

const shuffled = (events: Event[]) => fc.shuffledSubarray(events, { minLength: events.length });

/** The bets plus three streams with the same events: in two orders, and with additional copies. */
const streamsArbitrary = fc.array(betArbitrary, { minLength: 1, maxLength: 40, size: 'max' }).chain((bets) => {
  const events = bets.flatMap(toEvents);
  return fc.record({
    bets: fc.constant(bets),
    original: shuffled(events),
    reordered: shuffled(events),
    withCopies: fc
      .tuple(fc.subarray(events, { minLength: 1 }), fc.subarray(events))
      .chain((copies) => shuffled([...events, ...copies.flat()])),
  });
});

function toEvents(bet: Bet, index: number) {
  const betId = `bet-${index}`;
  const settled = {
    type: 'bet.settled',
    body: {
      betId,
      playerId: bet.playerId,
      currency: bet.currency,
      stake: '1',
      winAmount: decimal(bet.winCents),
      settledAt: bet.inWindow ? at(bet.settledAt) : '2030-01-01T00:00:00Z',
    },
  };
  const rollbacks = (bet.rolledBackAt ?? []).map((second) => ({
    type: 'bet.rollback',
    body: { betId, rolledBackAt: at(second) },
  }));
  return [settled, ...rollbacks];
}

function decimal(cents: bigint): string {
  const digits = cents.toString().padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** Independent model in exact integers: 1 USD = 1_000_000 units (cents * rate with 4 decimals). */
const UNITS_PER_USD = 1_000_000n;
const RATE_UNITS = { USD: 10_000n, EUR: 10_800n, JPY: 67n };

function referenceBets(bets: Bet[]) {
  return bets.flatMap((bet, index) => {
    // Two rollbacks keep the earliest time, whatever the delivery order.
    const rolledBackAt = bet.rolledBackAt === null ? null : at(Math.min(...bet.rolledBackAt));
    // A bet outside of the tournament is not stored. A rollback cannot know that and leaves a tombstone.
    if (!bet.inWindow && rolledBackAt === null) return [];
    const units = bet.winCents * RATE_UNITS[bet.currency];
    return [
      {
        betId: `bet-${index}`,
        status: rolledBackAt === null ? 'settled' : 'rolled_back',
        playerId: bet.inWindow ? bet.playerId : null,
        currency: bet.inWindow ? bet.currency : null,
        stakeCents: bet.inWindow ? '100' : null,
        winCents: bet.inWindow ? bet.winCents.toString() : null,
        rateUnits: bet.inWindow ? RATE_UNITS[bet.currency].toString() : null,
        winUnits: bet.inWindow ? units.toString() : null,
        settledAt: bet.inWindow ? at(bet.settledAt) : null,
        rolledBackAt,
        hasHash: bet.inWindow,
      },
    ];
  });
}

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

function referenceState(bets: Bet[]) {
  const scores = referenceScores(bets);
  return {
    bets: new Map(referenceBets(bets).map((bet) => [bet.betId, bet])),
    // In units, so that also fractions and players below 1 point are compared.
    scores: new Map(
      [...scores].map(([playerId, { total, changedAt }]) => [
        playerId,
        { units: total.toString(), changedAt: at(changedAt) },
      ]),
    ),
    leaderboard: referenceRanking(scores),
  };
}

/** Everything that has a meaning for the business, so without `created_at`. */
async function storedState() {
  const units = (column: string, factor: bigint) =>
    sql<string | null>`trim_scale(${sql.ref(column)} * ${sql.lit(factor)})::text`;
  const bets = await db
    .selectFrom('bets')
    .select((eb) => [
      'bet_id',
      'status',
      'player_id',
      'currency',
      'settled_at',
      'rolled_back_at',
      units('stake', 100n).as('stake_cents'),
      units('win_amount', 100n).as('win_cents'),
      units('rate_applied', 10_000n).as('rate_units'),
      units('win_usd', UNITS_PER_USD).as('win_units'),
      eb('payload_hash', 'is not', null).as('has_hash'),
    ])
    .execute();
  const scores = await db
    .selectFrom('player_scores')
    .select(['player_id', 'last_changed_at', units('total_usd', UNITS_PER_USD).as('units')])
    .execute();
  const response = await harness.app.inject({ url: '/leaderboard' });
  return {
    bets: new Map(
      bets.map((row) => {
        // An id of another stream stays as it is, and the comparison fails.
        const betId = row.bet_id.replace(`stream-${stream}-`, '');
        const bet = {
          betId,
          status: row.status,
          playerId: row.player_id,
          currency: row.currency,
          stakeCents: row.stake_cents,
          winCents: row.win_cents,
          rateUnits: row.rate_units,
          winUnits: row.win_units,
          settledAt: row.settled_at?.toISOString() ?? null,
          rolledBackAt: row.rolled_back_at?.toISOString() ?? null,
          hasHash: row.has_hash,
        };
        return [betId, bet];
      }),
    ),
    scores: new Map(
      scores.map((row) => [row.player_id, { units: row.units, changedAt: row.last_changed_at.toISOString() }]),
    ),
    leaderboard: response.json().top,
  };
}

/** Publishes the events at once and returns their outcomes when every event has a final one. */
async function deliver(events: Event[]): Promise<Set<string>> {
  harness.log.length = 0;
  const published = events.map(({ type, body }) => ({
    type,
    body: { ...body, betId: `stream-${stream}-${body.betId}` },
  }));
  // Counting all lines is not enough: an event that is retried has more than one.
  const unfinished = () => {
    const finished = harness.log
      .filter(({ outcome }) => outcome !== 'retried')
      .map((line) => `${line.event} ${line.betId}`);
    return published
      .map(({ type, body }) => `${type} ${body.betId}`)
      .filter((key) => {
        const index = finished.indexOf(key);
        if (index >= 0) finished.splice(index, 1);
        return index < 0;
      });
  };
  try {
    await Promise.all(published.map(({ type, body }) => harness.publish(type, body)));
    await vi.waitFor(
      () => {
        const keys = unfinished();
        if (keys.length > 0) throw new Error(`not processed: ${keys.join(', ')}`);
      },
      { timeout: 10_000, interval: 10 },
    );
  } catch (error) {
    // What is still on its way must not reach the next stream, which fast-check runs to find a smaller counterexample.
    await harness.close();
    harness = await startHarness(CONSUMERS);
    throw error;
  }
  // A retry would still end in the right state, but nothing here should cause one. It can point to a deadlock.
  const unexpected = harness.log.filter(({ outcome }) => !['applied', 'duplicate', 'out_of_window'].includes(outcome));
  expect(unexpected.map(({ event, betId, outcome, err }) => `${event} ${betId} ${outcome}: ${err?.message}`)).toEqual(
    [],
  );
  return new Set(harness.outcomes());
}

async function processFromScratch(events: Event[], { oneByOne = false } = {}) {
  await truncate(db);
  stream += 1;
  if (oneByOne) for (const event of events) await deliver([event]);
  else await deliver(events);
  return storedState();
}

/** Delivers the events again and rebuilds the scores. Neither may change anything. */
async function expectStable(events: Event[], reference: ReturnType<typeof referenceState>) {
  expect(await findMismatches(db)).toEqual([]);
  expect(await deliver(events)).not.toContain('applied');
  expect(await storedState()).toEqual(reference);
  await rebuildScores(db);
  expect(await storedState()).toEqual(reference);
}

/**
 * fast-check prints `seed` and `path` of the smallest counterexample. Add both to the options below to run exactly that
 * one again. The streams are then the same, but how the consumers interleave is not.
 */
it('reaches the state of the reference model for any equivalent stream', { timeout: 180_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(streamsArbitrary, async ({ bets, original, reordered, withCopies }) => {
      const reference = referenceState(bets);
      expect(await processFromScratch(original)).toEqual(reference);
      expect(await processFromScratch(reordered)).toEqual(reference);
      expect(await processFromScratch(withCopies)).toEqual(reference);
      await expectStable(reordered, reference);
    }),
    { numRuns: 50 },
  );
});

const win = { currency: 'USD', winCents: 100n, settledAt: 1, inWindow: true, rolledBackAt: null } as const;
const scenarios: Bet[] = [
  { ...win, playerId: 'alice' },
  { ...win, playerId: 'bob' }, // the same total and time as alice
  { ...win, playerId: 'carol', currency: 'EUR', winCents: 12_345n },
  { ...win, playerId: 'carol', currency: 'JPY', winCents: 1n, settledAt: 3 }, // a fraction of a cent in USD
  { ...win, playerId: 'carol', settledAt: 5, rolledBackAt: [9, 7] }, // would be the latest win
  { ...win, playerId: 'dave', winCents: 0n },
  { ...win, playerId: 'erin', rolledBackAt: [8] },
  { ...win, playerId: 'erin', inWindow: false },
  { ...win, playerId: 'erin', inWindow: false, rolledBackAt: [2] }, // stays a tombstone
];

// The test above makes no promise about the cases it meets, nor about the order in which the consumers finish.
it.each(['forwards', 'backwards'])('covers every scenario with a known processing order: %s', async (direction) => {
  const events = scenarios.flatMap(toEvents);
  if (direction === 'backwards') events.reverse(); // every rollback before its settlement
  const reference = referenceState(scenarios);
  expect(await processFromScratch(events, { oneByOne: true })).toEqual(reference);
  await expectStable(events, reference);
});
