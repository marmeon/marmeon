import type { Application } from '@marmeon/core';
import { Connections as RealConnections, sql as realSql } from '@marmeon/database';
import * as databaseModule from '@marmeon/database';
import * as internalModule from '@marmeon/database/internal';
import { isMigratorTable, requireDriver } from '@marmeon/database/internal';
import { describe, expect, it, vi } from 'vitest';
import {
  assertWorkerConnection,
  emptyMysqlDatabase,
  emptyWorkerDatabase,
  prepareWorkerDatabase,
  recreateMysqlDatabase,
  type WorkerDatabase,
} from './database.ts';

// Stubs instead of a server: no connection can be made to name the worker and still reach another database (a pooler could),
// and a refusal that comes before any connection is what these tests pin.

type Module = Parameters<typeof prepareWorkerDatabase>[0];
const appWith = (url: string): Application => {
  class Connections {
    options() {
      return { driver: 'pgsql', url };
    }
  }

  return { container: { make: () => new Connections() } } as unknown as Application;
};

describe('emptyWorkerDatabase() on Postgres', () => {
  const worker: WorkerDatabase = { key: 'postgres://u:p@localhost:5432/app_test_x_1_2', env: {} };

  it('refuses when the server answers with another database than the worker’s, before anything is read or written', async () => {
    const executed: string[] = [];
    const sql = Object.assign(
      (strings: TemplateStringsArray) => ({
        execute: async () => {
          executed.push(strings.join('?'));

          return { rows: [{ name: 'app' }] };
        },
      }),
      { raw: () => ({ execute: async () => (executed.push('raw'), { rows: [] }) }) },
    );
    const tableColumns = vi.fn();

    class Connections {
      options() {
        return { driver: 'pgsql', url: worker.key };
      }

      get() {
        return {};
      }
    }
    const app = { container: { make: () => new Connections() } } as unknown as Application;
    const database = { Connections, sql, isMigratorTable: () => false, tableColumns, requireDriver } as never;

    await expect(emptyWorkerDatabase(database, app, worker)).rejects.toThrow('the server answers for another one');
    expect(executed).toEqual(['select pg_catalog.current_database() as name']);
    expect(tableColumns).not.toHaveBeenCalled();
  });
});

describe('emptyWorkerDatabase() on a driver it has no SQL for', () => {
  it('refuses with D29 before the connection is asked for a statement', async () => {
    const executed: string[] = [];

    class Connections {
      options() {
        return { driver: 'oracle', url: 'oracle://x@127.0.0.1/db' } as never;
      }

      get(): never {
        executed.push('get');
        throw new Error('a connection must not be taken');
      }
    }
    const app = { container: { make: () => new Connections() } } as unknown as Application;
    const sql = Object.assign(() => ({ execute: async () => (executed.push('sql'), { rows: [] }) }), {
      raw: () => ({ execute: async () => (executed.push('raw'), { rows: [] }) }),
    });
    const database = { Connections, sql, isMigratorTable: () => false, tableColumns: vi.fn(), requireDriver } as never;

    await expect(emptyWorkerDatabase(database, app, { key: 'oracle://x@127.0.0.1/db', env: {} })).rejects.toThrow(
      /\[marmeon:D29\] A test app with a database needs a sqlite or pgsql or mysql connection, not "oracle"; point the default connection at one\./,
    );
    expect(executed).toEqual([]);
  });
});

describe('preparing the worker’s Postgres database', () => {
  const database = { Connections: class {}, DatabaseConnectionError: class extends Error {} } as unknown as Module;
  const server = 'postgres://u:p@localhost:5432/';

  it.each([
    ['a name that is no worker database', `${server}app`, `${server}marmeon`],
    ['the configured database itself, even in the shape of a worker’s', `${server}app_test_x_1_2`, `${server}app_test_x_1_2`],
  ])('refuses to create %s — before any connection is made', async (_label, url, adminUrl) => {
    const worker: WorkerDatabase = { key: url, env: {}, adminUrl };

    await expect(prepareWorkerDatabase(database, appWith(url), worker)).rejects.toThrow('it is not a worker database');
  });
});

