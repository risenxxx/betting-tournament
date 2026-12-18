import { z } from 'zod';
import { splitCredentials } from './config.ts';

// RabbitMQ's management HTTP API. A user with the tag `management` and no permissions on the virtual host can read
// the queues there and nothing else: no publish, get, purge, delete, declare or bind, over HTTP or AMQP.

const REQUEST_TIMEOUT_MS = 5_000;

export type ManagementFailure = 'unreachable' | 'timeout' | 'unauthorized' | 'unexpected_response';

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
    throw new ManagementError(error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable');
  }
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

  let parsed;
  try {
    parsed = QueueResponse.safeParse(await response.json());
  } catch {
    throw new ManagementError('unexpected_response');
  }
  if (!parsed.success) throw new ManagementError('unexpected_response');
  const { name, vhost = api.vhost } = parsed.data;
  if (name !== queue || vhost !== api.vhost) throw new ManagementError('unexpected_response');
  const stats = parsed.data.message_stats;
  return {
    exists: true,
    consumers: parsed.data.consumers ?? null,
    ready: parsed.data.messages_ready ?? null,
    unacknowledged: parsed.data.messages_unacknowledged ?? null,
    delayedRetries: parsed.data.messages_delayed ?? null,
    rates: stats
      ? { publish: stats.publish_details?.rate ?? null, deliver: stats.deliver_get_details?.rate ?? null }
      : null,
  };
}

const InVhosts = z.array(z.object({ vhost: z.string() }));

/**
 * Creates or updates the user that the diagnostic server reads queues with. Idempotent. `admin` needs the tag
 * `administrator`.
 *
 * The user is a dedicated one, so everything else it had is removed: other tags, its permissions on every other
 * virtual host and all its topic permissions. Otherwise an earlier, wider setup would survive this command.
 */
export async function ensureMonitoringUser(admin: ManagementApi, user: ManagementApi): Promise<void> {
  if (user.username === admin.username)
    throw new Error('The monitoring user must differ from the user that creates it');
  const put = async (path: string, body: unknown) => {
    const response = await request(admin, 'PUT', path, body);
    if (!response.ok) throw new Error(`RabbitMQ management API answered ${response.status} to PUT ${path}`);
  };
  /** The virtual hosts where the user has entries of the given kind. */
  const vhostsWith = async (kind: 'permissions' | 'topic-permissions') => {
    const response = await request(admin, 'GET', `users/${name}/${kind}`);
    if (!response.ok) throw new Error(`RabbitMQ management API answered ${response.status} to GET users/…/${kind}`);
    return [...new Set(InVhosts.parse(await response.json()).map((entry) => entry.vhost))];
  };
  const remove = async (kind: 'permissions' | 'topic-permissions', vhost: string) => {
    const response = await request(admin, 'DELETE', `${kind}/${encodeURIComponent(vhost)}/${name}`);
    if (!response.ok) throw new Error(`RabbitMQ management API answered ${response.status} to DELETE ${kind}`);
  };

  const name = encodeURIComponent(user.username);
  // Replaces the tags, so `management` is the only one.
  await put(`users/${name}`, { password: user.password, tags: 'management' });
  // No resource matches `^$`, so the user can configure, write and read nothing over AMQP.
  await put(`permissions/${encodeURIComponent(user.vhost)}/${name}`, { configure: '^$', write: '^$', read: '^$' });
  for (const vhost of await vhostsWith('permissions')) {
    if (vhost !== user.vhost) await remove('permissions', vhost);
  }
  for (const vhost of await vhostsWith('topic-permissions')) await remove('topic-permissions', vhost);

  const left = [...(await vhostsWith('permissions')), ...(await vhostsWith('topic-permissions'))];
  if (left.length !== 1 || left[0] !== user.vhost) {
    throw new Error('The monitoring user still has permissions that this command did not set');
  }
}
