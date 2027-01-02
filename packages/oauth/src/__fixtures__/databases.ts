import { ConsoleLogger, type Application, type Logger, type ModuleDefinition } from '@marmeon/core';
import { Connections, Migrator, sql } from '@marmeon/database';

/** Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`pnpm test:pgsql`), like the database package's own tests. */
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

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });

/** The stub migration of the package, run as it is: the tests cannot drift from what an app gets. */
const STUB_MIGRATIONS = new URL('../../stubs/migrations/', import.meta.url);

/** The migrator of the fixtures' `users` table, the stub migration and `extra`. One run for all, users first: the secret columns of the tables are known from the migrations of the run that made them. */
export function migratorOf(connections: Connections, extra: readonly ModuleDefinition[] = []): Migrator {
  const modules = [
    { name: 'users', migrations: new URL('./migrations/', import.meta.url) },
    { name: 'oauth', migrations: STUB_MIGRATIONS },
    ...extra,
  ];

  return new Migrator({ modules, root: '/' } as unknown as Application, connections);
}

/**
 * Connections on a fresh database with a `users` table and the stub migration of `social_accounts`, plus the migrations of `extra`; `close()` drops it. A MySQL
 * database is made in the server's default collation (`utf8mb4_0900_ai_ci`): the columns of the migration set their own.
 */
export async function migratedConnections(
  driver: 'sqlite' | 'pgsql' | 'mysql',
  extra: readonly ModuleDefinition[] = [],
): Promise<{ connections: Connections; close: () => Promise<void> }> {
  if (driver === 'sqlite') {
    const connections = new Connections({
      connections: { default: { driver: 'sqlite', database: ':memory:' } },
      root: '/',
      logger: silent,
    });

    await migratorOf(connections, extra).migrate();

    return { connections, close: () => connections.destroy() };
  }

  // `marmeon_test_<tag>_`: the prefix the test run's cleanup drops after an interrupted run.
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_oauth_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const base = driver === 'pgsql' ? PGSQL_URL! : MYSQL_URL!;
  const admin = new Connections({ connections: { default: { driver, url: base, poolMax: 1 } }, root: '/', logger: silent });
  const drop = async () => {
    try {
      await (driver === 'pgsql' ? sql`drop database ${sql.id(name)} with (force)` : sql`drop database ${sql.id(name)}`).execute(
        admin.get(),
      );
    } finally {
      await admin.destroy();
    }
  };

  try {
    await (
      driver === 'pgsql'
        ? sql`create database ${sql.id(name)}`
        : sql`create database ${sql.id(name)} default character set utf8mb4 collate utf8mb4_0900_ai_ci`
    ).execute(admin.get());
  } catch (error) {
    await admin.destroy();
    throw error;
  }

  const url = new URL(base);

  url.pathname = `/${name}`;
  const connections = new Connections({
    connections: { default: { driver, url: url.href, poolMax: 8 } },
    root: '/',
    logger: silent,
  });

  try {
    await migratorOf(connections, extra).migrate();
  } catch (error) {
    await connections.destroy().catch(() => {});
    await drop();
    throw error;
  }

  return {
    connections,
    close: async () => {
      await connections.destroy();
      await drop();
    },
  };
}
