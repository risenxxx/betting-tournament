import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { LeaderboardService } from '../src/leaderboard/leaderboard.service.ts';
import { ScoringService } from '../src/scoring/scoring.service.ts';
import { at, config, connect, permutations, rollback, settled, truncate } from './support/fixtures.ts';
import { startHarness } from './support/harness.ts';

const db = connect();
const scoring = new ScoringService(db, config);
let harness: Awaited<ReturnType<typeof startHarness>>;
let app: NestFastifyApplication;

beforeAll(async () => {
  harness = await startHarness();
  app = harness.app;
});
beforeEach(() => truncate(db));
afterAll(async () => {
  await harness.close();
  await db.destroy();
});

async function win(playerId: string, winAmount: string, second = 0) {
  await scoring.settle(
    settled({ betId: `${playerId}-${winAmount}-${second}`, playerId, winAmount, settledAt: at(second) }),
  );
}

async function get(playerId?: string) {
  const headers = playerId === undefined ? {} : { 'x-player-id': playerId };
  const response = await app.inject({ method: 'GET', url: '/leaderboard', headers });
  return { status: response.statusCode, body: response.json() };
}

it('is empty before the first win', async () => {
  expect(await get()).toEqual({ status: 200, body: { top: [], me: null } });
});

// Points are exact integers as decimal strings.
it('shows floored points but ranks by the exact total', async () => {
  await win('alice', '5.10');
  await win('bob', '5.90');
  expect(await get('alice')).toEqual({
    status: 200,
    body: {
      top: [
        { rank: 1, playerId: 'bob', points: '5' },
        { rank: 2, playerId: 'alice', points: '5' },
      ],
      me: { rank: 2, points: '5' },
    },
  });
});

it.each(['9007199254740991', '9007199254740992', '9007199254740993'])(
  'shows %s points exactly in top and me',
  async (points) => {
    await win('alice', points);
    expect((await get('alice')).body).toEqual({
      top: [{ rank: 1, playerId: 'alice', points }],
      me: { rank: 1, points },
    });
  },
);

it('shows points beyond 2^53 exactly', async () => {
  await win('max', '999999999999999999.99');
  await win('max', '999999999999999999.99', 1);
  await win('above-2-53', '9007199254740993');
  await win('fraction', '999999999999999999.99');
  expect((await get('above-2-53')).body).toEqual({
    top: [
      { rank: 1, playerId: 'max', points: '1999999999999999999' },
      { rank: 2, playerId: 'fraction', points: '999999999999999999' },
      { rank: 3, playerId: 'above-2-53', points: '9007199254740993' },
    ],
    me: { rank: 3, points: '9007199254740993' },
  });
});

// A player is ranked from 1 full point.
it('ranks a player from 1 full point, and fractions add up to it', async () => {
  await win('almost', '0.999999999999999999');
  await win('halves', '0.5');
  await win('halves', '0.5', 1);
  await win('exactly', '1', 2);
  expect((await get('almost')).body).toEqual({
    top: [
      { rank: 1, playerId: 'halves', points: '1' },
      { rank: 2, playerId: 'exactly', points: '1' },
    ],
    me: null,
  });
  expect((await get('exactly')).body.me).toEqual({ rank: 2, points: '1' });
});

it('stops ranking a player whose rollback leaves less than 1 point', async () => {
  await win('alice', '0.5');
  await win('alice', '10', 1);
  await scoring.rollback(rollback({ betId: 'alice-10-1' }));
  expect((await get('alice')).body).toEqual({ top: [], me: null });
});

it('breaks ties by the earlier change, then by player id', async () => {
  await win('late', '10', 2);
  await win('b-early', '10', 1);
  await win('a-early', '10', 1);
  await win('Z-early', '10', 1); // byte order: upper case sorts first
  const { body } = await get();
  const order = ['Z-early', 'a-early', 'b-early', 'late'];
  expect(body.top.map((row: { playerId: string }) => row.playerId)).toEqual(order);
  for (const [index, playerId] of order.entries()) {
    expect((await get(playerId)).body.me).toEqual({ rank: index + 1, points: '10' });
  }
});

// DECISIONS 31: one millisecond decides a tie. A more precise time is rejected, so it cannot be cut to a millisecond
// and enter the ranking with a time that the producer did not send.
it('orders equal totals by a difference of one millisecond and keeps more precise times out', async () => {
  const deliver = async (playerId: string, settledAt: string) => {
    const seen = harness.log.length;
    await harness.publish('bet.settled', { ...settled({ betId: playerId, playerId }), settledAt });
    await harness.waitForLog(seen + 1);
    return harness.log[seen]?.outcome;
  };
  // The names sort against the times, so only the time can give this order.
  expect(await deliver('c-first', '2026-01-10T00:00:00.001Z')).toBe('applied');
  expect(await deliver('b-second', '2026-01-10T02:00:00.002+02:00')).toBe('applied');
  // Cut to .001, this player would tie with c-first and take rank 1 by name. Cut to .000, by time.
  expect(await deliver('a-between', '2026-01-10T00:00:00.001900Z')).toBe('dead_lettered');
  expect(await deliver('a-before', '2026-01-10T00:00:00.000900Z')).toBe('dead_lettered');

  expect((await get('a-between')).body).toEqual({
    top: [
      { rank: 1, playerId: 'c-first', points: '10' },
      { rank: 2, playerId: 'b-second', points: '10' },
    ],
    me: null,
  });
  expect((await get('a-before')).body.me).toBeNull();
});

