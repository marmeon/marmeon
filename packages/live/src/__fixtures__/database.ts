import { join } from 'node:path';
import type { Logger } from '@marmeon/core';
import { Connections, Migrator, sql, type ConnectionOptions, type Migration } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { LIVE_HINTS_MIGRATION } from '../commands/make-live-table.ts';
import { DatabaseLiveBackend, type DatabaseLiveOptions } from '../database.ts';
import { Redactor } from '@marmeon/core';

/** Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`pnpm test:pgsql`). */
export const PGSQL_URL = process.env.MARMEON_TEST_PGSQL_URL;
/** MySQL runs when the variable of `pnpm test:mysql` is set. Spelled in parts: a file that only imports this module is not a MySQL test — the suites with MySQL cases name the variable themselves. */
export const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];

export const silent: Logger = {
  debug() {},
  info() {},
  warn() {},
  error: (message, context) => console.error(message, context),
  child: () => silent,
};

export { LIVE_HINTS_MIGRATION };

export function databaseConnections(options: ConnectionOptions): Connections {
  return new Connections({ connections: { default: { ...options, managed: false } }, root: '/', logger: silent });
}

/** Runs the live_hints migration on a connection. */
export async function migrate(connections: Connections, name = 'default'): Promise<void> {
  const migration = ((await import(LIVE_HINTS_MIGRATION.href)) as { default: Migration }).default;

  await runMigration(connections, migration, { connection: name });
}

/** Where the table lives: a SQLite file in `directory`, or a database of its own on the Postgres server. */
export type LiveTarget = { driver: 'sqlite'; file: string } | { driver: 'pgsql'; url: string } | { driver: 'mysql'; url: string };

export function connectionsAt(target: LiveTarget): Connections {
  if (target.driver === 'sqlite') return databaseConnections({ driver: 'sqlite', database: target.file });

  return databaseConnections({ driver: target.driver, url: target.url, poolMax: 4 });
}

export function sqliteTarget(directory: string): LiveTarget {
  return { driver: 'sqlite', file: join(directory, 'live.sqlite') };
}

