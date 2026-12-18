import { createDb, type Db } from '../db/database.ts';
import { findWriteAccess } from '../db/readonly-role.ts';
import { type ManagementApi, managementApi } from './rabbit-management.ts';
import type { Settings, Unavailable } from './settings.ts';

/** The configured login could change data. The server refuses to work with it. */
export class OverPrivilegedError extends Error {
  constructor(access: string[]) {
    super(
      `The login of MCP_DATABASE_URL is not read-only: ${access.join('; ')}. ` +
        'Create a read-only login with `pnpm grant-readonly` and use it.',
    );
  }
}

/** There is no usable setting for PostgreSQL. Nothing was connected to. */
export class ConfigurationError extends Error {
  readonly reason: Unavailable;
  constructor(reason: Unavailable) {
    super(`MCP_DATABASE_URL: ${reason}`);
    this.reason = reason;
  }
}

export interface ReadOnlyDatabase {
  /**
   * Throws `OverPrivilegedError` for a login that can write, `ConfigurationError` without a usable setting, and a
   * connection error if PostgreSQL is away.
   */
  verify(): Promise<void>;
  /** One snapshot for all queries of `work`, in a transaction that cannot write. */
  read<T>(work: (snapshot: Db) => Promise<T>): Promise<T>;
  destroy(): Promise<void>;
}

/**
 * Three layers, each independent of the client: the grants of the login, the check of those grants before the first
 * query, and READ ONLY transactions with a statement timeout that the server sets itself.
 */
export function createReadOnlyDatabase(url: string, statementTimeoutMs: number): ReadOnlyDatabase {
  const timeout = statementTimeoutMs;
  // Two connections: the tools run one at a time, and a diagnostic client must not use up the connections of the app.
  const db = createDb(url, { lock_timeout: timeout, statement_timeout: timeout }, 2);
  let verified = false;
  const running = new Set<Promise<unknown>>();

  const verify = async () => {
    if (verified) return;
    const access = await findWriteAccess(db);
    if (access.length > 0) throw new OverPrivilegedError(access);
    verified = true;
  };
  return {
    verify,
    // Verified again until it has passed once, so no query of a tool runs with an unchecked or a refused login.
    read: async (work) => {
      const reading = (async () => {
        await verify();
        return db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(work);
      })();
      running.add(reading);
      try {
        return await reading;
      } finally {
        running.delete(reading);
      }
    },
    // After the calls that still run, so a change of the settings does not break them.
    destroy: async () => {
      await Promise.allSettled(running);
      await db.destroy();
    },
  };
}

export interface Connections {
  /** Of the settings as they are at each call. */
  database: ReadOnlyDatabase;
  /** The same object for as long as the settings are the same, so its user is checked once. */
  broker: () => ManagementApi | Unavailable;
}

/**
 * Follows the settings: they are read at every tool call, and a connection is replaced when its own settings have
 * changed. The replacement starts unverified, so a new login passes the read-only check before any query, and a
 * refused one is refused again at every call until the settings change.
 */
export function createConnections(settings: () => Settings): Connections {
  let database: { key: string; current: ReadOnlyDatabase | Unavailable } | undefined;
  let broker: { key: string; current: ManagementApi | Unavailable } | undefined;

  const currentDatabase = (): ReadOnlyDatabase => {
    const wanted = settings().database;
    const key = JSON.stringify(wanted);
    if (database?.key !== key) {
      if (database && typeof database.current !== 'string') void database.current.destroy().catch(() => {});
      const current =
        typeof wanted === 'string' ? wanted : createReadOnlyDatabase(wanted.url, wanted.statementTimeoutMs);
      database = { key, current };
    }
    if (typeof database.current === 'string') throw new ConfigurationError(database.current);
    return database.current;
  };

  return {
    database: {
      verify: async () => currentDatabase().verify(),
      read: async (work) => currentDatabase().read(work),
      destroy: async () => {
        if (database && typeof database.current !== 'string') await database.current.destroy();
        database = undefined;
      },
    },
    broker: () => {
      const wanted = settings().broker;
      const key = JSON.stringify(wanted);
      if (broker?.key !== key) {
        broker = { key, current: typeof wanted === 'string' ? wanted : managementApi(wanted.url, wanted.vhost) };
      }
      return broker.current;
    },
  };
}
