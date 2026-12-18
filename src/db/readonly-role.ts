import { sql } from 'kysely';
import { APPLICATION_TABLES, type Db } from './database.ts';

export interface ReadOnlyLogin {
  role: string;
  password: string;
  statementTimeoutMs: number;
}

/**
 * Creates or updates a login that can only read the application tables. Idempotent, and one transaction: a failure
 * leaves the role as it was. Needs a superuser, or a login that may alter the role and owns the tables.
 *
 * What belongs to the login is taken away and granted again: attributes, memberships in other roles and privileges.
 * What makes it a writer without belonging to it is not touched, because other logins may depend on it: a privilege
 * of PUBLIC, the ownership of an object, a SECURITY DEFINER function. Then the command fails and names the reason.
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

    // A membership is a way to write even without INHERIT: `SET ROLE` uses it. A dedicated login needs none, so every
    // one is revoked, whoever granted it, together with what the login passed on.
    const memberships = await sql<{ granted: string; grantor: string }>`
      SELECT granted.rolname AS granted, grantor.rolname AS grantor
      FROM pg_auth_members m
      JOIN pg_roles member ON member.oid = m.member
      JOIN pg_roles granted ON granted.oid = m.roleid
      JOIN pg_roles grantor ON grantor.oid = m.grantor
      WHERE member.rolname = ${role}
    `.execute(trx);
    for (const { granted, grantor } of memberships.rows) {
      await run('REVOKE %I FROM %I GRANTED BY %I CASCADE', granted, role, grantor);
    }

    // PostgreSQL gives everyone TEMPORARY on a database. CREATE on the schema is not given since version 15; revoking
    // it keeps that true for a database that was upgraded from an older one.
    await run('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', database);
    await run('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', schema);

    // Start from nothing, so that a wider grant from an earlier run or by hand does not survive. Revoking a table
    // privilege also revokes it from the columns.
    await run('REVOKE ALL ON DATABASE %I FROM %I', database, role);
    await run('REVOKE ALL ON SCHEMA %I FROM %I', schema, role);
    for (const objects of ['TABLES', 'SEQUENCES', 'ROUTINES']) {
      await run(`REVOKE ALL ON ALL ${objects} IN SCHEMA %I FROM %I`, schema, role);
    }
    await run('GRANT CONNECT ON DATABASE %I TO %I', database, role);
    await run('GRANT USAGE ON SCHEMA %I TO %I', schema, role);
    // An explicit list and no default privileges: a new table is not readable until it is added here.
    for (const table of APPLICATION_TABLES) await run('GRANT SELECT ON %I.%I TO %I', schema, table, role);

    await run('ALTER ROLE %I SET default_transaction_read_only = on', role);
    await run('ALTER ROLE %I SET statement_timeout = %L', role, `${login.statementTimeoutMs}`);

    // The same check as the server runs at its start. It rolls everything back, so no half-made login is left.
    const remaining = await findWriteAccess(trx, role);
    if (remaining.length > 0) {
      throw new Error(
        `The login "${role}" would still not be read-only: ${remaining.join('; ')}. ` +
          'This does not come from a privilege or a membership of the login itself, so it was not changed. ' +
          'Remove it and run the command again.',
      );
    }
  });
}

interface WriteAccess {
  attributes: string[];
  memberships: string[];
  owned: string[];
  database: string[];
  schemas: string[];
  tables: string[];
  sequences: string[];
  functions: string[];
}

/**
 * Every way in which a login could change this database, as far as the catalogs of PostgreSQL show it. Empty for a
 * login made by `grantReadOnly`. Without `role`, the login of the connection.
 *
 * A membership in any role counts whatever its options are: `has_table_privilege` only sees what is inherited, and
 * `SET ROLE` reaches the rest. That covers the predefined roles such as `pg_write_all_data`. Objects of every schema
 * count, with privileges of PUBLIC and of single columns. Owning an object counts by itself, because an owner can
 * grant itself what was revoked.
 *
 * Not visible here: other databases of the cluster, and functions of PostgreSQL itself that everyone may call, such
 * as `lo_creat`.
 */
