import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Clock, Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, Migrator, sql, type ConnectionOptions, type Migration } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { RedisConnections } from '@marmeon/redis';
import { SESSIONS_MIGRATION } from '../commands/make-session-table.ts';
import type { SessionStore } from '../store.ts';
import { DatabaseSessionStore } from '../stores/database.ts';
import { FileSessionStore } from '../stores/file.ts';
import { MemorySessionStore } from '../stores/memory.ts';
import { RedisSessionStore } from '../stores/redis.ts';

/** Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`pnpm test:pgsql`), Redis when `MARMEON_TEST_REDIS_URL` is (`pnpm test:redis`). */
export const PGSQL_URL = process.env.MARMEON_TEST_PGSQL_URL;
export const REDIS_URL = process.env.MARMEON_TEST_REDIS_URL;
/** MySQL runs when the variable of `pnpm test:mysql` is set. Spelled in parts: a file that only imports this module is not a MySQL test — the suites that use `storeKinds` name the variable themselves. */
export const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];

export const silent: Logger = {
  debug() {},
  info() {},
  warn() {},
  error: (message, context) => console.error(message, context),
  child: () => silent,
};

/** The lifetime every store under test is opened with (the database store keeps it; the others get it per write). */
export const LIFETIME = 60;

/** Where a store keeps its sessions — enough for another process to open the same store. */
export type StoreTarget =
  | { kind: 'memory' }
  | { kind: 'file'; directory: string }
  | { kind: 'sqlite'; file: string }
  | { kind: 'pgsql'; url: string }
  | { kind: 'mysql'; url: string }
  | { kind: 'redis'; url: string; prefix: string };

export type StoreKind = StoreTarget['kind'];

/** Every store the suite runs against here: memory, file and SQLite always; Postgres, MySQL and Redis when their URL is set. */
export const storeKinds: readonly StoreKind[] = [
  'memory',
  'file',
  'sqlite',
  ...(PGSQL_URL ? (['pgsql'] as const) : []),
  ...(MYSQL_URL ? (['mysql'] as const) : []),
  ...(REDIS_URL ? (['redis'] as const) : []),
];

/** A store under test: `pass(ms)` lets time go by for it (the test clock; Redis keeps its own time — real waiting). */
export interface StoreUnderTest {
  readonly store: SessionStore;
  readonly clock: TestClock;
  readonly target: StoreTarget;
  /** How many rows the `sessions` table holds (database stores only). */
  rows(): Promise<number>;
  pass(ms: number): Promise<void>;
  close(): Promise<void>;
}

/** Runs the sessions migration (the file `make:session-table` copies) on a connection. */
export async function migrate(connections: Connections, name = 'default'): Promise<void> {
  const migration = ((await import(SESSIONS_MIGRATION.href)) as { default: Migration }).default;

  await runMigration(connections, migration, { connection: name });
}

export function databaseConnections(options: ConnectionOptions): Connections {
  return new Connections({ connections: { default: { ...options, managed: false } }, root: '/', logger: silent });
}

export function redisConnections(url: string, prefix: string): RedisConnections {
  return new RedisConnections({ connections: { default: { url, prefix } }, logger: silent });
}

/**
 * A fresh MySQL database with the package's tables, made the way an app makes them: its stub migration runs through the `Migrator`
 * (MySQL commits at a schema change, so it cannot run inside the transaction `runMigration` opens). `close()` drops the database.
 */
export async function freshMysql({ root, record = false }: { root?: string; record?: boolean } = {}): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  // `marmeon_test_<tag>_`: the prefix the test run's cleanup drops after an interrupted run.
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_sessions_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = databaseConnections({ driver: 'mysql', url: MYSQL_URL!, poolMax: 1 });

  try {
    await sql`create database ${sql.id(name)} default character set utf8mb4 collate utf8mb4_0900_bin`.execute(admin.get());
  } catch (error) {
    await admin.destroy();
    throw error;
  }

  const url = new URL(MYSQL_URL!);

  url.pathname = `/${name}`;
  const close = async () => {
    await sql`drop database ${sql.id(name)}`.execute(admin.get());
    await admin.destroy();
  };
  const connections = mysqlConnections(url.href);

  try {
    await (await migrator(connections, root)).migrate();
    // The stores open the database unmanaged, as the other targets do: the migrator's own tables go (unless the test migrates again).
    if (!record)
      for (const { table_name } of (
        await sql<{
          table_name: string;
        }>`select table_name as table_name from information_schema.tables where table_schema = database() and table_name not in ('cache', 'cache_locks', 'sessions')`.execute(
          connections.get<any>(),
        )
      ).rows) {
        await sql`drop table ${sql.id(table_name)}`.execute(connections.get<any>());
      }

    await connections.destroy();
  } catch (error) {
    await connections.destroy().catch(() => {});
    await close();
    throw error;
  }

  return { url: url.href, close };
}

