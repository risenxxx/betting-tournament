import { sql } from 'kysely';
import { APPLICATION_TABLES, type Db } from './database.ts';

export interface ReadOnlyLogin {
  role: string;
  password: string;
  statementTimeoutMs: number;
  /**
   * Also revoke TEMPORARY on the database and CREATE on the schema from PUBLIC. That changes every login of the
   * database, so it happens only on request. Without it, such a privilege of PUBLIC makes the command fail.
   */
  hardenPublicPrivileges?: boolean;
}

/**
 * Creates or updates a login that can only read the application tables. Idempotent, and one transaction: a failure
 * leaves the role as it was. Needs a superuser, or a login that may alter the role and owns the tables.
 *
 * What belongs to the login is taken away and granted again: attributes, memberships in other roles and privileges.
 * What makes it a writer without belonging to it is not touched, because other logins may depend on it: a privilege
 * of PUBLIC, the ownership of an object, a SECURITY DEFINER function. Then the command fails and names the reason.
 * The one exception is on request, `hardenPublicPrivileges`.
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

    // Default privileges would give the login rights on objects that are created later. Entries that name it are
    // removed, for which this connection must be able to act as the role that owns them.
    const defaults = await sql<{ owner: string; schema: string | null; objects: string }>`
      SELECT DISTINCT owner.rolname AS owner, n.nspname AS schema,
             CASE d.defaclobjtype
               WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'ROUTINES'
               WHEN 'T' THEN 'TYPES' WHEN 'n' THEN 'SCHEMAS' WHEN 'L' THEN 'LARGE OBJECTS'
             END AS objects
      FROM pg_default_acl d
      JOIN pg_roles owner ON owner.oid = d.defaclrole
      LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
      CROSS JOIN LATERAL aclexplode(d.defaclacl) AS entry
      JOIN pg_roles grantee ON grantee.oid = entry.grantee
      WHERE grantee.rolname = ${role}
    `.execute(trx);
    for (const { owner, schema: inSchema, objects } of defaults.rows) {
      if (inSchema === null) {
        await run(`ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON ${objects} FROM %I`, owner, role);
      } else {
        const statement = `ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON ${objects} FROM %I`;
        await run(statement, owner, inSchema, role);
      }
    }

    // PostgreSQL gives everyone TEMPORARY on a database, and gave CREATE on the schema `public` before version 15.
    // The login would have both through PUBLIC, and other applications of the database may rely on them, so they
    // are revoked only on request.
    const { rows: everyone } = await sql<{ temporary: boolean; create: boolean }>`
      SELECT has_database_privilege('public', ${database}, 'TEMPORARY') AS temporary,
             has_schema_privilege('public', ${schema}, 'CREATE') AS create
    `.execute(trx);
    const temporary = everyone[0]?.temporary ?? true;
    const create = everyone[0]?.create ?? true;
    if (login.hardenPublicPrivileges) {
      if (temporary) await run('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', database);
      if (create) await run('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', schema);
    } else if (temporary || create) {
      const can = [
        ...(temporary ? [`create temporary tables in the database "${database}"`] : []),
        ...(create ? [`create objects in the schema "${schema}"`] : []),
      ].join(' and ');
      const privileges = [
        ...(temporary ? [`TEMPORARY ON DATABASE "${database}"`] : []),
        ...(create ? [`CREATE ON SCHEMA "${schema}"`] : []),
      ].join(' and ');
      throw new Error(
        `Everyone (PUBLIC) can ${can}, and so could the login "${role}". Nothing was changed. ` +
          `Run the command again with --harden-public-privileges to revoke ${privileges} from PUBLIC. ` +
          'That takes the privilege from every login of this database that has it only through PUBLIC, so grant it ' +
          'first to the roles that need it. Or revoke it yourself and run the command again without the flag.',
      );
    }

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
          'This does not come from a privilege, a membership or a default privilege of the login itself, so it ' +
          'was not changed. ' +
          'Remove it and run the command again.',
      );
    }
  });
}

interface WriteAccess {
  login: string;
  actingAs: string | null;
  attributes: string[];
  memberships: string[];
  owned: string[];
  database: string[];
  schemas: string[];
  tables: string[];
  sequences: string[];
  functions: string[];
  defaults: string[];
}

/**
 * Every way in which a login could change this database, as far as the catalogs of PostgreSQL show it. Empty for a
 * login made by `grantReadOnly`. Without `role`, the login of the connection: `session_user`, whatever role the
 * connection was switched to, and such a switch is itself a reason to refuse.
 *
 * A membership in any role counts whatever its options are: `has_table_privilege` only sees what is inherited, and
 * `SET ROLE` reaches the rest. That covers the predefined roles such as `pg_write_all_data`. Objects of every schema
 * count, with privileges of PUBLIC and of single columns. Owning an object of any kind counts by itself, in this
 * database or shared by the cluster: an owner can grant itself what was revoked, and can drop the object.
 *
 * Tables: every privilege but SELECT counts. REFERENCES and TRIGGER change how a table behaves for its writers, and
 * MAINTAIN refreshes a materialized view, which changes stored data. Default privileges count when they would give
 * the login, or everyone, more than reading on objects that are created later. The right to run future functions
 * counts only when it names the login: everyone has it for every new function anyway, and a function runs with the
 * rights of its caller unless it is SECURITY DEFINER, which is checked once it exists.
 *
 * This is the state at the time of the call. An administrator can add a new way to write afterwards.
 *
 * Not visible here: other databases of the cluster, and functions of PostgreSQL itself that everyone may call, such
 * as `lo_creat`.
 */
