import { sql, type Kysely } from 'kysely';
import type { Driver } from '../schema/blueprint.ts';
import { underCatalogPath } from '../catalog-path.ts';
import { LOCK_TABLE } from './lock.ts';
import { unknownDriver } from '../supported-driver.ts';

/**
 * Empties a connection — `migrate:fresh`: its views, tables (the record of migrations and the tables 0.3 left included), and on Postgres
 * the functions, standalone types and free-standing sequences of the app's schemas. Foreign keys between the tables are no obstacle
 * (on MySQL, one from another database is). The migration lock of SQLite is a row in a table: the run that drops everything holds it,
 * so that table stays.
 */
export async function dropAllTables(db: Kysely<any>, driver: Driver): Promise<void> {
  if (driver === 'mysql') return dropMysql(db);
  // Kysely's own catalog query resolves its operators and functions through the search path too.
  const present =
    driver === 'pgsql'
      ? await underCatalogPath(db, (read) => read.introspection.getTables())
      : await db.introspection.getTables();
  const tables = present.filter((t) => t.name !== LOCK_TABLE);

  switch (driver) {
    case 'pgsql':
      await dropPostgres(
        db,
        present.map((t) => t.schema).filter((schema): schema is string => !!schema),
        tables,
      );

      return;
    case 'sqlite':
      return dropSqlite(db, tables);
    default:
      return unknownDriver(driver);
  }
}

async function dropSqlite(db: Kysely<any>, tables: { name: string; isView: boolean }[]): Promise<void> {
  await sql`pragma foreign_keys = off`.execute(db);
  try {
    // `getTables()` lists views too, and `drop table` on a view is an error.
    for (const t of tables.filter((t) => t.isView)) await db.schema.dropView(t.name).ifExists().execute();
    for (const t of tables.filter((t) => !t.isView)) await db.schema.dropTable(t.name).ifExists().execute();
  } finally {
    await sql`pragma foreign_keys = on`.execute(db);
  }
}

/**
 * Every base table of the database in ONE `drop table`, with the foreign key checks on: the server drops the listed tables together, so
 * the keys between them (a parent before its child, a table to itself, two tables to each other) are no obstacle. A key from a table of
 * another database is an obstacle: the server refuses (error 3730) and, on InnoDB, drops none of them, so the other database has to let
 * go first. Other engines drop table by table. The views go after the tables, so that a refusal leaves them standing too. Both lists come
 * from `information_schema`, not from `getTables()`, which leaves out a view whose table is gone. Inside `transaction()` the drop commits
 * the transaction on MySQL, so the transaction fails with D24 (see `docs/transactions.md#on-mysql`). `sql.id` keeps a dot in a name.
 */
async function dropMysql(db: Kysely<any>): Promise<void> {
  const found = await sql<{
    name: string;
    kind: string;
  }>`select table_name as name, table_type as kind from information_schema.tables
    where table_schema = database() and table_type in ('BASE TABLE', 'VIEW') order by table_name`.execute(db);
  // The migration lock of MySQL is a named lock on the server (`GET_LOCK`), not a row in a table, so no table is kept here.
  const named = found.rows;
  const tables = named.filter((row) => row.kind === 'BASE TABLE');

  if (tables.length > 0) await sql`drop table ${sql.join(tables.map((row) => sql.id(row.name)))}`.execute(db);
  for (const view of named.filter((row) => row.kind === 'VIEW')) await sql`drop view if exists ${sql.id(view.name)}`.execute(db);
}

const SYSTEM_SCHEMA = /^(pg_catalog|information_schema|pg_toast.*|pg_temp.*)$/;

type Row = { name: string; kind?: string };

/**
 * Only what the connection's role owns and no extension brought: a function of `pg_trgm` or an object of another role is not the app's to
 * drop, and `drop` would fail on it. Only the schemas of the app's tables and `current_schema()` are looked at.
 */