/** A managed MySQL connection (it keeps the record of migrations the `Migrator` needs). */
export function mysqlConnections(url: string): Connections {
  return new Connections({ connections: { default: { driver: 'mysql', url, poolMax: 2 } }, root: '/', logger: silent });
}

/** The `Migrator` of an app whose only module is this package's stub migrations. */
export async function migrator(connections: Connections, root?: string): Promise<Migrator> {
  // Imported here: the processes the suites spawn load this module without Vitest, which the temp-dir helper needs.
  const { workspaceTempDir } = await import('../../../../scripts/test/temp-dir.js');
  const app = {
    modules: [{ name: 'stubs', migrations: new URL('../../stubs/migrations/', import.meta.url) }],
    root: root ?? workspaceTempDir('marmeon-sessions-mysql-app-'),
    container: { has: () => false, make: () => ({ driver: 'database', connection: 'default' }) },
  };

  return new Migrator(app as never, connections);
}

/** A fresh, empty target for `kind` (a new directory, database file, Postgres database or Redis prefix). */
export async function freshTarget(kind: StoreKind): Promise<{ target: StoreTarget; drop: () => Promise<void> }> {
  switch (kind) {
    case 'memory':
      return { target: { kind }, drop: async () => {} };
    case 'file': {
      const directory = mkdtempSync(join(tmpdir(), 'marmeon-sessions-'));

      return { target: { kind, directory }, drop: async () => rmSync(directory, { recursive: true, force: true }) };
    }

    case 'sqlite': {
      const directory = mkdtempSync(join(tmpdir(), 'marmeon-sessions-db-'));
      const file = join(directory, 'sessions.sqlite');
      const connections = databaseConnections({ driver: 'sqlite', database: file });

      await migrate(connections);
      await connections.destroy();

      return { target: { kind, file }, drop: async () => rmSync(directory, { recursive: true, force: true }) };
    }

    case 'pgsql': {
      const name = `marmeon_sessions_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const admin = databaseConnections({ driver: 'pgsql', url: PGSQL_URL! });

      await sql`create database ${sql.id(name)}`.execute(admin.get());
      const url = new URL(PGSQL_URL!);

      url.pathname = `/${name}`;
      const connections = databaseConnections({ driver: 'pgsql', url: url.href, poolMax: 2 });

      await migrate(connections);
      await connections.destroy();

      return {
        target: { kind, url: url.href },
        drop: async () => {
          await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
          await admin.destroy();
        },
      };
    }

    case 'mysql': {
      const { url, close } = await freshMysql();

      return { target: { kind, url }, drop: close };
    }

    case 'redis': {
      const prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`;

      return {
        target: { kind, url: REDIS_URL!, prefix },
        drop: async () => {
          const redis = redisConnections(REDIS_URL!, prefix);
          const keys = await redis.get().command<string[]>(['KEYS', `${prefix}*`]);

          if (keys.length > 0) await redis.get().command(['DEL', ...keys]);
          await redis.close();
        },
      };
    }
  }
}

/** Opens the store at `target`. */
export function openStore(
  target: StoreTarget,
  clock: Clock,
): { store: SessionStore; rows: () => Promise<number>; close: () => Promise<void> } {
  const none = async () => 0;

  switch (target.kind) {
    case 'memory':
      return { store: new MemorySessionStore(clock), rows: none, close: async () => {} };
    case 'file':
      return { store: new FileSessionStore(target.directory, clock), rows: none, close: async () => {} };
    case 'sqlite':
    case 'pgsql':
    case 'mysql': {
      const connections = databaseConnections(
        target.kind === 'sqlite'
          ? { driver: 'sqlite', database: target.file }
          : { driver: target.kind, url: target.url, poolMax: 10 },
      );
      const db = connections.get();

      return {
        store: new DatabaseSessionStore({ db, driver: target.kind }, LIFETIME, clock),
        rows: async () =>
          Number((await sql<{ count: number | string }>`select count(*) as count from sessions`.execute(db)).rows[0]!.count),
        close: () => connections.destroy(),
      };
    }

    case 'redis': {
      const connections = redisConnections(target.url, target.prefix);

      return { store: new RedisSessionStore(connections.get()), rows: none, close: () => connections.close() };
    }
  }
}

/** A fresh store of `kind` with a test clock, for one test. */
export async function storeUnderTest(kind: StoreKind): Promise<StoreUnderTest> {
  const { target, drop } = await freshTarget(kind);
  const clock = new TestClock();
  const { store, rows, close } = openStore(target, clock);

  return {
    store,
    clock,
    target,
    rows,
    pass: async (ms) => {
      if (kind === 'redis') await sleep(ms);
      else clock.travel({ milliseconds: ms });
    },
    close: async () => {
      await close();
      await drop();
    },
  };
}
