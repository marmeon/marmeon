import { mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConsoleLogger, type Application, type Logger } from '@marmeon/core';
import { Connections, Migrator, sql } from '@marmeon/database';
import { describe, beforeAll, expect, it } from 'vitest';
import { freshMysqlDatabase, MYSQL_URL } from './__fixtures__/databases.ts';
import { existingAppKit, newAppKit } from './__fixtures__/kit.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });

const FIXTURES = new URL('./__fixtures__/', import.meta.url);
const AUTH_TABLES = [
  'email_changes',
  'passkeys',
  'password_reset_tokens',
  'personal_access_tokens',
  'sign_ins',
  'two_factor_authentications',
  'two_factor_recovery_codes',
  'users',
];

/** The files of `source` except those whose name has `skip` in it, linked into a directory of their own (the files still import from where they are). */
function without(source: URL, skip: string): URL {
  const directory = workspaceTempDir('marmeon-auth-migrations-');

  mkdirSync(directory, { recursive: true });
  for (const name of readdirSync(source).filter((file) => !file.includes(skip)))
    symlinkSync(fileURLToPath(new URL(name, source)), join(directory, name));

  return pathToFileURL(`${directory}/`);
}

/** Runs `work` on a database of its own, with the tables that exist in it (migration bookkeeping left out) at hand. */
async function onFreshDatabase(
  work: (connections: Connections, present: () => Promise<string[]>) => Promise<void>,
): Promise<void> {
  const fresh = await freshMysqlDatabase();
  const connections = new Connections({
    connections: { default: { driver: 'mysql', url: fresh.url, poolMax: 2 } },
    root: '/',
    logger: silent,
  });
  const present = async () =>
    (
      await sql<{
        name: string;
      }>`select table_name as name from information_schema.tables where table_schema = database() and table_name not like '%migration%'`.execute(
        connections.get<any>(),
      )
    ).rows
      .map((row) => row.name)
      .sort();

  try {
    await work(connections, present);
  } finally {
    await connections.destroy();
    await fresh.drop();
  }
}

const migratorOf = (connections: Connections, modules: { name: string; migrations: URL }[]) =>
  new Migrator({ modules, root: '/' } as unknown as Application, connections);

// The cases that need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).
// `users` of a package's own migration is the app's: the package's migration points its foreign key at it.
const SETS = [
  { name: 'migrations', modules: ['migrations'], tables: AUTH_TABLES, before: [] },
  {
    name: 'migrations and office-migrations',
    modules: ['migrations', 'office-migrations'],
    tables: [
      ...AUTH_TABLES,
      'office_passkeys',
      'office_password_reset_tokens',
      'office_personal_access_tokens',
      'office_sign_ins',
      'office_two_factor_authentications',
      'office_two_factor_recovery_codes',
    ].sort(),
    before: [],
  },
  { name: 'uuid-migrations', modules: ['uuid-migrations'], tables: ['personal_access_tokens'], before: [] },
  {
    name: 'the stub migrations of the package',
    modules: ['../../stubs/migrations'],
    tables: ['sign_ins', 'users'],
    before: ['create table users (id bigint not null auto_increment primary key)'],
  },
] as const;

describe.runIf(MYSQL_URL !== undefined)('the auth migrations on MySQL', () => {
  let newKit: URL;
  let existingKit: URL;

  beforeAll(() => {
    newKit = newAppKit();
    existingKit = existingAppKit();
  });

  it.each(SETS)(
    'runs $name up and down through the Migrator, and leaves exactly its tables',
    { timeout: 120_000 },
    async ({ modules, tables, before }) => {
      await onFreshDatabase(async (connections, present) => {
        for (const statement of before) await sql.raw(statement).execute(connections.get<any>());
        const migrator = migratorOf(
          connections,
          modules.map((module) => ({ name: module, migrations: new URL(`${module}/`, FIXTURES) })),
        );
        const start = await present();

        await migrator.migrate();
        expect(await present()).toEqual([...tables]);
        await migrator.rollback();
        expect(await present()).toEqual(start);
        await migrator.migrate();
        expect(await present()).toEqual([...tables]);
      });
    },
  );

  // The migrations of an app that was made before the starter kit's tables changed: the column of a passkey's credential id is 1400 characters, and a unique index
  // over it is longer than the 3072 bytes InnoDB indexes.
  it(
    'refuses the passkeys migration of the legacy set, whose unique credential id is longer than an index may be, and runs the rest of the set',
    { timeout: 120_000 },
    async () => {
      await onFreshDatabase(async (connections) => {
        const legacy = new URL('legacy/', FIXTURES);

        await expect(migratorOf(connections, [{ name: 'legacy', migrations: legacy }]).migrate()).rejects.toThrow(
          /^\[marmeon:D18\] /,
        );
      });
      await onFreshDatabase(async (connections, present) => {
        const migrator = migratorOf(connections, [
          { name: 'legacy', migrations: without(new URL('legacy/', FIXTURES), 'passkeys') },
        ]);

        await migrator.migrate();
        expect(await present()).toEqual([
          'password_reset_tokens',
          'personal_access_tokens',
          'remember_tokens',
          'sign_ins',
          'two_factor_authentications',
          'two_factor_recovery_codes',
          'users',
        ]);
        await migrator.rollback();
        expect(await present()).toEqual([]);
      });
    },
  );

  // What `make:auth` writes for a new app: all of it, the passkeys table with the hash of the credential id included.
  it('runs the starter kit migrations of a new app, up and down', { timeout: 120_000 }, async () => {
    await onFreshDatabase(async (connections, present) => {
      const migrator = migratorOf(connections, [{ name: 'kit', migrations: newKit }]);

      await migrator.migrate();
      expect(await present()).toEqual(AUTH_TABLES);
      await migrator.rollback();
      expect(await present()).toEqual([]);
      await migrator.migrate();
      expect(await present()).toEqual(AUTH_TABLES);
    });
  });

  // The column of an app made earlier is longer than a unique index may be on MySQL: Marmeon refuses it by name instead of leaving the choice to the server.
  it('refuses the passkeys migration of the starter kit that an app made earlier has', { timeout: 120_000 }, async () => {
    await onFreshDatabase(async (connections) => {
      const migrator = migratorOf(connections, [{ name: 'kit', migrations: existingKit }]);

      await expect(migrator.migrate()).rejects.toThrow(/^\[marmeon:D18\] /);
    });
  });
});
