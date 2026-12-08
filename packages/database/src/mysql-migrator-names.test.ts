import type { Kysely } from 'kysely';
import { DummyDriver, Kysely as KyselyClass, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshConnections, MYSQL_URL } from './__fixtures__/databases.ts';
import { Connections } from './index.ts';
import { appTables, isMigratorTable, mayBeMigratorTable } from './migration-state.ts';
import { noMigratorWrites } from './migrator-connection.ts';
import { Schema } from './schema/schema.ts';

// A name that only a wider fold than MySQL's takes for a table of the migrator is still a table of its own: what lets a table through,
// skips it or counts it out matches by the table's own name (`isMigratorTable`), and only what refuses uses the wider fold
// (`mayBeMigratorTable`). The server cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
//
// Read from MySQL 8.4.13 (`lower_case_table_names` = 0, a database of its own, dropped after): `ｍｉｇｒａｔｉｏｎｓ` (fullwidth), `İt` next to
// `it`, and `T_A` next to `t_a` are five tables, each apart. Whether a server started with `lower_case_table_names` 1 or 2 folds `İ` to `i` for
// table names cannot be read from this one (the setting is fixed at the server's first start), so the matching takes the name the catalog returns as it is: Marmeon creates lowercase names, `lower_case_table_names` 1 stores them lowercase, and 0 keeps
// `MIGRATIONS` a table of its own.

const FULLWIDTH = String.fromCodePoint(0xff4d, 0xff49, 0xff47, 0xff52, 0xff41, 0xff54, 0xff49, 0xff4f, 0xff4e, 0xff53);
const DOTTED_I = String.fromCodePoint(0x130);

describe('the name of a table of the migrator', () => {
  it('matches a table by its own name, exactly, on MySQL and Postgres; SQLite folds ASCII case', () => {
    for (const name of ['migrations', 'migration_lock', 'migration_interruption'])
      expect(isMigratorTable(name, 'mysql'), name).toBe(true);
    for (const name of ['Migrations', 'MIGRATIONS', 'MIGRATION_LOCK', FULLWIDTH, `MIGRAT${DOTTED_I}ONS`, `${FULLWIDTH}_lock`])
      expect(isMigratorTable(name, 'mysql'), name).toBe(false);
    for (const name of ['Migrations', 'MIGRATIONS', 'Migration_Lock']) {
      expect(isMigratorTable(name, 'pgsql'), name).toBe(false);
      expect(isMigratorTable(name, 'sqlite'), name).toBe(true);
    }

    expect(isMigratorTable('migrations', 'pgsql')).toBe(true);
  });

  it('refuses the same names that it does not match', () => {
    for (const name of [FULLWIDTH, `MIGRAT${DOTTED_I}ONS`]) expect(mayBeMigratorTable(name, 'mysql'), name).toBe(true);
    expect(mayBeMigratorTable(FULLWIDTH, undefined)).toBe(true);
    expect(mayBeMigratorTable(FULLWIDTH, 'pgsql')).toBe(false);
  });

  it('counts such a table as a table of the app', () => {
    const columns = new Map([
      [FULLWIDTH, ['id']],
      ['migrations', ['id']],
      ['migration_lock', ['id']],
      ['users', ['id']],
    ]);

    expect(appTables(columns, 'mysql')).toEqual([FULLWIDTH, 'users']);
    expect(
      appTables(
        new Map([
          ['MIGRATIONS', ['id']],
          ['migrations', ['id']],
        ]),
        'mysql',
      ),
    ).toEqual(['MIGRATIONS']);
    expect(
      appTables(
        new Map([
          ['MIGRATIONS', ['id']],
          ['migrations', ['id']],
        ]),
        'pgsql',
      ),
    ).toEqual(['MIGRATIONS']);
  });

  it('is refused where a write or a plan names it', async () => {
    const planner = new KyselyClass<any>({
      dialect: {
        createAdapter: () => new MysqlAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new MysqlIntrospector(db),
        createQueryCompiler: () => new MysqlQueryCompiler(),
      },
      plugins: [noMigratorWrites('mysql')],
    });

    await expect(planner.insertInto(FULLWIDTH).values({ id: 1 }).execute()).rejects.toThrow(/^\[marmeon:D4\] Cannot write to/);
    // Raw SQL is not asserted: the word scanner of a statement reads ASCII words only, and MySQL would not read this name as the migrator's table anyway.
    expect(() => new Schema().drop(FULLWIDTH)).toThrow(/^\[marmeon:D4\] Cannot drop/);
    expect(() => new Schema().create(FULLWIDTH, (table) => void table.id())).toThrow(/^\[marmeon:D4\] Cannot create/);
  });
});

describe.runIf(MYSQL_URL !== undefined)('a table named like the migrator under a wider fold, on a MySQL server', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  let other: Connections;
  let db: Kysely<any>;

  beforeAll(async () => {
    // No record of migrations: a database with tables and none is the case of an unmigrated database.
    ({ connections, close } = await freshConnections('mysql', { record: false }));
    other = new Connections({
      connections: {
        default: { driver: 'mysql', url: (connections.options() as { url: string }).url, managed: false, poolMax: 2 },
      },
      root: '/',
      logger: {
        debug() {},
        info() {},
        warn() {},
        error() {},
        child() {
          return this;
        },
      } as never,
    });
    db = other.get<any>();
  }, 60_000);
  afterAll(async () => {
    await other?.destroy();
    await close?.();
  });

  it('is a table of its own on the server: apart from migrations, and from a name of another case', async () => {
    const setting = (await sql<{ v: string }>`select @@lower_case_table_names as v`.execute(db)).rows[0]!.v;

    await sql`create table ${sql.id(FULLWIDTH)} (id int primary key)`.execute(db);
    await sql`create table ${sql.id(`${DOTTED_I}t`)} (id int primary key)`.execute(db);
    await sql`create table it (id int primary key)`.execute(db);
    const names = (
      await sql<{
        name: string;
      }>`select table_name as name from information_schema.tables where table_schema = database()`.execute(db)
    ).rows.map((row) => row.name);

    if (String(setting) === '0') expect(names).toEqual(expect.arrayContaining([FULLWIDTH, `${DOTTED_I}t`, 'it']));
    expect(names).not.toContain('migrations');
  });

  it('counts a database that holds only it as holding tables of the app: D1, not an empty database', async () => {
    // The fullwidth table is the only table left: were it not counted, the database would read as empty.
    await sql`drop table if exists it`.execute(db);
    await sql`drop table if exists ${sql.id(`${DOTTED_I}t`)}`.execute(db);
    await expect(connections.get<any>().selectFrom('it').selectAll().execute()).rejects.toMatchObject({ reason: 'unmigrated' });
  });

  it('counts an uppercase MIGRATIONS as a table of the app where table names keep their case', async (context) => {
    const setting = (await sql<{ v: string }>`select @@lower_case_table_names as v`.execute(db)).rows[0]!.v;

    if (String(setting) !== '0') return context.skip();
    await sql`drop table if exists ${sql.id(FULLWIDTH)}`.execute(db);
    await sql`create table MIGRATIONS (id int primary key)`.execute(db);
    await sql`create table Migration_Lock (id int primary key)`.execute(db);
    expect(isMigratorTable('MIGRATIONS', 'mysql')).toBe(false);
    await expect(connections.get<any>().selectFrom('MIGRATIONS').selectAll().execute()).rejects.toMatchObject({
      reason: 'unmigrated',
    });
  });
});
