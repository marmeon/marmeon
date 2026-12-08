import {
  ConsoleLogger,
  createApplication,
  defineModule,
  type Application,
  type ConfigDefinition,
  type Logger,
} from '@marmeon/core';
import { Connections, DatabaseServiceProvider, Migrator, sql } from '@marmeon/database';
import { SearchServiceProvider } from '../provider.ts';
import type { SearchIndexClass } from '../search-index.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';

/** Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`pnpm test:pgsql`), like the database package's own tests. */
export const PGSQL_URL = process.env.MARMEON_TEST_PGSQL_URL;

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });

/** The stub migration as the provider ships it to `marmeon publish`, run as it is: the tests cannot drift from what an app gets. */
const STUB_MIGRATIONS = SearchServiceProvider.migrations.from;
/** The `pages` table the indexes of the tests read. */
const PAGE_MIGRATIONS = new URL('./migrations/', import.meta.url);

/**
 * An app on a fresh database with `SEARCH_DRIVER=database`, the given indexes registered and every migration run: the `pages` table and
 * the stub migration of the package, `migrate` passed to the run, and `config` listed in the app's config (such as a `defineSearch()`). `close()` shuts the app down and drops the Postgres database.
 */
export async function migratedApp(
  driver: 'sqlite' | 'pgsql',
  indexes: readonly SearchIndexClass[],
  migrate: Parameters<Migrator['migrate']>[0] = {},
  config: readonly ConfigDefinition<unknown>[] = [],
  sessionOptions?: string,
): Promise<{ app: Application; close: () => Promise<void> }> {
  let env: Record<string, string> = { DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' };
  let drop = async () => {};

  if (driver === 'pgsql') {
    const name = `marmeon_search_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const admin = new Connections({ connections: { default: { driver: 'pgsql', url: PGSQL_URL! } }, root: '/', logger: silent });

    await sql`create database ${sql.id(name)}`.execute(admin.get());
    const url = new URL(PGSQL_URL!);

    url.pathname = `/${name}`;
    // Settings of every session of the app, such as `-c default_transaction_isolation=serializable`.
    if (sessionOptions !== undefined) url.searchParams.set('options', sessionOptions);
    env = { DB_DRIVER: 'pgsql', DB_URL: url.href };
    drop = async () => {
      await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
      await admin.destroy();
    };
  }

  let app: Application;

  try {
    app = await createApplication(
      {
        // The migrations come from the repository: a root inside the workspace, as an app's would be.
        root: workspaceTempDir('marmeon-search-'),
        discover: false,
        config: [...config],
        providers: [DatabaseServiceProvider, SearchServiceProvider],
        // Pages first: the stub's module runs after it, as a published stub runs after the app's own tables.
        modules: [
          defineModule({ name: 'pages', migrations: PAGE_MIGRATIONS, searchIndexes: [...indexes] }),
          defineModule({ name: 'system', migrations: STUB_MIGRATIONS }),
        ],
      },
      { env: { LOG_LEVEL: 'silent', NODE_ENV: 'test', SEARCH_DRIVER: 'database', ...env } },
    );
    await app.container.make(Migrator).migrate(migrate);
  } catch (error) {
    await drop();
    throw error;
  }

  return {
    app,
    close: async () => {
      await app.shutdown();
      await drop();
    },
  };
}

/**
 * A schema with operators that are never true, for the pairs of types the catalog queries compare, and a domain that stands in for the cast `regclass`.
 * A search_path that names it before pg_catalog (`public, <schema>, pg_catalog`) breaks every catalog query that leaves operators and casts to the path.
 */
export async function plantCatalogOperators(db: ReturnType<Connections['get']>, schema: string): Promise<void> {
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
