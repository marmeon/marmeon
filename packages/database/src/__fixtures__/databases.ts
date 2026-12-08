import { ConsoleLogger, type Application, type Logger, type ModuleDefinition } from '@marmeon/core';
import { Kysely, sql } from 'kysely';
import { Connections } from '../connections.ts';
import type { ConnectionOptions } from '../config.ts';
import { createMigrationsTable } from '../migration-state.ts';
import { migratorConnection } from '../migrator-connection.ts';
import { createMysqlDialect } from '../mysql.ts';
import { Migrator } from '../migrations/migrator.ts';
import { TypeGenerator } from '../types-gen/generator.ts';

/** Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`docker compose up -d`, then `pnpm test:pgsql`). */
export const PGSQL_URL = process.env.MARMEON_TEST_PGSQL_URL;
/**
 * MySQL runs when the variable of `pnpm test:mysql` is set. Spelled in parts: a file that only imports this module is not a MySQL test. The
 * test files that use `drivers` name the variable themselves, which is what selects them for the MySQL project.
 */
export const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];
/** The drivers a suite runs on: SQLite, and the servers whose variable is set. */
export const drivers: readonly ('sqlite' | 'pgsql' | 'mysql')[] = [
  'sqlite',
  ...(PGSQL_URL ? (['pgsql'] as const) : []),
  ...(MYSQL_URL ? (['mysql'] as const) : []),
];
export type TestDriver = (typeof drivers)[number];
/** {@link drivers} without MySQL: for a suite whose statements are written in SQLite's and Postgres's SQL. MySQL has its own suites (`mysql-*.test.ts`) and cases. */
export const otherDrivers = drivers.filter((driver): driver is 'sqlite' | 'pgsql' => driver !== 'mysql');

export const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });

/** An encoding other than the server's UTF8 for a Postgres test database. */
export type PgsqlEncoding = 'LATIN1' | 'EUC_JP';

/** A fresh database per suite: SQLite in memory, or a new Postgres or MySQL database dropped by `drop()`. */
export async function freshDatabase(
  driver: 'sqlite' | 'pgsql' | 'mysql',
  { managed = true, encoding }: { managed?: boolean; encoding?: PgsqlEncoding } = {},
): Promise<{ options: ConnectionOptions; drop: () => Promise<void> }> {
  // `managed: false` for a test that builds its tables itself instead of migrating them: no record of migrations, and none is asked for.
  const unmanaged = managed ? {} : { managed: false };

  if (encoding && driver !== 'pgsql') throw new Error(`freshDatabase: encoding is for pgsql only, not ${driver}.`);
  if (driver === 'sqlite') return { options: { driver: 'sqlite', database: ':memory:', ...unmanaged }, drop: async () => {} };
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;

  if (driver === 'mysql') return freshMysqlDatabase(name, unmanaged);
  const admin = new Connections({ connections: { default: { driver: 'pgsql', url: PGSQL_URL! } }, root: '/', logger: silent });

  // Another encoding needs `template0` and a collation that does not depend on one.
  if (encoding)
    await sql`create database ${sql.id(name)} encoding ${sql.lit(encoding)} lc_collate 'C' lc_ctype 'C' template template0`.execute(
      admin.get(),
    );
  else await sql`create database ${sql.id(name)}`.execute(admin.get());
  const url = new URL(PGSQL_URL!);

  url.pathname = `/${name}`;

  return {
    options: { driver: 'pgsql', url: url.href, poolMax: 3, ...unmanaged },
    drop: async () => {
      await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
      await admin.destroy();
    },
  };
}

