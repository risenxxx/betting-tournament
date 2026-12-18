import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadEnv } from '../config.ts';
import { McpEnv } from '../mcp/config.ts';
import { createReadOnlyDatabase, OverPrivilegedError } from '../mcp/database.ts';
import { managementApi } from '../mcp/rabbit-management.ts';
import { createServer } from '../mcp/server.ts';

// stdout carries the protocol, so everything else is written to stderr.
const config = loadEnv(McpEnv);
const database = createReadOnlyDatabase(config);
const rabbit = config.MCP_RABBITMQ_MANAGEMENT_URL
  ? managementApi(config.MCP_RABBITMQ_MANAGEMENT_URL, config.MCP_RABBITMQ_VHOST)
  : undefined;

try {
  await database.verify();
} catch (error) {
  if (error instanceof OverPrivilegedError) {
    console.error(error.message);
    await database.destroy();
    process.exit(1);
  }
  // The queue tool works without PostgreSQL. The login is checked again before the first query.
  console.error('PostgreSQL cannot be reached now. The database tools will fail until it can.');
}

const connection = serveStdio(() => createServer({ database, rabbit }), {
  onerror: (error) => console.error(error.message),
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await connection.close().catch(() => {});
  await database.destroy().catch(() => {});
  process.exit(0);
}
// A client ends the session by closing stdin.
process.stdin.once('close', () => void stop());
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
