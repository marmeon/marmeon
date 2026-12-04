import { Kysely, sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { freshDatabase, withMysql } from './__fixtures__/databases.ts';
import { createMysqlDialect } from './mysql.ts';
import { requireMysqlTables, type MysqlTableShape } from './mysql-table-shape.ts';

// Runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL; the file is skipped without it. What the helper does for the stores of the cache and the sessions is
// tested with their stores; this file tests what it does for a table with a generated id and for a table with a later migration.
const FEATURE = { what: 'X=database', command: 'marmeon make:x-table' };

/** A table with an AUTO_INCREMENT id, and optionally what a later migration adds: a column and the index on it. */
const SHAPE: MysqlTableShape = {
  table: 'things',
  columns: [
    { name: 'id', type: 'bigint', nullable: false, text: false, autoIncrement: true },
    { name: 'name', type: 'varchar(100)', nullable: false, text: true },
  ],
  unique: ['id'],
  indexes: [['name']],
  added: { columns: [{ name: 'rank', type: 'int', nullable: false, text: false, default: '0' }], indexes: [['name', 'rank']] },
};
const BASE = 'create table things (id bigint not null auto_increment primary key, name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, index (name))';

withMysql('requireMysqlTables, for a table with a generated id and a later migration', () => {
  let drop: () => Promise<void>;
  let db: Kysely<any>;
  beforeAll(async () => {
    const fresh = await freshDatabase('mysql', { managed: false });
    drop = fresh.drop;
    db = new Kysely<any>({ dialect: createMysqlDialect({ url: (fresh.options as { url: string }).url, poolMax: 1 }) });
  });
  afterAll(async () => {
    await db.destroy();
    await drop();
  });

  /** The table `statements` leave, judged against `shape`: the message of the refusal, or `undefined` when it passes. */
  const judged = async (statements: string[], shape: MysqlTableShape = SHAPE) => {
    await sql.raw('drop table if exists things').execute(db);
    for (const statement of statements) await sql.raw(statement).execute(db);
    return requireMysqlTables(db, [shape], FEATURE).then(() => undefined, (error: unknown) => (error as Error).message);
  };

  it('accepts an AUTO_INCREMENT column that the shape says is one, and exactly that', async () => {
    expect(await judged([BASE])).toBeUndefined();
    expect(await judged(['create table things (id bigint not null primary key, name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, index (name))'])).toContain('has the column id without AUTO_INCREMENT');
    expect(await judged([BASE, 'alter table things modify id bigint not null auto_increment invisible'])).toContain('has the column id with the extra');
  });

  it('refuses an AUTO_INCREMENT column that the shape does not say is one, as before', async () => {
    const plain: MysqlTableShape = { ...SHAPE, columns: [{ name: 'id', type: 'bigint', nullable: false, text: false }, SHAPE.columns[1]!] };
    expect(await judged([BASE], plain)).toContain('has the column id, which is AUTO_INCREMENT');
  });

  it('gives the statement that makes a column AUTO_INCREMENT again, and it runs', async () => {
    const message = (await judged(['create table things (id bigint not null primary key, name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, index (name))']))!;
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;
    expect(statement).toBe('alter table things modify `id` bigint not null auto_increment');
    await sql.raw(statement).execute(db);
    expect(await requireMysqlTables(db, [SHAPE], FEATURE).then(() => undefined, (error: unknown) => (error as Error).message)).toBeUndefined();
  });

  it('judges a table with a later migration against the shape with it when it has the column or an index on it, and against the shape without it otherwise', async () => {
    expect(await judged([BASE])).toBeUndefined();
    expect(await judged([BASE, 'alter table things add column `rank` int not null default 0, add index (name, `rank`)'])).toBeUndefined();
  });

  it('refuses a table with part of what the later migration adds, whichever part', async () => {
    expect(await judged([BASE, 'alter table things add column `rank` int not null default 0'])).toContain('has no index on name, rank, which the migration creates');
    // The column goes, the index stays (on name alone, as MySQL shrinks it): that is an index the shape without the later migration does not have.
    expect(await judged([BASE, 'alter table things add column `rank` int not null default 0, add index (name, `rank`)', 'alter table things drop column `rank`'])).toContain('that the migration does not create');
    expect(await judged([BASE, 'alter table things add index (name, id)'])).toContain('has an index, name_2, on `name`, `id`, that the migration does not create');
  });

  it('keeps the messages and statements of a table without a later migration as they were', async () => {
    const plain: MysqlTableShape = { table: SHAPE.table, columns: SHAPE.columns, unique: SHAPE.unique, indexes: SHAPE.indexes };
    expect(await judged([BASE, 'alter table things add column note text'], plain)).toContain('has a column, note, that the migration does not create');
    expect(await judged([BASE, 'alter table things add column `rank` int not null default 0'], plain)).toContain('has a column, rank, that the migration does not create');
  });

  it('names a column that differs from a column of the shape only in case, and renames it instead of dropping it', async () => {
    const message = (await judged([BASE, 'alter table things rename column name to Name']))!;
    expect(message).toContain('has the column Name, which is the column name of the migration under another case');
    expect(message).not.toContain('drop column');
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;
    expect(statement).toBe('alter table things rename column `Name` to `name`');
    await sql.raw(statement).execute(db);
    expect(await requireMysqlTables(db, [SHAPE], FEATURE).then(() => undefined, (error: unknown) => (error as Error).message)).toBeUndefined();
  });

  it('reports a missing column of the shape before an unknown column, so that the unknown one is never dropped while its data is the missing one', async () => {
    const message = (await judged([BASE, 'alter table things drop index name, change column name title varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null', 'alter table things add index (title)']))!;
    expect(message).toContain('has no column name');
    expect(message).toContain('add column `name`');
  });

  it('says of an unknown column that its data goes with it, and still prints the statement that drops it', async () => {
    const message = (await judged([BASE, 'alter table things add column note text']))!;
    expect(message).toContain('has a column, note, that the migration does not create. Dropping it loses its data: move the data first if it matters');
    expect(/To make it so, run (.+)\.$/.exec(message)![1]).toBe('alter table things drop column `note`');
  });

  it('renames an AUTO_INCREMENT column that differs from the id only in case, never drops it', async () => {
    const message = (await judged([BASE, 'alter table things rename column id to ID']))!;
    expect(message).toContain('has the column ID, which is the column id of the migration under another case');
    expect(message).not.toContain('drop column');
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;
    expect(statement).toBe('alter table things rename column `ID` to `id`');
    await sql.raw(statement).execute(db);
    expect(await requireMysqlTables(db, [SHAPE], FEATURE).then(() => undefined, (error: unknown) => (error as Error).message)).toBeUndefined();
  });

  it('names a missing id before an AUTO_INCREMENT column of another name, and warns before its drop', async () => {
    const message = (await judged([BASE, 'alter table things change column id job_id bigint not null auto_increment']))!;
    expect(message).toContain('has no column id');
    expect(message).not.toContain('drop column `job_id`');
  });

  it('warns before the drop of a generated column the shape does not have', async () => {
    const message = (await judged([BASE, 'alter table things add column gen int generated always as (1) virtual']))!;
    expect(message).toContain('has a column, gen, that the migration does not create. Dropping it loses its data');
  });

  it('prints, for a missing AUTO_INCREMENT key column, a statement MySQL accepts: the column is the primary key as it is added', async () => {
    const message = (await judged(['create table things (name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, index (name))']))!;
    expect(message).toContain('has no column id');
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;
    expect(statement).toBe('alter table things add column `id` bigint not null auto_increment primary key');
    await sql.raw(statement).execute(db);
    expect(await requireMysqlTables(db, [SHAPE], FEATURE).then(() => undefined, (error: unknown) => (error as Error).message)).toBeUndefined();
  });

  it('says of a missing AUTO_INCREMENT column that the column that holds it can be renamed instead', async () => {
    const message = (await judged([BASE, 'alter table things change column id job_id bigint not null auto_increment']))!;
    expect(message).toContain('has no column id (or rename the column that holds it)');
  });
});
