import { GenericContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { createDb } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrate.ts';

// Keep the tags equal to docker-compose.yml.
const POSTGRES = 'postgres:19.0-alpine3.25';
const RABBITMQ = 'rabbitmq:4.4.2-management-alpine';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    rabbitmqUrl: string;
    rabbitmqContainerId: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const [postgres, rabbitmq] = await Promise.all([
    new GenericContainer(POSTGRES)
      .withEnvironment({ POSTGRES_PASSWORD: 'test' })
      .withExposedPorts(5432)
      // The init scripts start a temporary server first, hence the second occurrence.
      .withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2))
      .start(),
    new GenericContainer(RABBITMQ)
      // Queue counters are refreshed every 5 s by default. See `queueCounts` in harness.ts.
      .withEnvironment({ RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS: '-rabbit quorum_tick_interval 200' })
      .withExposedPorts(5672)
      .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
      .start(),
  ]);
  const databaseUrl = `postgres://postgres:test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/postgres`;
  const rabbitmqUrl = `amqp://guest:guest@${rabbitmq.getHost()}:${rabbitmq.getMappedPort(5672)}`;

  const db = createDb(databaseUrl);
  await migrateToLatest(db);
  await db.destroy();

  project.provide('databaseUrl', databaseUrl);
  project.provide('rabbitmqUrl', rabbitmqUrl);
  project.provide('rabbitmqContainerId', rabbitmq.getId());
  return async () => {
    await Promise.all([postgres.stop(), rabbitmq.stop()]);
  };
}