// DECISIONS 11: a rolled back bet has no effect on the tie-break, as if it had never been placed.
it.each([
  ['before', 11],
  ['after', 13.5],
])('ignores a cancelled bet settled %s the tied wins, for every delivery order', async (_, hour) => {
  const events = [
    () => win('alice', '10', 12 * 3600),
    () => win('bob', '10', 13 * 3600),
    () => win('alice', '5', hour * 3600),
    () => scoring.rollback(rollback({ betId: `alice-5-${hour * 3600}`, rolledBackAt: at(14 * 3600) })),
  ];
  const top = [
    { rank: 1, playerId: 'alice', points: '10' },
    { rank: 2, playerId: 'bob', points: '10' },
  ];
  for (const order of permutations(events)) {
    await truncate(db);
    for (const deliver of order) await deliver();
    expect((await get('alice')).body).toEqual({ top, me: { rank: 1, points: '10' } });
    expect((await get('bob')).body).toEqual({ top, me: { rank: 2, points: '10' } });
  }
});

// Bob won first. His name sorts last, so only the time can put him ahead.
it('keeps the order of equal totals when cancellations come again with other times', async () => {
  await win('bob', '10');
  await win('alice', '10', 1);
  const cancel = async (playerId: string, second: number) => {
    await win(playerId, '5', 2); // a copy of the same bet from the second call on
    await scoring.rollback(rollback({ betId: `${playerId}-5-2`, rolledBackAt: at(second) }));
    expect((await get('bob')).body).toEqual({
      top: [
        { rank: 1, playerId: 'bob', points: '10' },
        { rank: 2, playerId: 'alice', points: '10' },
      ],
      me: { rank: 1, points: '10' },
    });
  };
  await cancel('alice', 30);
  await cancel('bob', 60); // later than the cancellation of alice
  await cancel('bob', 90); // the same bet, later
  await cancel('alice', 20); // the same bet, earlier
});

// DECISIONS 2 and 20: floor of the exact total, as an integer string without a fraction.
it('floors totals with many decimals and trailing zeros to integer strings', async () => {
  await win('nines', '1.999999999999999999');
  await win('zeros', '2.000000000000000000', 1);
  await scoring.settle(
    settled({ betId: 'jpy', playerId: 'jpy', currency: 'JPY', winAmount: '1000', settledAt: at(2) }),
  );
  expect((await get('nines')).body).toEqual({
    top: [
      { rank: 1, playerId: 'jpy', points: '6' },
      { rank: 2, playerId: 'zeros', points: '2' },
      { rank: 3, playerId: 'nines', points: '1' },
    ],
    me: { rank: 3, points: '1' },
  });
});

it('returns 100 players and the position of a player below them', async () => {
  await Promise.all(Array.from({ length: 105 }, (_, n) => win(`player-${n}`, `${1000 - n}`)));
  const { body } = await get('player-104');
  expect(body.top).toHaveLength(100);
  expect(body.top[99]).toEqual({ rank: 100, playerId: 'player-99', points: '901' });
  expect(body.me).toEqual({ rank: 105, points: '896' });
});

// Below 100 only the position query answers, so its tie-breaks need their own test.
it('breaks ties below the top 100 like inside it', async () => {
  await Promise.all(Array.from({ length: 98 }, (_, n) => win(`player-${n}`, `${1000 - n}`)));
  await win('more', '10.01', 9);
  await win('late', '10', 2);
  await win('b-early', '10', 1);
  await win('a-early', '10', 1);
  await win('Z-early', '10', 1);
  await win('less', '9.99');
  await win('one', '1');
  await win('tiny', '0.99');
  const order = ['more', 'Z-early', 'a-early', 'b-early', 'late', 'less', 'one'];
  const points = ['10', '10', '10', '10', '10', '9', '1'];

  const { body } = await get();
  expect(body.top.slice(98)).toEqual([
    { rank: 99, playerId: 'more', points: '10' },
    { rank: 100, playerId: 'Z-early', points: '10' },
  ]);
  for (const [index, playerId] of order.entries()) {
    expect((await get(playerId)).body.me).toEqual({ rank: 99 + index, points: points[index] });
  }
  expect((await get('tiny')).body.me).toBeNull();
});

// DECISIONS 13: both queries use one snapshot.
it('does not mix two states when a score changes between the two queries', async () => {
  await Promise.all(Array.from({ length: 101 }, (_, n) => win(`player-${n}`, `${1000 - n}`)));
  const service = app.get(LeaderboardService);
  const top = service['top'].bind(service);
  service['top'] = async (trx) => {
    const rows = await top(trx);
    await win('new-leader', '5000'); // committed through another connection
    return rows;
  };
  try {
    const { body } = await get('player-100');
    expect(body.top[0]).toMatchObject({ playerId: 'player-0' });
    expect(body.me).toEqual({ rank: 101, points: '900' });
  } finally {
    service['top'] = top;
  }
  expect((await get('player-100')).body.me).toEqual({ rank: 102, points: '900' });
});

it('does not rank a player without points', async () => {
  await win('loser', '0');
  await win('undone', '10');
  await scoring.rollback(rollback({ betId: 'undone-10-0' }));
  expect((await get('loser')).body).toEqual({ top: [], me: null });
  expect((await get('undone')).body).toEqual({ top: [], me: null });
});

it('returns me: null without the header or for an unknown player', async () => {
  await win('alice', '1');
  expect((await get()).body.me).toBeNull();
  expect(await get('nobody')).toMatchObject({ status: 200, body: { me: null } });
});

it.each(['', 'has space', 'x'.repeat(65), "'; DROP TABLE bets; --"])('answers 400 to X-Player-Id "%s"', async (id) => {
  expect((await get(id)).status).toBe(400);
});
