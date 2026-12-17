import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Connection, type SyncMessage } from 'rabbitmq-client';
import { vi } from 'vitest';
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
  err?: { code?: string };
}

/** The real app, a publisher and the log lines of the processed events. */
export async function startHarness(instances = 1, overrides: Partial<Config> = {}) {
  const config = { ...defaults, ...overrides };
  const log: LogLine[] = [];
  const logStream = {
    write(line: string) {
      const entry = JSON.parse(line);
      if (entry.outcome) log.push(entry);
    },
  };

  const rabbit = new Connection(config.RABBITMQ_URL);
  await declareTopology(rabbit, config);
  await rabbit.queuePurge(QUEUE);
  await rabbit.queuePurge(DEAD_LETTER_QUEUE);
  const publisher = rabbit.createPublisher({ confirm: true });

  const apps: NestFastifyApplication[] = [];
  const startApp = async () => {
    const instance = await createApp(config, logStream);
    await instance.init();
    apps.push(instance);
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
    async close() {
      await Promise.all(apps.map((instance) => instance.close()));
      await publisher.close();
      await rabbit.close();
    },
  };
}
