import { join } from 'node:path';
import { ConsoleLogger, Container, createApplication, TransactionFinishedError, type Application } from '@marmeon/core';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appOf, drivers, freshDatabase, silent } from '../__fixtures__/databases.ts';
import type { ConnectionOptions } from '../config.ts';
import { Connections, Database, DatabaseServiceProvider, type QueryEvent, type Transaction } from '../index.ts';
import { Migrator } from '../migrations/migrator.ts';
import { tempDir, workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import type { TwinTables } from './__fixtures__/twins.ts';
import { Connections as SameConnections, Database as QueryDatabase, databaseOf } from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const migrations = new URL('./__fixtures__/migrations/', import.meta.url);
const NO_HANDLE =
  "databaseOf() takes the app's Connections, a connection (connections.get(), Database of `@marmeon/database`) or the handle of a transaction.";

/** The two builders side by side, as a class that moves query by query has them. */
class Both {
  readonly old: Database;
  readonly fresh: QueryDatabase;

  constructor(old: Database, fresh: QueryDatabase) {
    this.old = old;
    this.fresh = fresh;
  }
}

describe('the `Database` of the entry point', () => {
  let app: Application;

  beforeAll(async () => {
    app = await createApplication(
      { root: tempDir('marmeon-query-database-'), discover: false, providers: [DatabaseServiceProvider] },
      { env: { DB_DATABASE: 'app.sqlite' } },
    );
  });
  afterAll(() => app.shutdown());

  it('is injected beside the one of `@marmeon/database`, each by its import', () => {
    const { old, fresh } = app.container.make(Both);

    expect(old).toBe(app.container.make(Connections).get());
    expect(fresh).toBe(app.container.make(QueryDatabase));
    expect(fresh).not.toBe(old);
    expect('selectFrom' in old && !('from' in old)).toBe(true);
    expect('from' in fresh && !('selectFrom' in fresh)).toBe(true);
  });

  it('is named with its entry point where nothing is bound', () => {
    expect(() => new Container().make(Both)).toThrow('No binding for [Database]');
    expect(() => new Container().make(QueryDatabase)).toThrow('No binding for [@marmeon/database/query Database]');
  });

  it('costs a log entry only the query or the columns in it: the other fields stay', () => {
    const query = databaseOf<TwinTables>(app.container.make(Connections)).from('twin_users');
    let columns: unknown;

    query.orderBy((u) => {
      columns = u;

      return u.id;
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      new ConsoleLogger().info('Listed', { userId: 7, query, columns });
      expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
        '[info] Listed {"userId":7,"query":"[unserializable]","columns":"[unserializable]"}',
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('comes with the very `Connections` of `@marmeon/database`, so either import is injected', () => {
    expect(SameConnections).toBe(Connections);
  });
});

describe.each(drivers)('databaseOf() on %s', (driver) => {
  let connections: Connections;
  let drop: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  /** As a JavaScript caller or a cast sees it. */
  const loose = databaseOf as (...given: unknown[]) => any;
  const names = (db: ReturnType<typeof databaseOf<TwinTables>>) =>
    db
      .from('twin_users')
      .orderBy((u) => u.id)
      .select((u) => ({ name: u.name }))
      .rows();
  const add = (db: Transaction<any>, id: number, name: string) =>
    db.insertInto('twin_users').values({ id, name, data: null }).execute();

  beforeAll(async () => {
    const root = workspaceTempDir('marmeon-query-database-');
    const sqlite = (name: string): ConnectionOptions => ({ driver: 'sqlite', database: join(root, name) });
    const fresh = driver === 'sqlite' ? { options: sqlite('app.sqlite'), drop: async () => {} } : await freshDatabase(driver);
    const app = appOf([{ name: 'twins', migrations }], root);

    drop = fresh.drop;
    connections = new Connections({
      connections: { default: fresh.options, reporting: { ...sqlite('reporting.sqlite'), managed: false } as ConnectionOptions },
      root,
      logger: silent,
      app,
    });
    await new Migrator(app, connections).migrate();
    await add(connections.get() as never, 1, 'ada');
    await sql`create table sales (id integer primary key, total numeric(10, 2) not null)`.execute(connections.get('reporting'));
    await sql`insert into sales values (1, 12.5), (2, 3)`.execute(connections.get('reporting'));
  });
  afterAll(async () => {
    await connections.destroy();
    await drop();
  });
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  it('reads on the default connection and on a named one', async () => {
    expect(await names(databaseOf<TwinTables>(connections))).toEqual([{ name: 'ada' }]);
    const reporting = databaseOf<{ sales: { id: number; total: string } }>(connections, 'reporting');

    expect(
      await reporting
        .from('sales')
        .where((s) => s.id.gt(1))
        .rows(),
    ).toEqual([{ id: 2, total: '3.00' }]);
    expect(log.map((event) => event.connection)).toEqual(['default', 'reporting']);
  });

  it('refuses a connection that is not configured when it is asked for', () => {
    expect(() => databaseOf(connections, 'reports')).toThrow('Database connection "reports" is not configured.');
    expect(() => loose(connections, 1)).toThrow(
      new TypeError("databaseOf() takes the name of a connection as text: databaseOf(connections, 'reporting')."),
    );
  });

  it('reads what an open transaction wrote: with its handle, and by joining it', async () => {
    const outer = databaseOf<TwinTables>(connections);
    const failure = new Error('undo');

    await expect(
      connections.transaction(async (trx) => {
        await add(trx, 2, 'bob');
        const both = [{ name: 'ada' }, { name: 'bob' }];

        expect(await names(databaseOf(trx as unknown as Transaction<TwinTables>))).toEqual(both);
        expect(await names(outer)).toEqual(both);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await names(outer)).toEqual([{ name: 'ada' }]);
  });

  it('asks for its connection when a query runs, not when the root is built', async () => {
    const asked = vi.spyOn(connections, 'get');

    try {
      const root = databaseOf<TwinTables>(connections);

      expect(asked).not.toHaveBeenCalled();
      await names(root);
      await names(root);
      expect(asked).toHaveBeenCalledTimes(2);
    } finally {
      asked.mockRestore();
    }
  });

  it('says that the connections are closed, also to a root built before', async () => {
    const root = workspaceTempDir('marmeon-query-database-');
    const own = new Connections({
      connections: { default: { driver: 'sqlite', database: ':memory:' } },
      root,
      logger: silent,
      app: appOf([], root),
    });
    const made = databaseOf<TwinTables>(own);

    // A run before the end, so that a handle taken once, at whichever time, would be the one that is asked after it.
    await expect(names(made)).rejects.toThrow('There is no table "twin_users"');
    await own.destroy();
    await expect(names(made)).rejects.toThrow(
      'The database connections are closed (the application shut down); cannot use "default".',
    );
  });

  it('sends nothing with the handle of a transaction that is over', async () => {
    let kept: ReturnType<typeof databaseOf<TwinTables>> | undefined;

    await connections.transaction(async (trx) => {
      kept = databaseOf(trx as unknown as Transaction<TwinTables>);
      expect(await names(kept)).toHaveLength(1);
    });
    log.length = 0;
    await expect(names(kept!)).rejects.toBeInstanceOf(TransactionFinishedError);
    expect(log).toEqual([]);
  });

  it('refuses a handle that does not know the schema, or whose plugin would be skipped, before a query is written', () => {
    const db = connections.get();
    const handles: [string, unknown, string][] = [
      ['infrastructure()', connections.infrastructure(), 'This database handle has no Marmeon plugins'],
      ['withoutPlugins()', db.withoutPlugins(), 'This database handle has no Marmeon plugins'],
      ['withSchema()', db.withSchema('other'), 'This database handle carries a plugin that would not be applied'],
    ];

    for (const [what, handle, message] of handles) {
      expect(() => loose(handle), what).toThrow(TypeError);
      expect(() => loose(handle), what).toThrow(message);
    }
  });

  it('refuses anything else, and a name beside a handle', () => {
    for (const given of [undefined, null, 'default', {}, databaseOf(connections), connections.options()])
      expect(() => loose(given)).toThrow(new TypeError(NO_HANDLE));
    expect(() => loose(connections.get(), 'reporting')).toThrow(
      new TypeError(
        "databaseOf() takes a name only with the app's Connections: this handle is on one connection already, so the name would be ignored.",
      ),
    );
  });
});
