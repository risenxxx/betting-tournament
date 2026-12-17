import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { BetEventsConsumer } from '../src/messaging/bet-events.consumer.ts';
import { findMismatches } from '../src/scoring/reconcile.ts';
import { ScoringService } from '../src/scoring/scoring.service.ts';
import { bet, config, connect, rollback, scores, settled, truncate } from './support/fixtures.ts';
import { startHarness } from './support/harness.ts';

// DECISIONS 6: a crash between commit and ack leads to a redelivery, which finds the bet row and changes nothing.
const db = connect();
let harness: Awaited<ReturnType<typeof startHarness>>;
/** The only instance that consumes. Each test disconnects it and leaves a successor here. */
let consuming: INestApplication;

beforeAll(async () => {
  harness = await startHarness();
  consuming = harness.app;
});
beforeEach(async () => {
  await truncate(db);
  harness.log.length = 0;
});
afterAll(async () => {
  await harness.close();
  await db.destroy();
});

/** Acknowledgements that this instance has sent. */
const acknowledged = (app: INestApplication) => app.get(BetEventsConsumer)['consumer']!.stats.acknowledged;

/** Runs the real transaction, then keeps the consumer inside its handler: committed, but not acknowledged. */
function pauseAfterCommit(app: INestApplication) {
  const scoring = app.get(ScoringService);
  const settle = scoring.settle.bind(scoring);
  const undo = scoring.rollback.bind(scoring);
  const committed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const pause = async <T>(transaction: Promise<T>) => {
    const result = await transaction;
    committed.resolve();
    await resume.promise;
    return result;
  };
  vi.spyOn(scoring, 'settle').mockImplementation((event) => pause(settle(event)));
  vi.spyOn(scoring, 'rollback').mockImplementation((event) => pause(undo(event)));
  return { committed: committed.promise, resume: resume.resolve };
}

it.each([
  { type: 'bet.settled', before: [], body: settled(), status: 'settled', total: '20' },
  { type: 'bet.rollback', before: [settled()], body: rollback(), status: 'rolled_back', total: '10' },
])(
  'counts a $type once if the connection is lost after the commit and before the ack',
  async ({ type, before, body, status, total }) => {
    // The other bet keeps the total above 0, so that a second subtraction would give a wrong total.
    for (const event of [settled({ betId: 'other' }), ...before]) await new ScoringService(db, config).settle(event);
    const first = consuming;
    const acknowledgedBefore = acknowledged(first);
    const paused = pauseAfterCommit(first);
    try {
      await harness.publish(type, body);
      await paused.committed;

      // `db` is another connection, so it sees only what is committed.
      const stored = await bet(db);
      const score = await scores(db);
      expect(stored).toMatchObject({ status });
      expect(score).toMatchObject([{ player_id: 'alice', total_usd: total }]);
      expect(acknowledged(first)).toBe(acknowledgedBefore);

      first.get(BetEventsConsumer)['rabbit']!.unsafeDestroy();
      consuming = await harness.startApp();
      await harness.waitForLog(1);

      // The first instance is still paused, so this line comes from the new one. The broker would not deliver a message
      // again after its acknowledgement.
      expect(harness.log).toMatchObject([{ event: type, betId: 'bet-1', playerId: 'alice', outcome: 'duplicate' }]);
      await vi.waitFor(() => expect(acknowledged(consuming)).toBe(1));
      expect(await bet(db)).toEqual(stored);
      expect(await scores(db)).toEqual(score);
      expect(await findMismatches(db)).toEqual([]);
    } finally {
      // Otherwise the first instance could not stop, and after a failure the next test would inherit the pause.
      paused.resume();
      vi.restoreAllMocks();
    }
    await harness.waitForLog(2);

    // The counter above only shows that the second acknowledgement was sent. If the broker had not received it, the
    // message would return to the queue now and reach the next instance before the new event.
    await consuming.get(BetEventsConsumer).onModuleDestroy();
    consuming = await harness.startApp();
    await harness.publish('bet.settled', settled({ betId: 'next' }));
    await harness.waitForLog(3);
    expect(harness.log.map(({ betId, outcome }) => `${betId} ${outcome}`)).toEqual([
      'bet-1 duplicate',
      'bet-1 applied', // the first instance, after its pause
      'next applied',
    ]);
    expect(await harness.deadLetterCount()).toBe(0);
  },
);
