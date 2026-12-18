import { z } from 'zod';
import { splitCredentials } from './config.ts';

// RabbitMQ's management HTTP API. A user with the tag `management` and no permissions on the virtual host can read
// the queues there and nothing else: no publish, get, purge, delete, declare or bind, over HTTP or AMQP.

const REQUEST_TIMEOUT_MS = 5_000;

export type ManagementFailure =
  'unreachable' | 'timeout' | 'unauthorized' | 'unexpected_response' | 'user_not_read_only';

/** Carries a fixed reason only. The cause, which can name the host, never leaves this module. */
export class ManagementError extends Error {
  readonly reason: ManagementFailure;
  constructor(reason: ManagementFailure) {
    super(`RabbitMQ management API: ${reason}`);
    this.reason = reason;
  }
}

export interface ManagementApi {
  origin: string;
  username: string;
  password: string;
  vhost: string;
}

export function managementApi(url: string, vhost: string): ManagementApi {
  return { ...splitCredentials(url), vhost };
}

async function request(api: ManagementApi, method: string, path: string, body?: unknown): Promise<Response> {
  const credentials = Buffer.from(`${api.username}:${api.password}`).toString('base64');
  try {
    return await fetch(`${api.origin}/api/${path}`, {
      method,
      headers: { authorization: `Basic ${credentials}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ManagementError(transportFailure(error));
  }
}

function transportFailure(error: unknown): ManagementFailure {
  return error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable';
}

/**
 * The body arrives after the headers, and the time limit of the request covers it too. Text that is not JSON, or
 * JSON of another shape, is an unexpected response; a body that does not arrive is a timeout or a lost connection.
 */
async function readBody<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  let json: unknown;
  try {
    json = await response.json();
  } catch (error) {
    throw new ManagementError(error instanceof SyntaxError ? 'unexpected_response' : transportFailure(error));
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ManagementError('unexpected_response');
  return parsed.data;
}

const Count = z.number().int().nonnegative().optional();
const Rate = z.object({ rate: z.number().nonnegative() }).optional();

/**
 * The name is required: without it the answer does not describe a queue, whatever its status is. Every counter is
 * optional: right after a queue is declared the broker leaves them out, and `message_stats` is missing until the
 * first publish. A missing value is unknown, never 0.
 */
const QueueResponse = z.object({
  name: z.string(),
  vhost: z.string().optional(),
  consumers: Count,
  messages_ready: Count,
  messages_unacknowledged: Count,
  messages_delayed: Count,
  message_stats: z.object({ publish_details: Rate, deliver_get_details: Rate }).optional(),
});

export interface QueueObservation {
  /** False if the broker has no such queue: the app or the producer declares it at the first start. */
  exists: boolean;
  consumers: number | null;
  ready: number | null;
  unacknowledged: number | null;
  /** Failed deliveries that wait inside the queue for their next attempt. */
  delayedRetries: number | null;
  /** Messages per second over the last few seconds, as the broker reports them. */
  rates: { publish: number | null; deliver: number | null } | null;
}

/** What the broker reports now. Its counters are refreshed every few seconds, so they can be that old. */
export async function observeQueue(api: ManagementApi, queue: string): Promise<QueueObservation> {
  const response = await request(api, 'GET', `queues/${encodeURIComponent(api.vhost)}/${encodeURIComponent(queue)}`);
  if (response.status === 404) {
    return { exists: false, consumers: null, ready: null, unacknowledged: null, delayedRetries: null, rates: null };
  }
  if (response.status === 401 || response.status === 403) throw new ManagementError('unauthorized');
  if (!response.ok) throw new ManagementError('unexpected_response');

  const data = await readBody(response, QueueResponse);
  const { name, vhost = api.vhost } = data;
  if (name !== queue || vhost !== api.vhost) throw new ManagementError('unexpected_response');
  const stats = data.message_stats;
  return {
    exists: true,
    consumers: data.consumers ?? null,
    ready: data.messages_ready ?? null,
    unacknowledged: data.messages_unacknowledged ?? null,
    delayedRetries: data.messages_delayed ?? null,
    rates: stats
      ? { publish: stats.publish_details?.rate ?? null, deliver: stats.deliver_get_details?.rate ?? null }
      : null,
  };
}

/** A list in the API of RabbitMQ 4, comma-separated text in older answers. */
const Tags = z.union([
  z.array(z.string()),
  z.string().transform((text) => text.split(',').filter((tag) => tag !== '')),
]);
const MONITORING_TAG = 'management';
/** No resource has an empty name, so these patterns match nothing. */
const NOTHING = '^$';

const Identity = z.object({ tags: Tags });
const VisibleVhosts = z.array(z.object({ name: z.string() }));

async function read<T>(api: ManagementApi, path: string, schema: z.ZodType<T>): Promise<T> {
  const response = await request(api, 'GET', path);
  if (response.status === 401 || response.status === 403) throw new ManagementError('unauthorized');
  if (!response.ok) throw new ManagementError('unexpected_response');
  return readBody(response, schema);
}

const checked = new WeakSet<ManagementApi>();

/**
 * Refuses a user that is more than the grant command makes, as far as the user can see itself: its tags must be
 * exactly `management`, and the only virtual host it sees must be the configured one. A user with that tag sees the
 * virtual hosts where it has permissions. It cannot read the patterns of its permissions, which only an administrator
 * sees, so those are checked by the grant command alone.
 *
 * Checked before the first queue is asked for, and again until it has passed once.
 */
export async function ensureMonitoringOnly(api: ManagementApi): Promise<void> {
  if (checked.has(api)) return;
  const { tags } = await read(api, 'whoami', Identity);
  const vhosts = await read(api, 'vhosts', VisibleVhosts);
  const onlyTag = tags.length === 1 && tags[0] === MONITORING_TAG;
  const onlyVhost = vhosts.length === 1 && vhosts[0]?.name === api.vhost;
  if (!onlyTag || !onlyVhost) throw new ManagementError('user_not_read_only');
  checked.add(api);
}

const Overview = z.object({ cluster_name: z.string().min(1) });

/**
 * The name of the cluster, which every user of the management API can read. Two URLs that give different names reach
 * different brokers. The same name is not a proof of the same broker: two installations can carry the same default.
 */
export async function clusterName(api: ManagementApi): Promise<string> {
  return (await read(api, 'overview', Overview)).cluster_name;
}

const Permissions = z.array(
  z.object({ vhost: z.string(), configure: z.string(), write: z.string(), read: z.string() }),
);
const TopicPermissions = z.array(z.object({ vhost: z.string() }));

/**
 * Creates or updates the user that the diagnostic server reads queues with. Idempotent. `admin` needs the tag
 * `administrator`.
 *
 * The user is a dedicated one, so everything else it had is removed: other tags, its permissions on every other
 * virtual host and all its topic permissions. Otherwise an earlier, wider setup would survive this command. At the
 * end the broker is asked what the user has now, and anything but the intended state is an error with its reason.
 */
export async function ensureMonitoringUser(admin: ManagementApi, user: ManagementApi): Promise<void> {
  if (user.username === admin.username)
    throw new Error('The monitoring user must differ from the user that creates it');
  const name = encodeURIComponent(user.username);
  const change = async (method: 'PUT' | 'DELETE', path: string, body?: unknown) => {
    const response = await request(admin, method, path, body);
    if (!response.ok) throw new Error(`RabbitMQ management API answered ${response.status} to ${method} ${path}`);
  };
  const unlimited = (reason: string) =>
    new Error(`The RabbitMQ user "${user.username}" is not limited to reading queue numbers: ${reason}`);
  const ask = async <T>(path: string, schema: z.ZodType<T>) => {
    try {
      return await read(admin, path, schema);
    } catch (error) {
      if (error instanceof ManagementError && error.reason === 'unexpected_response') {
        throw unlimited('the broker did not describe it');
      }
      throw error;
    }
  };

  // Replaces the tags, so `management` is the only one.
  await change('PUT', `users/${name}`, { password: user.password, tags: MONITORING_TAG });
  // With these patterns the user can configure, write and read nothing over AMQP.
  const nothing = { configure: NOTHING, write: NOTHING, read: NOTHING };
  await change('PUT', `permissions/${encodeURIComponent(user.vhost)}/${name}`, nothing);
  for (const { vhost } of await ask(`users/${name}/permissions`, Permissions)) {
    if (vhost !== user.vhost) await change('DELETE', `permissions/${encodeURIComponent(vhost)}/${name}`);
  }
  const topicVhosts = (await ask(`users/${name}/topic-permissions`, TopicPermissions)).map((entry) => entry.vhost);
  for (const vhost of new Set(topicVhosts)) {
    await change('DELETE', `topic-permissions/${encodeURIComponent(vhost)}/${name}`);
  }

  // What the broker has now, not what was sent.
  const { tags } = await ask(`users/${name}`, Identity);
  if (tags.length !== 1 || tags[0] !== MONITORING_TAG) throw unlimited(`it has the tags "${tags.join(', ')}"`);
  const permissions = await ask(`users/${name}/permissions`, Permissions);
  const [only] = permissions;
  if (permissions.length !== 1 || !only) throw unlimited(`it has ${permissions.length} permission entries`);
  const patterns = [only.configure, only.write, only.read];
  if (only.vhost !== user.vhost || patterns.some((pattern) => pattern !== NOTHING)) {
    throw unlimited(`its permissions on "${only.vhost}" are ${patterns.map((pattern) => `"${pattern}"`).join(' ')}`);
  }
  const topics = await ask(`users/${name}/topic-permissions`, TopicPermissions);
  if (topics.length > 0) {
    const vhosts = [...new Set(topics.map((entry) => `"${entry.vhost}"`))].join(', ');
    throw unlimited(`it has topic permissions on ${vhosts}`);
  }
}
