import { ConsoleLogger, type Application, type Logger } from '@marmeon/core';
import { Connections, Migrator, sql, type ConnectionOptions } from '@marmeon/database';
import { describe } from 'vitest';

/** Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`pnpm test:pgsql`), like the database package's own tests. */
export const PGSQL_URL = process.env.MARMEON_TEST_PGSQL_URL;
export const drivers = PGSQL_URL ? (['sqlite', 'pgsql'] as const) : (['sqlite'] as const);

/**
 * MySQL runs when the variable of `pnpm test:mysql` is set. Spelled in parts: a file that only imports this module is not a MySQL test, and the
 * test files that use `driversWithMysql` or `withMysql` name the variable themselves, which is what selects them for the MySQL project.
 */
export const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];
/** The drivers of a suite that also runs on MySQL. */
export const driversWithMysql = MYSQL_URL ? ([...drivers, 'mysql'] as const) : drivers;
/** `describe` for the cases that need the MySQL server: skipped when none is configured. */
export const withMysql = (name: string, body: () => void): void => void describe.runIf(MYSQL_URL !== undefined)(name, body);

export type AuthDriver = 'sqlite' | 'pgsql' | 'mysql';

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });

/** Connections on a fresh, migrated database (the auth fixture migrations, and with `withOffice` the `office_*` set of the same tables, named by prefix); `close()` drops it. */
export async function migratedConnections(driver: AuthDriver, migrations = new URL('./migrations/', import.meta.url), now?: () => number, withOffice = false): Promise<{ connections: Connections; close: () => Promise<void> }> {
  let options: ConnectionOptions = { driver: 'sqlite', database: ':memory:' };
  let drop = async () => {};
  if (driver === 'pgsql') {
    const name = `marmeon_auth_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const admin = new Connections({ connections: { default: { driver: 'pgsql', url: PGSQL_URL! } }, root: '/', logger: silent });
    await sql`create database ${sql.id(name)}`.execute(admin.get());
    const url = new URL(PGSQL_URL!);
    url.pathname = `/${name}`;
    options = { driver: 'pgsql', url: url.href, poolMax: 3 };
    drop = async () => {
      await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
      await admin.destroy();
    };
  }
  if (driver === 'mysql') {
    const fresh = await freshMysqlDatabase();
    options = { driver: 'mysql', url: fresh.url, poolMax: 4 };
    drop = fresh.drop;
  }
  const connections = new Connections({ connections: { default: options }, root: '/', logger: silent, ...(now ? { now } : {}) });
  // One run for both: the secret columns of the tables are known from the migrations of the run that made them.
  const modules = [{ name: 'auth', migrations }, ...(withOffice ? [{ name: 'office', migrations: new URL('./office-migrations/', import.meta.url) }] : [])];
  await new Migrator({ modules, root: '/' } as unknown as Application, connections).migrate();
  return {
    connections,
    close: async () => {
      await connections.destroy();
      await drop();
    },
  };
}

/** A fresh, empty Postgres database (`pnpm test:pgsql`): its URL, and `drop()` removes it. */
export async function freshPgsqlDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `marmeon_auth_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Connections({ connections: { default: { driver: 'pgsql', url: PGSQL_URL! } }, root: '/', logger: silent });
  await sql`create database ${sql.id(name)}`.execute(admin.get());
  const url = new URL(PGSQL_URL!);
  url.pathname = `/${name}`;
  return {
    url: url.href,
    drop: async () => {
      await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
      await admin.destroy();
    },
  };
}

/** A fresh, empty MySQL database in the collation of every session (`pnpm test:mysql`): its URL, and `drop()` removes it. The prefix is the one the run's cleanup drops after an interrupted run. */
export async function freshMysqlDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `marmeon_auth_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Connections({ connections: { default: { driver: 'mysql', url: MYSQL_URL!, poolMax: 1, managed: false } }, root: '/', logger: silent });
  try {
    await sql`create database ${sql.id(name)} default character set utf8mb4 collate utf8mb4_0900_bin`.execute(admin.get());
  } catch (error) {
    await admin.destroy();
    throw error;
  }
  const url = new URL(MYSQL_URL!);
  url.pathname = `/${name}`;
  return {
    url: url.href,
    drop: async () => {
      await sql`drop database ${sql.id(name)}`.execute(admin.get());
      await admin.destroy();
    },
  };
}
