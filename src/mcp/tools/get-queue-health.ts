import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DEAD_LETTER_QUEUE, QUEUE } from '../../messaging/topology.ts';
import { ensureMonitoringOnly, type ManagementApi, ManagementError, observeQueue } from '../rabbit-management.ts';
import type { Unavailable } from '../settings.ts';
import { registerReadOnlyTool } from './shared.ts';

const count = z.number().int().nullable();
const Queue = z.object({
  name: z.string(),
  exists: z.boolean().describe('False if the broker has no such queue.'),
  consumers: count,
  ready: count.describe('Messages that wait for a consumer.'),
  unacknowledged: count.describe('Messages that a consumer has and has not acknowledged.'),
  delayedRetries: count.describe('Failed deliveries that wait inside the queue for their next attempt.'),
  rates: z
    .object({ publish: z.number().nullable(), deliver: z.number().nullable() })
    .nullable()
    .describe('Messages per second now. Null until the first message.'),
});

const Output = z.object({
  status: z.enum(['ok', 'unavailable']),
  reason: z
    .enum([
      'not_configured',
      'invalid_configuration',
      'unreachable',
      'timeout',
      'unauthorized',
      'unexpected_response',
      'user_not_read_only',
    ])
    .nullable(),
  observedAt: z.string().describe('The clock of this server when it asked.'),
  main: Queue.nullable().describe('Events wait here for the app, also between retries.'),
  deadLetter: Queue.nullable().describe('Events that the app gave up on. `ready` is its depth.'),
  history: z.string(),
  note: z.string(),
});

const HISTORY =
  'Unavailable. These are the counters of the broker at `observedAt`, which it refreshes every few seconds. ' +
  'Nothing here tells what the queues held earlier, which events passed through or what a message contains.';
const NOTES = {
  ok:
    'null means that the broker did not report the value, not 0: counters are missing right after a queue is ' +
    'declared, and rates until the first message.',
  not_configured:
    'MCP_RABBITMQ_MANAGEMENT_URL is not set, so the queues cannot be observed. Set it in .env.mcp, as ' +
    '.env.mcp.example shows; the file is read again at the next call. This is about the setup and says nothing ' +
    'about the queues.',
  invalid_configuration:
    'MCP_RABBITMQ_MANAGEMENT_URL or MCP_RABBITMQ_VHOST is not valid; the server log on stderr names the reason. ' +
    'Correct .env.mcp or the variables of the client; the file is read again at the next call. The state of the ' +
    'queues is unknown.',
  unreachable: 'The management API of RabbitMQ did not answer. The state of the queues is unknown.',
  timeout: 'The management API of RabbitMQ did not answer in time. The state of the queues is unknown.',
  unauthorized: 'The management API of RabbitMQ refused the configured user. The state of the queues is unknown.',
  unexpected_response: 'The management API of RabbitMQ gave an answer that this server does not understand.',
  user_not_read_only:
    'The configured RabbitMQ user is not the one that the server accepts, so it was not used: it must have ' +
    'exactly the tag `management` and see exactly the configured virtual host. A user with another or a further ' +
    'tag, with no tag, with a further virtual host or with none is refused. `pnpm grant-readonly` makes such a ' +
    'user. The state of the queues is unknown.',
};

export function registerGetQueueHealth(server: McpServer, broker: () => ManagementApi | Unavailable): void {
  registerReadOnlyTool(
    server,
    'get_queue_health',
    {
      title: 'Observe the queues',
      description:
        `Reports what RabbitMQ says now about the event queue "${QUEUE}" and the dead-letter queue ` +
        `"${DEAD_LETTER_QUEUE}": consumers, ready and unacknowledged messages, retries that wait, publish and ` +
        'deliver rates. Use it to see whether processing is delayed or events were given up on. A value is null ' +
        'when the broker did not report it; that is not 0. `status` is `unavailable` with a `reason` when the ' +
        'broker cannot be asked. History is unavailable: only the current counters, which can be a few seconds ' +
        'old. Read-only: it cannot read, move or delete a message.',
      input: z.strictObject({}),
      output: Output,
    },
    async () => {
      const observedAt = new Date().toISOString();
      const unavailable = (reason: Exclude<keyof typeof NOTES, 'ok'>) => ({
        status: 'unavailable' as const,
        reason,
        observedAt,
        main: null,
        deadLetter: null,
        history: HISTORY,
        note: NOTES[reason],
      });
      const api = broker();
      if (typeof api === 'string') return unavailable(api);
      try {
        await ensureMonitoringOnly(api);
        const [main, deadLetter] = await Promise.all([observeQueue(api, QUEUE), observeQueue(api, DEAD_LETTER_QUEUE)]);
        return {
          status: 'ok' as const,
          reason: null,
          observedAt,
          main: { name: QUEUE, ...main },
          deadLetter: { name: DEAD_LETTER_QUEUE, ...deadLetter },
          history: HISTORY,
          note: NOTES.ok,
        };
      } catch (error) {
        if (error instanceof ManagementError) return unavailable(error.reason);
        throw error;
      }
    },
  );
}
