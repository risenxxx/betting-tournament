import { createDb, type Db } from '../db/database.ts';
import { findWriteAccess } from '../db/readonly-role.ts';
import type { McpConfig } from './config.ts';

/** The configured login could change data. The server refuses to work with it. */
export class OverPrivilegedError extends Error {
  constructor(access: string[]) {
    super(
      `The login of MCP_DATABASE_URL is not read-only: ${access.join('; ')}. ` +
        'Create a read-only login with `pnpm grant-readonly` and use it.',
    );
  }
}

export interface ReadOnlyDatabase {
  /** Throws `OverPrivilegedError` for a login that can write, and a connection error if PostgreSQL is away. */
  verify(): Promise<void>;
  /** One snapshot for all queries of `work`, in a transaction that cannot write. */
  read<T>(work: (snapshot: Db) => Promise<T>): Promise<T>;
  destroy(): Promise<void>;
}

/**
 * Three layers, each independent of the client: the grants of the login, the check of those grants before the first
 * query, and READ ONLY transactions with a statement timeout that the server sets itself.
 */
export function createReadOnlyDatabase(config: McpConfig): ReadOnlyDatabase {
  const timeout = config.MCP_STATEMENT_TIMEOUT_MS;
  // Two connections: the tools run one at a time, and a diagnostic client must not use up the connections of the app.
  const db = createDb(config.MCP_DATABASE_URL, { lock_timeout: timeout, statement_timeout: timeout }, 2);
  let verified = false;

  const verify = async () => {
    if (verified) return;
    const access = await findWriteAccess(db);
    if (access.length > 0) throw new OverPrivilegedError(access);
    verified = true;
  };
  return {
    verify,
    // Verified again after a start without PostgreSQL, so no query runs with an unchecked login.
    read: async (work) => {
      await verify();
      return db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(work);
    },
    destroy: () => db.destroy(),
  };
}