describe('assertWorkerConnection() compares the whole address of the worker’s database', () => {
  const refusal = "must use the worker's own test database";
  const connections = (driver: 'pgsql' | 'mysql', url: string) => ({ options: () => ({ driver, url }) });
  const check = (driver: 'pgsql' | 'mysql', worker: string, own: string) =>
    assertWorkerConnection(
      { Connections: class {}, requireDriver } as never,
      { container: { make: () => connections(driver, own) } } as unknown as Application,
      { key: worker, env: {} },
    );

  describe.each([
    [
      'pgsql',
      'postgres://u:p@localhost:5432/app_test_x_1_2',
      [
        ['host', 'postgres://u:p@other:5432/app_test_x_1_2'],
        ['port', 'postgres://u:p@localhost:5433/app_test_x_1_2'],
        ['database', 'postgres://u:p@localhost:5432/app'],
        ['query host', 'postgres://u:p@localhost:5432/app_test_x_1_2?host=%2Ftmp%2Fother'],
        ['query port', 'postgres://u:p@localhost:5432/app_test_x_1_2?port=5433'],
      ],
    ],
    [
      'mysql',
      'mysql://u:p@localhost:3306/app_test_x_1_2',
      [
        ['host', 'mysql://u:p@other:3306/app_test_x_1_2'],
        ['port', 'mysql://u:p@localhost:3307/app_test_x_1_2'],
        ['database', 'mysql://u:p@localhost:3306/app'],
        ['query socket', 'mysql://u:p@localhost:3306/app_test_x_1_2?socket=/other.sock'],
      ],
    ],
  ] as const)('%s', (driver, worker, others) => {
    it('returns the driver for the identical URL, query string included', () => {
      expect(check(driver, worker, worker)).toBe(driver);
      const withQuery = `${worker}?application_name=x`;

      expect(check(driver, withQuery, withQuery)).toBe(driver);
    });

    it.each(others as unknown as [string, string][])('refuses a URL that differs only by its %s', (_label, own) => {
      expect(() => check(driver, worker, own)).toThrow(refusal);
    });
  });
});

describe('emptyMysqlDatabase() on a fake lease', () => {
  const worker: WorkerDatabase = { key: 'mysql://u:p@localhost:3306/shop_test_x_1_2', env: {} };
  const setup = (opts: { database?: string; tables?: string[]; truncate?: (name: string) => unknown } = {}) => {
    const log: string[] = [];
    const sql = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) => ({
        execute: async () => {
          const text = strings.reduce(
            (acc, part, index) => acc + part + (index < values.length ? String(values[index]) : ''),
            '',
          );

          log.push(text);
          if (text === 'select database() as name') return { rows: [{ name: opts.database ?? 'shop_test_x_1_2' }] };
          if (text.startsWith('truncate table ')) {
            const failure = opts.truncate?.(text.slice('truncate table '.length).replaceAll('`', ''));

            if (failure !== undefined) throw failure;
          }

          return { rows: text.startsWith('select exists') ? [{ present: 0 }] : [] };
        },
      }),
      { id: (name: string) => `\`${name}\``, raw: () => ({ execute: async () => ({ rows: [] }) }) },
    );
    const tableColumns = async () => (
      log.push('catalog'),
      {
        types: new Map(
          (opts.tables ?? ['migrations', 'migration_lock', 'migration_interruption', 'a', 'b']).map((name) => [name, new Map()]),
        ),
      }
    );
    const connections = {
      get: () => ({ connection: () => ({ execute: (run: (lease: unknown) => Promise<unknown>) => run({}) }) }),
    };

    return { log, run: () => emptyMysqlDatabase({ sql, isMigratorTable, tableColumns } as never, connections as never, worker) };
  };

  it('asks the server, reads the catalog, truncates with the checks off, switches them on, then reads every table for rows', async () => {
    const { log, run } = setup();

    await run();
    expect(log).toEqual([
      'select database() as name',
      'catalog',
      'set foreign_key_checks = 0',
      'truncate table `a`',
      'truncate table `b`',
      'set foreign_key_checks = 1',
      'select exists(select 1 from `a`) as present',
      'select exists(select 1 from `b`) as present',
    ]);
  });

  it('truncates nothing when the server answers for another database', async () => {
    const { log, run } = setup({ database: 'shop' });

    await expect(run()).rejects.toThrow('the server answers for another one');
    expect(log).toEqual(['select database() as name']);
  });

  it('does nothing past the catalog when only the migrator’s tables are there', async () => {
    const { log, run } = setup({ tables: ['migrations', 'migration_lock', 'migration_interruption'] });

    await run();
    expect(log).toEqual(['select database() as name', 'catalog']);
  });

  it.each([
    ['carried by the error', { errno: 1142 }],
    ['carried by its cause', { cause: { errno: 1142 } }],
  ])('names the table when TRUNCATE is denied (errno 1142 %s), and still switches the checks on', async (_label, denial) => {
    const { log, run } = setup({
      truncate: (name) => (name === 'b' ? Object.assign(new Error('DROP command denied'), denial) : undefined),
    });
    const error = (await run().catch((caught: unknown) => caught)) as Error;

    expect(error.message).toContain('may not drop `b` there (TRUNCATE needs DROP)');
    expect(error.message).toContain('docs/database-testing.md#how-the-database-is-reset');
    expect(log.at(-1)).toBe('set foreign_key_checks = 1');
    expect(log).not.toContain('select exists(select 1 from `a`) as present');
  });

  it('passes any other error of a truncate on unchanged, and still switches the checks on', async () => {
    const failure = Object.assign(new Error('lock wait timeout'), { errno: 1205 });
    const { log, run } = setup({ truncate: () => failure });

    expect(await run().catch((caught: unknown) => caught)).toBe(failure);
    expect(log.at(-1)).toBe('set foreign_key_checks = 1');
  });
});