/** A fresh Postgres database with the table; `drop` removes it. */
export async function freshPostgres(): Promise<{ target: LiveTarget; drop: () => Promise<void> }> {
  const name = `marmeon_live_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = databaseConnections({ driver: 'pgsql', url: PGSQL_URL! });

  await sql`create database ${sql.id(name)}`.execute(admin.get());
  const url = new URL(PGSQL_URL!);

  url.pathname = `/${name}`;
  const target: LiveTarget = { driver: 'pgsql', url: url.href };
  const connections = connectionsAt(target);

  await migrate(connections);
  await connections.destroy();

  return {
    target,
    drop: async () => {
      await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
      await admin.destroy();
    },
  };
}

/**
 * A fresh MySQL database whose `live_hints` table the stub migration creates, run through the `Migrator` like an app does (MySQL commits at a schema change,
 * so `runMigration`'s transaction cannot hold it); `drop` removes it. The migrator's own tables go unless `record` is set: the backend opens the database unmanaged.
 */
export async function freshMysql({ record = false }: { record?: boolean } = {}): Promise<{
  target: LiveTarget;
  drop: () => Promise<void>;
}> {
  // `marmeon_test_<tag>_`: the prefix the test run's cleanup drops after an interrupted run.
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_live_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = databaseConnections({ driver: 'mysql', url: MYSQL_URL!, poolMax: 1 });

  try {
    await sql`create database ${sql.id(name)} default character set utf8mb4 collate utf8mb4_0900_bin`.execute(admin.get());
  } catch (error) {
    await admin.destroy();
    throw error;
  }

  const drop = async () => {
    await sql`drop database ${sql.id(name)}`.execute(admin.get());
    await admin.destroy();
  };
  const url = new URL(MYSQL_URL!);

  url.pathname = `/${name}`;
  const target: LiveTarget = { driver: 'mysql', url: url.href };

  try {
    await stubTables(url.href, 'migrate', record);
  } catch (error) {
    await drop();
    throw error;
  }

  return { target, drop };
}

/** Makes the stub tables on the database at `url` through the `Migrator` (`fresh` is `migrate:fresh`: every table dropped, the migrations run again). */
export async function stubTables(url: string, action: 'migrate' | 'fresh', record = false): Promise<void> {
  const connections = managedMysql(url);

  try {
    const migrations = await migrator(connections);

    await (action === 'fresh' ? migrations.fresh() : migrations.migrate());
    if (!record) {
      for (const { table_name } of (
        await sql<{
          table_name: string;
        }>`select table_name as table_name from information_schema.tables where table_schema = database() and table_name <> 'live_hints'`.execute(
          connections.get<any>(),
        )
      ).rows) {
        await sql`drop table ${sql.id(table_name)}`.execute(connections.get<any>());
      }
    }
  } finally {
    await connections.destroy();
  }
}

/** A managed MySQL connection (it keeps the record of migrations the `Migrator` needs). */
export function managedMysql(url: string): Connections {
  return new Connections({ connections: { default: { driver: 'mysql', url, poolMax: 2 } }, root: '/', logger: silent });
}

/** The `Migrator` of an app whose only module is this package's stub migrations. */
export async function migrator(connections: Connections): Promise<Migrator> {
  // Imported here: the temp-dir helper needs Vitest.
  const { workspaceTempDir } = await import('../../../../scripts/test/temp-dir.js');
  const app = {
    modules: [{ name: 'stubs', migrations: new URL('../../stubs/migrations/', import.meta.url) }],
    root: workspaceTempDir('marmeon-live-mysql-app-'),
    container: { has: () => false, make: () => ({ driver: 'database', connection: 'default' }) },
  };

  return new Migrator(app as never, connections);
}

/** A backend on the infrastructure connection of `connections`, like the provider builds it. */
export function openBackend(
  connections: Connections,
  driver: 'sqlite' | 'pgsql' | 'mysql',
  options: Partial<DatabaseLiveOptions> = {},
): DatabaseLiveBackend {
  return new DatabaseLiveBackend(async () => ({ db: connections.infrastructure('default'), driver }), {
    pollMs: 500,
    logger: silent,
    redactor: new Redactor(),
    ...options,
  });
}

/** Inserts rows in one statement, with the ids the table gives. */
export async function insertRows(
  connections: Connections,
  hints: { channel: string | null; message: string; createdAt: number }[],
): Promise<void> {
  await sql`insert into live_hints (channel, message, created_at) values ${sql.join(hints.map((hint) => sql`(${hint.channel}, ${hint.message}, ${hint.createdAt})`))}`.execute(
    connections.get(),
  );
}

/** Every row of the table, oldest first. */
export async function rows(connections: Connections): Promise<{ id: number; channel: string | null; message: string }[]> {
  const result = await sql<{
    id: number | string;
    channel: string | null;
    message: string;
  }>`select id, channel, message from live_hints order by id`.execute(connections.get());

  return result.rows.map((row) => ({ ...row, id: Number(row.id) }));
}

/** A logger that keeps what it is told. */
export function recorder(): { logger: Logger; logs: { level: string; message: string }[] } {
  const logs: { level: string; message: string }[] = [];
  const logger: Logger = {
    debug() {},
    info: (message) => void logs.push({ level: 'info', message }),
    warn: (message) => void logs.push({ level: 'warn', message }),
    error: (message) => void logs.push({ level: 'error', message }),
    child: () => logger,
  };

  return { logger, logs };
}

/**
 * A schema with operators that are never true, for the pairs of types the catalog queries compare, and a domain that stands in for the cast `regclass`.
 * A search_path that names it before pg_catalog (`public, <schema>, pg_catalog`) breaks every catalog query that leaves operators and casts to the path.
 */
export async function plantCatalogOperators(connections: Connections, schema: string): Promise<void> {
  const db = connections.get();

  await sql.raw(`create schema "${schema}"`).execute(db);
  for (const [left, right] of [
    ['oid', 'oid'],
    ['name', 'name'],
    ['name', 'text'],
    ['text', 'text'],
    ['int2', 'int2'],
    ['"char"', '"char"'],
  ]) {
    const name = `never_${left}_${right}`.replaceAll('"', '');

    await sql
      .raw(`create function "${schema}"."${name}"(${left}, ${right}) returns boolean language sql as 'select false'`)
      .execute(db);
    await sql
      .raw(`create operator "${schema}".= (leftarg = ${left}, rightarg = ${right}, function = "${schema}"."${name}")`)
      .execute(db);
  }

  await sql.raw(`create domain "${schema}".regclass as pg_catalog.text`).execute(db);
  await sql.raw(`create domain "${schema}".text as pg_catalog.text`).execute(db);
  await sql.raw(`create domain "${schema}".name as pg_catalog.text`).execute(db);
  // Pairs of different types that pg_catalog has no operator for: a schema named after it wins for them.
  await sql
    .raw(`create function "${schema}".never_oid_regclass(oid, regclass) returns boolean language sql as 'select false'`)
    .execute(db);
  await sql
    .raw(`create operator "${schema}".= (leftarg = oid, rightarg = regclass, function = "${schema}".never_oid_regclass)`)
    .execute(db);
  await sql.raw(`create function "${schema}".never_and(int2, int4) returns int4 language sql as 'select 0'`).execute(db);
  await sql.raw(`create operator "${schema}".& (leftarg = int2, rightarg = int4, function = "${schema}".never_and)`).execute(db);
}
