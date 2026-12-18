import { McpServer } from '@modelcontextprotocol/server';
import type { Connections } from './database.ts';
import { registerCheckScoresConsistency } from './tools/check-scores-consistency.ts';
import { registerExplainPlayerScore } from './tools/explain-player-score.ts';
import { registerGetQueueHealth } from './tools/get-queue-health.ts';
import { registerInspectBet } from './tools/inspect-bet.ts';

/** Four tools that read. There is no tool that writes, runs SQL or a command, or returns a credential. */
export function createServer({ database, broker }: Connections): McpServer {
  const server = new McpServer(
    { name: 'tournament-diagnostics', version: '1.0.0' },
    {
      capabilities: { tools: {} },
      instructions:
        'Read-only diagnostics of the betting tournament: stored bets, scores and queues. Nothing here changes ' +
        'state. Amounts are exact decimal strings; do not convert them to floating point numbers.',
    },
  );
  registerCheckScoresConsistency(server, database);
  registerInspectBet(server, database);
  registerExplainPlayerScore(server, database);
  registerGetQueueHealth(server, broker);
  return server;
}
