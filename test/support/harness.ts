import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Connection, type SyncMessage } from 'rabbitmq-client';
import { getContainerRuntimeClient } from 'testcontainers';
import { inject, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { declareTopology, DEAD_LETTER_QUEUE, EXCHANGE, QUEUE } from '../../src/messaging/topology.ts';
import type { Config } from '../../src/config.ts';
import { config as defaults } from './fixtures.ts';

interface LogLine {
  event: string;
  betId: string | null;
  playerId: string | null;
  outcome: string;
  time: number;
  /** Why a rejected event was dead-lettered. */
  reason?: string;
  err?: { code?: string; message?: string };
}

/** `nestjs-pino` keeps the stream of the first app in a process, so all harnesses share one that writes to the latest. */
let currentLog: LogLine[] = [];
const logStream = {
  write(line: string) {
    const entry = JSON.parse(line);
    if (entry.outcome) currentLog.push(entry);
  },
};

async function queueCounts() {
  const { container } = await getContainerRuntimeClient();
  const command = 'rabbitmqctl --quiet --no-table-headers list_queues name messages_ready messages_unacknowledged';
  const { output } = await container.exec(container.getById(inject('rabbitmqContainerId')), command.split(' '));
  const line = output.split('\n').find((row) => row.startsWith(`${QUEUE}\t`));
  const [, ready, unacknowledged] = (line ?? '').split('\t').map(Number);
  return { ready, unacknowledged };
}

/** The real app, a publisher and the log lines of the processed events. */
export async function startHarness(instances = 1, overrides: Partial<Config> = {}) {
  const config = { ...defaults, ...overrides };
  const log: LogLine[] = [];
  currentLog = log;

  const rabbit = new Connection(config.RABBITMQ_URL);
  // New queues: a purge would keep messages that are unacknowledged or wait for a retry.
  await rabbit.queueDelete(QUEUE);
  await rabbit.queueDelete(DEAD_LETTER_QUEUE);
  await declareTopology(rabbit, config);
  const publisher = rabbit.createPublisher({ confirm: true });

  const apps: NestFastifyApplication[] = [];
  const startApp = async () => {
    const instance = await createApp(config, logStream);
    apps.push(instance); // before `init`, so that `close` also stops an app that failed to start
    await instance.init();
    return instance;
  };
  const app = await startApp();
  while (apps.length < instances) await startApp();

  return {
    app,
    startApp,
    log,
    outcomes: () => log.map((line) => line.outcome),
    publish: (type: string, body: unknown) => publisher.send({ exchange: EXCHANGE, routingKey: type }, body),
    waitForLog: (count: number) =>
      vi.waitFor(
        () => {
          if (log.length < count) throw new Error(`${log.length} of ${count} events processed`);
        },
        { timeout: 20_000, interval: 10 },
      ),
    nextDeadLetter: () =>
      vi.waitFor(
        async (): Promise<SyncMessage> => {
          const message = await rabbit.basicGet({ queue: DEAD_LETTER_QUEUE, noAck: true });
          if (!message) throw new Error('the dead-letter queue is empty');
          return message;
        },
        { timeout: 10_000 },
      ),
    deadLetterCount: async () => (await rabbit.queueDeclare({ queue: DEAD_LETTER_QUEUE, passive: true })).messageCount,
    /** Asks the broker, unlike the counters of a client. The numbers can be a moment old. */
    waitForUnacknowledged: (count: number, meaning: string) =>
      vi.waitFor(
        async () => {
          const { ready, unacknowledged } = await queueCounts();
          if (ready !== 0 || unacknowledged !== count)
            throw new Error(
              `${meaning}, but the queue has ${ready} ready and ${unacknowledged} unacknowledged messages`,
            );
        },
        { timeout: 10_000 },
      ),
    async close() {
      await Promise.all(apps.map((instance) => instance.close()));
      await publisher.close();
      await rabbit.close();
    },
  };
}
