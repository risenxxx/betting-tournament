import { loadEnv } from '../config.ts';
import { createDb } from '../db/database.ts';
import { grantReadOnly } from '../db/readonly-role.ts';
import { GrantEnv, splitCredentials } from '../mcp/config.ts';
import { ensureMonitoringUser, managementApi } from '../mcp/rabbit-management.ts';

// Creates the logins of the diagnostic MCP server. Run it with the admin connections after `pnpm migrate`, and again
// after a migration that adds a table. Names are printed, passwords never.
const env = loadEnv(GrantEnv);

const admin = new URL(env.DATABASE_URL);
const reader = new URL(env.MCP_DATABASE_URL);
if (reader.pathname !== admin.pathname) {
  throw new Error('MCP_DATABASE_URL must name the database of DATABASE_URL: the grants are made there');
}
const { username: role, password } = splitCredentials(env.MCP_DATABASE_URL);

const db = createDb(env.DATABASE_URL);
try {
  await grantReadOnly(db, { role, password, statementTimeoutMs: env.MCP_STATEMENT_TIMEOUT_MS });
  console.log(`PostgreSQL: the login "${role}" can read the tournament tables and write nothing`);
} finally {
  await db.destroy();
}

if (env.RABBITMQ_MANAGEMENT_URL && env.MCP_RABBITMQ_MANAGEMENT_URL) {
  const user = managementApi(env.MCP_RABBITMQ_MANAGEMENT_URL, env.MCP_RABBITMQ_VHOST);
  await ensureMonitoringUser(managementApi(env.RABBITMQ_MANAGEMENT_URL, env.MCP_RABBITMQ_VHOST), user);
  console.log(`RabbitMQ: the user "${user.username}" can read queue counters and nothing else`);
} else {
  console.log('RabbitMQ: no user created, RABBITMQ_MANAGEMENT_URL or MCP_RABBITMQ_MANAGEMENT_URL is not set');
}
