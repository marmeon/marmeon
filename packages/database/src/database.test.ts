import { tmpdir } from 'node:os';
import { createApplication, env } from '@marmeon/core';
import { sql, type Generated, type Kysely } from 'kysely';
import { jsonArrayFrom as mysqlJsonArrayFrom } from 'kysely/helpers/mysql';
import { jsonArrayFrom as pgJsonArrayFrom } from 'kysely/helpers/postgres';
import { jsonArrayFrom as sqliteJsonArrayFrom } from 'kysely/helpers/sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers, freshConnections, freshDatabase, silent, MYSQL_URL, otherDrivers } from './__fixtures__/databases.ts';
import { migratorConnection } from './migrator-connection.ts';
import {
  Connections,
  Database,
  DatabaseConnectionError,
  DatabaseServiceProvider,
  defineConnection,
  type QueryEvent,
} from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

interface TestTables {
  users: {
    id: Generated<number>;
    name: string;
    is_admin: Generated<boolean>;
    settings: unknown;
    bio: string | null;
    created_at: Generated<string>;
  };
  posts: { id: Generated<number>; user_id: number; title: string };
}

async function createTables(db: Kysely<any>, driver: 'sqlite' | 'pgsql') {
  const id = driver === 'sqlite' ? ('integer' as const) : ('bigint' as const);

  await db.schema
    .createTable('users')
    .addColumn('id', id, (c) =>
      driver === 'sqlite' ? c.primaryKey().autoIncrement() : c.primaryKey().generatedByDefaultAsIdentity(),
    )
    .addColumn('name', 'text', (c) => c.notNull())
    .addColumn('is_admin', 'boolean', (c) => c.notNull().defaultTo(false))
    .addColumn('settings', driver === 'sqlite' ? 'json' : 'jsonb')
    .addColumn('bio', 'text')
    .addColumn('created_at', driver === 'sqlite' ? 'datetime' : 'timestamptz(3)', (c) =>
      c.notNull().defaultTo(driver === 'sqlite' ? sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` : sql`now()`),
    )
    .execute();
  await db.schema
    .createTable('posts')
    .addColumn('id', id, (c) =>
      driver === 'sqlite' ? c.primaryKey().autoIncrement() : c.primaryKey().generatedByDefaultAsIdentity(),
    )
    .addColumn('user_id', id, (c) => c.notNull().references('users.id'))
    .addColumn('title', 'text', (c) => c.notNull())
    .execute();
}

const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

describe.each(otherDrivers)('a %s connection', (driver) => {
  let connections: Connections;
  let db: Kysely<TestTables>;
  let drop: () => Promise<void>;
  const queries: QueryEvent[] = [];
  const jsonArrayFrom = driver === 'sqlite' ? sqliteJsonArrayFrom : pgJsonArrayFrom;

  beforeAll(async () => {
    const fresh = await freshDatabase(driver, { managed: false });

    drop = fresh.drop;
    connections = new Connections({ connections: { default: fresh.options }, root: '/', logger: silent });
    connections.onQuery((query) => queries.push(query));
    db = connections.get<TestTables>();
    await createTables(db, driver);
  });
  afterAll(async () => {
    await connections.destroy();
    await drop();
  });

  it('returns the same JavaScript types on every driver', async () => {
    const at = new Date('2026-10-01T12:34:56.789Z');
    const user = await db
      .insertInto('users')
      .values({
        name: 'Ada',
        is_admin: true,
        settings: JSON.stringify({ theme: 'dark' }),
        bio: '[not json]',
        created_at: at as never,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    expect(user).toEqual({
      id: 1,
      name: 'Ada',
      is_admin: true,
      settings: { theme: 'dark' },
      bio: '[not json]',
      created_at: '2026-10-01T12:34:56.789Z',
    });
    const defaults = await db
      .insertInto('users')
      .values({ name: 'Alan', settings: null })
      .returning(['id', 'is_admin', 'created_at'])
      .executeTakeFirstOrThrow();

    expect(defaults).toEqual({ id: 2, is_admin: false, created_at: expect.stringMatching(ISO_UTC) });
  });

  it('commits and rolls back transactions', async () => {
    await db.transaction().execute((trx) => trx.insertInto('posts').values({ user_id: 1, title: 'Kept' }).execute());
    await expect(
      db.transaction().execute(async (trx) => {
        await trx.insertInto('posts').values({ user_id: 1, title: 'Lost' }).execute();
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await db.selectFrom('posts').select('title').execute()).toEqual([{ title: 'Kept' }]);
  });

  it('isolates a connection in a transaction, where the code’s own transactions become savepoints', async () => {
    // What a test wrapped in a transaction looks like to the code under test.
    const isolation = await connections.isolate();

    await db.insertInto('posts').values({ user_id: 1, title: 'Undone with the test' }).execute();
    await expect(
      db.transaction().execute(async (trx) => {
        await trx.insertInto('posts').values({ user_id: 1, title: 'Undone by its own rollback' }).execute();
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    await db
      .transaction()
      .execute((trx) => trx.insertInto('posts').values({ user_id: 1, title: 'Committed, then undone with the test' }).execute());
    expect((await db.selectFrom('posts').select('title').orderBy('id').execute()).map((post) => post.title)).toEqual([
      'Kept',
      'Undone with the test',
      'Committed, then undone with the test',
    ]);
    await isolation.rollback();

    expect((await db.selectFrom('posts').select('title').execute()).map((post) => post.title)).toEqual(['Kept']);
    expect(queries.filter((q) => /savepoint/i.test(q.sql)).map((q) => q.sql)).toEqual([
      'savepoint marmeon_savepoint_1',
      'rollback to savepoint marmeon_savepoint_1',
      'savepoint marmeon_savepoint_1',
      'release savepoint marmeon_savepoint_1',
    ]);
  });

  it('ignores the isolation level of a transaction while the connection is isolated: it is a savepoint of the test’s', async () => {
    const isolation = await connections.isolate();
    const before = queries.length;

    await connections.transaction(async () => {}, { isolationLevel: 'serializable' });
    expect(queries.slice(before).filter((q) => /isolation level/i.test(q.sql))).toEqual([]);
    await isolation.rollback();
  });

  it('keeps using the pool once the isolation is rolled back', async () => {
    const isolation = await connections.isolate();

    await expect(connections.isolate()).rejects.toThrow('is already isolated');
    await isolation.rollback();
    await isolation.rollback(); // twice is harmless
    await db.transaction().execute((trx) => trx.insertInto('posts').values({ user_id: 1, title: 'Outer' }).execute());
    await db.transaction().execute((trx) => trx.insertInto('posts').values({ user_id: 1, title: 'Inner, kept' }).execute());
  });

  it('loads a relation in one query, parsed', async () => {
    queries.length = 0;
    const user = await db
      .selectFrom('users')
      .select((eb) => [
        'name',
        jsonArrayFrom(
          eb
            .selectFrom('posts')
            .select(['posts.id', 'posts.title'])
            .whereRef('posts.user_id', '=', 'users.id')
            .orderBy('posts.id'),
        ).as('posts'),
      ])
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();

    expect(user.posts.map((post) => post.title)).toEqual(['Kept', 'Outer', 'Inner, kept']);
    expect(typeof user.posts[0]!.id).toBe('number');
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ connection: 'default', sql: expect.stringMatching(/^select/), parameters: [1] });
    expect(queries[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('logs failed queries with their error', async () => {
    queries.length = 0;
    await expect(sql`select * from missing_table`.execute(db)).rejects.toThrow();
    expect(queries).toEqual([expect.objectContaining({ sql: 'select * from missing_table', error: expect.anything() })]);
  });
});

// The cases of the loop above, on MySQL: it runs where the server is (MARMEON_TEST_MYSQL_URL, `pnpm test:mysql`). A MySQL connection is managed — what
// reads its tables from the catalog is not there yet — so the tables are made through the migrator's own way to the connection.
describe.runIf(MYSQL_URL !== undefined)('a mysql connection', () => {
  let connections: Connections;
  let db: Kysely<TestTables>;
  let close: () => Promise<void>;
  const queries: QueryEvent[] = [];

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('mysql'));
    connections.onQuery((query) => queries.push(query));
    db = connections.get<TestTables>();
    const setup = migratorConnection(connections);

    await setup.schema
      .createTable('users')
      .addColumn('id', 'bigint', (c) => c.primaryKey().autoIncrement())
      .addColumn('name', 'text', (c) => c.notNull())
      .addColumn('is_admin', 'boolean', (c) => c.notNull().defaultTo(false))
      .addColumn('settings', 'json')
      .addColumn('bio', 'text')
      .addColumn('created_at', 'datetime(3)', (c) => c.notNull().defaultTo(sql`current_timestamp(3)`))
      .execute();
    await setup.schema
      .createTable('posts')
      .addColumn('id', 'bigint', (c) => c.primaryKey().autoIncrement())
      .addColumn('user_id', 'bigint', (c) => c.notNull())
      .addColumn('title', 'text', (c) => c.notNull())
      .execute();
  });
  afterAll(() => close());

  it('returns the same JavaScript types as the other drivers', async () => {
    const at = new Date('2026-10-01T12:34:56.789Z');

    await db
      .insertInto('users')
      .values({
        name: 'Ada',
        is_admin: true,
        settings: JSON.stringify({ theme: 'dark' }),
        bio: '[not json]',
        created_at: at as never,
      })
      .execute();
    await db.insertInto('users').values({ name: 'Alan', settings: null }).execute();
    const users = await db.selectFrom('users').selectAll().orderBy('id').execute();

    expect(users[0]).toEqual({
      id: 1,
      name: 'Ada',
      is_admin: true,
      settings: { theme: 'dark' },
      bio: '[not json]',
      created_at: '2026-10-01T12:34:56.789Z',
    });
    expect(users[1]).toEqual({
      id: 2,
      name: 'Alan',
      is_admin: false,
      settings: null,
      bio: null,
      created_at: expect.stringMatching(ISO_UTC),
    });
  });

  it('commits and rolls back transactions', async () => {
    await db.transaction().execute((trx) => trx.insertInto('posts').values({ user_id: 1, title: 'Kept' }).execute());
    await expect(
      db.transaction().execute(async (trx) => {
        await trx.insertInto('posts').values({ user_id: 1, title: 'Lost' }).execute();
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await db.selectFrom('posts').select('title').execute()).toEqual([{ title: 'Kept' }]);
  });

  it('isolates a connection in a transaction, where the code’s own transactions become savepoints', async () => {
    queries.length = 0;
    const isolation = await connections.isolate();

    await db.insertInto('posts').values({ user_id: 1, title: 'Undone with the test' }).execute();
    await expect(
      db.transaction().execute(async (trx) => {
        await trx.insertInto('posts').values({ user_id: 1, title: 'Undone by its own rollback' }).execute();
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    await db
      .transaction()
      .execute((trx) => trx.insertInto('posts').values({ user_id: 1, title: 'Committed, then undone with the test' }).execute());
    expect((await db.selectFrom('posts').select('title').orderBy('id').execute()).map((post) => post.title)).toEqual([
      'Kept',
      'Undone with the test',
      'Committed, then undone with the test',
    ]);
    await isolation.rollback();

    expect((await db.selectFrom('posts').select('title').execute()).map((post) => post.title)).toEqual(['Kept']);
    expect(queries.filter((q) => /savepoint/i.test(q.sql)).map((q) => q.sql)).toEqual([
      'savepoint marmeon_savepoint_1',
      'rollback to savepoint marmeon_savepoint_1',
      'savepoint marmeon_savepoint_1',
      'release savepoint marmeon_savepoint_1',
    ]);
  });

  it('takes the isolation level of a transaction', async () => {
    await connections.transaction(
      async (trx) => {
        await sql`select count(*) from users`.execute(trx); // the transaction starts in the engine with its first statement
        const { rows } = await sql<{
          level: string;
        }>`select trx_isolation_level as level from information_schema.innodb_trx where trx_mysql_thread_id = connection_id()`.execute(
          trx,
        );

        expect(rows).toEqual([{ level: 'SERIALIZABLE' }]);
      },
      { isolationLevel: 'serializable' },
    );
  });

  it('loads a JSON array of a subquery, parsed', async () => {
    queries.length = 0;
    const user = await db
      .selectFrom('users')
      .select((eb) => [
        'name',
        mysqlJsonArrayFrom(
          eb
            .selectFrom('posts')
            .select(['posts.id', 'posts.title'])
            .whereRef('posts.user_id', '=', 'users.id')
            .orderBy('posts.id'),
        ).as('posts'),
      ])
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();

    expect(user.posts).toEqual([{ id: 1, title: 'Kept' }]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ connection: 'default', sql: expect.stringMatching(/^select/), parameters: [1] });
  });

  it('logs failed queries with their error', async () => {
    queries.length = 0;
    await expect(sql`select * from missing_table`.execute(db)).rejects.toThrow();
    expect(queries).toEqual([expect.objectContaining({ sql: 'select * from missing_table', error: expect.anything() })]);
  });
});

describe('the SQLite adapter', () => {
  const connections = new Connections({
    connections: { default: { driver: 'sqlite', database: ':memory:', managed: false } },
    root: '/',
    logger: silent,
  });
  const db = connections.get<Record<string, never>>();

  afterAll(() => connections.destroy());

  it('rejects values SQLite cannot store instead of storing NULL', async () => {
    // node:sqlite would read an object as named parameters and bind nothing.
    await expect(sql`select ${{ theme: 'dark' }} as v`.execute(db)).rejects.toThrow(
      'SQLite cannot bind parameter 1 of type Object',
    );
    await expect(sql`select ${undefined} as v`.execute(db)).rejects.toThrow('of type undefined');
    await expect(sql`select ${new Date(Number.NaN)} as v`.execute(db)).rejects.toThrow('Invalid Date');
    const { rows } = await sql<{
      at: string;
      yes: number;
      bytes: Uint8Array;
    }>`select ${new Date(0)} as at, ${true} as yes, ${new Uint8Array([1])} as bytes`.execute(db);

    expect(rows[0]).toEqual({ at: '1970-01-01T00:00:00.000Z', yes: 1, bytes: new Uint8Array([1]) });
  });
});

describe.runIf(drivers.includes('pgsql' as never))('a Postgres pool', () => {
  it('survives an idle connection being terminated by the server — instead of crashing the process', async () => {
    const { freshConnections } = await import('./__fixtures__/databases.ts');
    const { connections, close } = await freshConnections('pgsql');
    const warnings: string[] = [];
    const logged = new Connections({
      connections: { default: connections.options() },
      root: '/',
      logger: Object.assign(Object.create(silent), {
        child: () => ({ ...silent, warn: (message: string) => warnings.push(message) }),
      }),
    });
    const db = logged.get();
    const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db);

    await sql`select pg_terminate_backend(${rows[0]!.pid})`.execute(connections.get()); // the admin kills the idle connection
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(warnings).toEqual(['An idle database connection failed; the pool replaces it']);
    expect((await sql<{ one: number }>`select 1 as one`.execute(db)).rows).toEqual([{ one: 1 }]); // and it keeps working
    await logged.destroy();
    await close();
  });
});

describe('connection errors', () => {
  it('name the connection and where it points — never the password', async () => {
    const connections = new Connections({
      connections: { default: { driver: 'pgsql', url: 'postgres://app:hunter2@127.0.0.1:1/app' } },
      root: '/',
      logger: silent,
    });
    const error = await sql`select 1`.execute(connections.get()).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(DatabaseConnectionError);
    expect((error as Error).message).toMatch(
      /^\[marmeon:D11\] Could not connect to the database connection "default" \(pgsql postgres:\/\/app:\*\*\*@127\.0\.0\.1:1\/app\): .*ECONNREFUSED/,
    );
    expect((error as Error).message).not.toContain('hunter2');
    await connections.destroy();
  });

  it('name no path of a certificate or key file that cannot be read', async () => {
    const connections = new Connections({
      connections: {
        default: {
          driver: 'pgsql',
          url: 'postgres://app@127.0.0.1:1/app?sslmode=require&sslkey=/marmeon-secret-key.pem&sslcert=/marmeon-secret-cert.pem',
        },
      },
      root: '/',
      logger: silent,
    });
    const error = await sql`select 1`.execute(connections.get()).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(DatabaseConnectionError);
    expect((error as Error).message).toMatch(
      /: ENOENT: a certificate or key file named in the URL \(sslcert, sslkey, sslrootcert\) could not be read$/,
    );
    expect((error as Error).message).not.toContain('marmeon-secret');
    expect((error as Error).cause).toBeInstanceOf(Error);
    await connections.destroy();
  });

  it.each([
    'postgres://app:hunter2@db/shop',
    'app:hunter2@db/shop',
    'postgres://db/shop?password=hunter2',
    'host=/var/run/postgresql dbname=shop password=hunter2',
  ])('report a missing SQLite directory without the path when it looks like the address of a server: %s', (database) => {
    const connections = new Connections({
      connections: { default: { driver: 'sqlite', database } },
      root: tmpdir(),
      logger: silent,
    });
    let message = '';

    try {
      connections.verify();
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain(
      'The directory of the SQLite database for connection "default" does not exist. The path is not shown',
    );
    expect(message).toContain('set DB_DRIVER to pgsql or mysql and the URL in DB_URL');
    expect(message).not.toContain('hunter2');
  });

  it('report a missing SQLite directory at boot, and unknown connections by name', () => {
    const connections = new Connections({
      connections: { default: { driver: 'sqlite', database: 'nope/db.sqlite' } },
      root: tmpdir(),
      logger: silent,
    });

    expect(() => connections.verify()).toThrow(
      /directory of the SQLite database for connection "default" does not exist: .*nope/,
    );
    expect(() => connections.get('reporting')).toThrow('Database connection "reporting" is not configured. Known: default.');
    expect(() => connections.get('reporting')).toThrow(/^\[marmeon:D11\] /);
  });

  it('report an unknown connection without its name when that may be a URL', () => {
    const connections = new Connections({
      connections: { default: { driver: 'sqlite', database: ':memory:' } },
      root: tmpdir(),
      logger: silent,
    });
    let message = '';

    try {
      connections.get('postgres://app:hunter2@db/shop');
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain('A database connection is not configured. Its name is not shown');
    expect(message).toContain('Known: default. Check the variables that name a connection, such as CACHE_CONNECTION.');
    expect(message).not.toContain('hunter2');
  });
});

describe('DatabaseServiceProvider', () => {
  const root = tempDir('marmeon-db-');
  const Reporting = defineConnection('reporting', {
    env: env({ REPORTING_DB: env.string() }),
    resolve: (e) => ({ driver: 'sqlite', database: e.REPORTING_DB }),
  });

  it('binds the default Database and named connections, and closes them on shutdown', async () => {
    const app = await createApplication(
      {
        root,
        discover: false,
        config: [Reporting],
        providers: [DatabaseServiceProvider],
      },
      { env: { DB_DATABASE: 'app.sqlite', REPORTING_DB: ':memory:' } },
    );
    const db = app.container.make(Database);
    const connections = app.container.make(Connections);

    expect(db).toBe(connections.get());
    expect(connections.names()).toEqual(['default', 'reporting']);
    await sql`create table t (x integer)`.execute(db);
    expect(connections.options()).toEqual({ driver: 'sqlite', database: 'app.sqlite' });
    expect((await sql<{ x: number }>`select 1 as x`.execute(connections.get('reporting'))).rows).toEqual([{ x: 1 }]);

    await app.shutdown();
    expect(() => connections.get()).toThrow('The database connections are closed');
  });

  it('starts when one definition is listed by the application and by a module — one connection', async () => {
    const app = await createApplication(
      {
        root,
        discover: false,
        config: [Reporting],
        modules: [{ name: 'analytics', config: [Reporting] }],
        providers: [DatabaseServiceProvider],
      },
      { env: { DB_DATABASE: 'app.sqlite', REPORTING_DB: ':memory:' } },
    );

    expect(app.container.make(Connections).names()).toEqual(['default', 'reporting']);
    await app.shutdown();
  });

  it('stops the start when two different definitions have the same connection name, naming both sources', async () => {
    const again = defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'sqlite', database: ':memory:' }) });
    const app = await createApplication(
      {
        root,
        discover: false,
        config: [Reporting],
        modules: [{ name: 'analytics', config: [again] }],
        providers: [DatabaseServiceProvider],
      },
      { env: { DB_DATABASE: 'app.sqlite', REPORTING_DB: ':memory:' } },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(app).toBeInstanceOf(Error);
    expect((app as Error).message).toMatch(
      /^\[marmeon:D23\] .*"reporting" is defined twice, by two different definitions: in the application and in module "analytics"/,
    );
  });

  it('builds a Postgres URL from DB_HOST & co., and validates DB_URL at startup', async () => {
    const pgsql = await createApplication(
      {
        root,
        discover: false,
        providers: [DatabaseServiceProvider],
      },
      {
        env: {
          DB_DRIVER: 'pgsql',
          DB_HOST: 'db.internal',
          DB_PORT: '6543',
          DB_DATABASE: 'shop',
          DB_USERNAME: 'shop',
          DB_PASSWORD: 's3cr€t',
        },
      },
    );

    expect(pgsql.container.make(Connections).options()).toEqual({
      driver: 'pgsql',
      url: 'postgres://shop:s3cr%E2%82%ACt@db.internal:6543/shop',
      poolMax: 10,
      infrastructurePoolMax: 4,
    });
    await pgsql.shutdown();
    await expect(
      createApplication(
        { root, discover: false, providers: [DatabaseServiceProvider] },
        { env: { DB_DRIVER: 'pgsql', DB_URL: 'mysql://x' } },
      ),
    ).rejects.toThrow(/DB_URL.*postgres:\/\//);
  });

  it('DB_URL wins over DB_HOST & co. — then the parts and DB_DATABASE are not read', async () => {
    const pgsql = await createApplication(
      {
        root,
        discover: false,
        providers: [DatabaseServiceProvider],
      },
      {
        env: {
          DB_DRIVER: 'pgsql',
          DB_URL: 'postgres://app:secret@db.example:5433/app',
          DB_HOST: 'other',
          DB_DATABASE: 'other',
          DB_USERNAME: 'other',
        },
      },
    );

    expect(pgsql.container.make(Connections).options()).toEqual({
      driver: 'pgsql',
      url: 'postgres://app:secret@db.example:5433/app',
      poolMax: 10,
      infrastructurePoolMax: 4,
    });
    await pgsql.shutdown();
  });

  it('a connection of its own reads the same two ways: the server and the account in parts, or one URL — which wins', async () => {
    const Reporting = defineConnection('reporting', {
      env: env({
        REPORTING_DB_URL: env.url({ protocols: ['postgres', 'postgresql'] }).optional(),
        REPORTING_DB_HOST: env.string().default('127.0.0.1'),
        REPORTING_DB_PORT: env.port().default(5432),
        REPORTING_DB_DATABASE: env.string().default('reporting'),
        REPORTING_DB_USERNAME: env.string().default('postgres'),
        REPORTING_DB_PASSWORD: env.string().default(''),
      }),
      resolve: (e) => ({
        driver: 'pgsql',
        url: e.REPORTING_DB_URL,
        host: e.REPORTING_DB_HOST,
        port: e.REPORTING_DB_PORT,
        database: e.REPORTING_DB_DATABASE,
        username: e.REPORTING_DB_USERNAME,
        password: e.REPORTING_DB_PASSWORD,
        poolMax: 3,
      }),
    });
    const options = async (variables: Record<string, string>) => {
      await using app = await createApplication(
        { root, discover: false, config: [Reporting], providers: [DatabaseServiceProvider] },
        { env: { DB_DATABASE: ':memory:', ...variables } },
      );

      return app.container.make(Connections).options('reporting');
    };

    expect(
      await options({
        REPORTING_DB_HOST: 'reports.internal',
        REPORTING_DB_PORT: '6543',
        REPORTING_DB_USERNAME: 'report',
        REPORTING_DB_PASSWORD: 'p@ss/word',
      }),
    ).toEqual({
      driver: 'pgsql',
      url: 'postgres://report:p%40ss%2Fword@reports.internal:6543/reporting',
      poolMax: 3,
    });
    expect(
      await options({ REPORTING_DB_URL: 'postgresql://ro:secret@replica:5432/stats', REPORTING_DB_HOST: 'ignored' }),
    ).toEqual({
      driver: 'pgsql',
      url: 'postgresql://ro:secret@replica:5432/stats',
      poolMax: 3,
    });
    // Neither a URL nor a database: the start names the connection instead of guessing a database.
    const Nameless = defineConnection('nameless', { env: env({}), resolve: () => ({ driver: 'pgsql', host: 'db' }) });

    await expect(
      createApplication(
        { root, discover: false, config: [Nameless], providers: [DatabaseServiceProvider] },
        { env: { DB_DATABASE: ':memory:' } },
      ),
    ).rejects.toThrow('The Postgres connection "nameless" needs a url or a database.');
  });
});

describe('pg (an optional peer)', () => {
  it('without pg, DB_DRIVER=pgsql says what to install — with the tested major; a broken install passes through', async () => {
    const { importPg } = await import('./postgres.ts');
    const missing = Object.assign(
      new Error("Cannot find package 'pg' imported from /app/node_modules/@marmeon/database/dist/postgres.js"),
      { code: 'ERR_MODULE_NOT_FOUND' },
    );
    const message = await importPg(() => Promise.reject(missing)).then(
      () => 'loaded',
      (error: Error) => error.message,
    );

    // The message as the assertion's text: the whole command shows when it differs (Vitest shortens long strings).
    expect(message, message).toBe('DB_DRIVER=pgsql needs the "pg" package, which is not installed in this app: pnpm add pg@^8');
    await expect(importPg(() => Promise.reject(new SyntaxError('Unexpected token')))).rejects.toThrow(SyntaxError);
    // A named connection is no DB_DRIVER: the message names the connection.
    const named = await importPg(() => Promise.reject(missing), 'reporting').then(
      () => 'loaded',
      (error: Error) => error.message,
    );

    expect(named, named).toBe(
      'The Postgres connection "reporting" needs the "pg" package, which is not installed in this app: pnpm add pg@^8',
    );
  });
});
