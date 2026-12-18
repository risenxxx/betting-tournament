import { serveStdio } from '@modelcontextprotocol/server/stdio';
import path from 'node:path';
import { ConfigurationError, createConnections, OverPrivilegedError } from '../mcp/database.ts';
import { createServer } from '../mcp/server.ts';
import { SETTING_NAMES, settingsReader } from '../mcp/settings.ts';

// stdout carries the protocol, so everything else is written to stderr.
//
// The server starts whatever the settings are, because a client only shows "Connection closed" for a server that
// exits. The settings come from the environment that the client gave and from `.env.mcp` in the working directory,
// which is read at every tool call: a file that is created or corrected later is used without a restart. Do not
// pass the file with `--env-file`: its values would then count as set by the client and stay until a restart.
const file = path.resolve('.env.mcp');
const fromClient = Object.fromEntries(SETTING_NAMES.map((name) => [name, process.env[name]]));
const connections = createConnections(settingsReader(fromClient, file, (problem) => console.error(problem)));

// What the first call would meet, for the log. Nothing here ends the process: every tool call checks again.
try {
  await connections.database.verify();
} catch (error) {
  if (error instanceof OverPrivilegedError) {
    console.error(`${error.message} The database tools refuse to work until the settings name such a login.`);
  } else if (!(error instanceof ConfigurationError)) {
    console.error('PostgreSQL cannot be reached now. The database tools will fail until it can.');
  } else if (error.reason === 'not_configured') {
    console.error(
      `MCP_DATABASE_URL is not set, in the environment or in ${file}. The database tools answer "not_configured" ` +
        'until it is; the file is read at every call.',
    );
  }
}

const connection = serveStdio(() => createServer(connections), {
  onerror: (error) => console.error(error.message),
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await connection.close().catch(() => {});
  await connections.database.destroy().catch(() => {});
  process.exit(0);
}
// A client ends the session by closing stdin.
process.stdin.once('close', () => void stop());
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