describe('recreateMysqlDatabase() on a connection that is not MySQL', () => {
  it('refuses before any statement is sent', async () => {
    const sent: string[] = [];
    const sql = Object.assign(() => ({ execute: async () => (sent.push('sql'), { rows: [] }) }), { id: (name: string) => name });
    const admin = {
      options: () => ({ driver: 'pgsql', url: 'postgres://u:p@localhost:5432/shop' }),
      get: () => (sent.push('get'), {}),
    };

    await expect(recreateMysqlDatabase({ sql } as never, admin as never, 'shop_test_x_1_2', 'shop')).rejects.toThrow('not MySQL');
    expect(sent).toEqual([]);
  });
});

describe('assertWorkerConnection() compares the driver too', () => {
  const refusal = "must use the worker's own test database";
  const check = (driver: string, own: Record<string, string>, worker: string) =>
    assertWorkerConnection(
      { Connections: class {}, requireDriver } as never,
      { container: { make: () => ({ options: () => ({ driver, ...own }) }) } } as unknown as Application,
      { key: worker, env: {} },
    );

  it.each([
    [
      'a mysql connection on a Postgres worker, same host, port and path',
      'mysql',
      { url: 'mysql://u:p@db:5432/app_test_h_1_2' },
      'postgres://u:p@db:5432/app_test_h_1_2',
    ],
    [
      'a mysql connection on a Postgres worker, both without a port',
      'mysql',
      { url: 'mysql://u:p@localhost/x' },
      'postgres://u:p@localhost/x',
    ],
    [
      'a pgsql connection on a MySQL worker',
      'pgsql',
      { url: 'postgres://u:p@db:3306/app_test_h_1_2' },
      'mysql://u:p@db:3306/app_test_h_1_2',
    ],
    [
      'a pgsql connection on a SQLite worker',
      'pgsql',
      { url: 'postgres://u:p@db:5432/app_test_h_1_2' },
      '/app/storage/framework/testing/database-1-2.sqlite',
    ],
    [
      'a mysql connection on a SQLite worker',
      'mysql',
      { url: 'mysql://u:p@db:3306/app_test_h_1_2' },
      '/app/storage/framework/testing/database-1-2.sqlite',
    ],
    [
      'a pgsql connection whose URL names mysql, on a mysql worker with the same URL',
      'pgsql',
      { url: 'mysql://u:p@db:3306/x' },
      'mysql://u:p@db:3306/x',
    ],
    [
      'a mysql connection whose URL names postgres, on a Postgres worker with the same URL',
      'mysql',
      { url: 'postgres://u:p@db:5432/x' },
      'postgres://u:p@db:5432/x',
    ],
  ])('refuses %s', (_label, driver, own, worker) => {
    expect(() => check(driver, own, worker)).toThrow(refusal);
  });

  it('still accepts the identical URL of each driver, and the identical SQLite file', () => {
    expect(check('pgsql', { url: 'postgres://u:p@db:5432/app_test_h_1_2' }, 'postgres://u:p@db:5432/app_test_h_1_2')).toBe(
      'pgsql',
    );
    expect(check('pgsql', { url: 'postgresql://u:p@db:5432/app_test_h_1_2' }, 'postgresql://u:p@db:5432/app_test_h_1_2')).toBe(
      'pgsql',
    );
    expect(check('mysql', { url: 'mysql://u:p@db:3306/app_test_h_1_2' }, 'mysql://u:p@db:3306/app_test_h_1_2')).toBe('mysql');
    expect(check('sqlite', { database: '/a/b.sqlite' }, '/a/b.sqlite')).toBe('sqlite');
  });
});