async function dropPostgres(
  db: Kysely<any>,
  tableSchemas: string[],
  tables: { name: string; schema?: string; isView: boolean; isForeign?: boolean }[],
): Promise<void> {
  // Asked under the app's path: the schema of the current path is what `pg_catalog, pg_temp` below no longer shows.
  const current = (await sql<{ schema: string | null }>`select pg_catalog.current_schema() as schema`.execute(db)).rows[0]
    ?.schema;
  const schemas = [...new Set([...tableSchemas, ...(current ? [current] : [])])].filter((schema) => !SYSTEM_SCHEMA.test(schema));
  // `sql.id` keeps a dot in a name; `sql.table` would read it as a schema separator.
  const qualified = (t: { name: string; schema?: string }) => (t.schema ? sql.id(t.schema, t.name) : sql.id(t.name));
  const owned = (classId: string, oid: string, owner: string) =>
    sql`${sql.ref(owner)} = (select oid from pg_catalog.pg_roles where rolname = current_user)
      and not exists (select 1 from pg_catalog.pg_depend d where d.classid = ${sql.lit(classId)}::pg_catalog.regclass and d.objid = ${sql.ref(oid)} and d.deptype = 'e')`;
  // A name is read and dropped in one scope, under one search path: `regprocedure` and `regclass` print a name for the path they ran under, and the statement that drops it has to read it the same way.
  const dropped = (statement: string, read: (scope: Kysely<any>) => Promise<Row[]>) =>
    underCatalogPath(db, async (scope) => {
      for (const row of await read(scope)) await sql`${sql.raw(statement)} ${sql.raw(row.name)} cascade`.execute(scope);
    });

  // Views first: a view can stand on a table, and `drop table` on a view fails.
  await underCatalogPath(db, async (scope) => {
    const views = await sql<Row>`
      select c.oid::pg_catalog.regclass::pg_catalog.text as name, c.relkind as kind from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('v', 'm') and n.nspname = any(${schemas}::pg_catalog.text[]) and ${owned('pg_catalog.pg_class', 'c.oid', 'c.relowner')}`.execute(
      scope,
    );

    for (const view of views.rows)
      await sql`${sql.raw(view.kind === 'm' ? 'drop materialized view if exists' : 'drop view if exists')} ${sql.raw(view.name)} cascade`.execute(
        scope,
      );
  });

  // `getTables()` lists foreign tables with the tables; `drop table` refuses them. These drops are not limited to the role's own
  // objects: a table of another role stops the command, which is better than a database that is not empty. The names carry their schema.
  for (const t of tables.filter((t) => !t.isView)) {
    await (
      t.isForeign ? sql`drop foreign table if exists ${qualified(t)} cascade` : sql`drop table if exists ${qualified(t)} cascade`
    ).execute(db);
  }

  // Constructors of a range or multirange type depend on it internally and go with it.
  await dropped(
    'drop routine if exists',
    async (scope) =>
      (
        await sql<Row>`
    select p.oid::pg_catalog.regprocedure::pg_catalog.text as name from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = any(${schemas}::pg_catalog.text[]) and ${owned('pg_catalog.pg_proc', 'p.oid', 'p.proowner')}
    and not exists (select 1 from pg_catalog.pg_depend d where d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass and d.objid = p.oid and d.deptype = 'i')`.execute(
          scope,
        )
      ).rows,
  );

  // Enum, domain, range and a composite no table stands behind. Array and multirange types go with their element or range.
  await dropped(
    'drop type if exists',
    async (scope) =>
      (
        await sql<Row>`
    select t.oid::pg_catalog.regtype::pg_catalog.text as name from pg_catalog.pg_type t join pg_catalog.pg_namespace n on n.oid = t.typnamespace
    where (t.typtype in ('e', 'd', 'r') or (t.typtype = 'c' and exists (select 1 from pg_catalog.pg_class c where c.oid = t.typrelid and c.relkind = 'c')))
    and n.nspname = any(${schemas}::pg_catalog.text[]) and ${owned('pg_catalog.pg_type', 't.oid', 't.typowner')}`.execute(scope)
      ).rows,
  );

  // A sequence a column owns (serial, identity) went with its table.
  await dropped(
    'drop sequence if exists',
    async (scope) =>
      (
        await sql<Row>`
    select c.oid::pg_catalog.regclass::pg_catalog.text as name from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'S' and n.nspname = any(${schemas}::pg_catalog.text[]) and ${owned('pg_catalog.pg_class', 'c.oid', 'c.relowner')}
    and not exists (select 1 from pg_catalog.pg_depend d where d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.objid = c.oid and d.deptype in ('a', 'i'))`.execute(
          scope,
        )
      ).rows,
  );
}
