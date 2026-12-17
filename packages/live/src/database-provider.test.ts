import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createApplication, HealthChecks, Logger, type Application } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { SessionEndings, SessionServiceProvider } from '@marmeon/session';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import {
  connectionsAt,
  freshMysql,
  freshPostgres,
  migrate,
  PGSQL_URL,
  plantCatalogOperators,
  sqliteTarget,
  type LiveTarget,
} from './__fixtures__/database.ts';
import { LiveConfig } from './config.ts';
import { LiveTableHealthCheck } from './table-check.ts';
import { LiveHub } from './hub.ts';
import { LiveTokens } from './signer.ts';
import { Broadcaster, LiveServiceProvider } from './index.ts';
import { LiveStreamReader } from './test-stream.ts';

const cleanups: (() => Promise<void> | void)[] = [];
/** What the apps logged as an error. */
const errors: string[] = [];
const logging: Logger = { debug() {}, info() {}, warn() {}, error: (message) => void errors.push(message), child: () => logging };

afterEach(async () => {
  errors.length = 0;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const envOf = (target: LiveTarget, more: Record<string, string> = {}) => ({
  APP_KEY: generateKey(),
  NODE_ENV: 'test',
  LIVE_DRIVER: 'database',
  LIVE_POLL_MILLISECONDS: '50',
  SESSION_DRIVER: 'memory',
  ...(target.driver === 'sqlite'
    ? { DB_DRIVER: 'sqlite', DB_DATABASE: target.file }
    : { DB_DRIVER: 'pgsql', DB_URL: target.url }),
  DB_MANAGED: 'false',
  ...more,
});

async function boot(
  env: Record<string, string>,
  providers: Parameters<typeof createApplication>[0]['providers'] = [
    EncryptionServiceProvider,
    HttpServiceProvider,
    DatabaseServiceProvider,
    SessionServiceProvider,
    LiveServiceProvider,
  ],
): Promise<Application> {
  const app = await createApplication(
    { root: import.meta.dirname, discover: false, providers },
    { env, override: (container) => container.instance(Logger, logging) },
  );

  cleanups.push(() => app.shutdown());

  return app;
}

/** The readiness checks that said something is wrong, by name. */
async function failing(app: Application): Promise<Record<string, string>> {
  const report = await app.container.make(HealthChecks).run(app.container);

  return Object.fromEntries(
    report.checks
      .filter((check) => check.status !== 'ok')
      .map((check) => [check.name, String((check.error as Error | undefined)?.message ?? check.status)]),
  );
}

function sqliteDirectory(): { directory: string; target: LiveTarget } {
  const directory = tempDir('marmeon-live-provider-');

  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

  return { directory, target: sqliteTarget(directory) };
}

describe('LIVE_DRIVER=database: what the start and readiness say', () => {
  it('stops the start without the database provider, naming the install and the table', async () => {
    const { target } = sqliteDirectory();
    const error = await boot(envOf(target), [EncryptionServiceProvider, HttpServiceProvider, LiveServiceProvider]).catch(
      (caught: unknown) => caught as Error,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^\[marmeon:H7\] LIVE_DRIVER=database needs @marmeon\/database and its provider/);
    expect((error as Error).message).toContain('(add it to the app: marmeon add database)');
    expect((error as Error).message).toContain('marmeon make:live-table && marmeon migrate');
  });

  it('stops the start for a connection nobody defined (D11), as the sessions do', async () => {
    const { target } = sqliteDirectory();

    await expect(boot(envOf(target, { LIVE_CONNECTION: 'nowhere' }))).rejects.toThrow(/nowhere/);
  });

  it('is not ready while the table is missing, and names the command that creates it', async () => {
    const { target } = sqliteDirectory();
    const app = await boot(envOf(target));
    const problems = await failing(app);

    expect(problems['database']).toContain('live_hints is missing');
    expect(problems['live-table']).toContain('marmeon make:live-table && marmeon migrate');
  });

  it('is ready once the migration of make:live-table ran', async () => {
    const { target } = sqliteDirectory();
    const setup = connectionsAt(target);

    await migrate(setup);
    await setup.destroy();
    const app = await boot(envOf(target));

    expect(await failing(app)).toEqual({});
  });

  it('is not ready for a SQLite table whose id is a plain rowid — a pruned id would come back', async () => {
    const { target } = sqliteDirectory();
    const setup = connectionsAt(target);

    await sql`create table live_hints (id integer primary key, channel varchar(200), message text not null, created_at bigint not null)`.execute(
      setup.get(),
    );
    await setup.destroy();
    const problems = await failing(await boot(envOf(target)));

    expect(problems['live-table']).toMatch(
      /^\[marmeon:H7\] The live_hints table cannot serve LIVE_DRIVER=database: its id is not AUTOINCREMENT/,
    );
    expect(problems['live-table']).toContain('marmeon make:live-table');
    expect(problems['database']).toBeUndefined();
  });

  it('is not ready for a SQLite table without an id column, and says so rather than that the table is missing', async () => {
    const { target } = sqliteDirectory();
    const setup = connectionsAt(target);

    await sql`create table live_hints (seq integer primary key autoincrement, channel varchar(200), message text not null, created_at bigint not null)`.execute(
      setup.get(),
    );
    await setup.destroy();
    const problems = await failing(await boot(envOf(target)));

    expect(problems['live-table']).toMatch(/^\[marmeon:D6\] The live_hints table exists but has no id column/);
    expect(problems['live-table']).not.toContain('is missing');
  });

  const COLUMNS = 'channel varchar(200), message text not null, created_at bigint not null';

  it.each([
    [
      'a default that holds the word',
      `id integer primary key, channel varchar(200) default 'AUTOINCREMENT', message text not null, created_at bigint not null`,
    ],
    [
      'a default with a doubled quote before the word',
      `id integer primary key, channel varchar(200) default 'it''s AUTOINCREMENT', message text not null, created_at bigint not null`,
    ],
    ['a block comment', `id integer primary key /* AUTOINCREMENT */, ${COLUMNS}`],
    ['a line comment', `id integer primary key, -- AUTOINCREMENT\n ${COLUMNS}`],
    ['a column named like the word', `id integer primary key, "autoincrement" integer, ${COLUMNS}`],
  ])('is not ready for a SQLite id that is no AUTOINCREMENT key, though the table holds the word: %s', async (_, columns) => {
    const { target } = sqliteDirectory();
    const setup = connectionsAt(target);

    await sql.raw(`create table live_hints (${columns})`).execute(setup.get());
    await setup.destroy();
    expect((await failing(await boot(envOf(target))))['live-table']).toMatch(
      /^\[marmeon:H7\] The live_hints table cannot serve LIVE_DRIVER=database: its id is not AUTOINCREMENT/,
    );
  });

  // A guard of the check of the key itself: SQLite refuses `primary key desc autoincrement` when it creates the table, and `primary key desc` makes `id` no rowid alias.
  it('is not ready for a SQLite id whose key is a column key in descending order', async () => {
    const { target } = sqliteDirectory();
    const setup = connectionsAt(target);

    await sql.raw(`create table live_hints (id integer primary key desc, ${COLUMNS})`).execute(setup.get());
    await setup.destroy();
    expect((await failing(await boot(envOf(target))))['live-table']).toMatch(
      /^\[marmeon:H7\] The live_hints table cannot serve LIVE_DRIVER=database: its id is not AUTOINCREMENT/,
    );
  });

  it.each([
    ['a quoted id', `"id" integer primary key autoincrement, ${COLUMNS}`],
    ['a bracketed id with a constraint name', `[id] integer constraint pk primary key asc autoincrement, ${COLUMNS}`],
    ['a key of the table', `id integer, ${COLUMNS}, primary key (id autoincrement)`],
    [
      'a key of the table in descending order, which is a rowid alias',
      `id integer, ${COLUMNS}, primary key (id desc autoincrement)`,
    ],
    ['a key of the table that names the column in capitals', `id integer, ${COLUMNS}, primary key (ID autoincrement)`],
    [
      'a key of the table that names the column as a quoted identifier in capitals',
      `id integer, ${COLUMNS}, primary key ("ID" autoincrement)`,
    ],
    ['a key of the table that names the column as a string', `id integer, ${COLUMNS}, primary key ('id' autoincrement)`],
    ['an id named as a string', `'id' integer primary key autoincrement, ${COLUMNS}`],
  ])('is ready for a SQLite table whose id is an AUTOINCREMENT key: %s', async (_, columns) => {
    const { target } = sqliteDirectory();
    const setup = connectionsAt(target);

    await sql.raw(`create table live_hints (${columns})`).execute(setup.get());
    await setup.destroy();
    expect((await failing(await boot(envOf(target))))['live-table']).toBeUndefined();
  });

  it('is not ready for a SQLite table whose id is not its key: another column is the AUTOINCREMENT key', async () => {
    const { target } = sqliteDirectory();
    const setup = connectionsAt(target);

    await sql`create table live_hints (seq integer primary key autoincrement, id integer, channel varchar(200), message text not null, created_at bigint not null)`.execute(
      setup.get(),
    );
    await setup.destroy();
    const problems = await failing(await boot(envOf(target)));

    expect(problems['live-table']).toMatch(
      /^\[marmeon:H7\] The live_hints table cannot serve LIVE_DRIVER=database: its id is not the only primary key/,
    );
    expect(problems['live-table']).toContain('in a new migration that drops live_hints');
  });

  it('is not ready when the table cannot be inspected — the check fails closed', async () => {
    const { target } = sqliteDirectory();
    const setup = connectionsAt(target);

    await migrate(setup);
    await setup.destroy();
    const app = await boot(envOf(target));

    app.container.make(Connections).get = () => {
      throw new Error('no access');
    };

    expect((await failing(app))['live-table']).toContain('no access');
  });

  it('adds no table check for the other drivers', async () => {
    const { target } = sqliteDirectory();
    const app = await boot(envOf(target, { LIVE_DRIVER: 'memory' }));

    expect(
      app.container
        .make(HealthChecks)
        .all()
        .map((check) => check.check),
    ).not.toContain('live-table');
  });
});

describe('LIVE_DRIVER=database: the backend the provider builds', () => {
  it('a Broadcaster refresh inside a transaction is written after the commit, and not at all after a rollback', async () => {
    const { target } = sqliteDirectory();
    const setup = connectionsAt(target);

    await migrate(setup);
    await setup.destroy();
    const app = await boot(envOf(target));
    const connections = app.container.make(Connections);
    const count = async () =>
      Number((await sql<{ n: number }>`select count(*) as n from live_hints`.execute(connections.get())).rows[0]!.n);

    await connections.transaction(async () => {
      await app.container.make(Broadcaster).refresh('orders.1');
      expect(await count()).toBe(0);
    });
    expect(await count()).toBe(1);
    class Rollback extends Error {}
    await expect(
      connections.transaction(async () => {
        await app.container.make(Broadcaster).refresh('orders.2');
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await count()).toBe(1);
    expect(errors).toEqual([]);
  });

  it.each(['endAccount', 'endEverySession'] as const)(
    'SessionEndings.%s in a transaction that commits writes its end rows after the commit and closes the account streams of another app',
    async (way) => {
      const { target } = sqliteDirectory();
      const setup = connectionsAt(target);

      await migrate(setup);
      await setup.destroy();
      const key = generateKey();
      const a = await boot(envOf(target, { APP_KEY: key }));
      const b = await boot(envOf(target, { APP_KEY: key }));
      const keys = b.container.make(LiveTokens).accountScopes('account-of-ada');
      const hub = b.container.make(LiveHub);

      await hub.listen();
      const reader = new LiveStreamReader(
        await hub.open({ channels: ['orders.7'], scope: 'scope-of-adas-session', accounts: keys, connection: 'tab-a-0001' }),
      );

      cleanups.push(() => reader.close());
      await reader.hello();
      const connections = a.container.make(Connections);
      const ends = async () =>
        (
          await sql<{ message: string }>`select message from live_hints where channel is null`.execute(connections.get())
        ).rows.map((row) => JSON.parse(row.message) as { kind: string; scope: string });
      const endings = a.container.make(SessionEndings);

      await connections.transaction(async () => {
        if (way === 'endAccount') await endings.endAccount('account-of-ada');
        else await endings.endEverySession();
        expect(await ends()).toEqual([]);
      });
      expect((await ends()).map((end) => end.scope)).toEqual(way === 'endAccount' ? keys : ['*']);
      await reader.closed;
      expect(reader.ended).toBe(true);
      expect(errors).toEqual([]);
    },
  );

  describe.each([
    'outside a transaction',
    'inside one that commits',
    'inside one that rolls back',
    'inside a nested transaction() that rolls back, in one that commits',
  ] as const)('a sign-out in one app, %s', (where) => {
    it('closes the stream another app holds, through the shared file', async () => {
      const { target } = sqliteDirectory();
      const setup = connectionsAt(target);

      await migrate(setup);
      await setup.destroy();
      await signOutReachesOtherApp(target, where);
      expect(errors).toEqual([]);
    });
  });
});

/** App A ends a session inside a transaction while the backend cannot write (the table is gone): the failure is logged once and the app's `transaction()` is not told. */
async function failingSignOut(target: LiveTarget, outcome: 'commits' | 'rolls back'): Promise<void> {
  const app = await boot(envOf(target));
  const connections = app.container.make(Connections);

  await sql`drop table live_hints`.execute(connections.get());
  class Rollback extends Error {}
  const run = connections.transaction(async () => {
    await app.container.make(SessionEndings).ended('scope-of-adas-session');
    if (outcome === 'rolls back') throw new Rollback();
  });

  if (outcome === 'commits') await expect(run).resolves.toBeUndefined();
  else await expect(run).rejects.toBeInstanceOf(Rollback);
  expect(errors).toEqual(['The streams of a session that ended could not be closed (the live backend failed)']);
}

type Where =
  | 'outside a transaction'
  | 'inside one that commits'
  | 'inside one that rolls back'
  | 'inside a nested transaction() that rolls back, in one that commits';

/** App A ends a session (as `StartSession` does), possibly inside a transaction; the stream app B holds closes, and A's connection was never asked to write inside it. */
async function signOutReachesOtherApp(target: LiveTarget, where: Where): Promise<void> {
  const a = await boot(envOf(target));
  const b = await boot(envOf(target));
  const hub = b.container.make(LiveHub);

  await hub.listen();
  const reader = new LiveStreamReader(
    await hub.open({ channels: ['orders.7'], scope: 'scope-of-adas-session', connection: 'tab-a-0001' }),
  );

  cleanups.push(() => reader.close());
  await reader.hello();
  const end = () => a.container.make(SessionEndings).ended('scope-of-adas-session');

  class Rollback extends Error {}
  if (where === 'outside a transaction') await end();
  else if (where.startsWith('inside a nested')) {
    const connections = a.container.make(Connections);

    // The streams are closed once the outermost transaction is over, not at the rollback of the nested one, which still holds the connection.
    await connections.transaction(async () => {
      await expect(
        connections.transaction(async () => {
          await end();
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
    });
  } else {
    const run = a.container.make(Connections).transaction(async () => {
      await end();
      if (where === 'inside one that rolls back') throw new Rollback();
    });

    if (where === 'inside one that rolls back') await expect(run).rejects.toBeInstanceOf(Rollback);
    else await run;
  }

  await reader.closed;
  expect(reader.ended).toBe(true);
}

describe('a sign-out whose end cannot be written', () => {
  it.each(['commits', 'rolls back'] as const)(
    'SQLite, inside a transaction that %s: logged once, never thrown',
    async (outcome) => {
      const { target } = sqliteDirectory();
      const setup = connectionsAt(target);

      await migrate(setup);
      await setup.destroy();
      await failingSignOut(target, outcome);
    },
  );
});

describe.runIf(PGSQL_URL !== undefined)('LIVE_DRIVER=database on Postgres', () => {
  async function fresh() {
    const { target, drop } = await freshPostgres();

    cleanups.push(drop);

    return target;
  }

  it('is ready with the identity column of the migration', async () => {
    expect(await failing(await boot(envOf(await fresh())))).toEqual({});
  });

  it('is not ready for an id that is neither an identity nor a serial column', async () => {
    const target = await fresh();
    const setup = connectionsAt(target);

    await sql`drop table live_hints`.execute(setup.get());
    await sql`create table live_hints (id bigint primary key, channel varchar(200), message text not null, created_at bigint not null)`.execute(
      setup.get(),
    );
    await setup.destroy();
    expect((await failing(await boot(envOf(target))))['live-table']).toContain(
      'its id is neither an identity nor a serial column',
    );
  });

  it('is not ready while the table is missing: D6 names the command that creates it', async () => {
    const target = await fresh();
    const setup = connectionsAt(target);

    await sql`drop table live_hints`.execute(setup.get());
    await setup.destroy();
    expect((await failing(await boot(envOf(target))))['live-table']).toMatch(
      /^\[marmeon:D6\] The live_hints table is missing.*marmeon make:live-table && marmeon migrate/,
    );
  });

  it('is not ready for a table without an id column: D6 says the table has no id, not that it is missing', async () => {
    const target = await fresh();
    const setup = connectionsAt(target);

    await sql`drop table live_hints`.execute(setup.get());
    await sql`create table live_hints (seq bigint generated always as identity primary key, channel varchar(200), message text not null, created_at bigint not null)`.execute(
      setup.get(),
    );
    await setup.destroy();
    const message = (await failing(await boot(envOf(target))))['live-table'];

    expect(message).toMatch(/^\[marmeon:D6\] The live_hints table exists but has no id column/);
    expect(message).not.toContain('is missing');
  });

  /** A role of its own on the database `target`, removed after the database; `connect` gives the target that logs in as it. */
  async function roleOn(target: LiveTarget, grants: string[]): Promise<LiveTarget> {
    const owner = connectionsAt(target);
    const role = `marmeon_live_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const admin = connectionsAt({ driver: 'pgsql', url: PGSQL_URL! });

    // Registered after the database's own drop: cleanups run in reverse, and the role goes after the database (its grant lives there).
    cleanups.push(() => owner.destroy());
    cleanups.unshift(() => sql`drop role if exists ${sql.id(role)}`.execute(admin.get()).then(() => admin.destroy()));
    await sql`create role ${sql.id(role)} login password 'secret'`.execute(admin.get());
    for (const grant of grants) await sql`${sql.raw(grant.replace('<role>', `"${role}"`))}`.execute(owner.get());
    const url = new URL((target as { url: string }).url);

    url.username = role;
    url.password = 'secret';

    return { driver: 'pgsql', url: url.href };
  }

  it('is not ready for a role that may only read the table: D6 names the grants it lacks, also with an app parser that turns booleans into strings', async () => {
    // `pg` is the database package's dependency: the same module its pool uses.
    const pg = createRequire(import.meta.resolve('@marmeon/database'))('pg') as {
      types: {
        getTypeParser(oid: number): (value: string) => unknown;
        setTypeParser(oid: number, parser: (value: string) => unknown): void;
      };
    };
    const BOOL = 16;
    const original = pg.types.getTypeParser(BOOL);
    const restricted = await roleOn(await fresh(), ['grant select on live_hints to <role>']);

    // The app's own parser for booleans, global to `pg`: it gives back the text of the answer ('f' is truthy).
    pg.types.setTypeParser(BOOL, (value: string) => value);
    try {
      const message = (await failing(await boot(envOf(restricted))))['live-table'];

      expect(message).toMatch(
        /^\[marmeon:D6\] The live_hints table exists, but the role of this connection lacks INSERT on live_hints\.channel, INSERT on live_hints\.message, INSERT on live_hints\.created_at, DELETE on live_hints,/,
      );
      expect(message).not.toContain('SELECT on');
      expect(message).not.toContain('rollback');
    } finally {
      pg.types.setTypeParser(BOOL, original);
    }
  });

  it('is ready for a role whose grants are on columns: the privileges the backend uses are enough', async () => {
    const restricted = await roleOn(await fresh(), [
      'grant select (id, channel, message, created_at), insert (channel, message, created_at), delete on live_hints to <role>',
    ]);

    expect(await failing(await boot(envOf(restricted)))).toEqual({});
  });

  it('is ready though the search_path of the database names a schema with operators and casts of the catalog’s names before pg_catalog', async () => {
    const target = await fresh();
    const setup = connectionsAt(target);
    const ops = `ops_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;

    await plantCatalogOperators(setup, ops);
    const database = (await sql<{ name: string }>`select pg_catalog.current_database() as name`.execute(setup.get())).rows[0]!
      .name;

    // This test's own database only: the app's connections start with the path.
    await sql.raw(`alter database "${database}" set search_path = public, "${ops}", pg_catalog`).execute(setup.get());
    await setup.destroy();
    expect((await failing(await boot(envOf(target))))['live-table']).toBeUndefined();
  });

  it('is ready for a serial id as well — its sequence never reuses an id either', async () => {
    const target = await fresh();
    const setup = connectionsAt(target);

    await sql`drop table live_hints`.execute(setup.get());
    await sql`create table live_hints (id bigserial primary key, channel varchar(200), message text not null, created_at bigint not null)`.execute(
      setup.get(),
    );
    await setup.destroy();
    expect(await failing(await boot(envOf(target)))).toEqual({});
  });

  it('a Broadcaster refresh inside a transaction is written after the commit, and not at all after a rollback', async () => {
    const target = await fresh();
    const app = await boot(envOf(target));
    const connections = app.container.make(Connections);
    const count = async () =>
      Number((await sql<{ n: string }>`select count(*) as n from live_hints`.execute(connections.get())).rows[0]!.n);

    await connections.transaction(async () => {
      await app.container.make(Broadcaster).refresh('orders.1');
      expect(await count()).toBe(0);
    });
    expect(await count()).toBe(1);
    class Rollback extends Error {}
    await expect(
      connections.transaction(async () => {
        await app.container.make(Broadcaster).refresh('orders.2');
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await count()).toBe(1);
    expect(errors).toEqual([]);
  });

  describe.each([
    'outside a transaction',
    'inside one that commits',
    'inside one that rolls back',
    'inside a nested transaction() that rolls back, in one that commits',
  ] as const)('a sign-out in one app, %s', (where) => {
    it('closes the stream another app holds, through the shared database', async () => {
      await signOutReachesOtherApp(await fresh(), where);
      expect(errors).toEqual([]);
    });
  });

  it.each(['commits', 'rolls back'] as const)(
    'a sign-out whose end cannot be written, inside a transaction that %s: logged once, never thrown',
    async (outcome) => {
      await failingSignOut(await fresh(), outcome);
    },
  );
});

// The readiness check runs on a connection of its own, the way the provider hands it one.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('the live table check on MySQL', () => {
  async function check() {
    const { target, drop } = await freshMysql();
    const connections = connectionsAt(target);

    cleanups.push(drop, () => connections.destroy());
    const app = { container: { make: () => connections } } as unknown as Application;
    const health = new LiveTableHealthCheck(app, { connection: 'default' } as LiveConfig);

    return {
      connections,
      run: () =>
        health.handle().then(
          () => undefined,
          (error: unknown) => (error as Error).message,
        ),
    };
  }

  it('is ready with the AUTO_INCREMENT id of the migration', async () => {
    const { run } = await check();

    expect(await run()).toBeUndefined();
  });

  it('refuses a table without AUTO_INCREMENT on its id with H7 — fails closed', async () => {
    const { connections, run } = await check();

    await sql`drop table live_hints`.execute(connections.get());
    await sql`create table live_hints (id bigint not null primary key, channel varchar(200) collate utf8mb4_0900_bin null, message longtext not null, created_at bigint not null)`.execute(
      connections.get(),
    );
    expect(await run()).toMatch(/^\[marmeon:H7\] .*its id is not AUTO_INCREMENT/);
  });

  it('names a missing table with D6', async () => {
    const { connections, run } = await check();

    await sql`drop table live_hints`.execute(connections.get());
    expect(await run()).toMatch(/^\[marmeon:D6\] The live_hints table is missing/);
  });

  it('names a table without an id column through the shape check: the difference and the statement that fixes it, not "is missing"', async () => {
    const { connections, run } = await check();

    await sql`drop table live_hints`.execute(connections.get());
    await sql`create table live_hints (seq bigint not null auto_increment primary key, channel varchar(200) collate utf8mb4_0900_bin null, message longtext not null, created_at bigint not null)`.execute(
      connections.get(),
    );
    const message = await run();

    expect(message).toMatch(/^\[marmeon:D6\] .*\bid\b.*alter table/is);
    expect(message).not.toContain('is missing');
    expect(message).not.toContain('exists but has no id column');
  });

  it('refuses an AUTO_INCREMENT table that differs from the migration with D6: a channel that compares loosely', async () => {
    const { connections, run } = await check();

    await sql`alter table live_hints modify channel varchar(200) collate utf8mb4_0900_ai_ci null`.execute(connections.get());
    expect(await run()).toMatch(/^\[marmeon:D6\] .*channel.*utf8mb4_0900_ai_ci/);
  });
});
