import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Connection } from 'rabbitmq-client';
import { loadEnv, RabbitEnv, TournamentEnv } from '../config.ts';
import type { BetEvent, BetSettled } from '../events.ts';
import { declareTopology, EXCHANGE } from '../messaging/topology.ts';

const env = loadEnv(RabbitEnv.extend(TournamentEnv.shape));
const run = randomUUID().slice(0, 8); // new bet ids on every run

// The first moment of the tournament, so that all events are valid and count however short it is.
const start = env.TOURNAMENT_START.toISOString();

function settled(n: number, overrides: Partial<BetSettled> = {}): BetEvent {
  const bet = {
    betId: `${run}-${n}`,
    playerId: 'alice',
    currency: 'USD',
    stake: '5',
    winAmount: '10',
    settledAt: start,
  };
  return { type: 'bet.settled', data: { ...bet, ...overrides } };
}
function rollback(n: number): BetEvent {
  return { type: 'bet.rollback', data: { betId: `${run}-${n}`, rolledBackAt: start } };
}

/**
 * Events inside one batch are concurrent. The pause between batches makes it likely that a batch is
 * processed before the next one, but nothing guarantees it: a publisher confirm only means that the
 * broker has the message. Scores do not depend on the order, except in `conflicting-payload`.
 */
const scenarios: Record<string, () => BetEvent[][]> = {
  // alice 10, bob 21.6, carol 0.5 + 0.5, dave lost, erin rolled back
  normal: () => [
    [
      settled(1),
      settled(2, { playerId: 'bob', currency: 'EUR', winAmount: '20' }),
      settled(3, { playerId: 'carol', winAmount: '0.50' }),
      settled(4, { playerId: 'carol', winAmount: '0.50' }),
      settled(5, { playerId: 'dave', winAmount: '0' }),
      settled(6, { playerId: 'erin', winAmount: '99.99' }),
    ],
    [rollback(6)],
  ],
  // Counted once: +10
  duplicates: () => [[settled(1), settled(1), settled(1)]],
  // Counted as 0
  'rollback-before-settle': () => [[rollback(1)], [settled(1)]],
  // +10 and -10 once
  'double-rollback': () => [[settled(1)], [rollback(1), rollback(1)]],
  // Goes to the dead-letter queue
  'unknown-currency': () => [[settled(1, { currency: 'XXX' })]],
  // The first processed is counted, the other goes to the dead-letter queue
  'conflicting-payload': () => [[settled(1)], [settled(1, { winAmount: '1000000' })]],
  // 500 events for one row: +500
  'burst-one-player': () => [Array.from({ length: 500 }, (_, n) => settled(n, { playerId: 'burst', winAmount: '1' }))],
};

const name = process.argv[2] ?? '';
const scenario = Object.hasOwn(scenarios, name) ? scenarios[name] : undefined;
if (!scenario) {
  console.error(`Usage: pnpm produce <${Object.keys(scenarios).join('|')}>`);
  process.exit(1);
}

const rabbit = new Connection(env.RABBITMQ_URL);
rabbit.on('error', (error) => console.error('rabbitmq:', error));
await declareTopology(rabbit, env);
const publisher = rabbit.createPublisher({ confirm: true });
try {
  for (const batch of scenario()) {
    await Promise.all(
      batch.map(({ type, data }) =>
        publisher.send({ exchange: EXCHANGE, routingKey: type, messageId: randomUUID(), durable: true }, data),
      ),
    );
    console.log(`published ${batch.length} event(s)`);
    await sleep(500); // see the note on `scenarios`
  }
} finally {
  await publisher.close();
  await rabbit.close();
}
