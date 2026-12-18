import { sql } from 'kysely';
import { APPLICATION_TABLES, type Db } from './database.ts';

export interface ReadOnlyLogin {
  role: string;
  password: string;
  statementTimeoutMs: number;
}

/**
 * Creates or updates a login that can only read the application tables. Idempotent, and one transaction: a failure
 * leaves the role as it was. Needs a connection that may create roles and owns the tables.
 *
 * The grants are the boundary. The role defaults at the end only help a client that forgets its own settings,
 * because a role may change its own defaults for a session.
 */
export async function grantReadOnly(admin: Db, login: ReadOnlyLogin): Promise<void> {
  await admin.transaction().execute(async (trx) => {
    // PostgreSQL quotes the names and the password itself: `format` with %I and %L.
    const run = async (template: string, ...values: string[]) => {
      const { rows } = await sql<{ statement: string }>`
        SELECT format(${template}, VARIADIC ${values}::text[]) AS statement
      `.execute(trx);
      await sql.raw(rows[0]?.statement ?? '').execute(trx);
    };
    const { rows } = await sql<{ database: string; schema: string; self: boolean; exists: boolean }>`
      SELECT current_database()::text AS database,
             current_schema()::text AS schema,
             current_user = ${login.role} AS self,
             EXISTS (SELECT FROM pg_roles WHERE rolname = ${login.role}) AS exists
    `.execute(trx);
    const [current] = rows;
    if (!current) throw new Error('PostgreSQL did not describe the connection');
    if (current.self) throw new Error('The read-only login must differ from the login that grants it');
    const { database, schema } = current;
    const { role } = login;

    const attributes = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %2$L';
    await run(`${current.exists ? 'ALTER' : 'CREATE'} ROLE %1$I WITH ${attributes}`, role, login.password);

    // PostgreSQL gives everyone TEMPORARY on a database. CREATE on the schema is not given since version 15; revoking
    // it keeps that true for a database that was upgraded from an older one.
    await run('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', database);
    await run('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', schema);

    // Start from nothing, so that a wider grant from an earlier run or by hand does not survive.
    await run('REVOKE ALL ON DATABASE %I FROM %I', database, role);
    await run('REVOKE ALL ON SCHEMA %I FROM %I', schema, role);
    await run('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', schema, role);
    await run('GRANT CONNECT ON DATABASE %I TO %I', database, role);
    await run('GRANT USAGE ON SCHEMA %I TO %I', schema, role);
    // An explicit list and no default privileges: a new table is not readable until it is added here.
    for (const table of APPLICATION_TABLES) await run('GRANT SELECT ON %I.%I TO %I', schema, table, role);

    await run('ALTER ROLE %I SET default_transaction_read_only = on', role);
    await run('ALTER ROLE %I SET statement_timeout = %L', role, `${login.statementTimeoutMs}`);
  });
}

/**
 * What the current login could change. Empty for a login made by `grantReadOnly`. Tables of every schema count, not
 * only the application tables, and membership in other roles is included.
 */
export async function findWriteAccess(db: Db): Promise<string[]> {
  const { rows } = await sql<{ superuser: boolean; writable: string[] }>`
    SELECT
      (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
      ARRAY(
        SELECT format('%I.%I', n.nspname, c.relname)
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p')
          AND n.nspname <> 'information_schema'
          AND n.nspname !~ '^pg_'
          AND has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
        ORDER BY 1
      ) AS writable
  `.execute(db);
  const [access] = rows;
  if (!access) throw new Error('PostgreSQL did not describe the login');
  return [
    ...(access.superuser ? ['it is a superuser'] : []),
    ...access.writable.map((table) => `it can write ${table}`),
  ];
}