/** The database `name` on the MySQL server, created in the collation of every session. The administration goes through the dialect, not a `Connections`: no record of migrations is asked for. */
async function freshMysqlDatabase(
  name: string,
  unmanaged: { managed?: boolean },
): Promise<{ options: ConnectionOptions; drop: () => Promise<void> }> {
  const admin = new Kysely<any>({ dialect: createMysqlDialect({ url: MYSQL_URL!, poolMax: 1 }) });

  await sql`create database ${sql.id(name)} default character set utf8mb4 collate utf8mb4_0900_bin`.execute(admin);
  const url = new URL(MYSQL_URL!);

  url.pathname = `/${name}`;

  return {
    options: { driver: 'mysql', url: url.href, poolMax: 3, ...unmanaged },
    drop: async () => {
      await sql`drop database ${sql.id(name)}`.execute(admin);
      await admin.destroy();
    },
  };
}

/** The three tables Marmeon 0.3 kept beside `migrations`, as 0.3 created them — empty, on `db`. Nothing of this release reads or writes them. */
export async function createLegacyTables(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('table_owners')
    .addColumn('table_name', 'varchar(255)', (c) => c.primaryKey())
    .addColumn('module', 'varchar(255)', (c) => c.notNull())
    .execute();
  await db.schema
    .createTable('secret_columns')
    .addColumn('table_name', 'varchar(255)', (c) => c.notNull())
    .addColumn('column_name', 'varchar(255)', (c) => c.notNull())
    .addPrimaryKeyConstraint('secret_columns_pkey', ['table_name', 'column_name'])
    .execute();
  await db.schema
    .createTable('schema_markers')
    .addColumn('table_name', 'varchar(255)', (c) => c.notNull())
    .addColumn('column_name', 'varchar(255)', (c) => c.notNull().defaultTo(''))
    .addColumn('marker', 'varchar(32)', (c) => c.notNull())
    .addColumn('value', 'varchar(255)')
    .addPrimaryKeyConstraint('schema_markers_pkey', ['table_name', 'column_name', 'marker'])
    .execute();
}

/** A `Connections` on a fresh database; `close()` destroys it and drops the database. */
export async function freshConnections(
  driver: 'sqlite' | 'pgsql' | 'mysql',
  options: { managed?: boolean; record?: boolean; now?: () => number; encoding?: PgsqlEncoding } = {},
): Promise<{ connections: Connections; close: () => Promise<void> }> {
  const fresh = await freshDatabase(driver, options);
  const connections = new Connections({
    connections: { default: fresh.options },
    root: '/',
    logger: silent,
    ...(options.now ? { now: options.now } : {}),
  });

  // The empty record of migrations a first `migrate` writes: a test that builds its tables itself runs the default path.
  if (options.managed !== false && options.record !== false)
    await createMigrationsTable(migratorConnection(connections), connections.options().driver);

  return {
    connections,
    close: async () => {
      await connections.destroy();
      await fresh.drop();
    },
  };
}

/**
 * An app that is only its modules and its root: where a process of it finds the migrations its connections take their schema from.
 * `root` is where the projection is cached (`.marmeon/schema.json`) — a temporary directory, never `/`. When the modules are the
 * repository's fixtures it comes from `workspaceTempDir()`: their migrations have to lie in the app or its workspace.
 */
export function appOf(modules: ModuleDefinition[], root: string): Application {
  return { modules, root, container: { has: () => false } } as unknown as Application;
}

/**
 * Leaves the schema metadata of `connections` not fresh, as it is for the first query of a process: queries are not compiled with it
 * but resolved on the connection that runs them. The function it returns makes it fresh again.
 */
export function unfresh(connections: Connections): () => void {
  const owner = {};
  const metadata = connections.metadata();

  metadata.during(owner, connections.projection());

  return () => metadata.after(owner);
}

/** A `TypeGenerator` for the modules of `app`: it reads migration files and the driver, so no database is opened. */
export function typeGenerator(app: Application, driver: 'sqlite' | 'pgsql' | 'mysql' = 'sqlite'): TypeGenerator {
  const connections = { options: () => ({ driver }) } as unknown as Connections;

  return new TypeGenerator(app, connections, new Migrator(app, connections));
}
