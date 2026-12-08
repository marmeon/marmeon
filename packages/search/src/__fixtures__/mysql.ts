import { ConsoleLogger, Application, type Clock, type Logger, type Resolver } from '@marmeon/core';
import { Connections, Database, Migrator, sql } from '@marmeon/database';
import { MemoryDriver } from '../test-helpers/memory-driver.ts';
import { IndexReader } from '../search.ts';
import { SearchIndexes } from '../registry.ts';
import { Rebuilder, type RebuildHooks } from '../rebuild.ts';
import type { SearchIndexClass } from '../search-index.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';

/**
 * MySQL runs when the variable of `pnpm test:mysql` is set. Spelled in parts: a file that only imports this module is not a MySQL test;
 * the suite with MySQL cases names the variable itself.
 */
export const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });
const STUBS = new URL('../../stubs/migrations/', import.meta.url);

/** A hand-built MySQL connection to `url`, with the record of migrations the `Migrator` needs. */
export function mysqlConnections(url: string): Connections {
  return new Connections({ connections: { default: { driver: 'mysql', url, poolMax: 4 } }, root: '/', logger: silent });
}

/** The `Migrator` of an app whose only module is the stub migration of this package. */
export function stubMigrator(connections: Connections): Migrator {
  const app = {
    modules: [{ name: 'system', migrations: STUBS }],
    root: workspaceTempDir('marmeon-search-mysql-'),
    container: { has: () => false, make: () => ({}) },
  };

  return new Migrator(app as never, connections);
}

/** A database of its own on the MySQL server, in the collation of every table Marmeon creates; `drop()` removes it. */
export async function freshMysql(): Promise<{ url: string; connections: Connections; drop: () => Promise<void> }> {
  // `marmeon_test_<tag>_`: the prefix the run's cleanup drops after an interrupted run.
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_search_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Connections({
    connections: { default: { driver: 'mysql', url: MYSQL_URL!, poolMax: 1, managed: false } },
    root: '/',
    logger: silent,
  });

  try {
    await sql`create database ${sql.id(name)} default character set utf8mb4 collate utf8mb4_0900_bin`.execute(admin.get());
  } catch (error) {
    await admin.destroy();
    throw error;
  }

  const url = new URL(MYSQL_URL!);

  url.pathname = `/${name}`;
  const connections = mysqlConnections(url.href);

  return {
    url: url.href,
    connections,
    drop: async () => {
      await connections.destroy();
      await sql`drop database ${sql.id(name)}`.execute(admin.get());
      await admin.destroy();
    },
  };
}

/** A `Rebuilder` on `connections` with the given indexes and a driver that keeps its documents in memory. */
export function mysqlRebuilder(
  connections: Connections,
  indexes: readonly SearchIndexClass[],
  options: { clock?: Clock; hooks?: RebuildHooks; driver?: MemoryDriver } = {},
): { rebuilder: Rebuilder; driver: MemoryDriver } {
  const registry = new SearchIndexes().add(indexes, 'test');
  const container: Resolver = {
    make: ((key: unknown) => {
      if (key === Application) return { definition: { config: [] }, modules: [], providers: [] };
      if (key === Database) return connections.get();

      return new (key as new () => unknown)();
    }) as Resolver['make'],
  };
  const driver = options.driver ?? new MemoryDriver('queue');
  const rebuilder = new Rebuilder({
    indexes: registry,
    reader: new IndexReader(registry, container),
    driver: () => driver,
    connections: () => connections,
    container,
    clock: options.clock ?? { now: () => Date.now() },
    hooks: options.hooks,
  });

  return { rebuilder, driver };
}