describe.skipIf(!process.env.MARMEON_TEST_PGSQL_URL)(
  'emptyWorkerDatabase() on Postgres, with a schema of operators and casts of the catalog’s names before pg_catalog in the search_path',
  () => {
    it('empties the tables of the database', async () => {
      const logger = {
        debug() {},
        info() {},
        warn() {},
        error() {},
        child() {
          return this;
        },
      };
      const url = new URL(process.env.MARMEON_TEST_PGSQL_URL!);
      const admin = new RealConnections({
        connections: { default: { driver: 'pgsql', url: url.href, poolMax: 1 } },
        root: '/',
        logger,
      });
      const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_empty_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
      const ops = 'catalog_ops';
      let connections: InstanceType<typeof RealConnections> | undefined;

      try {
        await realSql`create database ${realSql.id(name)}`.execute(admin.get());
        url.pathname = `/${name}`;
        const options = { driver: 'pgsql' as const, url: url.href, poolMax: 2, managed: false };
        const setup = new RealConnections({ connections: { default: options }, root: '/', logger });
        const db = setup.get();

        await realSql`create table things (id integer primary key)`.execute(db);
        await realSql`insert into things values (1), (2)`.execute(db);
        // An append-only log: its truncate trigger refuses, so it is found only through `(tgtype & 32)`, an operator for a pair of types that `pg_catalog` alone resolves.
        await realSql`create table guarded (id integer primary key)`.execute(db);
        await realSql`insert into guarded values (1)`.execute(db);
        await realSql`create function refuse_truncate() returns trigger language plpgsql as $$ begin raise exception 'guarded is append-only'; end $$`.execute(
          db,
        );
        await realSql`create trigger guard before truncate on guarded for each statement execute function refuse_truncate()`.execute(
          db,
        );
        await realSql.raw(`create schema "${ops}"`).execute(db);
        for (const [left, right] of [
          ['oid', 'oid'],
          ['name', 'name'],
          ['name', 'text'],
          ['text', 'text'],
          ['int2', 'int2'],
          ['"char"', '"char"'],
        ]) {
          const fn = `never_${left}_${right}`.replaceAll('"', '');

          await realSql
            .raw(`create function "${ops}"."${fn}"(${left}, ${right}) returns boolean language sql as 'select false'`)
            .execute(db);
          await realSql
            .raw(`create operator "${ops}".= (leftarg = ${left}, rightarg = ${right}, function = "${ops}"."${fn}")`)
            .execute(db);
        }

        await realSql.raw(`create domain "${ops}".regclass as pg_catalog.text`).execute(db);
        await realSql.raw(`create domain "${ops}".text as pg_catalog.text`).execute(db);
        await realSql.raw(`create domain "${ops}".name as pg_catalog.text`).execute(db);
        await realSql
          .raw(`create function "${ops}".never_oid_regclass(oid, regclass) returns boolean language sql as 'select false'`)
          .execute(db);
        await realSql
          .raw(`create operator "${ops}".= (leftarg = oid, rightarg = regclass, function = "${ops}".never_oid_regclass)`)
          .execute(db);
        await realSql.raw(`create function "${ops}".never_and(int2, int4) returns int4 language sql as 'select 0'`).execute(db);
        await realSql
          .raw(`create operator "${ops}".& (leftarg = int2, rightarg = int4, function = "${ops}".never_and)`)
          .execute(db);
        await realSql.raw(`alter database "${name}" set search_path = public, "${ops}", pg_catalog`).execute(db);
        await setup.destroy();
        connections = new RealConnections({ connections: { default: options }, root: '/', logger });
        const held = connections;
        const app = { container: { make: () => held } } as unknown as Application;

        await emptyWorkerDatabase({ ...databaseModule, ...internalModule } as never, app, { key: url.href, env: {} });
        const left = await realSql<{ n: string }>`select pg_catalog.count(*)::pg_catalog.text as n from public.things`.execute(
          held.get(),
        );

        expect(left.rows[0]!.n).toBe('0');
        const guarded = await realSql<{
          n: string;
        }>`select pg_catalog.count(*)::pg_catalog.text as n from public.guarded`.execute(held.get());

        expect(guarded.rows[0]!.n).toBe('0');
        // The guard is back on afterwards.
        const guard = await realSql<{
          on: string;
        }>`select t.tgenabled::pg_catalog.text as on from pg_catalog.pg_trigger t where t.tgname operator(pg_catalog.=) 'guard'`.execute(
          held.get(),
        );

        expect(guard.rows[0]!.on).toBe('O');
      } finally {
        await connections?.destroy();
        await realSql`drop database if exists ${realSql.id(name)} with (force)`.execute(admin.get());
        await admin.destroy();
      }
    });
  },
);