export async function findWriteAccess(db: Db, role?: string): Promise<string[]> {
  const { rows } = await sql<WriteAccess>`
    WITH login AS (
      SELECT oid, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
      FROM pg_roles
      WHERE rolname = COALESCE(${role ?? null}, current_user)
    ),
    relations AS (
      SELECT c.oid, c.relkind, format('%s.%s', n.nspname, c.relname) AS name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
    )
    SELECT
      ARRAY(
        SELECT attribute
        FROM (VALUES
          ('SUPERUSER', login.rolsuper),
          ('CREATEROLE', login.rolcreaterole),
          ('CREATEDB', login.rolcreatedb),
          ('REPLICATION', login.rolreplication),
          ('BYPASSRLS', login.rolbypassrls)
        ) AS held (attribute, yes)
        WHERE yes
      ) AS attributes,
      ARRAY(
        SELECT DISTINCT granted.rolname::text
        FROM pg_auth_members m
        JOIN pg_roles granted ON granted.oid = m.roleid
        WHERE m.member = login.oid
        ORDER BY 1
      ) AS memberships,
      -- An owner can grant itself everything again, whatever has_table_privilege says now.
      ARRAY(
        SELECT 'the database' WHERE (SELECT datdba FROM pg_database WHERE datname = current_database()) = login.oid
        UNION ALL
        SELECT format('the schema %s', n.nspname) FROM pg_namespace n WHERE n.nspowner = login.oid
        UNION ALL
        SELECT format('the relation %s.%s', n.nspname, c.relname)
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relowner = login.oid AND n.nspname !~ '^pg_'
        UNION ALL
        SELECT format('the function %s.%s', n.nspname, p.proname)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.proowner = login.oid
        ORDER BY 1
      ) AS owned,
      ARRAY(
        SELECT privilege
        FROM (VALUES ('CREATE', 'schemas'), ('TEMPORARY', 'temporary tables')) AS p (privilege, objects)
        WHERE has_database_privilege(login.oid, current_database(), privilege)
      ) AS database,
      ARRAY(
        SELECT n.nspname::text
        FROM pg_namespace n
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND has_schema_privilege(login.oid, n.oid, 'CREATE')
        ORDER BY 1
      ) AS schemas,
      ARRAY(
        SELECT name
        FROM relations
        -- CASE, because PostgreSQL may call a privilege function before it has checked the kind of the relation.
        WHERE CASE WHEN relkind IN ('r', 'p', 'v', 'm', 'f') THEN
                has_table_privilege(login.oid, oid, 'DELETE, TRUNCATE, REFERENCES, TRIGGER')
                OR has_any_column_privilege(login.oid, oid, 'INSERT, UPDATE, REFERENCES')
              END
        ORDER BY 1
      ) AS tables,
      ARRAY(
        SELECT name
        FROM relations
        WHERE CASE WHEN relkind = 'S' THEN has_sequence_privilege(login.oid, oid, 'USAGE, UPDATE') END
        ORDER BY 1
      ) AS sequences,
      ARRAY(
        SELECT format('%s.%s', n.nspname, p.proname)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND p.prosecdef AND has_function_privilege(login.oid, p.oid, 'EXECUTE')
        ORDER BY 1
      ) AS functions
    FROM login
  `.execute(db);
  const [access] = rows;
  if (!access) throw new Error('PostgreSQL did not describe the login');
  // A superuser passes every other check too, and the list would name every object.
  if (access.attributes.includes('SUPERUSER')) return ['it is a superuser'];
  return [
    ...access.attributes.map((attribute) => `it has the attribute ${attribute}`),
    ...access.memberships.map((granted) => `it is a member of the role ${granted}`),
    ...access.owned.map((object) => `it owns ${object}`),
    ...access.database.map((privilege) =>
      privilege === 'CREATE'
        ? 'it can create schemas in the database'
        : 'it can create temporary tables in the database',
    ),
    ...access.schemas.map((schema) => `it can create objects in the schema ${schema}`),
    ...access.tables.map((table) => `it can write ${table}`),
    ...access.sequences.map((sequence) => `it can change the sequence ${sequence}`),
    ...access.functions.map((name) => `it can run ${name} with the rights of its owner`),
  ];
}
