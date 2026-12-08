import { Logger, type Application } from '@marmeon/core';
import * as database from '@marmeon/database';
import * as internal from '@marmeon/database/internal';
import { Connections, sql } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertWorkerConnection,
  emptyWorkerDatabase,
  prepareWorkerDatabase,
  recreateMysqlDatabase,
  workerDatabase,
  type WorkerDatabase,
} from './database.ts';

// The helpers of the MySQL worker database on a MySQL server (MARMEON_TEST_MYSQL_URL, `pnpm test:mysql`): the worker is read from the real configuration of an app on DB_DRIVER=mysql.

const MYSQL_URL = process.env.MARMEON_TEST_MYSQL_URL;
const module_ = { ...database, ...internal } as never;
const quiet = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
};
const connect = (url: string, extra: { managed?: boolean } = {}) =>
  new Connections({ connections: { default: { driver: 'mysql', url, poolMax: 3, ...extra } }, root: '/', logger: quiet });
const appOf = (connections: unknown): Application => ({ container: { make: () => connections } }) as unknown as Application;
const urlOf = (name: string) => {
  const url = new URL(MYSQL_URL!);

  url.pathname = `/${name}`;

  return url.href;
};

describe.runIf(MYSQL_URL !== undefined)('the worker database on MySQL', () => {
  const made: string[] = [];
  let admin: Connections;

  /** A worker database name of a root of its own: named as the run names it, not yet created. */
  const worker = async (root: string): Promise<{ worker: WorkerDatabase; name: string }> => {
    const found = await workerDatabase(`${root}-${crypto.randomUUID()}`, { DB_DRIVER: 'mysql', DB_URL: MYSQL_URL });
    const name = decodeURIComponent(new URL(found.key).pathname.slice(1));

    made.push(name);

    return { worker: found, name };
  };
  const schemata = async () =>
    (await sql<{ name: string }>`select schema_name as name from information_schema.schemata`.execute(admin.get())).rows.map(
      (row) => row.name,
    );
  const create = (name: string) => sql`create database ${sql.id(name)}`.execute(admin.get());

  beforeAll(() => {
    admin = connect(MYSQL_URL!);
  });
  afterAll(async () => {
    for (const name of made) await sql`drop database if exists ${sql.id(name)}`.execute(admin.get());
    await admin.destroy();
  });

  it('names the worker database after the app, within MySQL’s 64 characters, and keeps the app’s own URL as the admin one', async () => {
    const { worker: found, name } = await worker('/mysql-name');

    expect(name).toMatch(new RegExp(`^marmeon_test_.*_${process.pid}_\\d+$`));
    expect([...name].length).toBeLessThanOrEqual(64);
    expect(found.env).toEqual({ DB_DRIVER: 'mysql', DB_URL: found.key });
    expect(found.adminUrl).toBe(MYSQL_URL);
  });

  it('creates the database fresh and sweeps the ones of dead processes, keeping every other', async () => {
    const { name } = await worker('/mysql-lifecycle');
    const prefix = name.replace(/\d+_\d+$/, '');
    const other = (await worker('/mysql-lifecycle-other')).name.replace(/\d+_\d+$/, '');
    const dead = `${prefix}4194305_1`;
    const live = `${prefix}${process.ppid}_1`;
    const foreign = `${other}4194305_1`;
    const lookalike = `${prefix}4194305_1_x`;

    made.push(dead, live, foreign, lookalike);
    for (const stale of [dead, live, foreign, lookalike, name]) await create(stale);
    await sql`create table ${sql.id(name)}.leftover (id int)`.execute(admin.get());

    await recreateMysqlDatabase(module_, admin, name, 'marmeon');

    const left = await schemata();

    expect(left).not.toContain(dead);
    expect(left).toEqual(expect.arrayContaining([name, live, foreign, lookalike]));
    // Dropped and created anew: the table of the earlier one is gone, and the collation is the binary one every Marmeon session uses.
    const tables = await sql`select table_name from information_schema.tables where table_schema = ${name}`.execute(admin.get());

    expect(tables.rows).toEqual([]);
    const collation = await sql<{
      name: string;
    }>`select default_collation_name as name from information_schema.schemata where schema_name = ${name}`.execute(admin.get());

    expect(collation.rows).toEqual([{ name: 'utf8mb4_0900_bin' }]);
  });

  it('prepares the worker database of an app: drops a stale one, creates it fresh, runs the migrator on it once, and caches it per worker', async () => {
    const { worker: found, name } = await worker('/mysql-prepare');

    await create(name);
    await sql`create table ${sql.id(name)}.leftover (id int)`.execute(admin.get());
    const connections = connect(found.key);
    let migrated = 0;
    const make = (token: unknown) =>
      token === database.Connections ? connections : token === Logger ? quiet : { migrate: async () => void (migrated += 1) };
    const app = { root: '/', container: { make } } as unknown as Application;

    try {
      await prepareWorkerDatabase(module_, app, found);
      await prepareWorkerDatabase(module_, app, found);
      expect(migrated).toBe(1);
      expect(await schemata()).toContain(name);
      const tables = await sql`select table_name from information_schema.tables where table_schema = ${name}`.execute(
        admin.get(),
      );

      expect(tables.rows).toEqual([]);
    } finally {
      await connections.destroy();
    }
  });

  it('refuses to create the configured database or a name that is no worker database', async () => {
    await expect(recreateMysqlDatabase(module_, admin, 'marmeon', 'marmeon')).rejects.toThrow('it is not a worker database');
    await expect(recreateMysqlDatabase(module_, admin, 'marmeon_test_x_1_2', 'marmeon_test_x_1_2')).rejects.toThrow(
      'it is not a worker database',
    );
    await expect(recreateMysqlDatabase(module_, admin, 'marmeon_test_x', 'marmeon')).rejects.toThrow(
      'it is not a worker database',
    );
  });

  describe('emptying', () => {
    let found: WorkerDatabase;
    let connections: Connections;

    beforeAll(async () => {
      let name: string;

      ({ worker: found, name } = await worker('/mysql-empty'));
      await recreateMysqlDatabase(module_, admin, name, 'marmeon');
      connections = connect(found.key, { managed: false });
      const db = connections.get();

      await sql`create table parents (id int auto_increment primary key, label varchar(20)) engine = InnoDB`.execute(db);
      await sql`create table children (id int auto_increment primary key, parent_id int not null, foreign key (parent_id) references parents (id)) engine = InnoDB`.execute(
        db,
      );
      await sql`create table log (id int auto_increment primary key, line varchar(20)) engine = InnoDB`.execute(db);
      await sql`create trigger log_append_only before delete on log for each row signal sqlstate '45000' set message_text = 'append only'`.execute(
        db,
      );
      await sql`create table migrations (id int auto_increment primary key, name varchar(20)) engine = InnoDB`.execute(db);
      await sql`create table migration_lock (name varchar(20) primary key) engine = InnoDB`.execute(db);
      await sql`create table migration_interruption (name varchar(20) primary key) engine = InnoDB`.execute(db);
    });
    afterAll(async () => {
      await connections.destroy();
    });

    const count = async (table: string) =>
      Number(
        (await sql<{ n: number | string }>`select count(*) as n from ${sql.id(table)}`.execute(connections.get())).rows[0]!.n,
      );

    it('clears a table with a foreign key to another and a table whose trigger refuses delete, restarts the counters, and keeps the migrator’s tables', async () => {
      const db = connections.get();

      await sql`insert into parents (label) values ('a'), ('b')`.execute(db);
      await sql`insert into children (parent_id) values (1), (2)`.execute(db);
      await sql`insert into log (line) values ('x')`.execute(db);
      await sql`insert into migrations (name) values ('one')`.execute(db);
      await sql`insert into migration_lock (name) values ('held')`.execute(db);
      await sql`insert into migration_interruption (name) values ('halfway')`.execute(db);
      // The setup the emptying has to get past: the trigger refuses a delete, the foreign key a delete of a parent.
      await expect(sql`delete from log`.execute(db)).rejects.toThrow('append only');
      await expect(sql`delete from parents`.execute(db)).rejects.toThrow();

      await emptyWorkerDatabase(module_, appOf(connections), found);

      expect([await count('parents'), await count('children'), await count('log')]).toEqual([0, 0, 0]);
      await sql`insert into parents (label) values ('again')`.execute(db);
      await sql`insert into children (parent_id) values (1)`.execute(db);
      await sql`insert into log (line) values ('again')`.execute(db);
      for (const table of ['parents', 'children', 'log'])
        expect((await sql<{ id: number }>`select id from ${sql.id(table)}`.execute(db)).rows, table).toEqual([{ id: 1 }]);
      expect([await count('migrations'), await count('migration_lock'), await count('migration_interruption')]).toEqual([
        1, 1, 1,
      ]);
      // The next statement on the pool is checked against the foreign key again.
      await expect(sql`insert into children (parent_id) values (99)`.execute(db)).rejects.toThrow();
    });

    it('has nothing to do for a database that holds only the migrator’s tables', async () => {
      const { worker: bare, name } = await worker('/mysql-bare');

      await recreateMysqlDatabase(module_, admin, name, 'marmeon');
      const only = connect(bare.key, { managed: false });

      try {
        for (const table of ['migrations', 'migration_lock', 'migration_interruption']) {
          await sql`create table ${sql.id(table)} (name varchar(20) primary key) engine = InnoDB`.execute(only.get());
          await sql`insert into ${sql.id(table)} (name) values ('kept')`.execute(only.get());
        }

        await emptyWorkerDatabase(module_, appOf(only), bare);
        for (const table of ['migrations', 'migration_lock', 'migration_interruption'])
          expect((await sql`select name from ${sql.id(table)}`.execute(only.get())).rows, table).toEqual([{ name: 'kept' }]);
      } finally {
        await only.destroy();
      }
    });

    it('empties a table whose name only looks like the migrator’s under a wider fold', async () => {
      const { worker: wide, name } = await worker('/mysql-fullwidth');

      await recreateMysqlDatabase(module_, admin, name, 'marmeon');
      const only = connect(wide.key, { managed: false });
      // Fullwidth letters: a table of its own for the server (case-sensitive table names), so the app's, not the migrator's.
      const lookalike = '\uff4d\uff49\uff47\uff52\uff41\uff54\uff49\uff4f\uff4e\uff53';

      try {
        for (const table of ['migrations', lookalike]) {
          await sql`create table ${sql.id(table)} (name varchar(20) primary key) engine = InnoDB`.execute(only.get());
          await sql`insert into ${sql.id(table)} (name) values ('row')`.execute(only.get());
        }

        await emptyWorkerDatabase(module_, appOf(only), wide);
        expect((await sql`select name from migrations`.execute(only.get())).rows).toEqual([{ name: 'row' }]);
        expect((await sql`select name from ${sql.id(lookalike)}`.execute(only.get())).rows).toEqual([]);
      } finally {
        await only.destroy();
      }
    });

    it('empties a table named MIGRATIONS where table names keep their case: it is the app’s, not the migrator’s', async (context) => {
      const { worker: upper, name } = await worker('/mysql-uppercase');

      await recreateMysqlDatabase(module_, admin, name, 'marmeon');
      const only = connect(upper.key, { managed: false });

      try {
        const setting = (await sql<{ v: string }>`select @@lower_case_table_names as v`.execute(only.get())).rows[0]!.v;

        if (String(setting) !== '0') return context.skip();
        for (const table of ['migrations', 'MIGRATIONS']) {
          await sql`create table ${sql.id(table)} (name varchar(20) primary key) engine = InnoDB`.execute(only.get());
          await sql`insert into ${sql.id(table)} (name) values ('row')`.execute(only.get());
        }

        await emptyWorkerDatabase(module_, appOf(only), upper);
        expect((await sql`select name from migrations`.execute(only.get())).rows).toEqual([{ name: 'row' }]);
        expect((await sql`select name from ${sql.id('MIGRATIONS')}`.execute(only.get())).rows).toEqual([]);
      } finally {
        await only.destroy();
      }
    });

    it('refuses a connection that names another database of the same server, which is never emptied', async () => {
      const { name: otherName } = await worker('/mysql-elsewhere');

      await create(otherName);
      const elsewhere = connect(urlOf(otherName), { managed: false });

      try {
        await sql`create table keep (id int primary key)`.execute(elsewhere.get());
        await sql`insert into keep values (1)`.execute(elsewhere.get());
        expect(() => assertWorkerConnection(module_, appOf(elsewhere), found)).toThrow("must use the worker's own test database");
        await expect(emptyWorkerDatabase(module_, appOf(elsewhere), found)).rejects.toThrow(
          "must use the worker's own test database",
        );
        expect((await sql`select id from keep`.execute(elsewhere.get())).rows).toEqual([{ id: 1 }]);
      } finally {
        await elsewhere.destroy();
      }
    });

    it('refuses when the server answers for another database than the one the options name, which is never emptied', async () => {
      const { name: otherName } = await worker('/mysql-proxied');

      await create(otherName);
      const elsewhere = connect(urlOf(otherName), { managed: false });
      // What the options say is the worker's; what the server runs on is not.
      const lying = { options: () => ({ driver: 'mysql', url: found.key }), get: () => elsewhere.get() };

      try {
        await sql`create table keep (id int primary key)`.execute(elsewhere.get());
        await sql`insert into keep values (1)`.execute(elsewhere.get());
        expect(() => assertWorkerConnection(module_, appOf(lying), found)).not.toThrow();
        await expect(emptyWorkerDatabase(module_, appOf(lying), found)).rejects.toThrow('the server answers for another one');
        expect((await sql`select id from keep`.execute(elsewhere.get())).rows).toEqual([{ id: 1 }]);
      } finally {
        await elsewhere.destroy();
      }
    });
  });
});