describe.skipIf(!process.env.MARMEON_TEST_PGSQL_URL)(
  'emptyWorkerDatabase() on Postgres, with a quoted "MIGRATIONS" table',
  () => {
    it('empties it, as a table of the app apart from the migrator’s migrations', async () => {
      const logger = {
        debug() {},
        info() {},
        warn() {},
        error() {},
        child() {
          return this;
        },
      };
      const url = new URL(process.env.MARMEON_TEST_PGSQL_URL!);
      const admin = new RealConnections({
        connections: { default: { driver: 'pgsql', url: url.href, poolMax: 1 } },
        root: '/',
        logger,
      });
      const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_upper_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
      let connections: InstanceType<typeof RealConnections> | undefined;

      try {
        await realSql`create database ${realSql.id(name)}`.execute(admin.get());
        url.pathname = `/${name}`;
        const options = { driver: 'pgsql' as const, url: url.href, poolMax: 2, managed: false };

        connections = new RealConnections({ connections: { default: options }, root: '/', logger });
        const held = connections;

        for (const table of ['migrations', 'MIGRATIONS']) {
          await realSql`create table ${realSql.id(table)} (id integer primary key)`.execute(held.get());
          await realSql`insert into ${realSql.id(table)} values (1)`.execute(held.get());
        }

        const app = { container: { make: () => held } } as unknown as Application;

        await emptyWorkerDatabase({ ...databaseModule, ...internalModule } as never, app, { key: url.href, env: {} });
        const count = async (table: string) =>
          (await realSql<{ n: string }>`select count(*)::text as n from ${realSql.id(table)}`.execute(held.get())).rows[0]!.n;

        expect(await count('MIGRATIONS')).toBe('0');
        expect(await count('migrations')).toBe('1');
      } finally {
        await connections?.destroy();
        await realSql`drop database if exists ${realSql.id(name)} with (force)`.execute(admin.get());
        await admin.destroy();
      }
    });
  },
);
