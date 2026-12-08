import { TestClock } from '@marmeon/core/testing';
import { sql } from '@marmeon/database';
import { describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { shapeRows } from '../__fixtures__/mysql-on-sqlite.ts';
import { databaseConnections, freshMysql } from '../__fixtures__/stores.ts';
import { DatabaseStore } from './database.ts';

// Runs when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): the store takes the tables exactly as the migration creates them, or refuses.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)(
  'the database store on MySQL, with tables that differ from the migration',
  () => {
    /** A database of its own, whose tables `change` alters; `work` gets a store, a way to run a statement and a count of the rows written. */
    const withTables = async (
      change: string[],
      work: (store: DatabaseStore, run: (statement: string) => Promise<unknown>, rows: () => Promise<number>) => Promise<void>,
    ) => {
      const fresh = await freshMysql({ root: workspaceTempDir('marmeon-cache-shape-app-') });
      const connections = databaseConnections({ driver: 'mysql', url: fresh.url, poolMax: 2 });

      try {
        const db = connections.get<any>();
        const run = (statement: string) => sql.raw(statement).execute(db);

        for (const statement of change) await run(statement);
        const rows = async () =>
          Number(
            (
              await sql<{
                n: string | number;
              }>`select (select count(*) from cache) + (select count(*) from cache_locks) as n`.execute(db)
            ).rows[0]!.n,
          );

        await work(new DatabaseStore({ db, driver: 'mysql' }, new TestClock()), run, rows);
      } finally {
        await connections.destroy();
        await fresh.close();
      }
    };
    const write = (store: DatabaseStore) => store.write('k', { value: 1, expires: null });
    const lock = (store: DatabaseStore) => store.lock('k', 'a', Date.now() + 60_000);

    /** The refusal names the difference, nothing is written, the statement it prints runs as it stands, and the store works after it. */
    const refused = (
      name: string,
      change: string[],
      touch: (store: DatabaseStore) => Promise<unknown>,
      message: string,
      fix?: string,
    ) =>
      it(name, { timeout: 60_000 }, () =>
        withTables(change, async (store, run, rows) => {
          const error = await touch(store).then(
            () => undefined,
            (failure: unknown) => failure as Error,
          );

          expect(error?.message).toContain(`[marmeon:D6] The table `);
          expect(error?.message).toContain(message);
          expect(await rows()).toBe(0);
          const statement = /To make it so, run (.+)\.$/.exec(error!.message)?.[1];

          expect(statement, error!.message).toBeDefined();
          if (fix) expect(statement).toBe(fix);
          await run(statement!);
          await touch(store);
          expect(await rows()).toBe(1);
        }),
      );

    const BIN = 'collate utf8mb4_0900_bin';

    refused(
      'refuses an extra column',
      ['alter table cache add column note text'],
      write,
      'has a column, note, that the migration does not create',
      'alter table cache drop column `note`',
    );
    refused(
      'renames a column that differs from the migration only in case, never drops it',
      ['alter table cache rename column value to Value'],
      write,
      'has the column Value, which is the column value of the migration under another case',
      'alter table cache rename column `Value` to `value`',
    );
    refused(
      'refuses a missing column',
      ['alter table cache drop column value'],
      write,
      'has no column value',
      `alter table cache add column \`value\` longtext not null ${BIN}`,
    );
    refused(
      'refuses an AUTO_INCREMENT column that owns the insert id',
      ['alter table cache add column id bigint not null auto_increment, add key (id)'],
      (store) => store.increment('k', 1, null),
      'has the column id, which is AUTO_INCREMENT',
      'alter table cache drop column `id`',
    );
    refused(
      'refuses an AUTO_INCREMENT primary key beside a unique key, and drops the column as a whole',
      [
        'alter table cache drop primary key, add column id bigint not null auto_increment primary key, add unique index cache_key_unique ("key")',
      ],
      write,
      'has the column id, which is AUTO_INCREMENT',
      'alter table cache drop column `id`',
    );
    refused(
      'refuses a key that is a char, which pads',
      [`alter table cache modify "key" char(255) not null ${BIN}`],
      write,
      'has the column key with the type "char(255)", not "varchar(768)"',
      `alter table cache modify \`key\` varchar(768) not null ${BIN}`,
    );
    refused(
      'refuses a lock owner that is a char',
      [`alter table cache_locks modify owner char(255) not null ${BIN}`],
      lock,
      'has the column owner with the type "char(255)"',
      `alter table cache_locks modify \`owner\` varchar(255) not null ${BIN}`,
    );
    refused(
      'refuses a key of the collation utf8mb4_0900_ai_ci',
      ['alter table cache modify "key" varchar(768) not null collate utf8mb4_0900_ai_ci'],
      write,
      'has the column key with the collation "utf8mb4_0900_ai_ci", not utf8mb4_0900_bin',
      `alter table cache modify \`key\` varchar(768) not null ${BIN}`,
    );
    refused(
      'refuses a key of the collation utf8mb4_bin, which pads',
      ['alter table cache_locks modify "key" varchar(768) not null collate utf8mb4_bin'],
      lock,
      'has the column key with the collation "utf8mb4_bin"',
      `alter table cache_locks modify \`key\` varchar(768) not null ${BIN}`,
    );
    refused(
      'refuses a lock owner that may be null',
      [`alter table cache_locks modify owner varchar(255) null ${BIN}`],
      lock,
      'has the column owner nullable, where the migration makes it not null',
      `alter table cache_locks modify \`owner\` varchar(255) not null ${BIN}`,
    );
    refused(
      'refuses a table without a unique index',
      ['alter table cache drop primary key'],
      write,
      'has no unique index on key',
      'alter table cache add primary key (`key`)',
    );
    refused(
      'refuses a key that is a prefix of the column',
      ['alter table cache drop primary key, add primary key ("key"(100))'],
      write,
      'has the unique index PRIMARY on a prefix of `key`',
      'alter table cache drop primary key, add primary key (`key`)',
    );
    refused(
      'refuses a key of two columns',
      ['alter table cache_locks drop primary key, add primary key ("key"(100), owner)'],
      lock,
      'has the unique index PRIMARY on more than one column (`key`, `owner`)',
      'alter table cache_locks drop primary key, add primary key (`key`)',
    );
    refused(
      'refuses a further unique index, and names it',
      ['alter table cache add unique index cache_value_unique (value(100))'],
      write,
      'has a further unique index, cache_value_unique, besides PRIMARY',
      'alter table cache drop index `cache_value_unique`',
    );
    refused(
      'refuses a further index that is not unique, and names it',
      ['alter table cache add index cache_value_index (value(50))'],
      write,
      'has an index, cache_value_index, on `value` (a prefix), that the migration does not create',
      'alter table cache drop index `cache_value_index`',
    );
    refused(
      'refuses a table without the index the migration creates',
      ['alter table cache drop index cache_expiration_index'],
      write,
      'has no index on expiration, which the migration creates',
      'alter table cache add index (`expiration`)',
    );

    refused(
      'refuses a trigger, and names it',
      ['create trigger cache_before_insert before insert on cache for each row set new.value = \'"changed"\''],
      write,
      'has the trigger cache_before_insert',
      'drop trigger `cache_before_insert`',
    );
    refused(
      'refuses a column of the table that carries an extra, and puts it right without dropping it',
      [`alter table cache modify value longtext not null ${BIN} invisible`],
      write,
      'has the column value with the extra "INVISIBLE"',
      `alter table cache modify \`value\` longtext not null ${BIN}`,
    );

    refused(
      'refuses a foreign key of another table onto the key, and drops it on the table that owns it',
      [
        'create table app_refs (k varchar(768) character set utf8mb4 collate utf8mb4_0900_bin not null, constraint app_refs_fk foreign key (k) references cache (`key`))',
      ],
      write,
      'is the target of the foreign key app_refs_fk of app_refs',
      'alter table `app_refs` drop foreign key `app_refs_fk`',
    );
    refused(
      'refuses a default the migration does not give',
      ['alter table cache alter column expiration set default 5'],
      write,
      'has the column expiration with the default "5", where the migration has none',
      'alter table cache modify `expiration` bigint null',
    );

    it(
      'puts a generated column right by dropping and adding it, and the store works once what it prints has run',
      { timeout: 60_000 },
      () =>
        withTables(
          ['alter table cache drop column expiration, add column expiration bigint generated always as (1) virtual'],
          async (store, run, rows) => {
            const first = await write(store).then(
              () => undefined,
              (failure: unknown) => failure as Error,
            );

            expect(first?.message).toContain('has the column expiration with the extra "VIRTUAL GENERATED"');
            expect(/To make it so, run (.+)\.$/.exec(first!.message)?.[1]).toBe(
              'alter table cache drop column `expiration`, add column `expiration` bigint null',
            );
            expect(await rows()).toBe(0);
            for (let step = 0; step < 3; step++) {
              const error = await write(store).then(
                () => undefined,
                (failure: unknown) => failure as Error,
              );

              if (!error) break;
              await run(/To make it so, run (.+)\.$/.exec(error.message)![1]!);
            }

            expect(await rows()).toBe(1);
          },
        ),
    );

    it('accepts a unique index on the key without a primary key', { timeout: 60_000 }, () =>
      withTables(['alter table cache drop primary key, add unique index cache_key_unique ("key")'], async (store, _run, rows) => {
        await write(store);
        expect(await rows()).toBe(1);
      }),
    );

    it(
      'checks again after a refusal, and keeps two keys that differ in case apart once the tables are right',
      { timeout: 60_000 },
      () =>
        withTables(['alter table cache modify "key" varchar(768) not null collate utf8mb4_0900_ai_ci'], async (store, run) => {
          await expect(write(store)).rejects.toThrow(/^\[marmeon:D6\]/);
          await run(`alter table cache modify "key" varchar(768) not null ${BIN}`);
          await store.write('profile:aB3', { value: 'a', expires: null });
          await store.write('profile:Ab3', { value: 'b', expires: null });
          expect((await store.read('profile:aB3'))!.value).toBe('a');
          expect((await store.read('profile:Ab3'))!.value).toBe('b');
        }),
    );

    it('refuses every method, the ones that only look, before any statement of its own', { timeout: 60_000 }, () =>
      withTables(['alter table cache add column note text'], async (store) => {
        for (const call of [
          () => store.read('k'),
          () => store.delete('k'),
          () => store.clear(),
          () => store.lockOwner('k'),
          () => store.unlock('k', 'a'),
          () => store.forceUnlock('k'),
          () => store.increment('k', 1, null),
          () => store.prune(),
          () => store.add('k', { value: 1, expires: null }),
          () => lock(store),
        ]) {
          await expect(call()).rejects.toThrow(/^\[marmeon:D6\]/);
        }
      }),
    );

    it(
      'is what the stub migration creates: the golden shape equals information_schema, exactly',
      { timeout: 60_000 },
      async () => {
        const fresh = await freshMysql({ root: workspaceTempDir('marmeon-cache-shape-app-') });
        const connections = databaseConnections({ driver: 'mysql', url: fresh.url, poolMax: 1 });

        try {
          const db = connections.get<any>();
          const tables = sql`table_schema = database() and table_name in ('cache', 'cache_locks')`;
          const actual = {
            tables: (
              await sql`select table_name as table_name, engine as engine from information_schema.tables where ${tables}`.execute(
                db,
              )
            ).rows,
            columns: (
              await sql`select table_name as table_name, column_name as column_name, column_type as column_type, character_set_name as character_set_name, collation_name as collation_name, is_nullable as is_nullable, extra as extra, column_default as column_default from information_schema.columns where ${tables}`.execute(
                db,
              )
            ).rows,
            statistics: (
              await sql`select table_name as table_name, index_name as index_name, non_unique as non_unique, seq_in_index as seq_in_index, column_name as column_name, sub_part as sub_part from information_schema.statistics where ${tables}`.execute(
                db,
              )
            ).rows,
          };
          const key = (row: object) => JSON.stringify(Object.values(row));
          const expected = {
            tables: shapeRows('information_schema.tables')!.rows,
            columns: shapeRows('information_schema.columns')!.rows,
            statistics: shapeRows('information_schema.statistics')!.rows,
          };

          for (const part of ['tables', 'columns', 'statistics'] as const) {
            expect(actual[part].map((row) => key(row as object)).sort(), part).toEqual(
              expected[part].map((row) => key(row)).sort(),
            );
          }
        } finally {
          await connections.destroy();
          await fresh.close();
        }
      },
    );
  },
);
