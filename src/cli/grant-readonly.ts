import { sql } from 'kysely';
import { parseArgs } from 'node:util';
import { loadEnv } from '../config.ts';
import { createDb, type Db } from '../db/database.ts';
import { findWriteAccess, grantReadOnly } from '../db/readonly-role.ts';
import { endpoint, GrantEnv, splitCredentials } from '../mcp/config.ts';
import {
  clusterName,
  ensureMonitoringOnly,
  ensureMonitoringUser,
  managementApi,
  ManagementError,
} from '../mcp/rabbit-management.ts';

// Creates the logins of the diagnostic MCP server. Run it with the admin connections after `pnpm migrate`, and again
// after a migration that adds a table. Names and hosts are printed, passwords never.
//
//   --harden-public-privileges   also revoke TEMPORARY on the database and CREATE on the schema from PUBLIC
//   --allow-different-endpoints  accept admin and reader URLs with different hosts or ports
const { values: flags } = parseArgs({
  options: {
    'harden-public-privileges': { type: 'boolean', default: false },
    'allow-different-endpoints': { type: 'boolean', default: false },
  },
});
const env = loadEnv(GrantEnv);

// Both pairs are compared before anything is changed in either system: the admin URL decides where the login is
// made, and the other URL is where the diagnostic server will look for it.
function sameTarget(service: string, adminName: string, adminUrl: string, readerName: string, readerUrl: string) {
  const [made, used] = [endpoint(adminUrl), endpoint(readerUrl)];
  if (made === used || flags['allow-different-endpoints']) return;
  throw new Error(
    `${adminName} points to ${service} at ${made}, and ${readerName} at ${used}. The login would be made at the ` +
      'first, and the diagnostic server would look for it at the second. Make both name the same host and port. ' +
      'If they are two ways to the same server, such as a proxy or another host name, run the command again with ' +
      '--allow-different-endpoints: the result is then still checked through the second URL.',
  );
}
sameTarget('PostgreSQL', 'DATABASE_URL', env.DATABASE_URL, 'MCP_DATABASE_URL', env.MCP_DATABASE_URL);
if (new URL(env.MCP_DATABASE_URL).pathname !== new URL(env.DATABASE_URL).pathname) {
  throw new Error('MCP_DATABASE_URL must name the database of DATABASE_URL: the grants are made there');
}
const broker =
  env.RABBITMQ_MANAGEMENT_URL && env.MCP_RABBITMQ_MANAGEMENT_URL
    ? { admin: env.RABBITMQ_MANAGEMENT_URL, user: env.MCP_RABBITMQ_MANAGEMENT_URL }
    : undefined;
if (broker) {
  sameTarget('RabbitMQ', 'RABBITMQ_MANAGEMENT_URL', broker.admin, 'MCP_RABBITMQ_MANAGEMENT_URL', broker.user);
}

/** Which server and database a connection reached. A proxy or another host name does not change it. */
async function identity(db: Db): Promise<string> {
  const { rows } = await sql<{ identity: string }>`
    SELECT format('%s/%s', (SELECT system_identifier FROM pg_control_system()), current_database()) AS identity
  `.execute(db);
  return rows[0]?.identity ?? '';
}

const { username: role, password } = splitCredentials(env.MCP_DATABASE_URL);
const db = createDb(env.DATABASE_URL);
let made: string;
try {
  await grantReadOnly(db, {
    role,
    password,
    statementTimeoutMs: env.MCP_STATEMENT_TIMEOUT_MS,
    hardenPublicPrivileges: flags['harden-public-privileges'],
  });
  made = await identity(db);
} finally {
  await db.destroy();
}

// The proof, with the URL that the diagnostic server will use: the login works there, that is the database where it
// was just made, and the check of the server finds no way to write. Only then is success printed.
const reader = createDb(env.MCP_DATABASE_URL, undefined, 1);
try {
  const used = await identity(reader).catch((error: unknown) => {
    console.error(error);
    throw new Error(
      `The login "${role}" was made through DATABASE_URL (${endpoint(env.DATABASE_URL)}), but it cannot connect ` +
        `through MCP_DATABASE_URL (${endpoint(env.MCP_DATABASE_URL)}). Do both point to the same server?`,
    );
  });
  if (used !== made) {
    throw new Error(
      `MCP_DATABASE_URL (${endpoint(env.MCP_DATABASE_URL)}) reaches another PostgreSQL server or database than ` +
        `DATABASE_URL (${endpoint(env.DATABASE_URL)}), where the login "${role}" was made. Nothing is known about ` +
        'the login that the diagnostic server would use.',
    );
  }
  const access = await findWriteAccess(reader);
  if (access.length > 0) {
    throw new Error(`The login of MCP_DATABASE_URL is not read-only: ${access.join('; ')}`);
  }
} finally {
  await reader.destroy();
}
console.log(
  `PostgreSQL: the login "${role}" at ${endpoint(env.MCP_DATABASE_URL)} can read the tournament tables and write nothing`,
);

if (broker) {
  const user = managementApi(broker.user, env.MCP_RABBITMQ_VHOST);
  const admin = managementApi(broker.admin, env.MCP_RABBITMQ_VHOST);
  await ensureMonitoringUser(admin, user);
  // The same check as the diagnostic server runs, with its own URL.
  await ensureMonitoringOnly(user).catch((error: unknown) => {
    if (!(error instanceof ManagementError)) throw error;
    throw new Error(
      `The user "${user.username}" was made through RABBITMQ_MANAGEMENT_URL (${endpoint(broker.admin)}), but ` +
        `MCP_RABBITMQ_MANAGEMENT_URL (${endpoint(broker.user)}) does not show it as a reader of queue numbers: ` +
        `${error.reason}. Do both point to the same broker?`,
    );
  });
  // A user of the same name and description can exist on another broker, so the brokers are compared too.
  const [madeIn, usedIn] = await Promise.all([clusterName(admin), clusterName(user)]);
  if (madeIn !== usedIn) {
    throw new Error(
      `MCP_RABBITMQ_MANAGEMENT_URL (${endpoint(broker.user)}) reaches the RabbitMQ cluster "${usedIn}", and ` +
        `RABBITMQ_MANAGEMENT_URL (${endpoint(broker.admin)}), where the user "${user.username}" was made, the ` +
        `cluster "${madeIn}". Nothing is known about the user that the diagnostic server would use.`,
    );
  }
  console.log(
    `RabbitMQ: the user "${user.username}" at ${endpoint(broker.user)} can read queue counters and nothing else`,
  );
} else {
  console.log('RabbitMQ: no user created, RABBITMQ_MANAGEMENT_URL or MCP_RABBITMQ_MANAGEMENT_URL is not set');
}
