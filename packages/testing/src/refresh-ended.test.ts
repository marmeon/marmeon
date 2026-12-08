import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { defineModule, type ApplicationDefinition } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { workerDatabase } from './database.ts';
import { createTestApp, type TestApp } from './index.ts';

// A refreshed test whose transaction the server ended (MySQL, after a schema change written as SQL) leaves what it wrote committed.
// A MySQL app cannot boot yet, so `isolate()` is wrapped on SQLite: it rolls back, then commits a row the way the server's commit would have.

const definition: ApplicationDefinition = {
  root: workspaceTempDir('marmeon-testing-ended-'),
  discover: false,
  providers: [EncryptionServiceProvider, DatabaseServiceProvider],
  modules: [defineModule({ name: 'notes', migrations: new URL('./__fixtures__/migrations/', import.meta.url) })],
};
const env = { APP_KEY: generateKey(), DB_DRIVER: 'sqlite', DB_URL: undefined, DB_DATABASE: ':memory:' };

const open = (): Promise<TestApp> => createTestApp(definition, { env, database: 'refresh' });
const notes = async (app: TestApp) => (await sql`select id from notes`.execute(app.make(Connections).get())).rows.length;

/** Whether the last `leaving` isolation committed its row before it threw. */
let left = false;

/** `isolate()` that leaves a committed row behind and says what the server says of the transaction, or fails. */
function leaving(ended: boolean | Error): void {
  left = false;
  const isolate = Connections.prototype.isolate;

  vi.spyOn(Connections.prototype, 'isolate').mockImplementation(async function (this: Connections, ...args) {
    const isolation = await isolate.apply(this, args);

    return {
      rollback: async () => {
        await isolation.rollback();
        await sql`insert into notes (title) values ('committed')`.execute(this.get());
        left = true;
        if (ended instanceof Error) throw ended;

        return { ended };
      },
    };
  });
}

describe('a refreshed app after one whose transaction the server ended', () => {
  afterEach(() => vi.restoreAllMocks());

  it('empties the worker’s database before it isolates itself', async () => {
    leaving(true);
    await (await open()).close();
    vi.restoreAllMocks();
    const next = await open();

    try {
      expect(await notes(next)).toBe(0);
    } finally {
      await next.close();
    }
  });

  // The app closes when its test ends, and a rollback that fails fails that test: the test after it shows what it left.
  it.fails('a rollback that fails fails the test that ends with it, and leaves the committed row behind', async () => {
    leaving(new Error('the rollback failed'));
    await open();
  });

  it('empties the worker’s database before it isolates itself after a rollback that failed, which says nothing of the transaction', async () => {
    expect(left, 'the earlier test left a committed row').toBe(true);
    const next = await open();

    try {
      expect(await notes(next)).toBe(0);
    } finally {
      await next.close();
    }
  });

  it('finds the committed rows when the rollback reports nothing ended — the setup does leave them', async () => {
    leaving(false);
    await (await open()).close();
    vi.restoreAllMocks();
    const next = await open();

    try {
      expect(await notes(next)).toBe(1);
    } finally {
      await next.close();
      // The worker's database is shared with the files after this one: an isolated app empties it at its start and its end.
      await (await createTestApp(definition, { env, database: 'isolated' })).close();
    }
  });
});

// A raw `commit` on Postgres ends the isolation transaction itself: the rows before it are committed, and the next app must not see them.
describe.skipIf(!process.env.MARMEON_TEST_PGSQL_URL)('a refreshed app on Postgres after a test that ran a raw commit', () => {
  const pgsqlEnv = { APP_KEY: generateKey(), DB_DRIVER: 'pgsql', DB_URL: process.env.MARMEON_TEST_PGSQL_URL };
  const pgsqlOpen = (): Promise<TestApp> => createTestApp(definition, { env: pgsqlEnv, database: 'refresh' });

  it('empties the worker’s database before it isolates itself', async () => {
    const marker = `raw commit ${crypto.randomUUID()}`;
    const first = await pgsqlOpen();

    try {
      await sql`insert into notes (title) values (${marker})`.execute(first.make(Connections).get());
      await sql`commit`.execute(first.make(Connections).get());
      // The precondition: the row is committed, visible to a connection of its own.
      const worker = await workerDatabase(definition.root, pgsqlEnv);
      const other = new Connections({
        connections: { default: { driver: 'pgsql', url: worker.env.DB_URL!, poolMax: 1 } },
        root: '/',
        logger: {
          debug() {},
          info() {},
          warn() {},
          error() {},
          child() {
            return this;
          },
        },
      });

      try {
        expect((await sql`select id from notes where title = ${marker}`.execute(other.get())).rows).toHaveLength(1);
      } finally {
        await other.destroy();
      }
    } finally {
      await first.close();
    }

    const next = await pgsqlOpen();

    try {
      const found = await sql`select id from notes where title = ${marker}`.execute(next.make(Connections).get());

      expect(found.rows).toHaveLength(0);
    } finally {
      await next.close();
    }
  });
});

// SQLite: the worker's database is one file that outlives the app, so a raw `commit` and `begin` leave committed rows to the next app.
describe('a refreshed app on SQLite after a test that ran a raw commit and a begin', () => {
  it('empties the worker’s database before it isolates itself', async () => {
    const marker = `raw commit ${crypto.randomUUID()}`;
    const first = await open();

    try {
      await sql`insert into notes (title) values (${marker})`.execute(first.make(Connections).get());
      await sql`commit`.execute(first.make(Connections).get());
      await sql`begin`.execute(first.make(Connections).get());
      await sql`insert into notes (title) values ('after the begin')`.execute(first.make(Connections).get());
    } finally {
      await first.close();
    }

    const next = await open();

    try {
      expect(await notes(next)).toBe(0);
    } finally {
      await next.close();
    }
  });
});