export async function findWriteAccess(db: Db, role?: string): Promise<string[]> {
  const { rows } = await sql<WriteAccess>`
    WITH login AS (
      -- The login of the session, not current_user: a "role" setting in the connection options or of the login
      -- changes current_user, and the session can go back to its login with RESET ROLE.
      SELECT oid, rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls,
             CASE WHEN ${role ?? null}::text IS NULL AND current_user <> session_user THEN current_user::text END
               AS acting_as
      FROM pg_roles
      WHERE rolname = COALESCE(${role ?? null}, session_user)
    ),
    relations AS (
      SELECT c.oid, c.relkind, format('%s.%s', n.nspname, c.relname) AS name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
    )
    SELECT
      login.rolname::text AS login,
      login.acting_as AS "actingAs",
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
      -- An owner can grant itself everything again, whatever has_table_privilege says now, and can drop the object.
      -- PostgreSQL records every owner here, for DROP OWNED: relations, functions, types, schemas, collations,
      -- operators, text search objects, publications, large objects and the rest, and databases and tablespaces
      -- under dbid 0. The row type and the array type of a relation follow the relation and have no row of their own.
      ARRAY(
        SELECT format('the %s %s', object.type, object.identity)
        FROM pg_shdepend owned
        CROSS JOIN LATERAL pg_identify_object(owned.classid, owned.objid, owned.objsubid) AS object
        WHERE owned.refclassid = 'pg_authid'::regclass AND owned.refobjid = login.oid AND owned.deptype = 'o'
          AND owned.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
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
                has_table_privilege(login.oid, oid, 'DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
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
      ) AS functions,
      ARRAY(
        SELECT format(
          'future %s of %s%s would give %s %s',
          CASE d.defaclobjtype
            WHEN 'r' THEN 'tables' WHEN 'S' THEN 'sequences' WHEN 'f' THEN 'functions'
            WHEN 'n' THEN 'schemas' WHEN 'L' THEN 'large objects' ELSE 'objects'
          END,
          owner.rolname,
          CASE WHEN d.defaclnamespace = 0 THEN '' ELSE format(' in the schema %s', d.defaclnamespace::regnamespace) END,
          CASE WHEN entry.grantee = 0 THEN 'everyone' ELSE 'it' END,
          string_agg(entry.privilege_type, ', ' ORDER BY entry.privilege_type)
        )
        FROM pg_default_acl d
        JOIN pg_roles owner ON owner.oid = d.defaclrole
        CROSS JOIN LATERAL aclexplode(d.defaclacl) AS entry
        WHERE entry.grantee IN (0, login.oid)
          AND CASE d.defaclobjtype
                WHEN 'T' THEN false
                WHEN 'f' THEN entry.grantee <> 0
                WHEN 'n' THEN entry.privilege_type <> 'USAGE'
                ELSE entry.privilege_type <> 'SELECT'
              END
        GROUP BY d.oid, d.defaclobjtype, d.defaclnamespace, owner.rolname, entry.grantee
        ORDER BY 1
      ) AS defaults
    FROM login
  `.execute(db);
  const [access] = rows;
  if (!access) throw new Error('PostgreSQL did not describe the login');
  // A superuser passes every other check too, and the list would name every object.
  if (access.attributes.includes('SUPERUSER')) return ['it is a superuser'];
  return [
    ...(access.actingAs === null
      ? []
      : [`its connection acts as the role ${access.actingAs}, and the login ${access.login} is what counts`]),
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
    ...access.defaults,
  ];
}
