import type { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BetEventsConsumer } from '../src/messaging/bet-events.consumer.ts';
import { findMismatches } from '../src/scoring/reconcile.ts';
import { ScoringService } from '../src/scoring/scoring.service.ts';
import { bet, config, connect, rollback, scores, settled, truncate } from './support/fixtures.ts';
import { startHarness } from './support/harness.ts';

// DECISIONS 6: a crash between commit and ack leads to a redelivery, which finds the bet row and changes nothing.
const db = connect();
let harness: Awaited<ReturnType<typeof startHarness>> | undefined;

// Every case has its own app and queues, so a case that fails halfway leaves nothing to the next one.
beforeEach(() => truncate(db));
afterEach(async () => {
  vi.restoreAllMocks();
  await harness?.close();
  harness = undefined;
});
afterAll(() => db.destroy());

/** Runs the real transaction, then keeps the consumer inside its handler: committed, but not acknowledged. */
function pauseAfterCommit(app: INestApplication) {
  const scoring = app.get(ScoringService);
  const settle = scoring.settle.bind(scoring);
  const undo = scoring.rollback.bind(scoring);
  const resume = Promise.withResolvers<void>();
  const paused = { committed: false, resume: resume.resolve };
  const pause = async <T>(transaction: Promise<T>) => {
    const result = await transaction;
    paused.committed = true;
    await resume.promise;
    return result;
  };
  vi.spyOn(scoring, 'settle').mockImplementation((event) => pause(settle(event)));
  vi.spyOn(scoring, 'rollback').mockImplementation((event) => pause(undo(event)));
  return paused;
}

it.each([
  { type: 'bet.settled', before: [], body: settled(), status: 'settled', total: '20' },
  { type: 'bet.rollback', before: [settled()], body: rollback(), status: 'rolled_back', total: '10' },
])(
  'counts a $type once if the connection is lost after the commit and before the ack',
  async ({ type, before, body, status, total }) => {
    const current = await startHarness();
    harness = current;
    // The other bet keeps the total above 0, so that a second subtraction would give a wrong total.
    for (const event of [settled({ betId: 'other' }), ...before]) await new ScoringService(db, config).settle(event);
    const paused = pauseAfterCommit(current.app);
    try {
      await current.publish(type, body);
      await vi.waitFor(
        () => {
          if (paused.committed) return;
          const attempts = current.log.map(({ outcome, err }) => `${outcome}: ${err?.message}`);
          throw new Error(`the ${type} transaction did not commit, attempts: [${attempts.join(', ')}]`);
        },
        { timeout: 10_000 },
      );

      // `db` is another connection, so it sees only what is committed.
      const stored = await bet(db);
      const score = await scores(db);
      expect(stored).toMatchObject({ status });
      expect(score).toMatchObject([{ player_id: 'alice', total_usd: total }]);
      await current.waitForUnacknowledged(1, 'the broker must still wait for the first acknowledgement');

      current.app.get(BetEventsConsumer)['rabbit']!.unsafeDestroy();
      await current.startApp();
      await current.waitForLog(1);

      // The first instance is still paused, so this line comes from the new one.
      expect(current.log).toMatchObject([{ event: type, betId: 'bet-1', playerId: 'alice', outcome: 'duplicate' }]);
      // The new instance stays connected, so only an acknowledgement can take the message out of the queue.
      await current.waitForUnacknowledged(0, 'the broker must receive the acknowledgement of the duplicate');
      expect(await bet(db)).toEqual(stored);
      expect(await scores(db)).toEqual(score);
      expect(await findMismatches(db)).toEqual([]);
    } finally {
      paused.resume(); // otherwise the first instance could not stop
    }

    await current.waitForLog(2);
    expect(current.log.map(({ betId, outcome }) => `${betId} ${outcome}`)).toEqual([
      'bet-1 duplicate',
      'bet-1 applied', // the first instance, after its pause
    ]);
    expect(await current.deadLetterCount()).toBe(0);
  },
);
