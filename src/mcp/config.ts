import { z } from 'zod';
import { DatabaseEnv } from '../config.ts';

/** An unset variable and an empty one mean the same: `NAME=` in an env file. */
const emptyAsUnset = (value: unknown) => (value === '' ? undefined : value);

/** PostgreSQL stores it in 32 bits, and 0 would switch the limit off. */
const TimeoutMs = z.preprocess(emptyAsUnset, z.coerce.number().int().positive().max(2_147_483_647).default(5_000));

/**
 * Zod runs a refinement also for a value that `z.url()` has refused, and `new URL` throws for it. The error carries
 * the whole value, password included, so it must not leave here.
 */
const parsedUrl = (value: string) => (URL.canParse(value) ? new URL(value) : undefined);
const namesUser = (value: string) => (parsedUrl(value)?.username ?? '') !== '';

/** A `%` that starts no escape passes `URL` and fails later, where the name and the password are decoded. */
const decodableCredentials = (value: string) => {
  const url = parsedUrl(value);
  if (!url) return false;
  try {
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return true;
  } catch {
    return false;
  }
};
const UNDECODABLE = { message: 'must have a name and a password in valid percent-encoding' };

const PostgresUrl = z
  .url({ protocol: /^postgres(ql)?$/ })
  .refine(namesUser, { message: 'must name the login' })
  .refine(decodableCredentials, UNDECODABLE);

/** The login and the password are part of the URL, like in `MCP_DATABASE_URL`. */
const ManagementUrl = z.preprocess(
  emptyAsUnset,
  z
    .url({ protocol: /^https?$/ })
    .refine(namesUser, { message: 'must name the user' })
    .refine(decodableCredentials, UNDECODABLE)
    .optional(),
);

/**
 * The names differ from those of the app on purpose: the diagnostic server must never pick up `DATABASE_URL`, which
 * can write.
 */
export const McpEnv = z.object({
  MCP_DATABASE_URL: PostgresUrl,
  MCP_RABBITMQ_MANAGEMENT_URL: ManagementUrl,
  MCP_RABBITMQ_VHOST: z.preprocess(emptyAsUnset, z.string().default('/')),
  MCP_STATEMENT_TIMEOUT_MS: TimeoutMs,
});

/**
 * The same settings in the two groups that the server reads on their own, so that a missing or wrong value of one
 * does not stop the tools of the other. Here the database URL is optional: the server starts without it.
 */
export const DatabaseSettings = z.object({
  MCP_DATABASE_URL: z.preprocess(emptyAsUnset, PostgresUrl.optional()),
  MCP_STATEMENT_TIMEOUT_MS: McpEnv.shape.MCP_STATEMENT_TIMEOUT_MS,
});
export const BrokerSettings = McpEnv.pick({ MCP_RABBITMQ_MANAGEMENT_URL: true, MCP_RABBITMQ_VHOST: true });

/** `pnpm grant-readonly`: the admin connections next to the logins that it creates for the diagnostic server. */
export const GrantEnv = z.object({
  ...DatabaseEnv.shape,
  ...McpEnv.shape,
  /** The management API with a user that may create users. Without it, only the PostgreSQL login is created. */
  RABBITMQ_MANAGEMENT_URL: ManagementUrl,
});

/** The parts of a URL with credentials. `fetch` refuses such a URL, and the credentials must not reach a log. */
export function splitCredentials(value: string): { origin: string; username: string; password: string } {
  const url = new URL(value);
  return {
    origin: url.origin,
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

const DEFAULT_PORTS: Record<string, string> = {
  'postgres:': '5432',
  'postgresql:': '5432',
  'http:': '80',
  'https:': '443',
};

/** Where a URL points, as `host:port` with the default port of its protocol and without credentials. */
export function endpoint(value: string): string {
  const url = new URL(value);
  return `${url.hostname.toLowerCase()}:${url.port === '' ? (DEFAULT_PORTS[url.protocol] ?? '') : url.port}`;
}
