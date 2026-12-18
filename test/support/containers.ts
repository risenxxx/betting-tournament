import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
    /** The management API with the administrator. */
    rabbitmqManagementUrl: string;
    /** The logins of the diagnostic MCP server, made by `src/cli/grant-readonly.ts`. */
    mcpDatabaseUrl: string;
    mcpRabbitmqManagementUrl: string;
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
      // Queue counters are refreshed every 5 s by default. See `queueCounts` in harness.ts. The management API
      // reads its own copy, refreshed at the second interval.
      .withEnvironment({
        RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS: '-rabbit quorum_tick_interval 200 -rabbit collect_statistics_interval 500',
      })
      .withExposedPorts(5672, 15672)
      .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
      .start(),
  ]);
  const databaseUrl = `postgres://postgres:test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/postgres`;
  const rabbitmqUrl = `amqp://guest:guest@${rabbitmq.getHost()}:${rabbitmq.getMappedPort(5672)}`;

  const management = `${rabbitmq.getHost()}:${rabbitmq.getMappedPort(15672)}`;
  const rabbitmqManagementUrl = `http://guest:guest@${management}`;
  const mcpDatabaseUrl = databaseUrl.replace('postgres:test@', 'mcp_reader:reader-secret@');
  const mcpRabbitmqManagementUrl = `http://mcp_monitor:monitor-secret@${management}`;

  const db = createDb(databaseUrl);
  await migrateToLatest(db);
  await db.destroy();
  // As an operator does it: the real CLI, after the migrations. This database has no other application, so what
  // PostgreSQL gives everyone is revoked.
  await promisify(execFile)('node', ['src/cli/grant-readonly.ts', '--harden-public-privileges'], {
    env: {
      PATH: process.env['PATH'],
      DATABASE_URL: databaseUrl,
      MCP_DATABASE_URL: mcpDatabaseUrl,
      RABBITMQ_MANAGEMENT_URL: rabbitmqManagementUrl,
      MCP_RABBITMQ_MANAGEMENT_URL: mcpRabbitmqManagementUrl,
    },
  });

  project.provide('databaseUrl', databaseUrl);
  project.provide('rabbitmqUrl', rabbitmqUrl);
  project.provide('rabbitmqContainerId', rabbitmq.getId());
  project.provide('rabbitmqManagementUrl', rabbitmqManagementUrl);
  project.provide('mcpDatabaseUrl', mcpDatabaseUrl);
  project.provide('mcpRabbitmqManagementUrl', mcpRabbitmqManagementUrl);
  return async () => {
    await Promise.all([postgres.stop(), rabbitmq.stop()]);
  };
}
