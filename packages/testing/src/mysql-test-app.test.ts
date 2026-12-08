import { defineModule, type ApplicationDefinition, type Logger } from '@marmeon/core';
import { Connections, defineFactory, sql, type Generated } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { DatabaseServiceProvider } from '@marmeon/database';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { createTestApp, type TestApp } from './index.ts';

// A test app on DB_DRIVER=mysql: the worker database is made, migrated and emptied on the server of MARMEON_TEST_MYSQL_URL (`pnpm test:mysql`).
const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];

interface NotesTables {
  notes: { id: Generated<number>; title: string; pinned: Generated<boolean> };
}
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const NoteFactory = defineFactory<'notes', NotesTables>('notes', ({ sequence }) => ({ title: `Note ${sequence}` }));

describe.runIf(MYSQL_URL !== undefined)('createTestApp on MySQL', () => {
  const env = { APP_KEY: generateKey(), DB_DRIVER: 'mysql', DB_URL: MYSQL_URL, DB_DATABASE: undefined };
  // Made when the suite runs: a directory made while the file is collected would be left behind where the suite is skipped.
  let definition: ApplicationDefinition;

  beforeAll(() => {
    definition = {
      root: workspaceTempDir('marmeon-testing-mysql-'),
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, DatabaseServiceProvider],
      modules: [defineModule({ name: 'notes', migrations: new URL('./__fixtures__/migrations/', import.meta.url) })],
    };
  });

  let app: TestApp | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  const open = async (database: 'refresh' | 'isolated') => (app = await createTestApp(definition, { env, database }));

  it("migrates the worker's own database, and a refreshed test's rows are gone for the next one", async () => {
    const first = await open('refresh');
    const options = first.make(Connections).options();

    expect(options.driver).toBe('mysql');
    expect(options.driver === 'mysql' && decodeURIComponent(new URL(options.url).pathname.slice(1))).toMatch(/_test_/);
    await first.factory(NoteFactory).count(2).create();
    await first.assertDatabaseCount<'notes', NotesTables>('notes', 2);
    await first.close();
    app = undefined;
    const second = await open('refresh');

    await second.assertDatabaseCount<'notes', NotesTables>('notes', 0);
  });

  it('empties the tables when an isolated app starts and when it closes, and the ids start over', async () => {
    const first = await open('isolated');

    await first.factory(NoteFactory).count(2).create();
    await first.close();
    app = undefined;
    const second = await open('isolated');

    await second.assertDatabaseCount<'notes', NotesTables>('notes', 0);
    expect((await second.factory(NoteFactory).create()).id).toBe(1);
  });

  it('does not refuse a schema change written as sql text: MySQL commits the test at it, and the next app empties the worker database but leaves the table', async () => {
    const first = await open('refresh');

    await first.factory(NoteFactory).create({ title: 'before' });
    const options = first.make(Connections).options();

    await sql`create table extra_raw (id integer primary key)`.execute(first.make(Connections).get());
    try {
      // The commit at the statement made the row real: another connection of the same database reads it.
      const other = new Connections({ connections: { default: options }, root: '/', logger: silent });

      try {
        const { rows } = await sql<{ title: string }>`select title from notes`.execute(other.get());

        expect(rows).toEqual([{ title: 'before' }]);
      } finally {
        await other.destroy();
      }

      await first.close();
      app = undefined;
      const second = await open('refresh');

      await second.assertDatabaseCount<'notes', NotesTables>('notes', 0);
      const { rows } = await sql<{
        n: number;
      }>`select count(*) as n from information_schema.tables where table_schema = database() and table_name = 'extra_raw'`.execute(
        second.make(Connections).get(),
      );

      expect(Number(rows[0]!.n)).toBe(1);
    } finally {
      await sql`drop table if exists extra_raw`.execute(
        app?.make(Connections).get() ?? (await open('refresh')).make(Connections).get(),
      );
    }
  });

  it('refuses a schema change of the builder in a refreshed test with D30, and commits nothing', async () => {
    const first = await open('refresh');

    await first.factory(NoteFactory).create({ title: 'before' });
    await expect(
      first.make(Connections).get<any>().schema.createTable('extra').addColumn('id', 'integer').execute(),
    ).rejects.toThrow(/^\[marmeon:D30\]/);
    await first.close();
    app = undefined;
    const second = await open('refresh');

    await second.assertDatabaseCount<'notes', NotesTables>('notes', 0);
    const { rows } = await sql<{
      n: number;
    }>`select count(*) as n from information_schema.tables where table_schema = database() and table_name = 'extra'`.execute(
      second.make(Connections).get(),
    );

    expect(Number(rows[0]!.n)).toBe(0);
  });
});
