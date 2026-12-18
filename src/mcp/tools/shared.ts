import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { PlayerId } from '../../events.ts';
import { ConfigurationError, OverPrivilegedError } from '../database.ts';

/** The ids of bets and players follow the same rule in events. */
export const Id = PlayerId;

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;
export const Limit = z
  .number()
  .int()
  .min(1)
  .max(MAX_LIMIT)
  .default(DEFAULT_LIMIT)
  .describe(`The largest number of rows in each list: 1-${MAX_LIMIT}, ${DEFAULT_LIMIT} by default.`);

/**
 * Of the JSON of one complete tool result. The data is in it twice, as text and as structured content, and the text
 * is escaped once more, so the data alone gets less than half of this.
 */
export const MAX_RESPONSE_BYTES = 64 * 1024;

export type ErrorCode =
  | 'not_configured'
  | 'invalid_configuration'
  | 'database_unavailable'
  | 'database_login_not_read_only'
  | 'database_access_denied'
  | 'query_timeout'
  | 'response_too_large'
  | 'internal_error';

const MESSAGES: Record<ErrorCode, string> = {
  not_configured:
    'The diagnostic server has no PostgreSQL login: MCP_DATABASE_URL is not set. Copy .env.mcp.example to ' +
    '.env.mcp in the project directory, or set the variable in the client. The file is read again at the next ' +
    'call, without a restart. This is about the setup and says nothing about the tournament data.',
  invalid_configuration:
    'A setting of the diagnostic server is not valid; its log on stderr names it. Correct .env.mcp or the ' +
    'variables of the client. The file is read again at the next call. Nothing was read.',
  database_unavailable: 'PostgreSQL cannot be reached with the configured login. Nothing was read.',
  database_login_not_read_only: 'The configured PostgreSQL login can write, so the server refuses to use it.',
  database_access_denied: 'The configured PostgreSQL login may not read the tournament tables.',
  query_timeout: 'The query took longer than the configured limit and was cancelled.',
  response_too_large: 'The stored data for this answer is larger than the limit of one response. Nothing was returned.',
  internal_error: 'The tool failed. The server log on stderr has the details.',
};

/** PostgreSQL error classes: 08 connection, 28 authorisation, 3D unknown database, 53 resources, 57P shutdown. */
const UNAVAILABLE = /^(08|28|3D|53|57P)/;
const NETWORK = /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE|EAI_AGAIN)$/;

/** An answer above the limit that has no list left to shorten: a single stored value is too long. */
class ResponseTooLargeError extends Error {}

function errorCode(error: unknown): ErrorCode {
  if (error instanceof ResponseTooLargeError) return 'response_too_large';
  if (error instanceof ConfigurationError) return error.reason;
  if (error instanceof OverPrivilegedError) return 'database_login_not_read_only';
  if (error instanceof AggregateError) return errorCode(error.errors[0]);
  if (!(error instanceof Error)) return 'internal_error';
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  if (code === '57014' || code === '55P03') return 'query_timeout';
  if (code === '42501') return 'database_access_denied';
  if (UNAVAILABLE.test(code) || NETWORK.test(code)) return 'database_unavailable';
  // `pg` reports these two without a code.
  if (/timeout exceeded when trying to connect|Connection terminated/.test(error.message)) {
    return 'database_unavailable';
  }
  return 'internal_error';
}

/**
 * The client gets a fixed code and a fixed message. The SDK would send the message of a thrown error as it is, and
 * that can contain SQL or a host name.
 */
function failure(tool: string, error: unknown) {
  const code = errorCode(error);
  console.error(`[${tool}] ${code}:`, error);
  const text = JSON.stringify({ error: { code, message: MESSAGES[code] } });
  return { isError: true as const, content: [{ type: 'text' as const, text }] };
}

/** What the client receives: the same JSON as text, for clients that read only that, and as structured content. */
export function toolResult<T>(output: T) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output };
}

function resultBytes(output: unknown): number {
  return Buffer.byteLength(JSON.stringify(toolResult(output)));
}

/**
 * Shortens the lists from their ends, the longest one first, until the complete tool result fits, and sets
 * `truncated` if it did. The counts next to the lists stay exact.
 */
export function fitResponse<T extends { truncated: boolean }>(
  output: T,
  lists: unknown[][],
  maxBytes = MAX_RESPONSE_BYTES,
): T {
  while (resultBytes(output) > maxBytes) {
    const longest = lists.reduce((a, b) => (b.length > a.length ? b : a));
    if (longest.length === 0) break;
    longest.pop();
    output.truncated = true;
  }
  return output;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Registers a read-only tool whose handler cannot throw to the client and whose answer cannot exceed the limit,
 * whatever the tool does to shorten its lists.
 */
export function registerReadOnlyTool<Input, Output extends Record<string, unknown>>(
  server: McpServer,
  name: string,
  tool: { title: string; description: string; input: z.ZodType<Input>; output: z.ZodType<Output> },
  run: (input: Input) => Promise<Output>,
): void {
  server.registerTool<z.ZodType<Output>, z.ZodType<Input>>(
    name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.input,
      outputSchema: tool.output,
      annotations: READ_ONLY,
    },
    async (input: Input) => {
      try {
        const result = toolResult(await run(input));
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESPONSE_BYTES) {
          throw new ResponseTooLargeError(`${name}: answer above the limit`);
        }
        return result;
      } catch (error) {
        return failure(name, error);
      }
    },
  );
}
